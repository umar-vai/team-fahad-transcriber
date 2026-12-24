/** Main page controller: files, links and live voice. */
import { decodeMp4ToMono, decodeToMono, encodeWav, isMp4, hasSound, PIECE_SECONDS, PieceCutter, splitIntoPieces, type Piece } from "./audio";
import { toBase64, LiveTranscriber, openMic, RATE, type LiveSession } from "./live-engine.js";
import { makeDocx, makeZip, download, mergePieces, safeName, scrollMode, speakerTranscript, toSrt, toVtt, type PieceResult, type Result, type Segment } from "./format";
import { initResults, refreshResult, showResult } from "./results";
import { inferBanglaLanguage } from "../lib/transcription-quality";
import { formatShayari, mergeShayari } from "../lib/shayari";
import { BUFFER_LINK_BYTES, linkSource, MAX_LINK_BYTES } from "../lib/link-source";

const SHAYARI_LANGUAGE = "Urdu / Hindi shayari";

const PARALLEL = 6;
const BROWSER_DECODE_LIMIT = 300 * 1024 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;

const $ = (id: string): any => document.getElementById(id);

interface Settings {
  mode: string;
  language: string;
  vocab: string;
  /** Shayari mode only: "pron" asks for Bangla + English letters. Unset means all three sections in one call. */
  shayariPart?: "pron";
}

/** Pronunciation results, with the Bangla meaning still on its way. */
type PieceResults = PieceResult[] & { meaning?: Promise<string> };

const MEANING_TIMEOUT_MS = 120_000;

function settings(): Settings {
  return {
    mode: ($("mode") as HTMLSelectElement).value,
    language: ($("language") as HTMLSelectElement).value,
    vocab: ($("vocab") as HTMLInputElement).value,
  };
}

/** Progress goes to whichever queue item is running. */
let progressSink: (label: string, fraction: number | null, detail: string) => void = () => {};

function setProgress(label: string, fraction: number | null, detail = ""): void {
  progressSink(label, fraction, detail);
}

function showError(message: string): void {
  const box = $("error-box");
  box.textContent = message;
  box.classList.remove("hidden");
  box.scrollIntoView({ behavior: scrollMode(), block: "nearest" });
}

function clearError(): void {
  $("error-box").classList.add("hidden");
}

class FatalError extends Error {}

async function postJson(url: string, body: unknown): Promise<any> {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const payload = (await response.json().catch(() => ({}))) as any;
  if (response.status === 401) location.href = "/login?next=/";
  if (!response.ok) throw response.status < 500 && response.status !== 429 ? new FatalError(payload.error || `Error ${response.status}`) : new Error(payload.error || `Error ${response.status}`);
  return payload;
}

async function withRetry<T>(work: () => Promise<T>, attempts = 3): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await work();
    } catch (error) {
      lastError = error;
      if (error instanceof FatalError) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1500 * (i + 1)));
    }
  }
  throw lastError;
}

/** Run tasks with a fixed number in flight; report progress as they finish. */
async function runPool<T>(tasks: (() => Promise<T>)[], onDone: (done: number) => void): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  let done = 0;
  let failure: unknown = null;
  async function worker() {
    while (next < tasks.length && !failure) {
      const index = next++;
      try {
        results[index] = await tasks[index]();
      } catch (error) {
        failure = error;
        return;
      }
      onDone(++done);
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, tasks.length) }, worker));
  if (failure) throw failure;
  return results;
}

/**
 * Auto-detect was causing each parallel chunk to independently choose a script.
 * Recognize the first chunk before starting the rest; once it strongly confirms
 * Bengali speech, pass that hint to every following chunk. Explicit user
 * language selections are never overridden.
 */
async function transcribePieces<T>(
  parts: T[],
  s: Settings,
  work: (part: T, chosen: Settings) => Promise<PieceResult>,
  label = "Transcribing…",
): Promise<PieceResults> {
  const total = parts.length;
  const update = (done: number) =>
    setProgress(label, done / Math.max(total, 1), total > 1 ? `${done} of ${total} parts` : "");

  if (s.mode === "shayari") {
    // The pronunciation is shown as soon as it is ready; the Bangla meaning is then
    // translated from that text (a fast, text-only call) and added below it.
    const pron: PieceResults = await runPool(parts.map((part) => () => work(part, { ...s, shayariPart: "pron" })), update);
    const sections = mergeShayari(sortedShayari(pron));
    if (sections.english || sections.bangla) {
      pron.meaning = withTimeout(
        withRetry(() => postJson("/api/ai", { task: "shayari-meaning", english: sections.english, bangla: sections.bangla }), 2),
        MEANING_TIMEOUT_MS,
      ).then((payload: any) => String(payload.text || ""));
      pron.meaning.catch(() => {}); // Handled in addMeaning().
    }
    return pron;
  }

  // Shayari mode ignores the language setting, so there is nothing to lock.
  if (s.language !== "Auto detect / mixed language" || total < 2 || s.mode === "shayari") {
    return runPool(parts.map((part) => () => work(part, s)), update);
  }

  const first = await work(parts[0], s);
  update(1);
  let completed = 1;
  let lockedLanguage = inferBanglaLanguage(first.transcript);

  // If the recording starts with silence, inspect the next spoken piece
  // rather than letting every other piece independently guess its language.
  const initial: PieceResult[] = [first];
  if (!lockedLanguage && !first.transcript.trim() && total > 2) {
    const second = await work(parts[1], s);
    initial.push(second);
    completed = 2;
    update(completed);
    lockedLanguage = inferBanglaLanguage(second.transcript);
  }

  const chosen = lockedLanguage ? { ...s, language: lockedLanguage } : s;
  const remaining = await runPool(
    parts.slice(completed).map((part) => () => work(part, chosen)),
    (done) => update(completed + done),
  );
  return [...initial, ...remaining];
}

function query(s: Settings, duration: number, total: number): string {
  const params = new URLSearchParams({ mode: s.mode, language: s.language, vocab: s.vocab, duration: duration.toFixed(2) });
  if (total) params.set("total", String(Math.round(total)));
  if (s.shayariPart) params.set("shayariPart", s.shayariPart);
  return params.toString();
}

/** total: the length of the whole recording, so the plan is checked against the file and not against one piece. */
async function transcribeWav(piece: Piece, s: Settings, total = 0): Promise<PieceResult> {
  if (!hasSound(piece.samples)) return { offset: piece.offset, duration: piece.duration, transcript: "", segments: [] };
  const payload = await withRetry(async () => {
    const response = await fetch(`/api/transcribe?${query(s, piece.duration, total)}`, {
      method: "POST",
      headers: { "content-type": "audio/wav" },
      body: encodeWav(piece.samples),
    });
    const data = (await response.json().catch(() => ({}))) as any;
    if (response.status === 401) location.href = "/login?next=/";
    if (!response.ok) {
      throw response.status < 500 && response.status !== 429 ? new FatalError(data.error || `Error ${response.status}`) : new Error(data.error || `Error ${response.status}`);
    }
    return data;
  });
  return pieceResult(piece.offset, piece.duration, payload);
}

function pieceResult(offset: number, duration: number, payload: any): PieceResult {
  return { offset, duration, transcript: payload.transcript || "", segments: payload.segments || [], shayari: payload.shayari || undefined };
}

async function finish(
  pieces: PieceResults,
  meta: { title: string; sourceType: string; sourceRef?: string; duration: number | null; mode?: string },
  s: Settings,
): Promise<Result> {
  const mode = meta.mode || s.mode;
  const merged = mergePieces(pieces, mode === "detailed");
  let shayari;
  if (mode === "shayari") {
    // Keep each section (Bangla letters, English letters, meaning) together across pieces.
    shayari = mergeShayari(sortedShayari(pieces));
    merged.transcript = formatShayari(shayari);
    merged.segments = [];
    merged.estimated = false;
  }
  const result: Result = {
    title: meta.title,
    sourceType: meta.sourceType,
    sourceRef: meta.sourceRef,
    mode,
    language: mode === "shayari" ? SHAYARI_LANGUAGE : s.language,
    duration: meta.duration,
    transcript: merged.transcript,
    segments: merged.segments,
    estimatedTimes: merged.estimated,
    extras: {},
    shayari,
    meaningState: pieces.meaning ? "loading" : undefined,
  };
  if (!result.transcript.trim()) {
    result.meaningState = undefined;
    return result;
  }
  await saveResult(result);
  // Started after the save so the meaning can update the saved history entry.
  if (pieces.meaning) void addMeaning(result, pieces.meaning);
  return result;
}

/** Save to History. When it does not work the result says so and offers to try again: nothing is lost silently. */
async function saveResult(result: Result): Promise<void> {
  try {
    const { save: _, saveError: __, ...body } = result;
    result.saveId ||= crypto.randomUUID();
    const saved = await withRetry(async () => {
      // Not postJson: after a sign-out it would leave the page, and the text with it.
      const response = await fetch("/api/history", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, id: result.saveId }) });
      const payload = (await response.json().catch(() => ({}))) as any;
      if (response.status === 401) throw new FatalError("You were signed out. Sign in again in another tab, then come back here.");
      if (!response.ok) throw response.status < 500 && response.status !== 429 ? new FatalError(payload.error || `Error ${response.status}`) : new Error(payload.error || `Error ${response.status}`);
      return payload;
    });
    result.historyId = saved.id;
    result.saveError = undefined;
  } catch (error) {
    console.warn("Could not save to history", error);
    result.saveError = error instanceof Error ? error.message : String(error);
    result.save = () => saveResult(result);
  }
}

function sortedShayari(pieces: PieceResult[]) {
  return [...pieces].sort((a, b) => a.offset - b.offset).map((p) => p.shayari);
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return Promise.race([work, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("Timed out")), ms))]);
}

/** Add the Bangla meaning to a shayari result once its call finishes. */
async function addMeaning(result: Result, meaning: Promise<string>): Promise<void> {
  try {
    const text = await meaning;
    if (!text) throw new Error("Empty meaning");
    result.shayari = { ...(result.shayari || { bangla: "", english: "", meaning: "" }), meaning: text };
    result.transcript = formatShayari(result.shayari);
    result.meaningState = undefined;
    if (result.historyId && text) {
      fetch(`/api/history/${result.historyId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transcript: result.transcript }),
      }).catch(() => {});
    }
  } catch (error) {
    console.warn("Bangla meaning failed", error);
    result.meaningState = "failed";
  }
  refreshResult(result);
}

// ---------- Sources ----------

async function transcribeFile(file: File, s: Settings): Promise<Result> {
  const meta = { title: file.name.replace(/\.[^.]+$/, ""), sourceType: "upload", sourceRef: file.name };
  if (file.size > MAX_FILE_BYTES) throw new FatalError("Files over 2 GB are not supported. Split the recording or upload audio only.");
  let samples: Float32Array | null = null;
  const big = file.size > BROWSER_DECODE_LIMIT;
  setProgress("Reading audio in your browser…", null, `${(file.size / 1048576).toFixed(1)} MB`);
  try {
    // Large MP4/MOV files are read as a stream, so the whole video never sits in memory.
    if (await isMp4(file)) samples = await decodeMp4ToMono(file);
    else if (!big) samples = await decodeToMono(file);
  } catch (error) {
    console.info("Browser could not decode this file.", error);
  }
  if (!samples) {
    throw new FatalError(big ?
      "This large file could not be read in your browser. Use an MP4 or MOV, or upload an MP3 or WAV audio file." :
      "Could not read audio from this file. Try an MP3, WAV or MP4 file.");
  }
  return transcribeSamples(samples, meta, s);
}

async function transcribeSamples(samples: Float32Array, meta: { title: string; sourceType: string; sourceRef: string }, s: Settings): Promise<Result> {
  const duration = samples.length / 16000;
  const pieces = splitIntoPieces(samples, PIECE_SECONDS);
  setProgress("Transcribing…", 0, `0 of ${pieces.length} parts`);
  const results = await transcribePieces(pieces, s, (piece, chosen) => transcribeWav(piece, chosen, duration));
  return finish(results, { ...meta, duration }, s);
}

async function transcribePublicLink(raw: string, s: Settings): Promise<Result> {
  const url = new URL(raw);
  if (url.username || url.password) throw new FatalError("Paste a public link without credentials.");
  const source = linkSource(url);
  setProgress("Downloading linked media…", null);
  const signal = AbortSignal.timeout(180_000);
  const response = await (source === "direct" ?
    fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal }) :
    fetch("/api/media/public", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: raw }), signal,
    })).catch(() => {
      throw new FatalError("Could not download this media. Use a public video link or upload the file instead.");
    });
  if (!response.ok) {
    if (source !== "direct") {
      if (response.status === 401) location.href = "/login?next=/";
      const payload = await response.json().catch(() => null) as { error?: unknown } | null;
      if (typeof payload?.error === "string") throw new FatalError(payload.error);
    }
    throw new FatalError("The linked file could not be downloaded. Check that it is public or upload it instead.");
  }
  const type = response.headers.get("content-type")?.split(";", 1)[0].toLowerCase() || "";
  if (!response.body || (!/^(audio|video)\//.test(type) && type !== "application/octet-stream")) {
    await response.body?.cancel();
    throw new FatalError("This link does not point to a supported audio or video file. Upload the file instead.");
  }
  const total = Number(response.headers.get("content-length"));
  const tooLarge = () => new FatalError("Linked media exceeds 2 GB. Download it and upload an audio-only file instead.");
  if (total > MAX_LINK_BYTES) {
    await response.body.cancel();
    throw tooLarge();
  }
  if (total > BUFFER_LINK_BYTES) {
    // Decode while downloading so a large video is never held in memory.
    setProgress("Extracting audio from the linked video…", null);
    const samples = await decodeMp4ToMono(response.body).catch((error) => {
      throw new FatalError(error instanceof Error && /4 hours/.test(error.message) ? error.message :
        "Large linked media must be an MP4 or MOV video. Download it and upload the file instead.");
    });
    const filename = url.pathname.split("/").pop()?.replace(/\.[a-z0-9]{2,5}$/i, "");
    const title = source === "direct" ? null : response.headers.get("x-media-title");
    return transcribeSamples(samples, { title: title ? decodeURIComponent(title) : filename || url.hostname, sourceType: "link", sourceRef: raw }, s);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  let nextUpdate = 1024 * 1024;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > BUFFER_LINK_BYTES) throw new FatalError("This link does not report its size, so it is limited to 100 MB. Download the file and upload it instead.");
      chunks.push(value);
      if (size >= nextUpdate) {
        setProgress("Downloading linked media…", total ? Math.min(1, size / total) : null, `${(size / 1048576).toFixed(1)} MB`);
        nextUpdate = size + 1024 * 1024;
      }
    }
  } catch (error) {
    if (error instanceof FatalError) throw error;
    throw new FatalError("The media download was interrupted. Retry the link or upload the file instead.");
  } finally {
    await reader.cancel().catch(() => {});
  }
  setProgress("Extracting audio in your browser…", null);
  const samples = await decodeToMono(new Blob(chunks, { type })).catch(() => {
    throw new FatalError("Could not read an audio track from this video in your browser. Upload an MP3, WAV, or MP4 file instead.");
  });
  const title = source === "direct" ? null : response.headers.get("x-media-title");
  const filename = url.pathname.split("/").pop()?.replace(/\.[a-z0-9]{2,5}$/i, "");
  return transcribeSamples(samples, { title: title ? decodeURIComponent(title) : filename || url.hostname, sourceType: "link", sourceRef: raw }, s);
}

// ---------- YouTube jobs (run on the server, so the page can be left) ----------

const JOBS_KEY = "tf:linkjobs";

interface SavedJob {
  jobId: string;
  name: string;
  url: string;
  settings: Settings;
}

function savedJobs(): SavedJob[] {
  try {
    const list = JSON.parse(localStorage.getItem(JOBS_KEY) || "[]");
    return Array.isArray(list) ? list.filter((j) => j && typeof j.jobId === "string") : [];
  } catch {
    return [];
  }
}

function rememberJob(job: SavedJob | null, forget?: string): void {
  try {
    const list = savedJobs().filter((j) => j.jobId !== forget && j.jobId !== job?.jobId);
    if (job) list.push(job);
    localStorage.setItem(JOBS_KEY, JSON.stringify(list.slice(-30)));
  } catch {}
}

/** Turn a saved History row into a result for the viewer. */
function resultFromHistory(row: any): Result {
  return {
    title: row.title,
    sourceType: row.source_type,
    sourceRef: row.source_ref || undefined,
    mode: row.mode,
    language: row.language,
    duration: row.duration,
    transcript: row.transcript,
    segments: JSON.parse(row.segments_json || "[]"),
    estimatedTimes: row.mode !== "detailed",
    historyId: row.id,
    extras: JSON.parse(row.extras_json || "{}"),
  };
}

function youtubeVideoId(raw: string): string | null {
  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/^www\.|^m\.|^music\./, "");
    if (host === "youtu.be") return url.pathname.slice(1).split("/")[0] || null;
    if (host === "youtube.com" || host === "youtube-nocookie.com") {
      if (url.searchParams.get("v")) return url.searchParams.get("v");
      return url.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{6,})/)?.[1] || null;
    }
  } catch {}
  return null;
}

let youtubeApi: Promise<any> | null = null;

function loadYoutubeApi(): Promise<any> {
  const w = window as any;
  if (w.YT?.Player) return Promise.resolve(w.YT);
  youtubeApi ||= new Promise((resolve, reject) => {
    const previous = w.onYouTubeIframeAPIReady;
    w.onYouTubeIframeAPIReady = () => {
      previous?.();
      resolve(w.YT);
    };
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.onerror = () => {
      youtubeApi = null;
      reject(new Error("YouTube player did not load"));
    };
    document.head.appendChild(script);
  });
  return youtubeApi;
}

/**
 * Length of a YouTube video in seconds, read with YouTube's own embed player in this browser.
 * The server often cannot read it (YouTube shows its bot check to servers), and the length
 * is what lets the server split a long video into parts that Gemini reads side by side.
 */
async function youtubeDuration(url: string): Promise<number | null> {
  const id = youtubeVideoId(url);
  if (!id) return null;
  let host: HTMLDivElement | null = null;
  let player: any = null;
  let finished = false;
  const attempt = (async () => {
    const YT = await loadYoutubeApi();
    if (finished) return null;
    host = document.createElement("div");
    host.style.cssText = "position:fixed;left:-9999px;top:0;width:200px;height:120px;opacity:0;pointer-events:none";
    const target = document.createElement("div");
    host.appendChild(target);
    document.body.appendChild(host);
    await new Promise<void>((resolve, reject) => {
      player = new YT.Player(target, {
        videoId: id,
        playerVars: { autoplay: 0, controls: 0 },
        events: { onReady: () => resolve(), onError: () => reject(new Error("not embeddable")) },
      });
    });
    for (let i = 0; i < 20; i++) {
      const seconds = Number(player.getDuration?.());
      if (seconds > 0) return seconds;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return null;
  })();
  try {
    return await Promise.race([attempt, new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000))]);
  } catch {
    return null;
  } finally {
    finished = true;
    try {
      player?.destroy?.();
    } catch {}
    (host as HTMLDivElement | null)?.remove();
  }
}

/** Poll a server job until it is finished; the job itself does not depend on this page. */
async function waitForLinkJob(item: QueueItem): Promise<Result> {
  let misses = 0;
  while (true) {
    const response = await fetch(`/api/jobs/${item.jobId}`).catch(() => null);
    if (response?.status === 401) location.href = "/login?next=/";
    if (response?.status === 404) throw new FatalError("This job was not found. Please paste the link again.");
    const state = response?.ok ? ((await response.json().catch(() => null)) as any) : null;
    if (!state) {
      if (++misses > 40) throw new Error("Lost contact with the server. Your transcript will still appear in History when it is ready.");
    } else {
      misses = 0;
      if (state.title && item.name === item.url) item.name = state.title;
      if (state.status === "failed") throw new FatalError(state.error || "This link could not be transcribed.");
      if (state.status === "done") {
        const row = await fetch(`/api/history/${state.historyId}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (!row) throw new Error("The transcript is ready in History.");
        return resultFromHistory(row);
      }
      item.label = state.waiting ? "Waiting for Gemini (busy), will continue…" : "Transcribing on the server…";
      item.fraction = state.total ? state.done / state.total : null;
      item.detail = state.total > 1 ? `${state.done} of ${state.total} parts · you can leave this page` : "you can leave this page";
      renderQueue();
    }
    await new Promise((resolve) => setTimeout(resolve, document.hidden ? 10_000 : 3000));
  }
}

/** YouTube jobs run side by side on the server. */
async function runLinkItem(item: QueueItem): Promise<void> {
  item.state = "running";
  item.error = undefined;
  item.label = "Checking link…";
  item.fraction = null;
  item.detail = "";
  renderQueue();
  try {
    if (!item.jobId) {
      const duration = await youtubeDuration(item.url!);
      const job = await postJson("/api/jobs", { url: item.url, duration, ...item.settings });
      item.jobId = job.id;
      if (job.title) item.name = job.title;
      rememberJob({ jobId: job.id, name: item.name, url: item.url!, settings: item.settings });
    }
    const result = await waitForLinkJob(item);
    item.state = "done";
    item.result = result;
    if (queue.length === 1) viewResult(result);
    rememberJob(null, item.jobId);
  } catch (error) {
    item.state = "failed";
    item.error = error instanceof Error ? error.message : String(error);
    if (error instanceof FatalError) {
      rememberJob(null, item.jobId);
      item.jobId = undefined; // A retry starts a new job.
    }
  }
  renderQueue();
}

// ---------- Google Drive folder (runs on the server) ----------

async function startFolder(): Promise<void> {
  clearError();
  const input = $("folder-link") as HTMLInputElement;
  const url = input.value.trim();
  // The server reads the folder id from the link (also from a link inside other text, or one without https://).
  if (!url) {
    input.focus();
    return showError("Paste the Google Drive folder link first (drive.google.com/drive/folders/...).");
  }
  const mode = (document.querySelector<HTMLInputElement>('input[name="folder-mode"]:checked')?.value) || "smart";
  const button = $("folder-go") as HTMLButtonElement;
  const label = button.innerHTML;
  button.disabled = true;
  button.textContent = "Reading the folder…";
  try {
    const s = settings();
    const batch = await postJson("/api/batches", { url, mode, language: s.language, vocab: s.vocab });
    location.href = `/batches/${batch.id}`;
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
    button.disabled = false;
    button.innerHTML = label;
  }
}

// ---------- Live voice ----------

/** One live recording. The text is streamed while the person speaks; pieces are the way out when that is not possible. */
interface LiveRecording {
  /** The settings when recording started: changing the page's settings later does not change this recording. */
  settings: Settings;
  mic?: { stop(): Promise<void> };
  stream: LiveTranscriber | null;
  cutter: PieceCutter | null;
  pieces: PieceResult[];
  pending: Promise<void>[];
  missed: number;
  detected: string | null;
  samples: number;
  level: number;
}

let recorder: LiveRecording | null = null;
let liveTimer = 0;
/** The start label with its icon, to put back after recording. */
let liveLabel = "";

/** Place a .live progress bar at a fraction (0 to 1). */
const slide = (fraction: number) => `translateX(${Math.round(Math.min(1, Math.max(0, fraction)) * 100) - 100}%)`;

/** A live connection prepared before it is needed, so the first words appear sooner. Good for one recording. */
let prepared: { key: string; session: Promise<LiveSession & { openBefore: number }> } | null = null;

const liveMode = (s: Settings): Settings => ({ ...s, mode: s.mode === "detailed" ? "verbatim" : s.mode });
const liveKey = (s: Settings) => JSON.stringify([s.mode, s.language, s.vocab]);

async function askLiveSession(s: Settings, attempt: number): Promise<LiveSession & { openBefore: number }> {
  const response = await fetch("/api/live", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: s.mode, language: s.language, vocab: s.vocab, attempt }),
    signal: AbortSignal.timeout(12_000),
  });
  const data = (await response.json().catch(() => ({}))) as any;
  if (response.ok) return data;
  // Out of minutes or signed out: trying again cannot help.
  throw Object.assign(new Error(data.error || `Error ${response.status}`), { fatal: response.status < 500 && ![408, 429].includes(response.status) });
}

/** Called when the Live voice tab is open: gets the connection ready before the button is pressed. */
function prepareLive(): void {
  if (recorder || document.querySelector('[data-source="live"]')?.getAttribute("aria-selected") !== "true") return;
  const s = liveMode(settings());
  if (s.mode === "shayari" || prepared?.key === liveKey(s)) return;
  const session = askLiveSession(s, 0);
  prepared = { key: liveKey(s), session };
  // A problem is shown when recording starts, not while the person only looks at the page.
  session.catch(() => {
    if (prepared?.session === session) prepared = null;
  });
}

async function liveSession(s: Settings, attempt: number): Promise<LiveSession> {
  const ready = prepared;
  prepared = null;
  if (ready && attempt === 0 && ready.key === liveKey(s)) {
    const session = await ready.session.catch(() => null);
    if (session && session.openBefore > Date.now() + 15_000) return session;
  }
  return askLiveSession(s, attempt);
}

/** Shows the text. The words still being spoken are lighter, because they may change. */
function renderLive(live: LiveRecording): void {
  const box = $("live-text") as HTMLElement;
  box.classList.remove("hidden");
  // Follow the text, unless the person scrolled up to read.
  const follow = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const ordered = [...live.pieces].sort((a, b) => a.offset - b.offset);
  const pieces = ordered.some((r) => r.shayari)
    ? formatShayari(mergeShayari(ordered.map((r) => r.shayari)))
    : ordered.map((r) => r.transcript).filter(Boolean).join(" ");
  const final = [live.stream?.final, pieces].filter(Boolean).join("\n\n");
  const interim = live.stream?.interim || "";
  const [finalNode, interimNode] = box.children as unknown as HTMLElement[];
  const shown = final || interim ? final : "Listening…";
  if (finalNode.textContent !== shown) finalNode.textContent = shown;
  interimNode.textContent = interim && final ? ` ${interim}` : interim;
  if (follow) box.scrollTop = box.scrollHeight;
}

function transcribeLivePiece(live: LiveRecording, piece: Piece): void {
  const s = live.settings;
  const chosen = live.detected ? { ...s, language: live.detected } : s;
  const task = withRetry(() => transcribeWav(piece, chosen))
    .then((result) => {
      if (s.language === "Auto detect / mixed language" && s.mode !== "shayari" && !live.detected) live.detected = inferBanglaLanguage(result.transcript);
      live.pieces.push(result);
      renderLive(live);
    })
    .catch((error) => {
      // Mark the gap, so a missing sentence is never mistaken for silence.
      live.missed++;
      live.pieces.push({ offset: piece.offset, duration: piece.duration, transcript: s.mode === "shayari" ? "" : "[missing part]", segments: [] });
      renderLive(live);
      showError(error instanceof Error ? error.message : String(error));
    });
  live.pending.push(task);
}

async function startLive(button: HTMLButtonElement): Promise<void> {
  clearError();
  const live: LiveRecording = {
    settings: liveMode(settings()), stream: null, cutter: null, pieces: [], pending: [], missed: 0, detected: null, samples: 0, level: 0,
  };
  recorder = live;
  renderLive(live);
  const shayari = live.settings.mode === "shayari";
  const useCutter = (startSeconds: number) => (live.cutter = new PieceCutter((piece) => transcribeLivePiece(live, piece), startSeconds));
  button.disabled = true;
  if (shayari) {
    useCutter(0);
    // Ask first: nobody should speak for ten minutes and then hear that the month's minutes are used up.
    const account: any = await fetch("/api/account").then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (account?.problem) {
      recorder = null;
      button.disabled = false;
      return showError(account.problem);
    }
  }
  if (!shayari) {
    // The connection opens together with the microphone. What is said before it is ready is kept and sent right after.
    live.stream = new LiveTranscriber({
      getSession: (attempt) => liveSession(live.settings, attempt),
      listen: async ({ samples, draft }) => (await postJson("/api/live-listen", { audio: toBase64(samples), draft, ...live.settings })).text,
      onText: () => renderLive(live),
      // Streaming does not work here (a blocked connection, for example): send short pieces instead.
      onFallback: (samples, reason) => {
        console.warn("Live streaming is not available, sending short pieces instead:", reason.message);
        useCutter((live.samples - samples.length) / RATE).pushRecorded(samples);
      },
      onProblem: (error) => {
        showError(error.message);
        if (recorder === live && live.mic) void toggleLive();
      },
    });
  }
  try {
    live.mic = await openMic((samples, peak) => {
      live.samples += samples.length;
      live.level = peak;
      if (live.cutter) live.cutter.push(samples, peak);
      else live.stream?.push(samples);
    });
  } catch {
    live.stream?.abort();
    recorder = null;
    button.disabled = false;
    return showError("Microphone access was blocked. Allow the microphone in your browser and try again.");
  }
  if (live.stream?.failed) {
    // Out of minutes, for example: the message is already shown.
    recorder = null;
    button.disabled = false;
    return live.mic.stop();
  }
  button.disabled = false;
  refreshButtons();
  liveLabel = button.innerHTML;
  button.textContent = "Stop recording";
  liveTimer = window.setInterval(() => {
    const seconds = Math.floor(live.samples / RATE);
    $("live-state").innerHTML = `<span class="live-dot"></span> Recording ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    $("live-level").style.transform = slide(live.level * 1.4);
  }, 150);
}

async function toggleLive(): Promise<void> {
  const button = $("live-go") as HTMLButtonElement;
  if (!recorder) return startLive(button);
  const live = recorder;
  if (!live.mic) return;
  recorder = null;
  clearInterval(liveTimer);
  button.disabled = true;
  $("live-state").textContent = "Checking the text…";
  $("live-level").style.transform = slide(0);
  await live.mic.stop();
  const text = live.stream ? await live.stream.finish() : "";
  live.cutter?.flush();
  await Promise.allSettled(live.pending);
  button.disabled = false;
  button.innerHTML = liveLabel;
  $("live-state").textContent = "";
  refreshButtons();
  const s = live.settings;
  const duration = live.samples / RATE;
  const pieces = live.missed && live.missed === live.pieces.length ? [] : live.pieces;
  const streamed: PieceResult[] = text ? [{ offset: 0, duration: pieces.length ? Math.min(...pieces.map((p) => p.offset)) : duration, transcript: text, segments: [] }] : [];
  const stamp = new Date().toLocaleString();
  const result = await finish([...streamed, ...pieces], { title: `Live voice ${stamp}`, sourceType: "live", duration, mode: s.mode }, s);
  prepareLive();
  if (result.transcript.trim()) {
    viewResult(result);
    if (live.missed) showError(`${live.missed === 1 ? "One part" : `${live.missed} parts`} of this recording could not be transcribed. The text shows [missing part] there.`);
  } else if (live.missed) showError("This recording could not be transcribed. Check your internet connection and try again.");
  else if (!live.stream?.failed) showError("No speech was found in this recording.");
}

// ---------- Batch queue ----------

interface QueueItem {
  id: number;
  kind: "file" | "link" | "youtube";
  name: string;
  file?: File;
  url?: string;
  /** YouTube links: the server job doing the work. */
  jobId?: string;
  settings: Settings;
  state: "queued" | "running" | "done" | "failed";
  label: string;
  fraction: number | null;
  detail: string;
  error?: string;
  result?: Result;
}

const queue: QueueItem[] = [];
let queueRunning = false;
let nextId = 1;
let pendingFiles: File[] = [];

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function viewResult(result: Result): void {
  showResult(result);
  document.getElementById("results")?.scrollIntoView({ behavior: scrollMode(), block: "start" });
}

function refreshButtons(): void {
  ($("upload-go") as HTMLButtonElement).disabled = pendingFiles.length === 0 || !!recorder;
  ($("link-go") as HTMLButtonElement).disabled = !!recorder;
  ($("live-go") as HTMLButtonElement).disabled = queueRunning && !recorder;
}

const runningAt = (item: QueueItem) => slide(Math.max(0.03, item.fraction ?? 0.05));
const stateOf = (item: QueueItem) =>
  item.state === "queued" ? "Waiting" : item.state === "running" ? `${item.label}${item.detail ? ` · ${item.detail}` : ""}` : item.state === "done" ? "Done" : item.error || "Failed";

function itemHtml(item: QueueItem): string {
  const stateText = stateOf(item);
  const actions: string[] = [];
  if (item.state === "done") actions.push(`<button class="btn small" data-act="view" data-id="${item.id}" type="button">View</button>`);
  if (item.state === "failed") actions.push(`<button class="btn ghost small" data-act="retry" data-id="${item.id}" type="button">Retry</button>`);
  if (item.state !== "running") actions.push(`<button class="btn ghost small" data-act="remove" data-id="${item.id}" type="button">Remove</button>`);
  const bar = item.state === "running" ? `<div class="progress"><div class="live" style="transform:${runningAt(item)}"></div></div>` : "";
  return `<div class="q-head"><span class="q-name">${escapeHtml(item.name)}</span><div class="q-actions">${actions.join("")}</div></div>
    <div class="q-state ${item.state === "done" ? "done" : item.state === "failed" ? "failed" : ""}">${escapeHtml(stateText)}</div>${bar}`;
}

const drawn = new WeakMap<HTMLElement, string>();
function renderQueue(): void {
  const list = $("queue-list") as HTMLElement;
  $("queue-card").classList.toggle("hidden", queue.length === 0);
  const present = new Set<string>();
  for (const item of queue) {
    const key = `q-${item.id}`;
    present.add(key);
    let node = document.getElementById(key);
    if (!node) {
      node = document.createElement("div");
      node.id = key;
      list.appendChild(node);
    }
    node.className = `q-item${item.state === "running" ? " active" : ""}`;
    const bar = item.state === "running" ? node.querySelector<HTMLElement>(".live") : null;
    if (bar) {
      // Still running: move the bar that is there, so it slides instead of jumping.
      node.querySelector(".q-name")!.textContent = item.name;
      node.querySelector(".q-state")!.textContent = stateOf(item);
      bar.style.transform = runningAt(item);
      continue;
    }
    // Rows that did not change keep their buttons, so a press in progress is not lost.
    const html = itemHtml(item);
    if (drawn.get(node) === html) continue;
    drawn.set(node, html);
    node.innerHTML = html;
  }
  Array.from(list.children).forEach((child) => {
    if (!present.has(child.id)) child.remove();
  });
  const done = queue.filter((i) => i.state === "done").length;
  const failed = queue.filter((i) => i.state === "failed").length;
  $("queue-summary").textContent = `${done} of ${queue.length} done${failed ? `, ${failed} failed` : ""}${queueRunning ? ", working…" : ""}`;
  $("queue-zip").classList.toggle("hidden", done < 2);
  $("queue-clear").classList.toggle("hidden", !queue.some((i) => i.state === "done" || i.state === "failed"));
  refreshButtons();
}

async function runQueue(): Promise<void> {
  if (queueRunning) return;
  queueRunning = true;
  renderQueue();
  try {
    let item: QueueItem | undefined;
    while ((item = queue.find((i) => i.kind !== "youtube" && i.state === "queued"))) {
      const current = item;
      current.state = "running";
      current.label = "Starting…";
      current.fraction = null;
      current.detail = "";
      progressSink = (label, fraction, detail) => {
        current.label = label;
        current.fraction = fraction;
        current.detail = detail;
        renderQueue();
      };
      renderQueue();
      try {
        const result = await (current.kind === "file" ?
          transcribeFile(current.file!, current.settings) : transcribePublicLink(current.url!, current.settings));
        if (!result.transcript.trim()) {
          current.state = "failed";
          current.error = "No speech was found in this media.";
        } else {
          current.state = "done";
          current.result = result;
          if (result.saveError) showNotice(`"${result.title}" is not saved in History yet. Open it and press "Save again".`);
          if (current.kind === "link") current.name = result.title;
          if (queue.length === 1) viewResult(result);
        }
      } catch (error) {
        current.state = "failed";
        current.error = error instanceof Error ? error.message : String(error);
      }
      current.file = current.state === "done" ? undefined : current.file;
      renderQueue();
    }
  } finally {
    queueRunning = false;
    progressSink = () => {};
    renderQueue();
  }
}

function enqueue(entries: { kind: QueueItem["kind"]; name: string; file?: File; url?: string }[]): void {
  clearError();
  const s = settings();
  for (const entry of entries) {
    const item: QueueItem = { id: nextId++, ...entry, settings: s, state: "queued", label: "", fraction: null, detail: "" };
    queue.push(item);
    if (item.kind === "youtube") void runLinkItem(item);
  }
  renderQueue();
  void runQueue();
}

function downloadAll(): void {
  const files: Record<string, string | Uint8Array> = {};
  const used = new Set<string>();
  for (const item of queue) {
    const result = item.result;
    if (item.state !== "done" || !result) continue;
    let base = safeName(result.title);
    for (let n = 2; used.has(base); n++) base = `${safeName(result.title)}_${n}`;
    used.add(base);
    const timed = speakerTranscript(result.segments);
    const extras: [string, string][] = Object.entries(result.extras).map(([k, v]) => [k.startsWith("translate:") ? `Translation (${k.split(":")[1]})` : k, v]);
    files[`${base}/${base}.txt`] = result.transcript;
    files[`${base}/${base}.srt`] = toSrt(result.segments);
    files[`${base}/${base}.vtt`] = toVtt(result.segments);
    files[`${base}/${base}_timestamped.txt`] = timed;
    files[`${base}/${base}.docx`] = makeDocx(result.title, [["Transcript", result.transcript], ["Timestamped transcript", result.mode === "detailed" ? timed : ""], ...extras]);
  }
  if (Object.keys(files).length) download("transcripts.zip", makeZip(files), "application/zip");
}

function chooseFiles(list: FileList | File[] | undefined | null): void {
  const files = Array.from(list || []);
  if (!files.length) return;
  pendingFiles = files;
  const total = files.reduce((sum, f) => sum + f.size, 0) / 1048576;
  $("file-label").textContent = files.length === 1 ? `${files[0].name} (${total.toFixed(1)} MB)` : `${files.length} files selected (${total.toFixed(1)} MB)`;
  refreshButtons();
}

export function initTranscriber(): void {
  initResults();
  for (const id of ["mode", "language", "vocab"]) {
    const element = $(id) as HTMLInputElement;
    try {
      const saved = localStorage.getItem(`tf:${id}`);
      if (saved !== null) element.value = saved;
    } catch {}
    element.addEventListener("change", () => {
      try {
        localStorage.setItem(`tf:${id}`, element.value);
      } catch {}
    });
  }
  const modeSelect = $("mode") as HTMLSelectElement;
  const syncShayariHint = () => $("shayari-hint").classList.toggle("hidden", modeSelect.value !== "shayari");
  modeSelect.addEventListener("change", syncShayariHint);
  syncShayariHint();
  document.querySelectorAll<HTMLButtonElement>("[data-source]").forEach((button) =>
    button.addEventListener("click", () => {
      document.querySelectorAll<HTMLButtonElement>("[data-source]").forEach((b) => b.setAttribute("aria-selected", String(b === button)));
      document.querySelectorAll<HTMLElement>("[data-source-panel]").forEach((p) => p.classList.toggle("hidden", p.dataset.sourcePanel !== button.dataset.source));
      prepareLive();
      // Folders have their own style choice (Smart clean or timed subtitles).
      ($("mode") as HTMLElement).closest("label")?.classList.toggle("hidden", button.dataset.source === "folder");
    }),
  );
  if (location.hash === "#folder") document.querySelector<HTMLButtonElement>('[data-source="folder"]')?.click();
  const input = $("file") as HTMLInputElement;
  input.addEventListener("change", () => chooseFiles(input.files));
  const zone = $("dropzone");
  zone.addEventListener("dragover", (e: DragEvent) => {
    e.preventDefault();
    zone.classList.add("drag");
  });
  zone.addEventListener("dragleave", (e: DragEvent) => {
    // Passing over the icon or text inside is not leaving.
    if (!zone.contains(e.relatedTarget as Node | null)) zone.classList.remove("drag");
  });
  zone.addEventListener("drop", (e: DragEvent) => {
    e.preventDefault();
    zone.classList.remove("drag");
    chooseFiles(e.dataTransfer?.files);
  });
  $("upload-go").addEventListener("click", () => {
    if (!pendingFiles.length) return;
    const files = pendingFiles;
    pendingFiles = [];
    input.value = "";
    $("file-label").textContent = "Drop audio or video files here, or click to choose";
    enqueue(files.map((file) => ({ kind: "file" as const, name: file.name, file })));
  });
  $("link-go").addEventListener("click", () => {
    const box = $("link") as HTMLTextAreaElement;
    const urls = Array.from(new Set(box.value.split(/\s+/).map((u) => u.trim()).filter(Boolean)));
    if (!urls.length) return showError("Please paste at least one link first.");
    const bad = urls.filter((u) => !/^https?:\/\//i.test(u) || !URL.canParse(u));
    if (bad.length) return showError(`These do not look like links (they must start with http:// or https://): ${bad.slice(0, 3).join(", ")}`);
    box.value = "";
    enqueue(urls.map((url) => ({
      kind: linkSource(new URL(url)) === "youtube" ? "youtube" : "link", name: url, url,
    })));
  });
  $("queue-list").addEventListener("click", (e: Event) => {
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-act]");
    if (!button) return;
    const item = queue.find((i) => i.id === Number(button.dataset.id));
    if (!item) return;
    if (button.dataset.act === "view" && item.result) viewResult(item.result);
    if (button.dataset.act === "remove" && item.state !== "running") {
      queue.splice(queue.indexOf(item), 1);
      if (item.jobId) rememberJob(null, item.jobId);
    }
    if (button.dataset.act === "retry" && item.state === "failed" && (item.file || item.url)) {
      item.error = undefined;
      if (item.kind === "youtube") void runLinkItem(item);
      else {
        item.state = "queued";
        void runQueue();
      }
    }
    renderQueue();
  });
  $("queue-zip").addEventListener("click", downloadAll);
  $("queue-clear").addEventListener("click", () => {
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].state === "done" || queue[i].state === "failed") queue.splice(i, 1);
    renderQueue();
  });
  $("live-go").addEventListener("click", () => toggleLive());
  for (const id of ["mode", "language", "vocab"]) $(id).addEventListener("change", prepareLive);
  $("folder-go").addEventListener("click", () => startFolder());
  $("folder-link").addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void startFolder();
    }
  });
  window.addEventListener("beforeunload", (event) => {
    if (queueRunning || recorder || queue.some((i) => i.result?.saveError)) event.preventDefault();
  });
  keepWorkWhileBrowsing();
  // Links started earlier keep running on the server: pick them up again.
  const saved = savedJobs();
  if (saved.length) {
    for (const job of saved) {
      const item: QueueItem = { id: nextId++, kind: "youtube", name: job.name, url: job.url || job.name, jobId: job.jobId, settings: job.settings, state: "queued", label: "", fraction: null, detail: "" };
      queue.push(item);
      void runLinkItem(item);
    }
  }
  refreshButtons();
}

/**
 * Uploaded files, other media links and live voice are processed in this browser tab, so leaving the page
 * would stop them. While they run, links to other pages of the site open in a new tab instead.
 */
function keepWorkWhileBrowsing(): void {
  document.addEventListener("click", (event) => {
    if (!queueRunning && !recorder) return;
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
    if (!link || link.target === "_blank" || link.hasAttribute("download")) return;
    const target = new URL(link.href, location.href);
    if (target.origin !== location.origin || (target.pathname === location.pathname && target.hash)) return;
    if (target.pathname.startsWith("/auth/logout")) return;
    event.preventDefault();
    window.open(target.href, "_blank");
    showNotice("Opened in a new tab, so your transcription keeps running here.");
  });
}

function showNotice(text: string): void {
  (window as any).toast?.(text);
}

export type { Segment };
