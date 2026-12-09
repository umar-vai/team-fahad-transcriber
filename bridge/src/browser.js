import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/** Chromium browsers that can draw the wallpaper (headless screenshot). Paths are relative to Program Files or %LOCALAPPDATA%. */
export const BROWSER_PATHS = [
  "Microsoft\\Edge\\Application\\msedge.exe",
  "Google\\Chrome\\Application\\chrome.exe",
  "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
  "Vivaldi\\Application\\vivaldi.exe",
  "Programs\\Opera\\opera.exe",
  "Programs\\Opera GX\\opera.exe",
  "Chromium\\Application\\chrome.exe",
  "Programs\\Dia\\Dia.exe",
  "Dia\\Application\\Dia.exe",
  "The Browser Company\\Dia\\Application\\Dia.exe",
];

const APP_PATH_NAMES = ["msedge.exe", "chrome.exe", "brave.exe", "vivaldi.exe", "opera.exe", "Dia.exe", "chromium.exe"];

/** Pulls the .exe out of a registry "open" command such as: "C:\x\dia.exe" --single-argument %1 */
export function exeFromCommand(command) {
  if (!command) return null;
  const quoted = command.match(/^\s*"([^"]+\.exe)"/i);
  if (quoted) return quoted[1];
  const bare = command.match(/^\s*(\S+\.exe)\b/i);
  return bare ? bare[1] : null;
}

function reg(args) {
  try {
    return execFileSync("reg", args, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
  } catch {
    return "";
  }
}

function regDefault(output) {
  const m = output.match(/\(Default\)\s+REG_\w+\s+(.+)/i) || output.match(/\(Standardwert\)\s+REG_\w+\s+(.+)/i);
  return m ? m[1].trim() : null;
}

function expandEnv(value) {
  return value.replace(/%([^%]+)%/g, (all, name) => process.env[name] ?? all);
}

/** Every Chromium browser installed on this PC, best candidates first. */
export function findBrowsers() {
  const found = [];
  const add = (file) => {
    if (file && /\.exe$/i.test(file) && fs.existsSync(file) && !found.some((f) => f.toLowerCase() === file.toLowerCase())) found.push(file);
  };
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  for (const rel of BROWSER_PATHS) for (const root of roots) add(path.join(root, rel));
  for (const hive of ["HKCU", "HKLM"]) {
    for (const name of APP_PATH_NAMES) {
      const value = regDefault(reg(["query", `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`, "/ve"]));
      if (value) add(expandEnv(value.replace(/^"|"$/g, "")));
    }
  }
  // The browser the user set as default (this finds Dia and other browsers in unusual folders).
  const progId = (reg(["query", "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice", "/v", "ProgId"]).match(/ProgId\s+REG_\w+\s+(\S+)/i) || [])[1];
  if (progId) add(exeFromCommand(regDefault(reg(["query", `HKCR\\${progId}\\shell\\open\\command`, "/ve"]))));
  return found;
}

export function findBrowser() {
  return findBrowsers()[0] || null;
}
