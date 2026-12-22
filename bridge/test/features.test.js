import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Store } from "../src/store.js";
import { Recorder, mixRecording, recordingName } from "../src/recorder.js";
import { isRecording } from "../src/processor.js";
import { THEMES, Wallpaper, glassOn, lastSlot, nextSlot, wallpaperHtml } from "../src/wallpaper.js";

process.env.BRIDGE_QUIET = "1";
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bridge-feat-"));

const sample = {
  name: "Desk 4",
  team: "Sukun Life",
  periods: [
    { key: "today", label: "Today", totals: { done: 3, sent: 3, minutes: 20, fluency: 80, proficiency: 70, professionalism: 90 }, rank: 2, rankScore: 71, teamSize: 12 },
    { key: "7d", label: "7 days", totals: { done: 30, sent: 31, minutes: 200, fluency: 82, proficiency: 74, professionalism: 88 }, rank: 1, rankScore: 80, teamSize: 12 },
    { key: "15d", label: "15 days", totals: { done: 60, sent: 61, minutes: 400 }, rank: 3, rankScore: 66, teamSize: 12 },
    { key: "30d", label: "30 days", totals: { done: 120, sent: 125, minutes: 800, fluency: 81, proficiency: 75, professionalism: 87 }, rank: 3, rankScore: 65, teamSize: 12 },
  ],
  daily: [],
  notes: [{ note: "Speak a little slower <b>please</b>." }],
};

test("recording names are recognised as mic recordings", () => {
  const name = recordingName(new Date(2026, 11, 9, 8, 5, 3));
  assert.equal(name, "Mic recording 2026-12-09 08-05-03.mp3");
  assert.equal(isRecording(name), true);
  assert.equal(isRecording("call 1.mp3"), false);
});

test("wallpaper slots: last and next update times", () => {
  const at = (h, m = 0) => new Date(2026, 11, 9, h, m);
  assert.equal(lastSlot(at(10), 3), at(9).getTime());
  assert.equal(lastSlot(at(13, 30), 3), at(13).getTime());
  assert.equal(lastSlot(at(7), 3), new Date(2026, 11, 8, 18).getTime());
  assert.equal(nextSlot(at(10), 3), at(13).getTime());
  assert.equal(nextSlot(at(10), 2), at(17).getTime());
  assert.equal(nextSlot(at(19), 2), new Date(2026, 11, 10, 9).getTime());
});

test("wallpaper page shows rank, numbers and scores, escaped", () => {
  assert.ok(Object.keys(THEMES).length >= 5);
  for (const theme of Object.keys(THEMES)) {
    assert.match(wallpaperHtml(sample, { theme }), new RegExp(`class="${theme}"`));
    const html = wallpaperHtml(sample, { theme, name: "Desk <4>", now: new Date(2026, 11, 9, 10) });
    assert.match(html, /#1/);
    assert.match(html, /of 12/);
    assert.match(html, /Desk &lt;4&gt;/);
    assert.doesNotMatch(html, /<b>please<\/b>/);
    assert.match(html, />120</);
  }
  // No numbers yet (first start, offline): still a valid page.
  assert.match(wallpaperHtml(null, { name: "New PC" }), /New PC/);
});

test("wallpaper settings: enable is refused off Windows, theme and times are kept", async () => {
  const store = new Store(tmp());
  const wp = new Wallpaper(store, { data: sample }, { port: 1, platform: "linux" });
  await assert.rejects(() => wp.update({ enabled: true }), /Windows/);
  const view = await wp.update({ theme: "midnight", timesPerDay: 2 });
  assert.equal(view.theme, "midnight");
  assert.equal(view.timesPerDay, 2);
  assert.equal(view.enabled, false);
  await wp.update({ theme: "nope", timesPerDay: 7 });
  assert.equal(wp.view().theme, "midnight");
  assert.equal(wp.view().timesPerDay, 2);
});

test("recorder settings: clicks, folder and Windows-only switch", () => {
  const dir = tmp();
  const store = new Store(dir);
  store.saveConfig({ folder: dir });
  const rec = new Recorder(store, { platform: "linux", exe: path.join(dir, "missing.exe") });
  assert.equal(rec.view().supported, false);
  assert.equal(rec.view().folder, dir, "default folder is the watched folder");
  assert.throws(() => rec.update({ enabled: true }), /Windows/);
  rec.update({ single: "pause", double: "open" });
  assert.equal(rec.view().single, "pause");
  assert.equal(rec.view().double, "open");
  rec.update({ single: "explode" });
  assert.equal(rec.view().single, "pause");
  assert.throws(() => rec.update({ folder: path.join(dir, "nope") }), /does not exist/);
  const other = fs.mkdtempSync(path.join(dir, "rec-"));
  rec.update({ folder: other });
  assert.equal(rec.view().folder, other);
  assert.equal(rec.view().customFolder, true);
  assert.equal(rec.busy, false);
});

test("mic and computer sound are mixed into one MP3", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  const dir = tmp();
  const make = (name, freq, rate, channels) => {
    const file = path.join(dir, name);
    const run = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=${rate}:duration=2`, "-ac", String(channels), "-f", "f32le", file]);
    assert.equal(run.status, 0, String(run.stderr));
    return { path: file, format: "f32le", rate, channels };
  };
  const mic = make("mic.raw", 300, 48000, 1);
  const loop = make("loop.raw", 600, 44100, 2);
  const out = path.join(dir, "out", recordingName());
  await mixRecording([mic, loop, { path: path.join(dir, "empty.raw"), format: "f32le", rate: 48000, channels: 1 }], out);
  assert.ok(fs.statSync(out).size > 8000);
  assert.equal(fs.existsSync(`${out}.part`), false);
  const probe = spawnSync("ffmpeg", ["-v", "error", "-i", out, "-f", "null", "-"]);
  assert.equal(probe.status, 0);
  // Only the mic: still works.
  await mixRecording([mic, null], path.join(dir, "mic-only.mp3"));
  assert.ok(fs.statSync(path.join(dir, "mic-only.mp3")).size > 4000);
  await assert.rejects(() => mixRecording([], path.join(dir, "none.mp3")), /Nothing was recorded/);
});

test("wallpaper glass cards follow the glass switches, and drawing needs no outside browser", async () => {
  assert.doesNotMatch(wallpaperHtml(null, {}), /class="aurora glass"/);
  assert.match(wallpaperHtml(null, { glass: true }), /class="aurora glass"/);
  assert.equal(glassOn(undefined, "wallpaper"), false);
  assert.equal(glassOn({ enabled: true, places: {} }, "wallpaper"), true);
  assert.equal(glassOn({ enabled: true, places: { wallpaper: false } }, "wallpaper"), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp-"));
  const store = new Store(dir);
  store.saveConfig({ glass: { enabled: true, places: { wallpaper: true } } });
  const stats = { data: null, refresh: async () => {} };
  assert.match(new Wallpaper(store, stats, { port: 1 }).html(), /class="aurora glass"/);
  // Without the desktop app's drawing there is a clear message instead of looking for a browser.
  const plain = new Wallpaper(store, stats, { port: 1, platform: "win32" });
  await assert.rejects(() => plain.apply(), /drawn by the desktop app/);
  // With it, the page is drawn at the screen's size.
  const calls = [];
  const drawn = new Wallpaper(store, stats, { port: 9, platform: "win32", screenSize: () => ({ width: 2560, height: 1440 }), render: async (o) => calls.push(o) });
  await assert.rejects(() => drawn.apply(), /could not be drawn/);
  assert.deepEqual([calls[0].url, calls[0].width, calls[0].height], ["http://127.0.0.1:9/wallpaper", 2560, 1440]);
});
