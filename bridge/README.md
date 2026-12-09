# Team Fahad Bridge

A small Windows program for each PC. It watches one folder; every new audio file is transcribed
through https://transcribe.abdullahfahad.com and added, with its date, to that PC's tab in the team Google Sheet.

## How it works

1. **Watches the folder** (subfolders too). A file is taken only after it has stopped changing for 8 seconds, so a file still being copied is never half-read.
2. **Prepares the audio on the PC**: ffmpeg decodes any audio or video file to 16 kHz mono, the audio is cut into pieces of about 5 minutes at the quietest moment near each boundary (same as the website), and each piece is compressed to MP3 (about 2 MB per 5 minutes).
3. **Sends the pieces** to `/api/bridge/piece`. The website sends them to Gemini and returns the text. **The Gemini key stays on the server and the audio is never stored.**
4. **Finishes** with `/api/bridge/complete`: the website merges the pieces, saves the transcript to History and appends a row to the PC's own tab (a Date column in front, the same columns as the nightly automation).
5. **No internet or busy Gemini:** the file waits on the PC and is sent later, nothing is lost. Every file has a fingerprint (size plus the first and last megabyte), so the website never does the same recording twice, even if it is renamed or the bridge is reinstalled.
6. **A file that cannot work** (no audio, corrupt) is added to the sheet as a *Failed* row with the reason. If it works later, that row is replaced.

## The app window (version 1.4)

The window has five pages, in simple English:

- **Overview:** this PC's numbers for Today, 7, 15 and 30 days (transcribed, files sent, audio and video, audio length, failed), its **rank in the company** (for example #3 of 18), the three speaking scores (fluency, proficiency, professionalism, 0 to 100, scored by Gemini from each transcript) with a tip, and a 30-day chart. Rank score = 50% speaking quality + 50% workload (calls and minutes), so both quality and effort count.
- **Activity:** the file being transcribed, the queue, finished and failed files, and the technical log.
- **Mic recorder:** shows a small glass "island" at the top middle of the screen that records the microphone **and** the computer's sound (both sides of an online call). One click starts or stops, a double click pauses (both can be changed). It stays on screen when the window is closed and moves with the Bridge in the tray. Recordings are saved as MP3 named `Mic recording <date time>.mp3`, by default into the watched folder, so they are transcribed and scored automatically. Program: `bridge/island/Island.cs` (WPF + WASAPI, built by the Windows workflow with the C# compiler that ships with Windows).
- **Wallpaper:** puts the rank, numbers and scores on the Windows desktop wallpaper and updates it 2 or 3 times a day (9:00 and 17:00, or 9:00, 13:00 and 18:00). Seven styles to choose from: Aurora, Midnight, Sunset, Forest, Graphite, Daylight and Blossom. Turning it off puts the person's own wallpaper back.
- **Settings:** rename the computer (the website gets the new name at once), folder, Google Sheet switch, automatic updates, disconnect.

**Offline is not an error:** without internet the window and the website show a red **Offline** label; files wait on the PC and are sent when the internet is back.

**Joining a company:** on the connect screen choose *Join my company*, type the company code (the Team PIN from the website's Automation page) and a name for the computer. Every PC of a company is then listed on that company's dashboard with its numbers and the leaderboard.

Security: each PC has its own secret token (shown once while pairing, stored on the website only as a hash). Remove a PC on the **Auto** page and its token stops working at once. The setup page only listens on `127.0.0.1` and refuses requests from other websites.

## Install on a PC (about 2 minutes)

One file: **`TeamFahadBridge-Setup.exe`** (about 70 MB, Node and ffmpeg are inside, nothing else to install).
Download it from the [bridge-latest release](https://github.com/umar-vai/team-fahad-transcriber/releases/tag/bridge-latest) and send it to whoever sets up the office PCs (Telegram, USB, anything). Do not use GitHub's *Download ZIP* of the source code.

Once: on the website open **Auto** and set the **Team PIN** (at least 4 characters).

For each PC, double-click **TeamFahadBridge-Setup.exe**, press Next, Install, Finish (no administrator password). The **Team Fahad Bridge** window opens with two ways to connect:

- **Link to an earlier PC** (for a computer that is already on the website, for example Mahbub or Hasan): type the team PIN, press *Show list*, pick the computer, press *Link*. This PC takes that computer's place: same name, same Google Sheets tab, same History. Both the earlier bridge PCs and the Drive "Computers" are in the list. **Only one PC stays linked to a name:** the computer that was linked before stops working at once (it shows "disconnected").
- **New PC:** on the website open **Auto**, type the PC's name (for example `PC-03`), press **Get pairing code**, and type the code in the window.

- **Google sign-in:** press *Connect with Google*. The website opens in the browser; sign in and press *Allow this computer*. The transcripts then go to **your own account's History** on the website (not to the team sheet), and you choose the output style and language in the app.

Then choose the folder and press *Save*. In *Settings* a team PC can switch the Google Sheet off (on by default), and *Reset this PC* returns to the connect screen (the folder and the list of finished files are kept). Wrong PINs are counted: 8 wrong tries lock the list for 10 minutes.

Windows may show **"Windows protected your PC"** the first time, because the file is not code-signed (signing certificates cost money). Press **More info**, then **Run anyway**. Telegram may also say the file is unknown: that is the same reason.

What you get: a **Team Fahad Bridge** icon on the desktop and in the Start menu (opens the status window), and the bridge starts by itself every time Windows signs in, with **no window, only the icon in the system tray** (next to the clock; it may be under the ^ arrow). Double click the icon, or right click and *Open status window*, to see the status; right click and *Exit* stops it until the next sign-in. Closing the window does not stop it. By default only files that arrive **after** setup are transcribed; tick "also transcribe the files already in the folder" to include the old ones.

- **Silent install for many PCs:** `TeamFahadBridge-Setup.exe /SILENT` (add `/DIR="D:\Bridge"` to choose the folder).
- **Update:** from version 1.4.0 updates install **by themselves** (when no file is being transcribed and nothing is recording; can be switched off in Settings). From 1.2.0 to 1.3.x the window shows *Update now* and needs one click. It checks every 3 hours (and when you press the check button); when a newer version exists the status window shows **"New version X is available"**, and one click on *Update now* downloads it, verifies it (SHA-256 from `latest.json` in the release) and installs it silently. The app restarts by itself and keeps its settings. Versions before 1.2.0 need the newer Setup.exe run once by hand (run it over the old one; settings are kept).
- **Remove:** Windows Settings, Apps, *Team Fahad Bridge*, Uninstall.
- Files: program in `%LOCALAPPDATA%\Programs\TeamFahadBridge`; settings, list of finished files and log in `%APPDATA%\TeamFahadBridge`.

## Development

```bash
cd bridge
npm test        # needs ffmpeg on PATH; uses a fake website, no network
```

No npm dependencies: only Node 22 built-ins. `FFMPEG_PATH`, `BRIDGE_DATA_DIR` and `BRIDGE_PORT` can override the defaults.
The installer is built by `.github/workflows/bridge-windows.yml` with Inno Setup (`bridge/windows/TeamFahadBridge.iss`). The workflow also installs it silently on a Windows runner, checks that the app answers and uninstalls it, so a broken installer fails the build.

Server side: `web/src/lib/bridge.ts`, `web/src/pages/api/bridge/*`, migrations `web/migrations/0006_bridge.sql` and `0012_bridge_analytics.sql` (stats and scores), `web/src/lib/analytics.ts`, `web/src/lib/scoring.ts`.
