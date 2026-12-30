/**
 * TEAMCRIBER Bridge desktop app (Electron). One program with its own window, tray icon and wallpaper drawing; it
 * needs no browser on the PC. The work itself (folder watcher, uploads, numbers, mic island) is the core in
 * ../src, started in this same process; the window shows the core's local page.
 *
 *   TeamFahadBridge.exe                     open the window
 *   TeamFahadBridge.exe --hidden            start in the tray only (Windows sign-in)
 *   TeamFahadBridge.exe teamcriber://join?code=ABCDE12345    open the window with a join code filled in
 */
import { setupDictation } from "./dictation.js";
import { ipcMain, app, BrowserWindow, Menu, Tray, dialog, nativeImage, nativeTheme, screen, shell } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(HERE, "..");
const PROTOCOL = "teamcriber";
const ICON = [path.join(APP_DIR, "bridge.ico"), path.join(APP_DIR, "windows", "bridge.ico")].find((f) => fs.existsSync(f));

let dictation;
let core = null;
let win = null;
let tray = null;
let quitting = false;
let glass = { enabled: false, places: {} };

const log = (...args) => import("../src/log.js").then((m) => m.log(args.join(" "))).catch(() => {});
process.on("uncaughtException", (error) => log(`Unexpected problem: ${error?.stack || error}`));
process.on("unhandledRejection", (error) => log(`Unexpected problem: ${error?.stack || error}`));

/** The join code in a teamcriber://join?code=... link (from the command line of a second start). */
function joinCodeIn(argv) {
  const link = argv.find((a) => typeof a === "string" && a.toLowerCase().startsWith(`${PROTOCOL}://`));
  if (!link) return null;
  try {
    const code = new URL(link).searchParams.get("code");
    return code ? code.replace(/[^A-Za-z0-9-]/g, "").slice(0, 20) : null;
  } catch {
    return null;
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const code = joinCodeIn(argv);
    showWindow(code);
  });
  start();
}

/** Acrylic window backgrounds need Windows 11 22H2 (build 22621) or newer. */
const ACRYLIC = process.platform === "win32" && Number(os.release().split(".")[2] || 0) >= 22621;

function pageUrl(joinCode) {
  return `http://127.0.0.1:${core.port}/${ACRYLIC ? "?acrylic=1" : ""}${joinCode ? `#join=${encodeURIComponent(joinCode)}` : ""}`;
}

const solidColor = () => (nativeTheme.shouldUseDarkColors ? "#0b1013" : "#f4f6f7");
const windowGlass = () => ACRYLIC && Boolean(glass.enabled && glass.places?.window !== false);

/** Windows 11 acrylic behind the whole window when the "Window background" glass is on. */
function applyGlass() {
  if (!win || win.isDestroyed()) return;
  const on = windowGlass();
  try {
    win.setBackgroundMaterial?.(on ? "acrylic" : "none");
  } catch {}
  win.setBackgroundColor(on ? "#00000000" : solidColor());
}

function createWindow(joinCode, hidden = false) {
  win = new BrowserWindow({
    width: 1140,
    height: 800,
    minWidth: 780,
    minHeight: 560,
    show: false,
    title: "TEAMCRIBER Bridge",
    icon: ICON,
    autoHideMenuBar: true,
    backgroundColor: windowGlass() ? "#00000000" : solidColor(),
    ...(windowGlass() ? { backgroundMaterial: "acrylic" } : {}),
    webPreferences: { preload: path.join(HERE, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false },
  });
  win.removeMenu();
  // Web links open in the person's browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (url.startsWith(`http://127.0.0.1:${core.port}/`)) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });
  // The core restarts during an update; try again until the page is there.
  win.webContents.on("did-fail-load", (_e, code, _d, url) => {
    if (code !== -3) setTimeout(() => win && !win.isDestroyed() && win.loadURL(url), 1500);
  });
  if (!hidden) win.once("ready-to-show", () => win.show());
  win.webContents.on("did-start-loading", () => dictation?.reset());
  win.webContents.on("render-process-gone", () => dictation?.reset());
  // Closing the window keeps the Bridge running in the tray.
  win.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });
  win.loadURL(pageUrl(joinCode));
}

function showWindow(joinCode = null) {
  if (!core) return;
  if (!win || win.isDestroyed()) return createWindow(joinCode);
  if (joinCode) win.webContents.executeJavaScript(`window.bridgeJoin && window.bridgeJoin(${JSON.stringify(joinCode)})`).catch(() => {});
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  const image = ICON ? nativeImage.createFromPath(ICON) : nativeImage.createEmpty();
  tray = new Tray(image);
  tray.setToolTip("TEAMCRIBER Bridge");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open TEAMCRIBER Bridge", click: () => showWindow() },
      { type: "separator" },
      { label: "Exit", click: () => quit() },
    ]),
  );
  tray.on("click", () => showWindow());
  tray.on("double-click", () => showWindow());
}

function quit() {
  dictation?.close();
  quitting = true;
  try {
    core?.stop();
  } catch {}
  tray?.destroy();
  setTimeout(() => app.exit(0), 400);
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Draws the wallpaper page into a PNG at the screen's size in an invisible window of the app's own engine.
 * No outside browser is needed, so it works the same on every PC.
 */
async function renderWallpaper({ url, width, height, file }) {
  const page = new BrowserWindow({
    show: false,
    width,
    height,
    useContentSize: true,
    frame: false,
    enableLargerThanScreen: true,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false },
  });
  let painted = null;
  page.webContents.on("paint", (_e, _dirty, image) => (painted = image));
  try {
    page.setContentSize(width, height);
    page.webContents.setFrameRate(10);
    await page.loadURL(url);
    await page.webContents.executeJavaScript("document.fonts ? document.fonts.ready.then(() => true) : true").catch(() => {});
    await delay(900);
    let image = await page.webContents.capturePage();
    if (image.isEmpty() && painted && !painted.isEmpty()) image = painted;
    if (image.isEmpty()) throw new Error("The wallpaper picture came out empty.");
    const size = image.getSize();
    if (size.width !== width || size.height !== height) image = image.resize({ width, height, quality: "best" });
    fs.writeFileSync(file, image.toPNG());
  } finally {
    page.destroy();
  }
}

/** The main screen's size in real pixels (Windows display scaling included). */
function screenSize() {
  const display = screen.getPrimaryDisplay();
  return { width: Math.round(display.size.width * display.scaleFactor), height: Math.round(display.size.height * display.scaleFactor) };
}

async function pickFolder() {
  const result = await dialog.showOpenDialog(win && !win.isDestroyed() ? win : undefined, { title: "Select the folder to watch", properties: ["openDirectory", "createDirectory"] });
  return { folder: result.canceled ? null : result.filePaths[0] || null };
}

async function start() {
  app.setAppUserModelId("com.teamfahad.bridge");
  // teamcriber:// links (the join link on the website) open this app.
  if (app.isPackaged) app.setAsDefaultProtocolClient(PROTOCOL);
  else app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1] || APP_DIR)]);
  await app.whenReady();
  const { startCore } = await import("../src/index.js");
  core = await startCore({
    openWindow: () => showWindow(),
    renderWallpaper,
    screenSize,
    pickFolder,
    openUrl: (url) => shell.openExternal(url),
    onGlass: (next) => {
      glass = next;
      applyGlass();
    },
  });
  if (!core) {
    // Port 47821 is taken: an old Bridge (before 2.0) is still running. Ask the person to restart Windows.
    dialog.showErrorBox("TEAMCRIBER Bridge", "Another copy of the Bridge is still running on this computer. Restart the computer, then open TEAMCRIBER Bridge again.");
    app.exit(0);
    return;
  }
  const { glassConfig } = await import("../src/ui.js");
  glass = glassConfig(core.store.config.glass);
  nativeTheme.on("updated", applyGlass);
  createTray();
  if (process.platform === "win32") {
    dictation = setupDictation({
      ipcMain, store: core.store, exe: path.join(APP_DIR, "island", "Dictation.exe"),
      window: () => win && !win.isDestroyed() ? win : null, origin: new URL(pageUrl()).origin,
    });
  }
  // Build check (Windows workflow): draw the wallpaper page once into this file, without setting it.
  if (process.env.BRIDGE_SMOKE_WALLPAPER) {
    renderWallpaper({ url: `http://127.0.0.1:${core.port}/wallpaper?glass=1`, width: 1920, height: 1080, file: process.env.BRIDGE_SMOKE_WALLPAPER })
      .then(() => log("Smoke test: wallpaper drawn."))
      .catch((error) => log(`Smoke test: wallpaper failed: ${error.message}`));
  }
  const hidden = process.argv.includes("--hidden");
  const code = joinCodeIn(process.argv);
  if (!hidden || code || !core.store.paired) showWindow(code);
  else if (core.store.config.voiceKeys?.length) createWindow(null, true);
}

app.on("window-all-closed", () => {
  // Keep running in the tray.
});
app.on("before-quit", () => {
  dictation?.close();
  quitting = true;
});
