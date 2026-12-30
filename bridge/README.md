# TEAMCRIBER Bridge (desktop app)

A Windows desktop app for each PC (version 2.0 and later is a real desktop app built with Electron: its own window,
tray icon and wallpaper drawing, **no browser needed**). It watches one folder; every new audio file is transcribed
through https://transcribe.abdullahfahad.com and added, with its date, to that PC's team (or to a person's own History).

## Connecting a PC: two ways

When the app opens for the first time it shows two choices:

- **Join a team:** paste the **join code** (for example `ABCDE-FGH23`) or the **join link** a manager sent, and type
  a name for the computer. The PC joins that team: it appears on the team's dashboard and leaderboard and uses the
  team's Google Sheet. Opening the join link (`https://transcribe.abdullahfahad.com/bridge/join?code=...`) on a PC
  with the app installed opens the app with the code filled in (`teamcriber://join?code=...`). If the team already
  has a computer with that name, the app asks first and can take its place (useful after reinstalling a PC).
- **Sign in with Google:** the transcripts go **only to that person's own account** (their History). The PC does not
  join any team and is not ranked.

Managers make join codes on the website: **Auto, Bridge PCs, Add a computer**.
- **Team join code:** works for many computers until the manager makes a new one or turns it off (PCs that already
  joined keep working).
- **One-time join code:** works for one computer, for 24 hours.

*More options* in the app still has the older ways: **Replace a computer** (with the company code / PIN) and
**Pairing code**.

## Glass effect

In **Settings → Liquid Glass**, enable **Glass effect** and **Whole window** to see live windows behind Bridge.
**Transparency** defaults to 65% and ranges from 0% (opaque) to 100% (clear background). Text, glass edges and controls stay visible.
The mouse still interacts with Bridge. Disable **Whole window** to keep only in-app glass.
Frost, Refraction and Tint affect the panels inside Bridge and the wallpaper cards. Basic window transparency requires no screen capture.

**Live refraction** is optional and starts only when you click its button. It reads the current display locally, clips it to the Bridge window, and bends the image at glass edges. It requests no audio, saves no frames and uploads none. Bridge uses Windows capture exclusion to avoid feedback, so it can disappear from screenshots or screen sharing. Use the red Stop button or switch apps to stop. This setting is never remembered. It requires a compatible Windows display and capture support.
The **mic island** is not part of this: it is always plain black, like the notch of an iPhone.

## How it works

1. **Watches the folder** (subfolders too). A file is taken only after it has stopped changing for 8 seconds, so a file still being copied is never half-read.
2. **Prepares the audio on the PC**: ffmpeg decodes any audio or video file to 16 kHz mono, the audio is cut into pieces of about 5 minutes at the quietest moment near each boundary (same as the website), and each piece is compressed to MP3 (about 2 MB per 5 minutes).
3. **Sends the pieces** to `/api/bridge/piece`. The website sends them to Gemini and returns the text. **The Gemini key stays on the server and the audio is never stored.**
4. **Finishes** with `/api/bridge/complete`: the website merges the pieces, saves the transcript to History and appends a row to the PC's own tab (a Date column in front, the same columns as the nightly automation).
5. **No internet or busy Gemini:** the file waits on the PC and is sent later, nothing is lost. Every file has a fingerprint (size plus the first and last megabyte), so the website never does the same recording twice, even if it is renamed or the bridge is reinstalled.
6. **A file that cannot work** (no audio, corrupt) is added to the sheet as a *Failed* row with the reason. If it works later, that row is replaced.

## The app window

The window has six pages, in simple English:

- **Overview:** this PC's numbers for Today, 7, 15 and 30 days (transcribed, files sent, audio and video, audio length, failed), its **rank in the company** (for example #3 of 18), the three speaking scores (fluency, proficiency, professionalism, 0 to 100, scored by Gemini from each transcript) with a tip, and a 30-day chart. Rank score = 50% speaking quality + 50% workload (calls and minutes), so both quality and effort count.
- **Activity:** the file being transcribed, the queue, finished and failed files, and the technical log.
- **History:** every file this PC has sent, newest first: the file name, when it was sent, the recording date, length, words and score, and whether it was transcribed or failed (with the reason). Click a file to read its **full transcript**, copy it or save it as a .txt file. Files being transcribed right now and files waiting in line are shown at the top. Search by file name. The list comes from the website (`/api/bridge/files`), so it also shows files sent before this version and survives a reinstall; a PC only ever sees its own files. Offline, the list this PC keeps is shown (names only).
- **Live voice:** press Start and speak: the words appear while you speak, and are corrected and formatted at each short pause. The text can be copied at once and is saved in History under "Live voice" (for a team PC, the team's managers can read it there, like every transcript). It gets no sheet row, no score and does not count in the numbers or the rank. The audio goes straight from the window to Gemini with a single-use token from the website (`/api/bridge/live`). The engine is `bridge/src/live-engine.js`, an exact copy of `web/src/scripts/live-engine.js`: change the website's file and copy it here (a test compares them).
- **Mic recorder:** shows a small black "island", shaped like the notch of an iPhone, at the top middle of the screen that records the microphone **and** the computer's sound (both sides of an online call). One click starts or stops, a double click pauses (both can be changed). It can be dragged anywhere (a notch along the top edge, a rounded pill elsewhere; near the top middle it snaps back into place), and the place is remembered. It stays above every other window and on screen when the window is closed; if it is ever hidden or stopped, it comes back by itself. Only a game in exclusive full screen can cover it. It is visible in screenshots and screen sharing. Recordings are saved as MP3 named `Mic recording <date time>.mp3`, by default into the watched folder, so they are transcribed and scored automatically. Program: `bridge/island/Island.cs` (WPF + WASAPI, built by the Windows workflow with the C# compiler that ships with Windows).
- **Wallpaper:** puts the rank, numbers and scores on the Windows desktop wallpaper and updates it 2 or 3 times a day (9:00 and 17:00, or 9:00, 13:00 and 18:00). Seven styles to choose from: Aurora, Midnight, Sunset, Forest, Graphite, Daylight and Blossom, with glass cards when that glass switch is on. The picture is drawn by the app itself (an invisible window of its own engine), so it works on every PC without a browser. Turning it off puts the person's own wallpaper back.
- **Settings:** rename the computer (the website gets the new name at once), folder, Google Sheet switch, automatic updates, disconnect.

**Offline is not an error:** without internet the window and the website show a red **Offline** label; files wait on the PC and are sent when the internet is back.

Security: each PC has its own secret token (shown once while pairing, stored on the website only as a hash). Remove a PC on the **Auto** page and its token stops working at once. The setup page only listens on `127.0.0.1` and refuses requests from other websites.

## Install on a PC (about 2 minutes)

One file: **`TeamFahadBridge-Setup.exe`** (about 130 MB: the app engine and ffmpeg are inside, nothing else to install).
Download it from the [bridge-latest release](https://github.com/umar-vai/team-fahad-transcriber/releases/tag/bridge-latest) and send it to whoever sets up the office PCs (Telegram, USB, anything), or send the join link: its page has the download button too. Do not use GitHub's *Download ZIP* of the source code.

Once: on the website open **Auto, Bridge PCs** and press **Make a join code**.

For each PC, double-click **TeamFahadBridge-Setup.exe**, press Next, Install, Finish (no administrator password). The **TEAMCRIBER Bridge** window opens: choose **Join a team** (paste the code or link, type a name) or **Sign in with Google** (the website opens in the browser; sign in and press *Allow this computer*; transcripts go to your own History and you choose the output style and language in the app).

Then choose the folder and press *Start*. In *Settings* a team PC can switch the Google Sheet off (on by default), and *Disconnect this computer* returns to the connect screen (the folder and the list of finished files are kept). Wrong codes are counted: 8 wrong tries lock joining for 10 minutes.

Windows may show **"Windows protected your PC"** the first time, because the file is not code-signed (signing certificates cost money). Press **More info**, then **Run anyway**. Telegram may also say the file is unknown: that is the same reason.

What you get: a **TEAMCRIBER Bridge** icon on the desktop and in the Start menu (opens the app), and the app starts by itself every time Windows signs in, with **no window, only the icon in the system tray** (next to the clock; it may be under the ^ arrow). Click the icon, or right click and *Open TEAMCRIBER Bridge*, to open the window; right click and *Exit* stops it until the next sign-in. Closing the window does not stop it. By default only files that arrive **after** setup are transcribed; tick "also transcribe the files already in the folder" to include the old ones.

- **Silent install for many PCs:** `TeamFahadBridge-Setup.exe /SILENT` (add `/DIR="D:\Bridge"` to choose the folder).
- **Update:** PCs on 1.4.x update to the desktop app (2.0) by themselves; settings, folder and the PC's place in its team are kept. From version 1.4.0 updates install **by themselves** (when no file is being transcribed and nothing is recording; can be switched off in Settings). From 1.2.0 to 1.3.x the window shows *Update now* and needs one click. It checks every 3 hours (and when you press the check button); when a newer version exists the status window shows **"New version X is available"**, and one click on *Update now* downloads it, verifies it (SHA-256 from `latest.json` in the release) and installs it silently. The app restarts by itself and keeps its settings. Versions before 1.2.0 need the newer Setup.exe run once by hand (run it over the old one; settings are kept).
- **Remove:** Windows Settings, Apps, *TEAMCRIBER Bridge*, Uninstall.
- Files: program in `%LOCALAPPDATA%\Programs\TeamFahadBridge`; settings, list of finished files and log in `%APPDATA%\TeamFahadBridge`.

## Development

```bash
cd bridge
npm test        # the core, on plain Node 22; needs ffmpeg on PATH; uses a fake website, no network
npm install     # Electron, for the desktop app
npm start       # run the desktop app
npm run core    # or only the core: open http://127.0.0.1:47821 in a browser
```

Layout: `electron/main.js` (window, tray, `teamcriber://` links, wallpaper drawing, whole-window transparency) starts the core in
`src/` (`startCore()` in `src/index.js`). The core has no npm dependencies. `FFMPEG_PATH`, `BRIDGE_DATA_DIR` and
`BRIDGE_PORT` can override the defaults.
The installer is built by `.github/workflows/bridge-windows.yml`: `scripts/stage.mjs` makes the program folder from
Electron, the mic island is compiled, ffmpeg is added, and Inno Setup (`bridge/windows/TeamFahadBridge.iss`) packs it.
The workflow also starts the app (checks its page and draws a test wallpaper), installs the installer silently on a
Windows runner, tests the mic island on a real screen (`test/island-smoke.ps1`), checks that the app answers and uninstalls it, so a broken installer fails the build.

Server side: `web/src/lib/bridge.ts`, `web/src/pages/api/bridge/*` (join codes: `join.ts`, managed from `devices.ts`;
the join link page is `web/src/pages/bridge/join.astro`), migrations `web/migrations/0006_bridge.sql`,
`0012_bridge_analytics.sql` (stats and scores) and `0013_join_codes.sql`, `web/src/lib/analytics.ts`, `web/src/lib/scoring.ts`. The History page reads `/api/bridge/files` (`deviceFiles` and `deviceFile` in `bridge.ts`).

### Windows dictation (2.3.1)

In Settings > Dictation shortcuts, click Add keyboard shortcut and press a modifier plus a letter, digit, Space or F1–F11. You can also enable left + right click. Remove all entries to turn the feature off. Shortcuts are local to this PC and off by default.

With Bridge connected and running in the tray, put the caret in a text field. Use any registered shortcut to start, pause briefly between phrases and use the shortcut again to stop. Keep the same field focused until the last words arrive. The first mouse button can still move the caret, so use the chord over the intended field. Use a keyboard shortcut if an app opens a context menu.

Dictation uses the online Live voice service. It inserts confirmed phrases as Unicode text without using the clipboard, sending Enter or saving a History entry. The text remains in the Live voice view for copying. Ordinary Live voice recordings still save to History. Changing focus stops dictation when Windows reports the change. Avoid sensitive fields. Some custom controls do not report focus reliably, and elevated apps may block typing.
