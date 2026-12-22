/**
 * Builds the program folder of the desktop app (Windows), which Inno Setup then packs into TeamFahadBridge-Setup.exe:
 *   dist/stage/TeamFahadBridge.exe          Electron, renamed
 *   dist/stage/resources/app/               package.json, electron/, src/, bridge.ico (ffmpeg/ and island/ are added by the workflow)
 * Run after "npm install" in bridge/:  node scripts/stage.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BRIDGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STAGE = path.resolve(BRIDGE, "..", "dist", "stage");
const ELECTRON = path.join(BRIDGE, "node_modules", "electron", "dist");
const pkg = JSON.parse(fs.readFileSync(path.join(BRIDGE, "package.json"), "utf8"));

if (!fs.existsSync(path.join(ELECTRON, "electron.exe"))) throw new Error(`Electron for Windows was not found in ${ELECTRON}. Run npm install on Windows first.`);
fs.rmSync(STAGE, { recursive: true, force: true });
fs.cpSync(ELECTRON, STAGE, { recursive: true });
fs.renameSync(path.join(STAGE, "electron.exe"), path.join(STAGE, "TeamFahadBridge.exe"));
fs.rmSync(path.join(STAGE, "resources", "default_app.asar"), { force: true });

const app = path.join(STAGE, "resources", "app");
fs.mkdirSync(app, { recursive: true });
const { devDependencies, scripts, ...runtime } = pkg;
fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ ...runtime, scripts: {} }, null, 2));
fs.cpSync(path.join(BRIDGE, "src"), path.join(app, "src"), { recursive: true });
fs.cpSync(path.join(BRIDGE, "electron"), path.join(app, "electron"), { recursive: true });
fs.copyFileSync(path.join(BRIDGE, "windows", "bridge.ico"), path.join(app, "bridge.ico"));
fs.copyFileSync(path.join(BRIDGE, "windows", "bridge.ico"), path.join(STAGE, "bridge.ico"));

// The window, tray, shortcuts and the Apps list use bridge.ico; the program file keeps the Electron icon.
console.log(`Staged TEAMCRIBER Bridge ${pkg.version} (Electron ${JSON.parse(fs.readFileSync(path.join(BRIDGE, "node_modules", "electron", "package.json"), "utf8")).version}) in ${STAGE}`);
