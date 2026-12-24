/**
 * TEAMCRIBER Bridge core: the folder watcher, uploads, numbers, wallpaper, mic island and the local page the window
 * shows. The desktop app (electron/main.js) starts it with startCore() and adds the window, the tray icon and the
 * wallpaper drawing. For development it also runs on plain Node:
 *   node src/index.js          run (the first process supervises a worker process; open http://127.0.0.1:47821)
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Api } from "./api.js";
import { Bridge } from "./bridge.js";
import { log } from "./log.js";
import { VERSION } from "./paths.js";
import { Store } from "./store.js";
import { Updater } from "./updater.js";
import { UI_PORT, startUi } from "./ui.js";
import { Stats } from "./stats.js";
import { Wallpaper } from "./wallpaper.js";
import { Recorder } from "./recorder.js";

const self = fileURLToPath(import.meta.url);

/**
 * Starts everything except the window. Hooks from the desktop app:
 *   openWindow()               show the app window (the island's "open" action)
 *   renderWallpaper(opts)      draw the wallpaper page to a PNG file (no outside browser needed)
 *   screenSize()               the main screen's size in real pixels
 *   onGlass(glass)             the glass settings changed
 *   openUrl(url), pickFolder() open a web page, show the folder dialog
 * Resolves with the parts, or null when another copy is already running.
 */
export async function startCore(hooks = {}) {
  const store = new Store();
  const api = new Api(store, VERSION);
  const bridge = new Bridge(store, api);
  const stats = new Stats(store, api);
  const wallpaper = new Wallpaper(store, stats, { port: UI_PORT, render: hooks.renderWallpaper, screenSize: hooks.screenSize });
  const recorder = new Recorder(store, { onOpen: () => hooks.openWindow?.() });
  let server;
  // Updates install by themselves, but never in the middle of a file or a recording.
  const updater = new Updater(VERSION, { autoInstall: () => store.config.autoUpdate !== false && bridge.status.phase !== "working" && !recorder.busy && !server?.liveActive() });
  try {
    server = await startUi(bridge, store, { updater, stats, wallpaper, recorder, onGlass: hooks.onGlass, openUrl: hooks.openUrl, pickFolder: hooks.pickFolder });
  } catch (error) {
    if (error.code === "EADDRINUSE") {
      log("The bridge is already running on this PC.");
      return null;
    }
    throw error;
  }
  log(`TEAMCRIBER Bridge ${VERSION} started. Page: http://127.0.0.1:${UI_PORT}`);
  updater.start();
  stats.start();
  wallpaper.start();
  recorder.start();
  bridge.loop().catch((error) => log(`The bridge loop stopped: ${error?.stack || error}`));
  const stop = () => {
    bridge.stop();
    recorder.stop();
    server.close();
  };
  return { store, api, bridge, stats, wallpaper, recorder, updater, server, stop, port: UI_PORT };
}

function supervise() {
  const start = () => {
    const child = spawn(process.execPath, [self, "--worker", ...process.argv.slice(2).filter((a) => a !== "--worker")], { stdio: "inherit", windowsHide: true });
    child.on("exit", (code) => {
      if (code === 0) return process.exit(0);
      log(`The bridge stopped (code ${code}). Starting it again in 5 seconds.`);
      setTimeout(start, 5000);
    });
  };
  start();
}

async function work() {
  process.on("uncaughtException", (error) => log(`Unexpected problem: ${error?.stack || error}`));
  process.on("unhandledRejection", (error) => log(`Unexpected problem: ${error?.stack || error}`));
  const core = await startCore();
  if (!core) process.exit(0);
}

// Only when run directly with Node (not when the desktop app imports this file).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--worker") || process.env.BRIDGE_NO_SUPERVISOR) await work();
  else supervise();
}
