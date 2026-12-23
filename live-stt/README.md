# Live speech-to-text server (Python)

Streams the microphone from the **Live voice** tab to this server and shows text while the person
is still speaking. It uses [faster-whisper](https://github.com/SYSTRAN/faster-whisper), is free, and
detects Bangla and English automatically.

If this server is not set up, the Live voice tab keeps working as before (Gemini, text after each pause).

## 1. Run the server

Needs Python 3.10+. The defaults are for a computer **without a GPU** (model `small`, int8). Use a
machine with at least 4 CPU cores. Bangla is a little less accurate with `small`; try
`WHISPER_MODEL=medium` only if the text keeps up with speech on your machine.

```bash
cd live-stt
pip install -r requirements.txt
export LIVE_STT_SECRET="$(openssl rand -hex 32)"   # keep this value, the website needs it too
export ALLOWED_ORIGINS="https://transcribe.abdullahfahad.com"
uvicorn server:app --host 0.0.0.0 --port 8765
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `LIVE_STT_SECRET` | none (required) | Shared secret used to check the website's short-lived tokens |
| `ALLOWED_ORIGINS` | any | Comma separated website origins that may connect |
| `WHISPER_MODEL` | `small` | `medium` for better Bangla if the CPU keeps up, `large-v3` only with a GPU |
| `WHISPER_DEVICE` | `cpu` | `cuda` if a GPU is added later |
| `WHISPER_COMPUTE` | `int8` | `float16` on GPU |
| `WHISPER_LANGUAGE` | auto | Force `bn` or `en` if you do not need mixed speech |

The browser needs a secure connection, so put the server behind HTTPS (Caddy, nginx or a Cloudflare
Tunnel) and use its `wss://` address below.

### Zero extra cost setup

Nothing here uses Cloudflare Containers, Workers AI or any other metered product. The website only
adds one tiny Worker route (`/api/live/token`), which fits inside the normal $5 Workers plan.
The Python server must run on a computer you already own (an office PC, a spare laptop or a server
you already pay for). Whisper cannot run inside a Cloudflare Worker, so this is the only part that
needs a machine. Give it an HTTPS address for free with a Cloudflare Tunnel:

```bash
cloudflared tunnel --url http://localhost:8765     # quick test, prints an https address
# use that address with wss:// and /ws at the end, for example wss://random-words.trycloudflare.com/ws
```

For a permanent address, create a named tunnel in the Cloudflare dashboard (Zero Trust, Networks,
Tunnels). Tunnels are free. If the machine is off, the Live voice tab falls back to Gemini.

## 2. Connect the website

Set two values in Cloudflare (Workers, Settings, Variables and Secrets), then redeploy:

```bash
cd web
npx wrangler secret put LIVE_STT_SECRET     # same value as above
npx wrangler secret put LIVE_STT_URL        # for example wss://live.example.com/ws
```

The website gives each signed-in person a token that expires after 10 minutes, so the server cannot
be used by anyone who is not signed in.

## Protocol

Browser to server: binary frames of 16 kHz mono signed 16-bit little-endian PCM, then the text `stop`.
Server to browser: `ready`, `partial` (`text`), `final` (`text`, `start`, `end`), `done`.
