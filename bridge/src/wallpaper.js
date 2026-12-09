/**
 * "My scores on the desktop": a wallpaper with this PC's rank, transcriptions for today, 7, 15 and 30 days and the
 * speaking scores. The picture is an HTML page from the local server, photographed by Microsoft Edge in headless mode
 * (Edge is part of Windows 10 and 11) at the screen's real size, then set as the desktop background. It is refreshed
 * 2 or 3 times a day. Turning it off puts the person's own wallpaper back.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { log } from "./log.js";
import { findBrowsers } from "./browser.js";

export const THEMES = {
  aurora: "Aurora (dark teal)",
  midnight: "Midnight (dark blue)",
  sunset: "Sunset (warm)",
  forest: "Forest (deep green)",
  graphite: "Graphite (minimal)",
  daylight: "Daylight (light mint)",
  blossom: "Blossom (light pink)",
};
/** Local hours of the day when the wallpaper is refreshed. */
export const SLOTS = { 2: [9, 17], 3: [9, 13, 18] };
const CHECK_MS = 5 * 60_000;

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const num = (n) => Number(n || 0).toLocaleString("en-US");
const mins = (m) => (m >= 120 ? `${(m / 60).toFixed(m >= 600 ? 0 : 1)} h` : `${num(m)} min`);

/** The last slot time that has passed (ms), to know whether a refresh is due. */
export function lastSlot(now = new Date(), times = 3) {
  const hours = SLOTS[times] || SLOTS[3];
  const d = new Date(now);
  for (let back = 0; back < 2; back++) {
    for (const h of [...hours].reverse()) {
      const t = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back, h, 0, 0, 0).getTime();
      if (t <= now.getTime()) return t;
    }
  }
  return 0;
}

export function nextSlot(now = new Date(), times = 3) {
  const hours = SLOTS[times] || SLOTS[3];
  for (let ahead = 0; ahead < 2; ahead++) {
    for (const h of hours) {
      const t = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead, h, 0, 0, 0).getTime();
      if (t > now.getTime()) return t;
    }
  }
  return 0;
}

function motto(rank, size, done) {
  if (!done) return "A new day, a fresh start. Your first call today counts.";
  if (!rank || !size || size < 2) return "Every clear call makes a customer's day. Keep going.";
  if (rank === 1) return "You are leading the team. Keep it up!";
  if (rank <= 3) return "Top 3 of the team. The first place is within reach.";
  if (rank <= Math.ceil(size / 2)) return "In the top half. A few more great calls and you climb higher.";
  return "Every call is a chance to climb. Speak clearly, listen well.";
}

function ring(label, value, color) {
  const v = value === null || value === undefined ? null : Math.max(0, Math.min(100, value));
  const c = 2 * Math.PI * 44;
  return `<div class="ring"><svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="44" class="track"/>
    ${v === null ? "" : `<circle cx="50" cy="50" r="44" class="fill" style="stroke:${color}" stroke-dasharray="${((v / 100) * c).toFixed(1)} ${c.toFixed(1)}"/>`}</svg>
    <div class="ring-num">${v === null ? "-" : v}</div><div class="ring-label">${esc(label)}</div></div>`;
}

/** The wallpaper page. Sized for the whole screen; the desktop icons' side (left) stays empty. */
export function wallpaperHtml(data, { theme = "aurora", name = "", now = new Date(), times = 3 } = {}) {
  const periods = data?.periods || [];
  const by = Object.fromEntries(periods.map((p) => [p.key, p]));
  const week = by["7d"] || null;
  const month = by["30d"] || null;
  const today = by.today || null;
  const rankSource = week?.rank ? week : month?.rank ? month : null;
  const scores = (month || week)?.totals || {};
  const note = data?.notes?.[0]?.note || "";
  const who = name || data?.name || "This computer";
  const time = new Intl.DateTimeFormat("en-US", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const next = nextSlot(now, times);
  const tile = (p, label) => `<div class="tile"><span>${esc(label)}</span><b>${num(p?.totals?.done)}</b><small>${p ? `${mins(p.totals.minutes)} · ${num(p.totals.sent)} sent` : "no data yet"}</small></div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Wallpaper</title><style>
  :root { --u: min(calc(100vw / 1920), calc(100vh / 1080)); }
  .aurora { --bg1:#04161a; --bg2:#0a2f33; --glow1:rgba(34,179,154,.55); --glow2:rgba(46,120,200,.35); --glow3:rgba(160,90,220,.22); --ink:#eaf6f3; --muted:rgba(234,246,243,.62); --glass:rgba(255,255,255,.065); --line:rgba(255,255,255,.13); --accent:#3fd5b8; --track:rgba(255,255,255,.12); }
  .midnight { --bg1:#05060f; --bg2:#141a3a; --glow1:rgba(90,110,255,.45); --glow2:rgba(0,190,255,.25); --glow3:rgba(255,80,160,.18); --ink:#eef0ff; --muted:rgba(238,240,255,.6); --glass:rgba(255,255,255,.06); --line:rgba(255,255,255,.12); --accent:#8fa2ff; --track:rgba(255,255,255,.12); }
  .sunset { --bg1:#1a0b10; --bg2:#3a1420; --glow1:rgba(255,128,64,.55); --glow2:rgba(255,64,120,.35); --glow3:rgba(255,200,90,.22); --ink:#fff3ec; --muted:rgba(255,243,236,.62); --glass:rgba(255,255,255,.07); --line:rgba(255,255,255,.14); --accent:#ffa36b; --track:rgba(255,255,255,.12); }
  .forest { --bg1:#06120b; --bg2:#10291a; --glow1:rgba(90,200,110,.42); --glow2:rgba(200,220,90,.2); --glow3:rgba(40,150,120,.3); --ink:#eef7ee; --muted:rgba(238,247,238,.6); --glass:rgba(255,255,255,.06); --line:rgba(255,255,255,.12); --accent:#8be39b; --track:rgba(255,255,255,.12); }
  .graphite { --bg1:#0b0b0c; --bg2:#1c1d20; --glow1:rgba(255,255,255,.08); --glow2:rgba(255,255,255,.04); --glow3:rgba(255,255,255,.03); --ink:#f4f4f5; --muted:rgba(244,244,245,.55); --glass:rgba(255,255,255,.05); --line:rgba(255,255,255,.1); --accent:#ffffff; --track:rgba(255,255,255,.12); }
  .blossom { --bg1:#fdf1f4; --bg2:#f6dde6; --glow1:rgba(255,140,180,.35); --glow2:rgba(190,140,255,.22); --glow3:rgba(255,200,160,.3); --ink:#2a1420; --muted:rgba(42,20,32,.58); --glass:rgba(255,255,255,.6); --line:rgba(42,20,32,.08); --accent:#d6457a; --track:rgba(42,20,32,.1); }
  .daylight { --bg1:#eef5f3; --bg2:#d9ebe6; --glow1:rgba(34,179,154,.35); --glow2:rgba(80,150,255,.22); --glow3:rgba(255,190,120,.25); --ink:#0f1a1f; --muted:rgba(15,26,31,.58); --glass:rgba(255,255,255,.62); --line:rgba(15,26,31,.09); --accent:#0b7a68; --track:rgba(15,26,31,.1); }
  * { box-sizing:border-box; margin:0; }
  html, body { width:100vw; height:100vh; overflow:hidden; }
  body { font-family:"Segoe UI Variable Display","Segoe UI",system-ui,sans-serif; color:var(--ink);
    background:
      radial-gradient(calc(900*var(--u)) calc(700*var(--u)) at 78% 18%, var(--glow1), transparent 70%),
      radial-gradient(calc(800*var(--u)) calc(800*var(--u)) at 98% 92%, var(--glow2), transparent 70%),
      radial-gradient(calc(900*var(--u)) calc(600*var(--u)) at 30% 110%, var(--glow3), transparent 70%),
      linear-gradient(135deg, var(--bg1), var(--bg2)); }
  body::before { content:""; position:absolute; inset:0; pointer-events:none; }
  .graphite::before { background-image: radial-gradient(rgba(255,255,255,.07) 1px, transparent 1.4px); background-size: calc(28*var(--u)) calc(28*var(--u)); }
  .forest::before { background: repeating-linear-gradient(115deg, rgba(255,255,255,.025) 0 calc(2*var(--u)), transparent calc(2*var(--u)) calc(46*var(--u))); }
  .sunset::before { background: radial-gradient(circle at 70% 120%, rgba(255,170,90,.28), transparent 55%); }
  .blossom::before { background-image: radial-gradient(rgba(214,69,122,.08) 1.2px, transparent 1.6px); background-size: calc(34*var(--u)) calc(34*var(--u)); }
  .midnight::before { background-image: radial-gradient(rgba(255,255,255,.5) 1px, transparent 1.5px), radial-gradient(rgba(255,255,255,.3) 1px, transparent 1.5px); background-size: calc(190*var(--u)) calc(170*var(--u)), calc(110*var(--u)) calc(130*var(--u)); background-position: 0 0, calc(40*var(--u)) calc(60*var(--u)); opacity:.35; }
  .wrap { position:absolute; top:calc(70*var(--u)); right:calc(80*var(--u)); bottom:calc(110*var(--u)); width:calc(760*var(--u)); display:flex; flex-direction:column; gap:calc(22*var(--u)); }
  .brand { display:flex; align-items:center; gap:calc(10*var(--u)); font-size:calc(16*var(--u)); letter-spacing:.14em; font-weight:700; color:var(--muted); }
  .brand i { width:calc(10*var(--u)); height:calc(10*var(--u)); border-radius:50%; background:var(--accent); box-shadow:0 0 calc(18*var(--u)) var(--accent); }
  .card { background:var(--glass); border:1px solid var(--line); border-radius:calc(28*var(--u)); padding:calc(30*var(--u)) calc(34*var(--u));
    box-shadow: inset 0 1px 0 rgba(255,255,255,.12), 0 calc(30*var(--u)) calc(80*var(--u)) rgba(0,0,0,.18); }
  .hero { display:flex; justify-content:space-between; align-items:center; gap:calc(20*var(--u)); }
  .who small { display:block; font-size:calc(18*var(--u)); color:var(--muted); margin-bottom:calc(6*var(--u)); }
  .who h1 { font-size:calc(54*var(--u)); font-weight:650; letter-spacing:-.02em; line-height:1.05; }
  .rank { text-align:center; min-width:calc(170*var(--u)); }
  .rank b { display:block; font-size:calc(84*var(--u)); line-height:1; font-weight:700; letter-spacing:-.04em; color:var(--accent); }
  .rank span { font-size:calc(17*var(--u)); color:var(--muted); }
  .motto { margin-top:calc(16*var(--u)); font-size:calc(21*var(--u)); color:var(--ink); opacity:.88; }
  .tiles { display:grid; grid-template-columns:repeat(4,1fr); gap:calc(14*var(--u)); }
  .tile { background:var(--glass); border:1px solid var(--line); border-radius:calc(22*var(--u)); padding:calc(20*var(--u)) calc(20*var(--u)); display:flex; flex-direction:column; gap:calc(4*var(--u)); }
  .tile span { font-size:calc(16*var(--u)); color:var(--muted); font-weight:600; }
  .tile b { font-size:calc(48*var(--u)); font-weight:650; letter-spacing:-.03em; line-height:1.1; }
  .tile small { font-size:calc(14.5*var(--u)); color:var(--muted); }
  .rings { display:flex; justify-content:space-around; gap:calc(10*var(--u)); }
  .ring { position:relative; width:calc(170*var(--u)); text-align:center; }
  .ring svg { width:calc(150*var(--u)); height:calc(150*var(--u)); transform:rotate(-90deg); }
  .ring circle { fill:none; stroke-width:8; }
  .ring .track { stroke:var(--track); }
  .ring .fill { stroke-linecap:round; filter: drop-shadow(0 0 4px currentColor); }
  .ring-num { position:absolute; top:calc(48*var(--u)); left:0; right:0; font-size:calc(44*var(--u)); font-weight:650; }
  .ring-label { margin-top:calc(6*var(--u)); font-size:calc(17*var(--u)); color:var(--muted); font-weight:600; }
  .section { font-size:calc(15*var(--u)); letter-spacing:.12em; text-transform:uppercase; color:var(--muted); font-weight:700; margin-bottom:calc(14*var(--u)); }
  .note { font-size:calc(20*var(--u)); line-height:1.45; }
  .foot { margin-top:auto; font-size:calc(15*var(--u)); color:var(--muted); display:flex; justify-content:space-between; }
</style></head><body class="${esc(THEMES[theme] ? theme : "aurora")}"><div class="wrap">
  <div class="brand"><i></i>TEAMCRIBER${data?.team ? ` · ${esc(data.team)}` : ""}</div>
  <div class="card">
    <div class="hero">
      <div class="who"><small>${rankSource ? "This week's ranking" : "My performance"}</small><h1>${esc(who)}</h1></div>
      ${rankSource ? `<div class="rank"><b>#${rankSource.rank}</b><span>of ${num(rankSource.teamSize)} computers</span></div>` : ""}
    </div>
    <div class="motto">${esc(motto(rankSource?.rank, rankSource?.teamSize, today?.totals?.done || week?.totals?.done))}</div>
  </div>
  <div class="tiles">${tile(today, "Today")}${tile(week, "7 days")}${tile(by["15d"], "15 days")}${tile(month, "30 days")}</div>
  <div class="card"><div class="section">Speaking quality · 30 days</div><div class="rings">
    ${ring("Fluency", scores.fluency, "var(--accent)")}${ring("Proficiency", scores.proficiency, "var(--accent)")}${ring("Professional", scores.professionalism, "var(--accent)")}
  </div></div>
  ${note ? `<div class="card"><div class="section">Tip for you</div><div class="note">${esc(note)}</div></div>` : ""}
  <div class="foot"><span>Updated ${esc(time.format(now))}</span><span>${next ? `Next update ${esc(time.format(new Date(next)))}` : ""}</span></div>
</div></body></html>`;
}

/** Runs a PowerShell script (UTF-16 base64, so no quoting problems). Resolves with its output. */
function powershell(script, env = {}, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], {
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      code === 0 ? resolve(out.trim()) : reject(new Error((err.trim().split("\n").pop() || `PowerShell exited with ${code}`).slice(0, 200)));
    });
  });
}

const SCREEN_PS = String.raw`
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class TfDpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i); }'
[void][TfDpi]::SetProcessDPIAware()
Write-Output ("{0}x{1}" -f [TfDpi]::GetSystemMetrics(0), [TfDpi]::GetSystemMetrics(1))`;

const READ_PS = String.raw`
$d = Get-ItemProperty 'HKCU:\Control Panel\Desktop'
Write-Output ("{0}|{1}|{2}" -f $d.WallPaper, $d.WallpaperStyle, $d.TileWallpaper)`;

const SET_PS = String.raw`
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class TfWp { [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int SystemParametersInfo(int a, int b, string c, int d); }'
Set-ItemProperty 'HKCU:\Control Panel\Desktop' -Name WallpaperStyle -Value $env:TF_STYLE
Set-ItemProperty 'HKCU:\Control Panel\Desktop' -Name TileWallpaper -Value $env:TF_TILE
if ([TfWp]::SystemParametersInfo(20, 0, $env:TF_FILE, 3) -eq 0) { throw 'Windows did not accept the wallpaper.' }`;

export class Wallpaper {
  constructor(store, stats, { port, platform = process.platform } = {}) {
    this.store = store;
    this.stats = stats;
    this.port = port;
    this.platform = platform;
    this.dir = path.join(store.dir, "wallpaper");
    this.state = { busy: false, error: null, appliedAt: this.config.lastAppliedAt || 0 };
  }

  get config() {
    return { enabled: false, timesPerDay: 3, theme: "aurora", lastAppliedAt: 0, original: null, ...(this.store.config.wallpaper || {}) };
  }

  save(patch) {
    this.store.saveConfig({ wallpaper: { ...this.config, ...patch } });
  }

  view() {
    const c = this.config;
    return {
      supported: this.platform === "win32",
      enabled: c.enabled,
      timesPerDay: c.timesPerDay,
      theme: c.theme,
      themes: THEMES,
      appliedAt: c.lastAppliedAt,
      nextAt: c.enabled ? nextSlot(new Date(), c.timesPerDay) : 0,
      busy: this.state.busy,
      error: this.state.error,
    };
  }

  html(options = {}) {
    const c = this.config;
    return wallpaperHtml(this.stats.data, { theme: options.theme || c.theme, times: c.timesPerDay, name: this.store.config.deviceName });
  }

  start() {
    this.timer = setInterval(() => this.tick().catch(() => {}), CHECK_MS);
    this.timer.unref?.();
    // At sign-in the numbers come first (Stats refreshes after a few seconds), then the wallpaper.
    setTimeout(() => this.tick().catch(() => {}), 45_000).unref?.();
  }

  async tick() {
    const c = this.config;
    if (!c.enabled || this.state.busy || this.platform !== "win32") return;
    // After a failure, wait half an hour before trying again.
    if (Date.now() - (this.state.failedAt || 0) < 30 * 60_000) return;
    if (c.lastAppliedAt >= lastSlot(new Date(), c.timesPerDay)) return;
    await this.stats.refresh({ force: true }).catch(() => {});
    await this.apply();
  }

  /** Changes settings. Turning it on keeps a copy of the current wallpaper; turning it off restores it. */
  async update(patch) {
    const before = this.config;
    const next = {};
    if ([2, 3].includes(Number(patch.timesPerDay))) next.timesPerDay = Number(patch.timesPerDay);
    if (patch.theme !== undefined && THEMES[patch.theme]) next.theme = patch.theme;
    if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
    if (next.enabled === true && !before.enabled && this.platform !== "win32") throw new Error("The wallpaper works on Windows only.");
    this.save(next);
    if (next.enabled === true && !before.enabled) {
      await this.rememberOriginal();
      await this.apply();
    } else if (next.enabled === false && before.enabled) {
      await this.restore();
    } else if (this.config.enabled && (next.theme || next.timesPerDay)) {
      await this.apply();
    }
    return this.view();
  }

  async rememberOriginal() {
    if (this.config.original) return;
    try {
      const [file, style, tile] = (await powershell(READ_PS)).split("|");
      let copy = "";
      if (file && fs.existsSync(file) && !file.startsWith(this.dir)) {
        fs.mkdirSync(this.dir, { recursive: true });
        copy = path.join(this.dir, `original${path.extname(file) || ".jpg"}`);
        fs.copyFileSync(file, copy);
      }
      this.save({ original: { file: copy, style: style || "10", tile: tile || "0" } });
    } catch (error) {
      log(`Could not read the current wallpaper: ${error.message}`);
      this.save({ original: { file: "", style: "10", tile: "0" } });
    }
  }

  async restore() {
    const original = this.config.original;
    if (this.platform !== "win32") return;
    try {
      await powershell(SET_PS, { TF_FILE: original?.file && fs.existsSync(original.file) ? original.file : "", TF_STYLE: original?.style || "10", TF_TILE: original?.tile || "0" });
      log("The original wallpaper is back.");
    } catch (error) {
      log(`Could not restore the wallpaper: ${error.message}`);
    }
    this.save({ original: null });
    for (const name of fs.existsSync(this.dir) ? fs.readdirSync(this.dir) : []) if (name.startsWith("scores-")) fs.rmSync(path.join(this.dir, name), { force: true });
  }

  /** Photographs the wallpaper page with a Chromium browser at the screen's size and sets it as the desktop background. */
  async apply() {
    if (this.platform !== "win32") throw new Error("The wallpaper works on Windows only.");
    if (this.state.busy) return this.view();
    this.state.busy = true;
    this.state.error = null;
    try {
      const browsers = findBrowsers();
      if (!browsers.length) throw new Error("No Chromium browser (Edge, Chrome, Brave, Vivaldi, Opera, Dia) was found on this PC, so the wallpaper cannot be drawn.");
      let [width, height] = (await powershell(SCREEN_PS).catch(() => "1920x1080")).split("x").map((n) => parseInt(n, 10));
      if (!(width >= 640 && height >= 480)) [width, height] = [1920, 1080];
      fs.mkdirSync(this.dir, { recursive: true });
      // A new file name each time: Windows keeps showing a cached picture when the same path is set again.
      const file = path.join(this.dir, `scores-${Date.now()}.png`);
      const draw = (browser) => new Promise((resolve, reject) => {
        const child = spawn(browser, [
          "--headless=new", "--disable-gpu", "--hide-scrollbars", "--mute-audio", "--no-first-run", "--no-default-browser-check",
          "--disable-extensions", "--force-device-scale-factor=1", `--user-data-dir=${path.join(this.dir, "browser")}`,
          `--window-size=${width},${height}`, `--screenshot=${file}`, `http://127.0.0.1:${this.port}/wallpaper`,
        ], { windowsHide: true, stdio: "ignore" });
        const timer = setTimeout(() => child.kill(), 60_000);
        child.on("error", (e) => (clearTimeout(timer), reject(e)));
        child.on("close", () => (clearTimeout(timer), resolve()));
      });
      for (const browser of browsers) {
        await draw(browser).catch(() => {});
        if (fs.existsSync(file) && fs.statSync(file).size >= 5000) break;
      }
      if (!fs.existsSync(file) || fs.statSync(file).size < 5000) throw new Error("The browser could not draw the wallpaper.");
      await powershell(SET_PS, { TF_FILE: original?.file && fs.existsSync(original.file) ? original.file : "", TF_STYLE: original?.style || "10", TF_TILE: original?.tile || "0" });
      log("The original wallpaper is back.");
    } catch (error) {
      log(`Could not restore the wallpaper: ${error.message}`);
    }
    this.save({ original: null });
    for (const name of fs.existsSync(this.dir) ? fs.readdirSync(this.dir) : []) if (name.startsWith("scores-")) fs.rmSync(path.join(this.dir, name), { force: true });
  }

  /** Photographs the wallpaper page with a Chromium browser at the screen's size and sets it as the desktop background. */
  async apply() {
    if (this.platform !== "win32") throw new Error("The wallpaper works on Windows only.");
    if (this.state.busy) return this.view();
    this.state.busy = true;
    this.state.error = null;
    try {
      const browsers = findBrowsers();
      if (!browsers.length) throw new Error("No Chromium browser (Edge, Chrome, Brave, Vivaldi, Opera, Dia) was found on this PC, so the wallpaper cannot be drawn.");
      let [width, height] = (await powershell(SCREEN_PS).catch(() => "1920x1080")).split("x").map((n) => parseInt(n, 10));
      if (!(width >= 640 && height >= 480)) [width, height] = [1920, 1080];
      fs.mkdirSync(this.dir, { recursive: true });
      // A new file name each time: Windows keeps showing a cached picture when the same path is set again.
      const file = path.join(this.dir, `scores-${Date.now()}.png`);
      await new Promise((resolve, reject) => {
        const child = spawn(browser, [
          "--headless=new", "--disable-gpu", "--hide-scrollbars", "--mute-audio", "--no-first-run", "--no-default-browser-check",
          "--disable-extensions", "--force-device-scale-factor=1", `--user-data-dir=${path.join(this.dir, "browser")}`,
          `--window-size=${width},${height}`, `--screenshot=${file}`, `http://127.0.0.1:${this.port}/wallpaper`,
        ], { windowsHide: true, stdio: "ignore" });
        const timer = setTimeout(() => child.kill(), 60_000);
        child.on("error", (e) => (clearTimeout(timer), reject(e)));
        child.on("close", () => (clearTimeout(timer), resolve()));
      });
      if (!fs.existsSync(file) || fs.statSync(file).size < 5000) throw new Error("Edge could not draw the wallpaper.");
      await powershell(SET_PS, { TF_FILE: file, TF_STYLE: "10", TF_TILE: "0" });
      for (const name of fs.readdirSync(this.dir)) if (name.startsWith("scores-") && path.join(this.dir, name) !== file) fs.rmSync(path.join(this.dir, name), { force: true });
      this.save({ lastAppliedAt: Date.now() });
      log(`Wallpaper updated (${width}x${height}).`);
    } catch (error) {
      this.state.error = error.message;
      this.state.failedAt = Date.now();
      log(`Wallpaper not updated: ${error.message}`);
      throw error;
    } finally {
      this.state.busy = false;
    }
    return this.view();
  }
}
