"""Live speech-to-text server for the Team Fahad transcriber.

The browser streams 16 kHz mono 16-bit PCM over a WebSocket. This server keeps a rolling
buffer, re-transcribes it about once a second with faster-whisper and sends back:

  {"type": "partial", "text": "..."}   the current sentence, may still change
  {"type": "final",   "text": "...", "start": 12.3, "end": 17.9}   locked in after a pause

Language is detected automatically, so Bangla and English can be mixed.
Run:  uvicorn server:app --host 0.0.0.0 --port 8765
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from faster_whisper import WhisperModel

log = logging.getLogger("live-stt")
logging.basicConfig(level=logging.INFO)

SAMPLE_RATE = 16_000
MODEL_NAME = os.getenv("WHISPER_MODEL", "small")  # CPU friendly. With a GPU use "large-v3-turbo" or "large-v3"
DEVICE = os.getenv("WHISPER_DEVICE", "cpu")  # cpu | cuda | auto
COMPUTE_TYPE = os.getenv("WHISPER_COMPUTE", "int8")  # int8 on CPU, float16 on GPU
CPU_THREADS = int(os.getenv("WHISPER_THREADS", "0"))  # 0 = use all cores
SECRET = os.getenv("LIVE_STT_SECRET", "")  # same value as the website's LIVE_STT_SECRET
ALLOWED_ORIGINS = {o.strip() for o in os.getenv("ALLOWED_ORIGINS", "").split(",") if o.strip()}
LANGUAGE = os.getenv("WHISPER_LANGUAGE") or None  # None = auto detect (Bangla + English mixed)
INITIAL_PROMPT = os.getenv("WHISPER_PROMPT", "আমরা বাংলা এবং English মিশিয়ে কথা বলছি।")

PARTIAL_EVERY = float(os.getenv("PARTIAL_EVERY", "1.5"))  # seconds of new audio between partial updates
PAUSE_SECONDS = 0.8  # this much quiet at the end locks the sentence
MAX_SEGMENT = float(os.getenv("MAX_SEGMENT", "15"))  # lock anyway after this long without a pause
MIN_SPEECH = 0.4  # ignore buffers with less speech than this
SILENCE_RMS = 0.012  # frame energy below this counts as quiet

app = FastAPI(title="Team Fahad live STT")
_model: WhisperModel | None = None
# One worker: the model is not safe to share between threads, and a GPU handles one job at a time.
_pool = ThreadPoolExecutor(max_workers=int(os.getenv("WHISPER_WORKERS", "1")))


def model() -> WhisperModel:
    global _model
    if _model is None:
        log.info("loading %s on %s", MODEL_NAME, DEVICE)
        _model = WhisperModel(MODEL_NAME, device=DEVICE, compute_type=COMPUTE_TYPE, cpu_threads=CPU_THREADS)
    return _model


def verify_token(token: str) -> bool:
    """Token = base64url(json{exp}) + "." + base64url(HMAC-SHA256), made by the website."""
    if not SECRET:
        return False
    try:
        body, signature = token.split(".", 1)
        expected = hmac.new(SECRET.encode(), body.encode(), hashlib.sha256).digest()
        given = base64.urlsafe_b64decode(signature + "=" * (-len(signature) % 4))
        if not hmac.compare_digest(expected, given):
            return False
        payload = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
        return float(payload["exp"]) > time.time()
    except Exception:
        return False


def transcribe(audio: np.ndarray) -> str:
    segments, _info = model().transcribe(
        audio,
        language=LANGUAGE,  # None: detect again each time, so Bangla and English can be mixed
        task="transcribe",
        beam_size=1,
        temperature=0.0,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 300},
        condition_on_previous_text=False,
        initial_prompt=INITIAL_PROMPT,
        without_timestamps=True,
    )
    return " ".join(s.text.strip() for s in segments).strip()


class Session:
    """State for one microphone connection."""

    def __init__(self) -> None:
        self.buffer = np.zeros(0, dtype=np.float32)  # audio not yet locked in
        self.total = 0  # samples received so far
        self.buffer_start = 0  # sample index where `buffer` begins
        self.since_partial = 0
        self.quiet_run = 0  # trailing quiet samples
        self.busy = False

    def add(self, pcm: bytes) -> None:
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        if not samples.size:
            return
        self.buffer = np.concatenate([self.buffer, samples])
        self.total += samples.size
        self.since_partial += samples.size
        rms = float(np.sqrt(np.mean(samples**2)))
        self.quiet_run = self.quiet_run + samples.size if rms < SILENCE_RMS else 0

    @property
    def seconds(self) -> float:
        return self.buffer.size / SAMPLE_RATE

    def lock(self) -> tuple[float, float]:
        start, end = self.buffer_start / SAMPLE_RATE, self.total / SAMPLE_RATE
        self.buffer = np.zeros(0, dtype=np.float32)
        self.buffer_start = self.total
        self.since_partial = 0
        self.quiet_run = 0
        return start, end


async def decode(session: Session, ws: WebSocket, final: bool) -> None:
    audio = session.buffer.copy()
    if audio.size < SAMPLE_RATE * MIN_SPEECH:
        if final:
            session.lock()
        return
    session.busy = True
    try:
        text = await asyncio.get_running_loop().run_in_executor(_pool, transcribe, audio)
    except Exception:
        log.exception("transcription failed")
        text = ""
    finally:
        session.busy = False
    if final:
        start, end = session.lock()
        if text:
            await ws.send_json({"type": "final", "text": text, "start": round(start, 2), "end": round(end, 2)})
    elif text:
        await ws.send_json({"type": "partial", "text": text})


@app.get("/health")
def health() -> dict:
    return {"ok": True, "model": MODEL_NAME}


@app.websocket("/ws")
async def live(ws: WebSocket) -> None:
    origin = ws.headers.get("origin", "")
    if ALLOWED_ORIGINS and origin not in ALLOWED_ORIGINS:
        await ws.close(code=1008)
        return
    if not verify_token(ws.query_params.get("token", "")):
        await ws.close(code=1008)
        return
    await ws.accept()
    await asyncio.get_running_loop().run_in_executor(_pool, model)  # warm up before audio arrives
    await ws.send_json({"type": "ready"})
    session = Session()
    try:
        while True:
            message = await ws.receive()
            if message.get("type") == "websocket.disconnect":
                break
            if message.get("bytes") is not None:
                session.add(message["bytes"])
            elif message.get("text") == "stop":
                await decode(session, ws, final=True)
                await ws.send_json({"type": "done"})
                break
            if session.busy:
                continue
            paused = session.quiet_run >= SAMPLE_RATE * PAUSE_SECONDS and session.seconds > MIN_SPEECH
            if paused or session.seconds >= MAX_SEGMENT:
                await decode(session, ws, final=True)
            elif session.since_partial >= SAMPLE_RATE * PARTIAL_EVERY:
                session.since_partial = 0
                await decode(session, ws, final=False)
    except WebSocketDisconnect:
        pass
    except Exception:
        log.exception("live session failed")
