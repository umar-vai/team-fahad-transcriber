import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { env } from "./stubs/cloudflare-workers.mjs";
import { audioParts, downsampler, joinParts, joinText, LiveTranscriber, openPhrase, toBase64, toPcm16, withoutSilence } from "../src/scripts/live-engine.js";
import { createLiveSession, liveSetup, readLiveOptions } from "../src/lib/live.ts";
import { formatLiveText, sameWords } from "../src/lib/live-format.ts";
import { listenAgain } from "../src/lib/live-listen.ts";
import { PieceCutter } from "../src/scripts/audio.ts";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, what = "condition", ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await sleep(5);
  }
};
const LOUD = (steps = 1) => new Float32Array(800 * steps).fill(0.3);
const QUIET = (steps = 1) => new Float32Array(800 * steps);

/** A pretend Gemini. Tests decide what each connection answers. */
function gemini({ autoReady = true, limits = {}, getSession, ...options } = {}) {
  const sockets = [];
  class FakeSocket {
    constructor(url) {
      Object.assign(this, { url, readyState: 0, sent: [], steps: 0, first: null, ended: false });
      sockets.push(this);
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.();
      }, 1);
    }
    send(text) {
      const message = JSON.parse(text);
      this.sent.push(message);
      if (message.setup && autoReady) this.say({ setupComplete: {} });
      if (message.realtimeInput?.audio) this.steps++;
      if (message.realtimeInput?.audioStreamEnd) {
        this.ended = true;
        this.onEnd?.();
      }
    }
    // Gemini answers in binary frames.
    say(message) {
      this.onmessage?.({ data: new Blob([JSON.stringify(message)]) });
    }
    interim(text) {
      this.say({ serverContent: { interimInputTranscription: { text } } });
    }
    final(text) {
      this.say({ serverContent: { inputTranscription: { text } } });
    }
    drop() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code: 1006, reason: "" });
    }
    close() {
      this.drop();
    }
  }
  const attempts = [];
  const seen = [];
  const live = new LiveTranscriber({
    getSession: async (attempt) => {
      attempts.push(attempt);
      return getSession ? getSession(attempt) : { url: "wss://test", setup: { model: "m" }, format: true };
    },
    onText: (t) => seen.push(t),
    WebSocketImpl: FakeSocket,
    limits: { finishMs: 400, silentMs: 120, openMs: 300, retryMs: [0], ...limits },
    ...options,
  });
  return { live, sockets, attempts, seen };
}

test("speech before the connection is ready is kept and sent in order, setup first", async () => {
  const { live, sockets } = gemini();
  live.push(LOUD(3));
  await until(() => sockets[0]?.steps === 3, "buffered audio");
  assert.deepEqual(Object.keys(sockets[0].sent[0]), ["setup"]);
  const audio = sockets[0].sent[1].realtimeInput.audio;
  assert.equal(audio.mimeType, "audio/pcm;rate=16000");
  assert.equal(Buffer.from(audio.data, "base64").length, 1600, "50 ms of 16-bit audio");
  live.push(LOUD(1));
  assert.equal(sockets[0].steps, 4, "sent at once when connected");
  live.abort();
});

test("finished text is added at each pause; unfinished words are kept apart", async () => {
  const { live, sockets } = gemini();
  live.push(LOUD(2));
  await until(() => sockets[0]?.steps === 2);
  sockets[0].interim("ami um kal");
  await until(() => live.interim === "ami um kal");
  assert.equal(live.final, "");
  sockets[0].final("আমি কাল যাব।");
  await until(() => live.final === "আমি কাল যাব।");
  assert.equal(live.interim, "");
  sockets[0].interim("না পরশু");
  await until(() => live.interim === "না পরশু");
  sockets[0].final("না, পরশু যাব।");
  await until(() => live.final === "আমি কাল যাব। না, পরশু যাব।");
  live.abort();
});

test("exact text is added part by part", async () => {
  const { live, sockets } = gemini();
  await until(() => sockets[0]?.sent.length === 1);
  sockets[0].final("Hello there");
  sockets[0].final(", my friend.");
  sockets[0].final("How are you?");
  await until(() => live.final === "Hello there, my friend. How are you?");
  live.abort();
});

test("stopping waits for the last words, and keeps them even when no final text comes", async () => {
  const a = gemini();
  a.live.push(LOUD(2));
  await until(() => a.sockets[0]?.steps === 2);
  a.sockets[0].interim("last wor");
  a.sockets[0].onEnd = () => setTimeout(() => a.sockets[0].final("Last words."), 60);
  assert.equal(await a.live.finish(), "Last words.");

  const b = gemini();
  b.live.push(LOUD(2));
  await until(() => b.sockets[0]?.steps === 2);
  b.sockets[0].interim("never finished");
  assert.equal(await b.live.finish(), "never finished");
});

test("stopping is quick when everything is already written", async () => {
  const { live, sockets } = gemini({ limits: { finishMs: 5000 } });
  live.push(LOUD(2));
  await until(() => sockets[0]?.steps === 2);
  sockets[0].final("Done.");
  await until(() => live.final === "Done.");
  live.push(QUIET(20));
  const start = Date.now();
  assert.equal(await live.finish(), "Done.");
  assert.ok(Date.now() - start < 1200);
});

test("a short recording that stops before the connection is ready is still written", async () => {
  const { live, sockets } = gemini();
  live.push(LOUD(4));
  const done = live.finish();
  await until(() => sockets[0]?.ended);
  assert.equal(sockets[0].steps, 4);
  sockets[0].final("Yes.");
  assert.equal(await done, "Yes.");
});

test("after a dropped connection only the audio without a final text is sent again", async () => {
  const { live, sockets } = gemini();
  live.push(LOUD(10));
  live.push(QUIET(10));
  await until(() => sockets[0]?.steps === 20);
  sockets[0].final("First sentence.");
  await until(() => live.final);
  live.push(LOUD(5));
  sockets[0].interim("second");
  await until(() => live.interim === "second");
  sockets[0].drop();
  await until(() => sockets[1]?.steps >= 5, "audio on the new connection");
  assert.ok(sockets[1].steps <= 7, `only the open phrase again, got ${sockets[1].steps}`);
  assert.equal(live.interim, "second", "the words stay on the screen meanwhile");
  sockets[1].final("Second sentence.");
  await until(() => live.final === "First sentence.\n\nSecond sentence.");
  live.abort();
});

test("a connection that drops while finishing is replaced, so the end is not lost", async () => {
  const { live, sockets } = gemini({ limits: { finishMs: 1500 } });
  live.push(LOUD(6));
  await until(() => sockets[0]?.steps === 6);
  sockets[0].onEnd = () => sockets[0].drop();
  const done = live.finish();
  await until(() => sockets[1]?.ended && sockets[1].steps === 6);
  sockets[1].final("The end.");
  assert.equal(await done, "The end.");
});

test("a new connection takes over in a pause, and a late final text of the old one lands in its place", async () => {
  const { live, sockets } = gemini({ limits: { soft: 1, finishMs: 1500 } });
  await until(() => sockets[0]?.sent.length === 1);
  await sleep(10);
  live.push(LOUD(25));
  await until(() => sockets[1]?.sent.length === 1, "prepared connection");
  await sleep(10);
  live.push(LOUD(5));
  assert.equal(sockets[1].steps, 0, "not in the middle of a sentence");
  live.push(QUIET(14));
  assert.ok(sockets[0].ended && sockets[1].steps > 0);
  live.push(LOUD(3));
  sockets[1].final("Two.");
  await until(() => live.final === "Two.");
  sockets[0].final("One.");
  await until(() => live.final === "One.\n\nTwo.");
  live.abort();
});

test("when streaming never works, the audio goes to the fallback once, complete", async () => {
  const falls = [];
  const { live, attempts } = gemini({
    getSession: async () => {
      throw new Error("busy");
    },
    onFallback: (samples) => falls.push(samples),
  });
  live.push(LOUD(8));
  live.push(new Float32Array(300).fill(0.3));
  await until(() => falls.length === 1);
  assert.equal(falls[0].length, 8 * 800 + 300);
  assert.deepEqual(attempts, [0, 1, 2, 3, 4, 5], "each try may ask for other settings");
  live.push(LOUD(2));
  assert.equal(await live.finish(), "");
  assert.equal(falls.length, 1);
});

test("refused settings: the next variant is used, and later connections start with it", async () => {
  const { live, sockets, attempts } = gemini({ autoReady: false });
  live.push(LOUD(2));
  await until(() => sockets[0]?.sent.length === 1);
  sockets[0].drop();
  await until(() => sockets[1]?.sent.length === 1);
  sockets[1].say({ setupComplete: {} });
  await until(() => sockets[1].steps === 2);
  sockets[1].final("Works.");
  await until(() => live.final === "Works.");
  sockets[1].drop();
  await until(() => attempts.length === 3);
  assert.equal(attempts[1], 1);
  assert.ok(attempts[2] >= 1);
  live.abort();
});

test("a problem trying again cannot fix ends the recording with its message and keeps the text", async () => {
  const problems = [];
  const { live } = gemini({
    getSession: async () => {
      throw Object.assign(new Error("No minutes left."), { fatal: true });
    },
    onProblem: (e) => problems.push(e.message),
    onFallback: () => assert.fail("no fallback"),
  });
  await until(() => problems.length === 1);
  assert.deepEqual(problems, ["No minutes left."]);
  assert.equal(live.failed, true);
});

test("noise without words does not hold up stopping for long", async () => {
  const { live, sockets } = gemini({ limits: { finishMs: 5000 } });
  live.push(LOUD(3));
  await until(() => sockets[0]?.steps === 3);
  const start = Date.now();
  assert.equal(await live.finish(), "");
  assert.ok(Date.now() - start < 1500);
});

test("helpers: joining, phrases, samples", () => {
  assert.equal(joinText("Hello", ", world"), "Hello, world");
  assert.equal(joinText("আমি", "ভালো।"), "আমি ভালো।");
  assert.equal(joinText("ভালো", "।"), "ভালো।");
  assert.equal(joinParts(["One.", "Two and", "three."]), "One.\n\nTwo and three.");
  assert.equal(joinParts(["1. a\n2. b", "Next."]), "1. a\n2. b\n\nNext.");
  const loud = { loud: true };
  const quiet = { loud: false };
  const many = (step, n) => Array.from({ length: n }, () => step);
  assert.deepEqual(openPhrase([...many(loud, 9), ...many(quiet, 9)]), []);
  assert.equal(openPhrase([...many(loud, 9), ...many(quiet, 9), ...many(loud, 4)]).filter((s) => s.loud).length, 4);
  assert.equal(openPhrase(many(loud, 40)).length, 10);
  const lower = downsampler(48000);
  const out = [...lower(new Float32Array(4800).fill(0.5)), ...lower(new Float32Array(4800).fill(0.5))];
  assert.equal(out.length, 3200);
  assert.ok(out.every((v) => Math.abs(v - 0.5) < 1e-6));
  let total = 0;
  const odd = downsampler(44100);
  for (let i = 0; i < 100; i++) total += odd(new Float32Array(882)).length;
  assert.ok(Math.abs(total - 32000) <= 1, `2 seconds at 44.1 kHz gave ${total}`);
  assert.equal(toBase64(toPcm16(Float32Array.from([1, -1]))), Buffer.from([0xff, 0x7f, 0x00, 0x80]).toString("base64"));
});

test("the fallback cuts pieces at pauses with their place in the recording", () => {
  const pieces = [];
  const cutter = new PieceCutter((p) => pieces.push(p), 10);
  cutter.pushRecorded(toPcm16(LOUD(130)));
  cutter.pushRecorded(toPcm16(QUIET(12)));
  cutter.pushRecorded(toPcm16(LOUD(20)));
  cutter.flush();
  assert.equal(pieces.length, 2);
  assert.equal(pieces[0].offset, 10);
  assert.ok(Math.abs(pieces.reduce((t, p) => t + p.duration, 0) - 162 * 0.05) < 0.001);
});

test("the server makes a locked single-use token and never gives out the key", async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  Object.assign(env, { GEMINI_API_KEYS: "key-one-1234567,key-two-1234567", GEMINI_API_KEY: "" });
  try {
    globalThis.fetch = async (url, options) => {
      calls.push({ url: String(url), key: options.headers["x-goog-api-key"], body: JSON.parse(options.body) });
      if (calls.length === 1) return new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429 });
      return new Response(JSON.stringify({ name: "auth_tokens/abc" }));
    };
    const session = await createLiveSession(readLiveOptions({ mode: "smart", language: "Bangla (Bangladesh)", vocab: "TEAMCRIBER, Fahad" }));
    assert.equal(calls.length, 2, "the next key is tried when one is used up");
    assert.notEqual(calls[0].key, calls[1].key);
    assert.match(calls[1].url, /\/v1beta\/auth_tokens$/);
    const body = calls[1].body;
    assert.equal(body.uses, 1);
    assert.deepEqual(body.bidiGenerateContentSetup, session.setup);
    assert.deepEqual(session.setup.inputAudioTranscription, { mode: "VERBATIM", languageCodes: ["bn-BD"], customVocabulary: ["TEAMCRIBER", "Fahad"] });
    assert.equal(session.format, true);
    assert.equal(session.smart, false, "older apps would replace the text otherwise");
    assert.match(session.url, /^wss:\/\/generativelanguage\.googleapis\.com\/ws\/.*BidiGenerateContentConstrained\?access_token=auth_tokens%2Fabc$/);
    assert.ok(!JSON.stringify(session).includes("key-"));

    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429 });
    await assert.rejects(() => createLiveSession(readLiveOptions({})), (e) => e.status === 503 && /busy/.test(e.message));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("later attempts ask for less, and only styles that can be streamed are allowed", () => {
  const options = readLiveOptions({ mode: "detailed", language: "Bangla (Bangladesh)" });
  const [a, b, c, d] = [0, 1, 2, 3].map((attempt) => liveSetup({ ...options, attempt }).setup);
  assert.equal(a.inputAudioTranscription.mode, "VERBATIM");
  assert.ok(a.realtimeInputConfig);
  assert.deepEqual(b.inputAudioTranscription.languageCodes, ["bn"]);
  assert.equal(b.realtimeInputConfig, undefined);
  assert.equal(c.inputAudioTranscription.languageCodes, undefined);
  assert.notEqual(c.model, a.model);
  assert.deepEqual(d, a);
  assert.throws(() => readLiveOptions({ mode: "shayari" }), /does not work with live voice/);
  assert.throws(() => readLiveOptions({ language: "Klingon" }), /Unknown language/);
});

test("the Bridge app has an exact copy of the engine", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.equal(read("../../bridge/src/live-engine.js"), read("../src/scripts/live-engine.js"), "copy web/src/scripts/live-engine.js to bridge/src/live-engine.js");
});

test("a part is listened to a second time in a pause, and the rest after stopping", async () => {
  const asked = [];
  const { live, sockets } = gemini({
    limits: { listenSteps: 10 },
    listen: async (part) => {
      asked.push({ ...part, steps: part.samples.length / 800 });
      await sleep(20);
      return part.draft === "চকুলটা এলো কেন" ? "চুলটা এলো কেন?" : "ভালো আছি।";
    },
  });
  await until(() => sockets[0]?.sent.length === 1);
  await sleep(10);
  live.push(LOUD(10));
  live.push(QUIET(30));
  sockets[0].final("চকুলটা এলো কেন");
  await until(() => live.final === "চকুলটা এলো কেন", "the draft is shown at once");
  await until(() => live.final === "চুলটা এলো কেন?", "then the better text");
  assert.equal(asked[0].steps, 22, "long silence is left out");
  live.push(LOUD(4));
  sockets[0].interim("ভালো");
  await until(() => live.interim);
  assert.equal(live.text, "চুলটা এলো কেন? ভালো");
  sockets[0].onEnd = () => sockets[0].final("ভালো আসি");
  assert.equal(await live.finish(), "চুলটা এলো কেন?\n\nভালো আছি।");
  assert.equal(asked.length, 2);
  assert.equal(asked[1].draft, "ভালো আসি");
});

test("speech the stream did not notice at all is still written", async () => {
  const { live, sockets } = gemini({ listen: async ({ draft }) => (draft ? "wrong" : "Hello from far away.") });
  await until(() => sockets[0]?.sent.length === 1);
  live.push(new Float32Array(800 * 20).fill(0.03));
  assert.equal(await live.finish(), "Hello from far away.");
});

test("a second listening that fails or hangs never loses the draft", async () => {
  for (const listen of [async () => { throw new Error("busy"); }, () => new Promise(() => {}), async () => ""]) {
    const { live, sockets } = gemini({ limits: { listenMs: 60 }, listen });
    await until(() => sockets[0]?.sent.length === 1);
    live.push(LOUD(8));
    sockets[0].final("one two");
    await until(() => live.final);
    const started = Date.now();
    assert.equal(await live.finish(), "one two");
    assert.ok(Date.now() - started < 1500);
  }
});

test("audio sent again after a lost connection is listened to only once", async () => {
  let steps = 0;
  const { live, sockets } = gemini({ listen: async ({ samples, draft }) => ((steps += samples.length / 800), draft) });
  live.push(LOUD(10));
  live.push(QUIET(10));
  await until(() => sockets[0]?.steps === 20);
  sockets[0].final("First.");
  await until(() => live.final);
  live.push(LOUD(5));
  sockets[0].drop();
  await until(() => sockets[1]?.steps >= 5);
  sockets[1].onEnd = () => sockets[1].final("Second.");
  assert.equal(await live.finish(), "First.\n\nSecond.");
  assert.equal(steps, 25);
});

test("when Gemini falls silent in the middle of a sentence, a new connection hears it again", async () => {
  const { live, sockets } = gemini({ limits: { deafSteps: 10 } });
  await until(() => sockets[0]?.sent.length === 1);
  await sleep(10);
  live.push(LOUD(5));
  sockets[0].interim("one two");
  await until(() => live.interim);
  live.push(LOUD(12));
  await until(() => sockets[1]?.steps >= 17);
  assert.equal(live.interim, "one two");
  live.abort();
});

test("quiet speech is made louder, loud speech and silence are not", async () => {
  const peakOf = async (value) => {
    const { live, sockets } = gemini();
    live.push(new Float32Array(1600).fill(value));
    await until(() => sockets[0]?.steps === 2);
    live.abort();
    const pcm = Buffer.from(sockets[0].sent[2].realtimeInput.audio.data, "base64");
    return pcm.readInt16LE(800) / 32767;
  };
  assert.ok(Math.abs((await peakOf(0.05)) - 0.4) < 0.01);
  assert.ok(Math.abs((await peakOf(0.6)) - 0.6) < 0.01);
  assert.ok(Math.abs((await peakOf(0.005)) - 0.005) < 0.001);
});

test("helpers of the second listening", () => {
  const loud = { loud: true };
  const quiet = { loud: false };
  const many = (step, n) => Array.from({ length: n }, () => step);
  assert.equal(withoutSilence([...many(loud, 3), ...many(quiet, 50), ...many(loud, 3)], 5).length, 11);
  const parts = audioParts([...many(loud, 80), ...many(quiet, 4), ...many(loud, 60)], 100);
  assert.deepEqual(parts.map((p) => p.length), [83, 61]);
  assert.equal(joinParts(["1. a\n2. b", "3. c"]), "1. a\n2. b\n3. c");
});

test("the server's second listening checks the answer, tries the next model, and falls back to the draft", async () => {
  const real = globalThis.fetch;
  const before = env.GEMINI_API_KEYS;
  env.GEMINI_API_KEYS = "listen-key-1";
  const audio = Buffer.alloc(32000 * 10).toString("base64");
  const draft = "হ্যালো তুমি কি আমাকে শুনতে পারতেছো তাহলে কথা বলো না কেন চকুলটা এলো কেন";
  const good = "হ্যালো, তুমি কি আমাকে শুনতে পারতেছো? তাহলে কথা বলো না কেন? চুলটা এলো কেন?";
  const reply = (text) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }));
  try {
    const bodies = [];
    globalThis.fetch = async (url, init) => {
      bodies.push(JSON.parse(init.body));
      return bodies.length === 1 ? reply("I am a helpful assistant and I would love to help you with your question today, my friend.") : reply(good);
    };
    assert.deepEqual(await listenAgain({ audio, draft, mode: "smart", language: "Bangla (Bangladesh)" }), { text: good, heard: true });
    assert.equal(bodies.length, 2);
    const [sound, text] = bodies[0].contents[0].parts;
    assert.ok(!text.text.includes(draft));
    const wav = Buffer.from(sound.inlineData.data, "base64");
    assert.equal(wav.toString("latin1", 0, 4), "RIFF");
    assert.equal(wav.readUInt32LE(40), 320000);

    let n = 0;
    globalThis.fetch = async () => reply(n++ ? good : "হ্যালো, তুমি কি আমাকে শুনতে পারতেছো?");
    assert.equal((await listenAgain({ audio, draft })).text, good, "an unfinished answer is not used");
    globalThis.fetch = async () => reply("[no speech]");
    assert.deepEqual(await listenAgain({ audio, draft: "" }), { text: "", heard: false });
    let m = 0;
    globalThis.fetch = async () => reply(["হ্যালো, কেমন আছেন?", "ধন্যবাদ সবাইকে, আবার দেখা হবে।"][m++ % 2]);
    assert.equal((await listenAgain({ audio, draft: "" })).text, "", "noise: the models make up different things");
    globalThis.fetch = async () => reply(good);
    assert.equal((await listenAgain({ audio, draft: "" })).text, good, "far away speech");
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "quota per day" } }), { status: 429 });
    assert.deepEqual(await listenAgain({ audio, draft }), { text: draft, heard: false });
    await assert.rejects(listenAgain({ audio: "" }), /Empty audio/);
    await assert.rejects(listenAgain({ audio: Buffer.alloc(32000 * 91).toString("base64") }), /too long/);
  } finally {
    globalThis.fetch = real;
    env.GEMINI_API_KEYS = before;
  }
});

test("the word check accepts formatting and refuses answers and cuts", () => {
  const said = "হ্যালো হ্যালো হ্যালো তোমরা কি ভালো আছো নি সবাইর কাছে জামা কাপড় বিক্রি করা চরা মূল্যে";
  assert.ok(sameWords(said, "হ্যালো, হ্যালো, হ্যালো। তোমরা কি ভালো আছো নি? সবার কাছে জামাকাপড় বিক্রি করা চড়া মূল্যে।"));
  assert.ok(!sameWords(said, "আমি ভালো আছি, ধন্যবাদ! আপনাকে কীভাবে সাহায্য করতে পারি বলুন তো আজকে?"));
  assert.ok(!sameWords(said, `${said} আমি ভালো আছি ধন্যবাদ আপনাকে কীভাবে সাহায্য করতে পারি`));
  assert.ok(!sameWords(said, "হ্যালো।"));
});

test("the format request falls back to the next model and never fails", async () => {
  const real = globalThis.fetch;
  const before = env.GEMINI_API_KEYS;
  env.GEMINI_API_KEYS = "format-key-1";
  const models = [];
  const reply = (text) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }));
  try {
    globalThis.fetch = async (url, init) => {
      models.push(String(url).match(/models\/([^:]+)/)[1]);
      assert.match(init.body, /<speech>/);
      return models.length === 1 ? reply("Fine, thank you! How may I help you with that today, my friend?") : reply("Hello, how are you?");
    };
    assert.deepEqual(await formatLiveText("hello how are you"), { text: "Hello, how are you?", formatted: true });
    assert.equal(new Set(models).size, 2);
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "quota per day" } }), { status: 429 });
    assert.deepEqual(await formatLiveText("hello how are you"), { text: "hello how are you", formatted: false });
    await assert.rejects(formatLiveText("  "), /no text/);
  } finally {
    globalThis.fetch = real;
    env.GEMINI_API_KEYS = before;
  }
});

test("speech without a pause still gets its text, at a small gap between words", async () => {
  const { live, sockets } = gemini({ limits: { phraseSteps: 20 } });
  await until(() => sockets[0]?.sent.length === 1);
  await sleep(10);
  live.push(LOUD(30));
  sockets[0].interim("so many words");
  await until(() => live.interim);
  assert.ok(!sockets[0].ended, "not inside a word");
  live.push(QUIET(2));
  assert.ok(sockets[0].ended);
  live.push(LOUD(5));
  sockets[0].final("So many words");
  await until(() => live.final === "So many words");
  sockets[0].drop();
  await until(() => sockets[1]?.steps >= 5);
  assert.equal(sockets[1].steps, 5, "after a loss only the audio since then is sent again");
  live.abort();
});

test("words heard before a connection was lost are kept when the new one does not get through them in time", async () => {
  const { live, sockets } = gemini({ limits: { finishMs: 250 } });
  live.push(LOUD(6));
  await until(() => sockets[0]?.steps === 6);
  sockets[0].interim("one two three four five six");
  await until(() => live.interim);
  sockets[0].onEnd = () => sockets[0].drop();
  const done = live.finish();
  await until(() => sockets[1]?.ended);
  sockets[1].interim("one two");
  assert.equal(await done, "one two three four five six");
});
