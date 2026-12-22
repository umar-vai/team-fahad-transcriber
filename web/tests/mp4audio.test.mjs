import test from "node:test";
import assert from "node:assert/strict";
import { isMp4, parseIndex, planMp4, probeMp4, readMp4Part } from "../src/lib/mp4audio.ts";
import { checkPublicUrl, fileSource, probeFile, readPart } from "../src/lib/filesource.ts";
import { expectedAac, makeMp4, serveFile } from "./helpers/mp4.mjs";

const reader = (bytes) => async (start, end) => bytes.slice(start, end);
const moovOf = (bytes) => bytes.subarray(Buffer.from(bytes).indexOf("moov") + 4);
/** Streams in small, uneven chunks, so sound pieces are split between chunks. */
const opener = (bytes, wholeFile) => async (start, end) => {
  let at = wholeFile ? 0 : start;
  const stop = wholeFile ? bytes.length : end;
  return {
    skip: wholeFile ? start : 0,
    body: new ReadableStream({
      pull(controller) {
        if (at >= stop) return controller.close();
        controller.enqueue(bytes.slice(at, Math.min(at + 33, stop)));
        at += 33;
      },
    }),
  };
};

test("the sound of an MP4 comes out as AAC, with the picture left out and the index at the end", async () => {
  const { bytes, pieces, duration } = makeMp4();
  assert.equal(isMp4(bytes), true);
  assert.equal(isMp4(new Uint8Array(20)), false);
  const { audio, parts } = await probeMp4(bytes.slice(0, 64), bytes.length, reader(bytes));
  assert.ok(Math.abs(audio.duration - duration) < 1e-9);
  assert.equal(parts.length, 1);
  const track = parseIndex(moovOf(bytes));
  for (const wholeFile of [false, true]) {
    const { data, mimeType } = await readMp4Part(track, parts[0], opener(bytes, wholeFile));
    assert.equal(mimeType, "audio/aac");
    assert.deepEqual(data, expectedAac(pieces));
  }
});

test("a long MP4 is cut into parts without losing or repeating any sound", async () => {
  const { bytes, pieces, duration } = makeMp4({ samples: 400 });
  const track = parseIndex(moovOf(bytes));
  const parts = planMp4(track, 3);
  assert.ok(parts.length >= 3);
  assert.ok(Math.abs(parts.reduce((sum, p) => sum + p.duration, 0) - duration) < 1e-6);
  const joined = [];
  for (const [i, part] of parts.entries()) {
    assert.equal(part.index, i);
    if (i) assert.equal(part.start, parts[i - 1].end);
    joined.push((await readMp4Part(track, part, opener(bytes, false))).data);
  }
  assert.deepEqual(new Uint8Array(Buffer.concat(joined)), expectedAac(pieces));
});

test("files whose sound cannot be read get a clear message", async () => {
  const probe = ({ bytes }) => probeMp4(bytes, bytes.length, reader(bytes));
  await assert.rejects(() => probe(makeMp4({ sound: false })), /no sound/);
  await assert.rejects(() => probe(makeMp4({ fragmented: true })), /fragmented/);
  await assert.rejects(() => probe(makeMp4({ format: "alac" })), /not supported here \(alac\)/);
  const { bytes } = makeMp4();
  const cut = bytes.slice(0, 600);
  await assert.rejects(() => probeMp4(cut, cut.length, reader(cut)), /damaged or not finished/);
});

test("a connection that closes early is an error, not a shorter transcript", async () => {
  const { bytes } = makeMp4();
  const track = parseIndex(moovOf(bytes));
  await assert.rejects(() => readMp4Part(track, { start: 0, end: 100 }, (start, end) => opener(bytes, false)(start, end - 40)), /connection closed/);
});

test("a direct link is followed through redirects, but never to a private address", async () => {
  const { bytes, pieces } = makeMp4();
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push(String(url));
    if (String(url).endsWith("/go")) return new Response(null, { status: 302, headers: { location: "https://cdn.example.com/a.mp4" } });
    if (String(url).endsWith("/bad")) return new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest" } });
    return serveFile(bytes, init.headers);
  };
  try {
    const source = await fileSource({ kind: "url", url: "https://example.com/go" });
    const { audio, parts } = await probeFile(source);
    const { data, mimeType } = await readPart(source, audio, parts[0]);
    assert.equal(mimeType, "audio/aac");
    assert.deepEqual(new Uint8Array(data), expectedAac(pieces));

    asked.length = 0;
    const bad = await fileSource({ kind: "url", url: "https://example.com/bad" });
    await assert.rejects(() => probeFile(bad), /public website/);
    assert.deepEqual(asked, ["https://example.com/bad"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("only normal public web addresses are accepted", () => {
  assert.equal(checkPublicUrl("https://example.com/a.mp3?x=1").hostname, "example.com");
  for (const bad of ["http://example.com/a.mp3", "https://localhost/a", "https://127.0.0.1/a", "https://2130706433/a", "https://[::1]/a", "https://intranet/a", "https://nas.local/a", "https://nas.local./a", "https://a:b@example.com/", "https://example.com:8443/", "file:///etc/passwd", "nothing"]) {
    assert.throws(() => checkPublicUrl(bad), /public/, bad);
  }
});
