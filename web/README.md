# Team Fahad Transcriber on Cloudflare

Live at **https://transcribe.abdullahfahad.com**

Everything runs on Cloudflare:

| Part | Where | What it does |
| --- | --- | --- |
| `web/` | Worker `team-fahad-transcriber` (Astro) | Pages, Google sign-in, Gemini calls, history API |
| `/mcp` | inside the web Worker | The connector for Claude, ChatGPT and other AI assistants |
| D1 `team-fahad-transcriber` | Cloudflare D1 | Users, login sessions, transcription history, one summary row per Drive folder |
| Durable Object `BatchRunner` | inside the web Worker | Runs Google Drive folder batches in the background and keeps their live progress |

## How transcription works

- **Batch:** pick or drop many files and paste many links (one per line). Each has progress, retry and remove buttons. Finished items can be opened one by one or downloaded together as one ZIP.
- **Files:** the browser decodes the audio, splits it into ~5 minute parts at
  quiet points, and sends up to 6 parts to Gemini at the same time. Only small
  16 kHz audio is uploaded, not the whole file.
- **YouTube:** runs on the server in a `LinkJob` Durable Object (`src/batch/linkjob.ts`), one per link.
  Gemini reads the public video directly in 5 minute clips, 6 at a time. The browser only polls
  `/api/jobs/:id`, so the customer can open other pages or close the tab; the transcript is saved
  to History, and the home page picks running links up again when it is reopened.
- **Other media links:** public Facebook videos and Reels, Instagram video posts and Reels, and single Google Drive files are fetched through the Worker without a media container. Direct audio or video files must allow cross-origin downloads in the browser. The tab processes one media file at a time using the browser's audio decoder, up to 100 MB per linked file.
- While browser transcription is processing links, files or live voice, navigation opens in a new tab so the work can finish.
- **Google Drive folder:** paste a public folder link and pick Smart clean or
  Subtitles (timed). The server lists every **MP3, WAV, FLAC, M4A, MP4 and MOV** file (subfolders
  too, sorted by name so "2" comes before "10") and works through them one by
  one in a `BatchRunner` Durable Object, so the browser can be closed. Each file
  is cut into pieces of about 5 minutes (or at most 10 MB) by reading byte ranges
  straight from Drive (`src/lib/drivefetch.ts`, `src/lib/audiosplit.ts`), with no
  FFmpeg and no container, and every piece is sent to Gemini. Of MP4, M4A and MOV files only the
  sound is read. Each finished file is saved to History. For admins and members of the original
  team it also gets a row in the folder's Notion table and Google Sheets tab; other people's
  transcripts never go there. "Retry failed" tries failed files again. Other formats are skipped.
  Progress is shown on the **Folders** page.
- **Low Cloudflare usage:** live progress is stored in the Durable Object, not in
  D1. D1 gets one row per folder (written at start and end) and one history row
  per video. The progress page only polls while it is open and visible.
- **Live voice:** the words appear while you speak. The browser streams the
  microphone over one WebSocket straight to Gemini's streaming transcription
  model (`gemini-transcribe-live-1`), using a single-use token from `/api/live`
  (`src/lib/live.ts`), so the API key stays on the server and no audio passes
  through the Worker. Unfinished words are shown lighter; at each pause they are
  replaced by the final words. About every 15
  seconds, in a pause, and once after Stop, a small multimodal model listens to
  the same audio again (`/api/live-listen`,
  `src/lib/live-listen.ts`). It corrects misheard words and writes punctuation,
  paragraphs and lists. A check refuses made-up text; if no model answers in
  time, the draft is formatted instead (`src/lib/live-format.ts`). Quiet speech
  is made louder before it is sent. The engine
  (`src/scripts/live-engine.js`, the same file as `bridge/src/live-engine.js`)
  starts a fresh connection in a pause every few minutes and sends unfinished
  audio again when a connection drops. If streaming does not work at all, and in
  Shayari mode, the audio is cut at each short pause (6 to 15 seconds) and each
  piece is transcribed on its own.
- The Worker asks Gemini which models the key can use, skips retired models and
  remembers the one that works. Model "thinking" is set to minimal for speed.

## Accounts, plans and limits

- **My plan** (`/account`): everyone sees their plan, the minutes used this month (Bangladesh time), what is left, when
  the plan ends and which teams they are in. The same meter is in the side menu. They can ask for another plan there.
- **Plan requests** arrive on **Pricing and plans** (admins, with a counter in the menu). *Accept* turns the plan on with
  an end date; *Decline* closes the request. Payment itself happens outside the website.
- **Plan limits** are a switch on the same page, **off by default**. Off: usage is shown, nobody is stopped. On: when the
  month's minutes are used up, or a file is longer than the plan allows, new recordings do not start (uploads, links,
  folders, personal Bridge PCs and AI assistants). In a running folder the files that do not fit are marked Failed and
  *Retry failed* takes them later. Admins and team work have no limit.
- Deleting a transcript does not give its minutes back (`usage_removed`).
- **History**: search, filter by kind, pages, download or delete several at once. A transcript's text, subtitle lines and
  speaker names can be corrected on its page.
- **Team people:** managers add and remove *viewers* on the team's **People** tab. Only admins make managers.
- D1 migration `0017_accounts.sql` is applied by the deploy workflow.

## Nightly automation for Drive "Computers" (Auto page)

For teams whose PCs sync recordings to Google Drive with Drive for desktop. Every night at **11:50 PM Bangladesh time**
the new media files of every computer folder are transcribed and added to Notion and Google Sheets, one page and
one tab per computer, with a Date column. A new computer folder gets its own page and tab by itself.

- **Cron** (UTC, in `wrangler.jsonc`): `50 17 * * *` queues the day's files; `*/5 * * * *` starts queued jobs
  (3 computers at a time, so a free slot is used within 5 minutes) and retries failed videos up to 3 times.
- Files modified since the start of yesterday are checked, so a file that finished syncing after 23:50 is caught the
  next night. A file is never transcribed twice (`drive_files` table).
- **Connect once:** open the **Auto** page and press **Connect Drive** with the Google account that owns the Drive.
  It asks for read-only Drive access and stores an offline refresh token. No new redirect URI is needed (the same
  `/auth/callback` is used). The Drive API must be enabled in the same Google Cloud project, and the OAuth consent
  screen must be **published**: in "Testing" mode Google expires the refresh token after 7 days.
- **Notion is off by default** (Notion's free plan runs out of blocks quickly); everything goes to Google Sheets. Turn on
  "Also save to Notion" on the Auto page to add Notion pages for videos transcribed from then on.
- Press **Check computers in Drive** to see which folders were found. Drive's API has no "Computers" listing, so
  computers are detected as folders owned by the account with no parent. If none show up, set the variable
  `DRIVE_COMPUTER_FOLDER_IDS` (comma separated folder ids).
- Press **Run the nightly scan now** to test without waiting for 23:50.
- D1 migrations are applied by the deploy workflow on every push to `main`.

## Bridge PCs (live, per PC)

A Windows app (`bridge/`) on each PC watches a folder and sends every new audio file as small MP3 pieces to
`/api/bridge/piece` (Gemini runs on the server, so the key never leaves it and nothing is stored). When all pieces
are back, `/api/bridge/complete` merges them, saves the transcript to History and appends a row to the PC's own
Google Sheets tab (Date column in front, same columns as the nightly automation).

- **Switched off or over the limit:** when a team's Bridge PCs are switched off, or a personal PC's owner is over the plan limit, the server answers 429: the app keeps the files and sends them later.
- **Pair a PC:** on the **Auto** page type a name, press *Get pairing code*, enter the code in the bridge app (valid 15 minutes, works once). The PC gets its own token; only its SHA-256 hash is stored. *Remove* on the Auto page revokes it at once.
- **Auto page** shows each PC live (online, transcribing, waiting, failed, today's count); output style and language for all PCs are set there too.
- **Never twice:** `bridge_files` keeps a fingerprint per file per PC. A repeated *complete* call (after a network error) is safe: the same History row and the same sheet row are used. Failed files get a *Failed* row that is replaced when the file later works.
- **No Notion** for bridge PCs (Sheets and History only).
- Needs `GOOGLE_SERVICE_ACCOUNT_JSON` and `SHEETS_SPREADSHEET_ID` for the sheet rows; without them History still works.
- D1 migration `0006_bridge.sql` is applied by the deploy workflow.

## AI assistants (MCP connector)

Claude, ChatGPT and other AI assistants can use the transcriber themselves. The person asks in the chat, the
assistant starts the job here and brings the transcript back. The **AI assistants** page (`/connect`) shows the
address, the steps for each app and the connected assistants, each with a *Disconnect* button.

**Address:** `https://transcribe.abdullahfahad.com/mcp`

- **Claude:** claude.ai → Customize → Connectors → *Add custom connector* → paste the address → sign in with Google → *Allow*.
- **ChatGPT:** Plugins (or Settings → Apps; some accounts need Developer mode) → add a custom MCP server → paste the address → OAuth.
- **Claude Code:** `claude mcp add --transport http teamcriber https://transcribe.abdullahfahad.com/mcp`, then `/mcp`.

| Tool | What it does |
| --- | --- |
| `transcribe` | One YouTube, Facebook, Instagram, Google Drive or direct file link, or a file attached in ChatGPT |
| `transcribe_drive_folder` | Every recording in a Drive folder (up to 500), in the background |
| `check_transcription` | Progress of a job; waits a little for it to finish |
| `get_transcript` | The transcript as text, with times, as SRT or as VTT, in pages of 20,000 characters |
| `search_transcripts` | Finds earlier transcripts by title or words |
| `find_drive_files` | Finds recordings by name in the connected Drive accounts |

- **Formats:** MP3, WAV, FLAC (up to 12 MB), M4A, MP4 and MOV. For MP4 only the AAC sound is read, with byte ranges
  and no FFmpeg (`src/lib/mp4audio.ts`). Streaming (fragmented) MP4 files are refused with a clear message.
- **Private Drive files** can be opened only through a Drive account connected to a team that the person manages.
  Every other Drive file must be shared as "Anyone with the link".
- **YouTube length:** when YouTube does not tell our server the length of a video, the assistant is asked to call again
  with `video_minutes`.
- **Never twice:** the same request within 6 hours returns the same job, unless the assistant asks for a new one.
  Each person can start 200 jobs a day this way.
- Transcripts are saved to the person's **History**. Folders started here make no Notion page and no spreadsheet tab.
- **Sign-in** is OAuth 2.1 with PKCE, written on D1 (`src/mcp/oauth.ts`). Tokens are stored only as SHA-256 hashes, an
  access token lasts one hour, and refresh tokens change on every use. `ALLOWED_EMAILS` applies as usual.
- No new secret is needed. D1 migration `0016_mcp_connector.sql` is applied by the deploy workflow.

## SmartComm call center (Call insights tab)

For teams whose call center runs on SmartComm (first one: Sukun Life). Every recorded call is transcribed and read
for business insights. **Recordings are never stored**: each one is downloaded into memory, cut into pieces,
transcribed and dropped. Only the transcript and the insights are kept.

- **Connect:** a manager opens **Automation → Call insights**, pastes SmartComm's external API key and presses
  *Connect*. The key is checked with a real request, stored in D1 and never sent back to the browser (only its last 4
  characters). The calls of the last 30 days (SmartComm keeps recordings 30 days) are fetched right away.
- **Every night:** the 5 minute cron lists the day before once it is past **00:30 Bangladesh time**, as SmartComm
  recommends (a call that started before midnight has finished by then). Days are tracked in `smartcomm_days`, so a
  missed night is caught up on the next run. *Sync now* lists today so far.
- **Never twice:** SmartComm's call `id` is the key of `smartcomm_calls`. Calls shorter than 30 seconds (setting),
  not answered or without a recording are kept as *skipped* so the counts stay honest. Lowering the minimum later
  queues the calls skipped only for being short that are now long enough.
- **Each run** transcribes up to 12 calls (4 at a time, newest first), with speakers, in the team's language (Bangla by
  default), saves them to the team's transcripts (`source_type = smartcomm`) and analyzes each one with Gemini
  (text only): customer need, services asked about, purpose, outcome, booking chance, mood, price objection,
  objections, reason for not booking, call back (with reason and priority), next step, missed opportunity, and six
  agent scores. A 404 recording is *failed* at once; other errors are retried up to 4 times.
- **Recording format:** WAV is cut by bytes; after 2:00 AM SmartComm may serve FLAC, which is sent whole (up to 12 MB).
  The real format is read from the file, not from the `.wav` in the link.
- **Dashboard** (every team member and every admin): Overview, Customers (demand by service, why customers call,
  mood, needs, objections), Sales (conversion, funnel, lost reasons, price quotes, missed opportunities, hot leads),
  Call backs (tick when done), Agents (leaderboard; click an agent for their scores and every call they had, with
  transcripts), All calls (search, filter, open details and transcript). Every call has **Show transcript** (opens in
  place) and **Customer history** (every call with that number, all dates, newest first, with agents, insights and
  transcripts). Filters: period, agent, incoming or outgoing.
- **Google Sheets:** when the team has a spreadsheet (Admin page), or `smartcomm_accounts.spreadsheet` names one for
  the call center alone, every analyzed call is added to its *SmartComm calls* tab and to its agent's own tab
  (*Agent - Name*, made the first time that agent has a call).
- D1 migrations `0014_smartcomm.sql` and `0015_smartcomm_agents.sql` are applied by the deploy workflow.

## One-time setup

### 1. Gemini API key (required)

```bash
cd web
npx wrangler secret put GEMINI_API_KEYS
```

Paste one key, or several separated by commas. Several keys spread the load and
take over when one hits its quota.

### 2. Google sign-in (required)

1. Open Google Cloud Console, APIs & Services, Credentials.
2. Create an **OAuth client ID** of type **Web application**.
3. Authorized redirect URI: `https://transcribe.abdullahfahad.com/auth/callback`
4. Save the client ID and secret:

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

If the OAuth consent screen is in "Testing" mode, only listed test users can sign
in. Publish it to let anyone sign in.

### 3. Who can use the app (optional)

By default any Google account can sign in. To limit it, set `ALLOWED_EMAILS` in
`wrangler.jsonc`, for example `"a@gmail.com, b@gmail.com"` or `"@yourdomain.com"`.

### 4. Notion (for Drive folders)

1. Open https://www.notion.so/profile/integrations, create an **Internal** integration
   for the team workspace and copy its secret.
2. Create a page, for example "Team Fahad Transcripts". Open its `...` menu,
   **Connections**, and add the integration.
3. Save both:

```bash
cd web
npx wrangler secret put NOTION_TOKEN            # the integration secret
npx wrangler secret put NOTION_PARENT_PAGE_ID   # the page link
```

Every folder becomes a page under it with a "Transcripts" table: No., Title,
Duration, Status, Style, Words and Drive file. Open a row to read the transcript.

### 5. Google Sheets (for Drive folders)

1. In Google Cloud Console, enable the **Google Sheets API** and the **Google Drive API**.
2. Create a **service account** (IAM & Admin, Service accounts), open it, Keys,
   Add key, JSON. A key file downloads.
3. Share the team spreadsheet with the service account's email (`...@...iam.gserviceaccount.com`) as **Editor**.
4. Save both:

```bash
npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON   # paste the whole key file
npx wrangler secret put SHEETS_SPREADSHEET_ID         # the spreadsheet link
```

Every folder becomes a new tab at the bottom of the spreadsheet. The same service
account also lists Drive folders through the Drive API, which has no file limit.
Without it, folders are read from Drive's public folder page.
`GOOGLE_DRIVE_API_KEY` (an API key with the Drive API enabled) is an optional extra way.

## Deploying updates

Pushing to `main` runs `.github/workflows/deploy-cloudflare.yml`. Add these
GitHub repository secrets first:

- `CLOUDFLARE_API_TOKEN`: a token with Workers Scripts edit, D1 edit,
  and Workers Routes edit permissions
- `CLOUDFLARE_ACCOUNT_ID`: `1fdb3252722874771d6dc733d7cd6cb4`

Manual deploy from a computer with Node 22:

```bash
cd web && npm ci && npx wrangler d1 migrations apply team-fahad-transcriber --remote && npm run deploy
```

`scripts/inline-assets.mjs` is only a fallback for networks where the static
asset upload is blocked; normal deploys do not need it.

## Local development

```bash
cd web
cp .dev.vars.example .dev.vars   # then add your keys
npx wrangler d1 migrations apply team-fahad-transcriber --local
npm run preview
```
