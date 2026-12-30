import test from "node:test";
import assert from "node:assert/strict";
import { lensMap, glassScript } from "../src/liquid-glass.js";
import { desktopFrame, transparency } from "../src/window-glass.js";
import { PAGE } from "../src/page.js";
import { wallpaperHtml } from "../src/wallpaper.js";

test("glass samples inward at the four edges, curves around corners and leaves the center flat", () => {
  const { w, pixels, scale } = lensMap(240, 120, 24);
  const at = (x, y) => Array.from(pixels.slice((y * w + x) * 4, (y * w + x) * 4 + 2));
  assert.ok(scale > 0);
  assert.deepEqual(at(120, 60), [128, 128]);
  assert.ok(at(0, 60)[0] > at(6, 60)[0] && at(6, 60)[0] > 128);
  assert.ok(at(239, 60)[0] < 128);
  assert.ok(at(120, 0)[1] > 128 && at(120, 119)[1] < 128);
  const [x, y] = at(8, 8);
  assert.equal(x, y);
  assert.ok(x > 128);
});

test("large panels use a bounded displacement texture", () => {
  const { w, h, pixels } = lensMap(3840, 2160, 28);
  assert.ok(w <= 800 && h <= 600);
  assert.equal(pixels.length, 4 * w * h);
});

test("the local window and enabled wallpaper embed the same self-contained glass renderer", () => {
  assert.ok(PAGE.includes(glassScript));
  assert.ok(wallpaperHtml(null, { glass: true }).includes(glassScript));
  assert.ok(!wallpaperHtml(null).includes(glassScript));
  const tuned = wallpaperHtml(null, { glass: true, look: { frost: 14, refraction: 96 } });
  assert.match(tuned, /data-frost="14" data-refraction="96"/);
  assert.doesNotMatch(PAGE, /saturate\(1[67]0%\)/);
  for (const [, source] of PAGE.matchAll(/<script>([\s\S]+?)<\/script>/g)) new Function(source);
});

test("the desktop surface can be fully clear without fading text or hiding caption buttons", () => {
  const frame = desktopFrame(true);
  assert.equal(frame.transparent, true);
  assert.equal(frame.frame, false);
  assert.equal(frame.backgroundColor, "#00000000");
  assert.ok(frame.titleBarOverlay.height > 0);
  assert.equal(transparency(undefined), 65);
  assert.equal(transparency(-1), 0);
  assert.equal(transparency(150), 100);
});
