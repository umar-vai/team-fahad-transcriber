/**
 * The local page at http://127.0.0.1:47821 that the desktop app's window shows (only this PC can open it).
 * Join a team with a join code or sign in with Google, choose the folder, see what is happening.
 */
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import { spawn } from "node:child_process";
import { Api } from "./api.js";
import { log, recentLog } from "./log.js";
import { VERSION } from "./paths.js";
import { transparency } from "./window-glass.js";
import { glassLook } from "./liquid-glass.js";
import { LIVE_ENGINE, PAGE } from "./page.js";

export const GLASS_PLACES = { window: "Whole window", side: "Side bar", cards: "Cards and panels", setup: "Connect screen", wallpaper: "Wallpaper cards" };

/** Glass settings with every place filled in. Off by default; turning it on starts with every place on. */
export function glassConfig(raw) {
  const places = {};
  for (const key of Object.keys(GLASS_PLACES)) places[key] = raw?.places?.[key] !== false;
  return { enabled: Boolean(raw?.enabled), places, transparency: transparency(raw?.transparency), look: glassLook(raw?.look) };
}

/** The list of finished files this PC keeps itself, shaped like the website's history (used when offline). */
export function localHistory(store, { q, before } = {}) {
  const term = String(q || "").trim().toLowerCase();
  const limit = 50;
  const all = Object.entries(store.ledger)
    .filter(([, v]) => v.state === "done" || v.state === "failed")
    .map(([file, v]) => ({ fingerprint: v.fingerprint || "", name: file.split(/[\\/]/).pop(), status: v.state, error: v.error || null, createdAt: v.at || 0, local: true }))
    .filter((f) => !term || f.name.toLowerCase().includes(term))
    .sort((a, b) => b.createdAt - a.createdAt);
  const from = Number(before) > 0 ? all.filter((f) => f.createdAt < Number(before)) : all;
  return { files: from.slice(0, limit), more: from.length > limit, total: all.length };
}

export const UI_PORT = Number(process.env.BRIDGE_PORT) || 47821;
const STARTED_AT = Date.now();
/** The page says every few seconds that Live voice is on; after this long without a word it is taken as off. */
const LIVE_ALIVE_MS = 90_000;

/**
 * The folder picker. A hidden PowerShell cannot show a dialog in front of other windows by itself, so the dialog
 * gets an invisible owner window in the middle of the screen that is brought to the front first.
 * Returns { folder } (null when the person cancels) or { error } when the dialog could not be shown.
 */
const PICKER_SCRIPT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "Add-Type -AssemblyName System.Windows.Forms",
  "[System.Windows.Forms.Application]::EnableVisualStyles()",
  "$top = New-Object System.Windows.Forms.Form",
  "$top.TopMost = $true; $top.ShowInTaskbar = $false; $top.FormBorderStyle = 'None'; $top.Opacity = 0",
  "$top.StartPosition = 'CenterScreen'; $top.Size = New-Object System.Drawing.Size(1, 1)",
  "$top.Show(); $top.Activate()",
  "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
  "$d.Description = 'Select the folder to watch'; $d.ShowNewFolderButton = $true",
  "if ($d.ShowDialog($top) -eq 'OK') { Write-Output $d.SelectedPath }",
  "$top.Close()",
].join("\n");

function browseFolder() {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve({ folder: null, error: "The folder window works on Windows only. Type the folder path." });
    // -EncodedCommand (UTF-16 base64) avoids every quoting problem of passing a script as an argument.
    const encoded = Buffer.from(PICKER_SCRIPT, "utf16le").toString("base64");
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], { windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (error) => resolve({ folder: null, error: `The folder window could not start (${error.message}). Type the folder path.` }));
    child.on("close", (code) => {
      const folder = out.trim();
      if (folder) return resolve({ folder });
      // Cancelled: exit code 0 and no error text. Anything else is a real problem.
      if (code !== 0 || err.trim()) return resolve({ folder: null, error: "The folder window could not open. Type the folder path instead." });
      resolve({ folder: null });
    });
  });
}

/** Opens a web address in the person's browser (Windows: the default browser). */
function openInBrowser(url) {
  const [cmd, args] = process.platform === "win32" ? ["cmd.exe", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true }).on("error", () => {}).unref();
  } catch {}
}

export function startUi(bridge, store, { port = UI_PORT, updater = null, stats = null, wallpaper = null, recorder = null, openUrl = openInBrowser, pickFolder = browseFolder, onGlass = null } = {}) {
  openUrl = openUrl || openInBrowser;
  pickFolder = pickFolder || browseFolder;
  /** The "Sign in with Google" request that is waiting for approval on the website. */
  let pendingLogin = null;
  let liveSeenAt = 0;
  const api = new Api(store, VERSION);
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  const send = (res, status, body, type = "application/json; charset=utf-8") => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const readBody = (req) =>
    new Promise((resolve) => {
      let text = "";
      req.on("data", (d) => (text += d));
      req.on("end", () => {
        try {
          resolve(JSON.parse(text || "{}"));
        } catch {
          resolve({});
        }
      });
    });

  const server = http.createServer(async (req, res) => {
    // Other websites must not be able to drive this page (DNS rebinding, cross-site requests).
    if (!allowedHosts.has(String(req.headers.host))) return send(res, 403, { error: "Not allowed." });
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === "GET" && url.pathname === "/") return send(res, 200, PAGE, "text/html; charset=utf-8");
    if (req.method === "GET" && url.pathname === "/live-engine.js") return send(res, 200, LIVE_ENGINE, "text/javascript; charset=utf-8");
    // The wallpaper page: photographed by Edge for the desktop, and shown as a preview in the window.
    if (req.method === "GET" && url.pathname === "/wallpaper" && wallpaper) return send(res, 200, wallpaper.html({ theme: url.searchParams.get("theme") || undefined, glass: url.searchParams.has("glass") ? url.searchParams.get("glass") === "1" : undefined }), "text/html; charset=utf-8");
    if (req.method === "GET" && url.pathname === "/api/status") {
      return send(res, 200, {
        version: VERSION,
        paired: store.paired,
        deviceName: store.config.deviceName,
        server: store.config.server,
        folder: store.config.folder,
        includeExisting: !store.config.watchSince,
        ...bridge.status,
        connection: bridge.connectionState().state,
        // Seconds, not a clock time, so a wrong PC clock cannot make it look stale.
        contactAgo: bridge.connectionState().lastContactAt ? Math.round((Date.now() - bridge.connectionState().lastContactAt) / 1000) : null,
        serverHost: new URL(store.config.server).host,
        failed: Object.entries(store.ledger).filter(([, v]) => v.state === "failed").map(([file, v]) => ({ file, error: v.error })).slice(-20),
        doneCount: Object.values(store.ledger).filter((v) => v.state === "done").length,
        kind: store.config.deviceKind || "team",
        account: bridge.remote?.account || store.config.account || null,
        sheetEnabled: bridge.remote ? bridge.remote.sheetEnabled : true,
        settings: bridge.remote?.settings || null,
        choices: bridge.remote?.choices || null,
        update: updater ? { ...updater.state } : null,
        autoUpdate: store.config.autoUpdate !== false,
        team: bridge.remote?.team || null,
        me: stats ? stats.view() : null,
        wallpaper: wallpaper ? wallpaper.view() : null,
        recorder: recorder ? recorder.view() : null,
        glass: glassConfig(store.config.glass),
        glassPlaces: GLASS_PLACES,
        platform: process.platform,
        hostname: os.hostname(),
        startedAt: STARTED_AT,
        log: recentLog().slice(-25),
      });
    }
    if (req.method !== "POST") return send(res, 404, { error: "Not found." });
    const origin = req.headers.origin;
    if (req.headers["x-bridge"] !== "1" || (origin && !allowedHosts.has(new URL(origin).host))) return send(res, 403, { error: "Not allowed." });
    const body = await readBody(req);
    try {
      if (url.pathname === "/api/pair") {
        const result = await api.pair(String(body.code || ""));
        store.saveConfig({ token: result.token, deviceName: result.name, deviceKind: "team", account: "" });
        bridge.status.needsPairing = false;
        bridge.status.lastError = null;
        bridge.lastBeat = 0;
        bridge.nudge();
        stats?.clear();
        stats?.refresh({ force: true }).catch(() => {});
        return send(res, 200, { ok: true, name: result.name });
      }
      if (url.pathname === "/api/join-info") return send(res, 200, await api.joinInfo(String(body.code || "")));
      if (url.pathname === "/api/join") {
        const result = await api.join(String(body.code || ""), String(body.name || ""), Boolean(body.replace));
        store.saveConfig({ token: result.token, deviceName: result.name, deviceKind: "team", account: "" });
        bridge.remote = null;
        bridge.status.needsPairing = false;
        bridge.status.lastError = null;
        bridge.lastBeat = 0;
        bridge.nudge();
        stats?.clear();
        stats?.refresh({ force: true }).catch(() => {});
        log(`Joined ${result.team} as "${result.name}"${result.replaced ? " (took the place of the computer with this name)" : ""}.`);
        return send(res, 200, { ok: true, name: result.name, team: result.team, replaced: result.replaced });
      }
      if (url.pathname === "/api/glass") {
        const before = glassConfig(store.config.glass);
        const next = glassConfig({
          enabled: body.enabled ?? before.enabled,
          transparency: body.transparency ?? before.transparency,
          look: { ...before.look, ...body.look },
          places: { ...before.places, ...body.places },
        });
        store.saveConfig({ glass: next });
        try {
          onGlass?.(next);
        } catch {}
        // The desktop wallpaper is a picture: draw it again when its glass changes.
        const wallBefore = before.enabled && before.places.wallpaper;
        const wallNow = next.enabled && next.places.wallpaper;
        const lookChanged = Object.keys(next.look).some(k => before.look[k] !== next.look[k]);
        if (wallpaper && (wallBefore !== wallNow || (wallNow && lookChanged)) && wallpaper.config.enabled) wallpaper.apply().catch(() => {});
        return send(res, 200, { glass: next });
      }
      if (url.pathname === "/api/link-list") return send(res, 200, await api.linkList(String(body.pin || "")));
      if (url.pathname === "/api/link") {
        const result = await api.link(String(body.pin || ""), String(body.key || ""), body.name === undefined ? undefined : String(body.name));
        store.saveConfig({ token: result.token, deviceName: result.name, deviceKind: "team", account: "" });
        bridge.status.needsPairing = false;
        bridge.status.lastError = null;
        bridge.lastBeat = 0;
        bridge.nudge();
        stats?.clear();
        stats?.refresh({ force: true }).catch(() => {});
        return send(res, 200, { ok: true, name: result.name });
      }
      if (url.pathname === "/api/folder") {
        const folder = String(body.folder || "").trim();
        if (!folder) return send(res, 400, { error: "Choose a folder." });
        const { default: fs } = await import("node:fs");
        if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) return send(res, 400, { error: "This folder does not exist on this PC." });
        const changed = folder !== store.config.folder;
        // New files only, unless asked to also take the files already there.
        store.saveConfig({ folder, ...(changed || body.includeExisting !== undefined ? { watchSince: body.includeExisting ? 0 : Date.now() } : {}) });
        bridge.nudge();
        return send(res, 200, { ok: true });
      }
      if (url.pathname === "/api/update/check" && updater) return send(res, 200, { ...(await updater.check()) });
      if (url.pathname === "/api/update/install" && updater) {
        // The download runs on; the window follows its progress through /api/status.
        updater.install().catch((error) => log(`Update failed: ${error.message}`));
        return send(res, 200, { ok: true });
      }
      if (url.pathname === "/api/login-start") {
        const started = await api.loginStart(os.hostname());
        const link = `${store.config.server}/bridge/link?code=${started.userCode}`;
        pendingLogin = { requestId: started.requestId, userCode: started.userCode, expiresAt: started.expiresAt };
        openUrl(link);
        return send(res, 200, { userCode: `${started.userCode.slice(0, 4)}-${started.userCode.slice(4)}`, link });
      }
      if (url.pathname === "/api/login-poll") {
        if (!pendingLogin) return send(res, 200, { state: "none" });
        let result;
        try {
          result = await api.loginPoll(pendingLogin.requestId);
        } catch (error) {
          if (error.status && error.status < 500 && error.status !== 429) pendingLogin = null;
          throw error;
        }
        if (result.pending) return send(res, 200, { state: "pending" });
        pendingLogin = null;
        store.saveConfig({ token: result.token, deviceName: result.name, deviceKind: "personal", account: result.account || "" });
        bridge.remote = null;
        bridge.status.needsPairing = false;
        bridge.status.lastError = null;
        bridge.lastBeat = 0;
        bridge.nudge();
        return send(res, 200, { state: "done", account: result.account });
      }
      if (url.pathname === "/api/prefs") {
        const patch = {};
        for (const key of ["sheet", "mode", "language", "name"]) if (body[key] !== undefined) patch[key] = body[key];
        const result = await api.prefs(patch);
        bridge.remote = { kind: result.kind, account: result.account, sheetEnabled: result.sheetEnabled, settings: result.settings, choices: result.choices, team: result.team || null };
        bridge.settings = result.settings;
        if (result.name && result.name !== store.config.deviceName) {
          store.saveConfig({ deviceName: result.name });
          stats?.refresh({ force: true }).catch(() => {});
        }
        return send(res, 200, { ok: true });
      }
      if (url.pathname === "/api/reset") {
        // A personal PC removes itself from the website; a team PC stays there so it can be linked again.
        // The watched folder and the list of finished files are kept.
        await api.leave().catch(() => {});
        pendingLogin = null;
        store.saveConfig({ token: "", deviceName: "", deviceKind: "", account: "" });
        stats?.clear();
        bridge.remote = null;
        bridge.settings = null;
        bridge.status.needsPairing = false;
        bridge.status.lastError = null;
        return send(res, 200, { ok: true });
      }
      if (url.pathname === "/api/browse") return send(res, 200, await pickFolder());
      if (url.pathname === "/api/me" && stats) return send(res, 200, await stats.refresh({ force: Boolean(body.force) }));
      if (url.pathname === "/api/settings") {
        if (body.autoUpdate !== undefined) store.saveConfig({ autoUpdate: Boolean(body.autoUpdate) });
        return send(res, 200, { ok: true });
      }
      if (url.pathname === "/api/wallpaper" && wallpaper) return send(res, 200, await wallpaper.update(body));
      if (url.pathname === "/api/wallpaper/apply" && wallpaper) {
        await stats?.refresh({ force: true }).catch(() => {});
        return send(res, 200, await wallpaper.apply());
      }
      if (url.pathname === "/api/live/active") {
        liveSeenAt = body.on ? Date.now() : 0;
        return send(res, 200, { ok: true });
      }
      if (url.pathname === "/api/live/token") return send(res, 200, await api.live(Number(body.attempt) || 0));
      if (url.pathname === "/api/live/listen") return send(res, 200, await api.liveListen({ audio: String(body.audio || ""), draft: String(body.draft || "") }));
      // Only when streaming does not work: a short WAV piece, transcribed like a piece of a file.
      if (url.pathname === "/api/live/piece") {
        const wav = Buffer.from(String(body.wav || ""), "base64");
        const query = { duration: String(Number(body.duration) || 0), ...(body.language ? { language: String(body.language) } : {}) };
        return send(res, 200, await api.piece(wav, "audio/wav", query));
      }
      if (url.pathname === "/api/live/save") {
        const transcript = String(body.transcript || "").trim();
        if (!transcript) return send(res, 400, { error: "There is no text to save." });
        const duration = Number(body.duration) || 0;
        // The page keeps the id, so saving again after a lost answer cannot make a second copy.
        const fingerprint = /^[a-f0-9]{32}$/.test(String(body.id)) ? String(body.id) : crypto.randomBytes(16).toString("hex");
        const name = String(body.name || "").trim().slice(0, 100) || "Live voice";
        return send(res, 200, await api.complete({ fingerprint, name, mtimeMs: Date.now(), duration, source: "live", pieces: [{ offset: 0, duration, transcript, segments: [] }] }));
      }
      if (url.pathname === "/api/recorder" && recorder) return send(res, 200, recorder.update(body));
      if (url.pathname === "/api/recorder/command" && recorder) {
        recorder.command(String(body.cmd || ""));
        return send(res, 200, { ok: true });
      }
      if (url.pathname === "/api/history") {
        try {
          return send(res, 200, await api.files({ q: body.q, before: body.before, limit: body.limit }));
        } catch (error) {
          // Offline: show what this PC remembers (names and Done or Failed, no transcripts) instead of an error.
          if (error.status !== 0) throw error;
          return send(res, 200, { offline: true, ...localHistory(store, body) });
        }
      }
      if (url.pathname === "/api/history/file") return send(res, 200, await api.files({ fingerprint: String(body.fingerprint || "") }));
      if (url.pathname === "/api/retry") return send(res, 200, { count: bridge.retryFailed() });
      return send(res, 404, { error: "Not found." });
    } catch (error) {
      return send(res, error.status && error.status < 500 ? error.status : 502, { error: error.message || "Something went wrong." });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    /** True while Live voice is on in the window, so an update does not cut it off. */
    server.liveActive = () => Date.now() - liveSeenAt < LIVE_ALIVE_MS;
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
