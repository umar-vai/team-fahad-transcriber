/**
 * The mic recorder. A small always-on-top "island" at the top middle of the screen (TeamcriberIsland.exe, built from
 * bridge/island/Island.cs) records the microphone and the computer's own sound (WASAPI loopback) while it is on.
 * One click starts or stops, a double click pauses (both can be changed in the app). When a recording stops, the
 * two raw streams are mixed here with ffmpeg into one MP3 named "Mic recording <date time>.mp3" in the chosen folder
 * (by default the watched folder, so it is transcribed and scored like any other call).
 *
 * The island and this process talk through its standard input and output: one JSON command per line in, one
 * "<event> <json>" line out.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { APP_DIR, ffmpegPath } from "./paths.js";
import { RECORDING_PREFIX } from "./processor.js";
import { log } from "./log.js";

export const ACTIONS = { toggle: "Start or stop recording", pause: "Pause or resume", open: "Open the Bridge window", none: "Do nothing" };
const RAW_FORMATS = new Set(["f32le", "s16le", "s24le", "s32le"]);

export const islandPath = () => path.join(APP_DIR, "island", "TeamcriberIsland.exe");

const pad = (n) => String(n).padStart(2, "0");
export function recordingName(date = new Date()) {
  return `${RECORDING_PREFIX}${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}.mp3`;
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err = (err + d).slice(-3000)));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err.trim().split("\n").slice(-2).join(" ") || `ffmpeg exited with ${code}`))));
  });
}

/**
 * Mixes the raw microphone and computer-sound streams into one mono MP3 (64 kbit/s is plenty for speech).
 * A stream that is missing or empty is left out. Each stream: { path, format, rate, channels, bytes }.
 */
export async function mixRecording(streams, outFile) {
  const inputs = streams.filter((s) => s && RAW_FORMATS.has(s.format) && Number(s.rate) > 0 && Number(s.channels) > 0 && fs.existsSync(s.path) && fs.statSync(s.path).size > 0);
  if (!inputs.length) throw new Error("Nothing was recorded (no sound reached the recorder).");
  const args = ["-v", "error", "-nostdin", "-y"];
  for (const s of inputs) args.push("-f", s.format, "-ar", String(s.rate), "-ac", String(s.channels), "-i", s.path);
  const chains = inputs.map((_, i) => `[${i}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=mono[a${i}]`);
  const mix = inputs.length > 1
    ? `${inputs.map((_, i) => `[a${i}]`).join("")}amix=inputs=${inputs.length}:duration=longest:normalize=0,alimiter=limit=0.95[out]`
    : `[a0]anull[out]`;
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const temp = `${outFile}.part`;
  await runFfmpeg([...args, "-filter_complex", [...chains, mix].join(";"), "-map", "[out]", "-ac", "1", "-b:a", "64k", "-f", "mp3", temp]);
  fs.renameSync(temp, outFile);
  return outFile;
}

/** Moves a finished file into the folder (copy + delete when the folder is on another drive). */
function moveInto(file, folder) {
  const target = path.join(folder, path.basename(file));
  try {
    fs.renameSync(file, target);
  } catch {
    fs.copyFileSync(file, target);
    fs.rmSync(file, { force: true });
  }
  return target;
}

export class Recorder {
  constructor(store, { onOpen = () => {}, platform = process.platform, exe = islandPath() } = {}) {
    this.store = store;
    this.onOpen = onOpen;
    this.platform = platform;
    this.exe = exe;
    this.temp = path.join(store.dir, "recording");
    this.child = null;
    this.state = { running: false, recording: "idle", elapsed: 0, lastSaved: null, error: null, saving: false };
    this.restarts = 0;
  }

  get config() {
    return { enabled: false, folder: "", single: "toggle", double: "pause", ...(this.store.config.recorder || {}) };
  }

  /** The folder recordings go to: the chosen one, else the watched folder, else Documents. */
  folder() {
    const c = this.config;
    if (c.folder) return c.folder;
    if (this.store.config.folder) return this.store.config.folder;
    return path.join(process.env.USERPROFILE || process.env.HOME || this.store.dir, "Documents", "TEAMCRIBER Recordings");
  }

  view() {
    const c = this.config;
    return {
      supported: this.platform === "win32" && fs.existsSync(this.exe),
      enabled: c.enabled,
      folder: this.folder(),
      customFolder: Boolean(c.folder),
      single: c.single,
      double: c.double,
      actions: ACTIONS,
      ...this.state,
    };
  }

  update(patch) {
    const next = { ...this.config };
    if (patch.single !== undefined && ACTIONS[patch.single]) next.single = patch.single;
    if (patch.double !== undefined && ACTIONS[patch.double]) next.double = patch.double;
    if (patch.folder !== undefined) {
      const folder = String(patch.folder || "").trim();
      if (folder && !(fs.existsSync(folder) && fs.statSync(folder).isDirectory())) throw new Error("This folder does not exist on this PC.");
      next.folder = folder;
    }
    if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
    if (next.enabled && !this.view().supported) throw new Error(this.platform === "win32" ? "The recorder is missing. Update the Bridge app." : "The recorder works on Windows only.");
    this.store.saveConfig({ recorder: next });
    this.sync();
    return this.view();
  }

  /** Starts or stops the island to match the setting, and sends it the click settings. */
  sync() {
    const c = this.config;
    if (c.enabled && !this.child) this.launch();
    if (!c.enabled && this.child) {
      // A recording that is running is saved first; the island closes itself after "saved".
      this.send({ cmd: "quit" });
    }
    this.send({ cmd: "config", single: c.single, double: c.double });
  }

  start() {
    this.sync();
  }

  send(command) {
    try {
      this.child?.stdin.write(`${JSON.stringify(command)}\n`);
    } catch {}
  }

  /** Commands from the Bridge window. */
  command(cmd) {
    if (!this.child) throw new Error("Turn on the mic island first.");
    if (!["toggle", "pause", "stop"].includes(cmd)) throw new Error("Unknown command.");
    this.send({ cmd });
  }

  get busy() {
    return this.state.recording !== "idle" || this.state.saving;
  }

  launch() {
    if (!this.view().supported) return;
    fs.mkdirSync(this.temp, { recursive: true });
    const child = spawn(this.exe, ["--temp", this.temp, "--parent", String(process.pid)], { windowsHide: false, stdio: ["pipe", "pipe", "ignore"] });
    this.child = child;
    this.state.running = true;
    this.state.error = null;
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      for (const line of lines) this.onLine(line.trim());
    });
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      this.state.error = `The mic island could not start (${error.message}).`;
      log(this.state.error);
    });
    child.on("exit", (code) => {
      if (this.child === child) this.child = null;
      this.state.running = false;
      this.state.recording = "idle";
      // Still switched on: it crashed or was closed from the Task Manager. Start it again (a few times).
      if (this.config.enabled && code !== 0 && this.restarts < 5) {
        this.restarts++;
        log(`The mic island stopped (code ${code}). Starting it again.`);
        setTimeout(() => this.sync(), 3000).unref?.();
      }
    });
    this.send({ cmd: "config", single: this.config.single, double: this.config.double });
  }

  onLine(line) {
    if (!line) return;
    const space = line.indexOf(" ");
    const event = space < 0 ? line : line.slice(0, space);
    let data = {};
    try {
      data = space < 0 ? {} : JSON.parse(line.slice(space + 1));
    } catch {}
    if (event === "state") {
      this.state.recording = ["recording", "paused"].includes(data.state) ? data.state : "idle";
      this.state.elapsed = Number(data.elapsed) || 0;
      if (data.state === "recording") this.restarts = 0;
    } else if (event === "saved") {
      this.finish(data).catch(() => {});
    } else if (event === "error") {
      this.state.error = String(data.message || "The recorder had a problem.");
      log(`Mic island: ${this.state.error}`);
    } else if (event === "open") {
      this.onOpen();
    } else if (event === "log") {
      log(`Mic island: ${data.message}`);
    }
  }

  async finish(data) {
    this.state.saving = true;
    const streams = [data.mic, data.loop];
    try {
      const temp = path.join(this.temp, recordingName(new Date(Number(data.startedAt) || Date.now())));
      await mixRecording(streams, temp);
      const folder = this.folder();
      fs.mkdirSync(folder, { recursive: true });
      const file = moveInto(temp, folder);
      this.state.lastSaved = { file, at: Date.now(), seconds: Number(data.seconds) || 0 };
      this.state.error = null;
      log(`Recording saved: ${file}`);
    } catch (error) {
      this.state.error = `The recording could not be saved: ${error.message}`;
      log(this.state.error);
    } finally {
      for (const s of streams) if (s?.path) fs.rmSync(s.path, { force: true });
      this.state.saving = false;
    }
  }

  stop() {
    this.send({ cmd: "quit" });
  }
}
