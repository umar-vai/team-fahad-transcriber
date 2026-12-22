import test from "node:test";
import assert from "node:assert/strict";
import { env } from "./stubs/cloudflare-workers.mjs";
import { LinkJob } from "../src/batch/linkjob.ts";
import { expectedAac, makeMp4, serveFile } from "./helpers/mp4.mjs";

/** In-memory Durable Object storage with the calls LinkJob uses. */
function fakeStorage() {
  const data = new Map();
  let alarm = null;
  return {
    data,
    get alarm() { return alarm; },
    async get(key) { return structuredClone(data.get(key)); },
    async put(key, value) {
      if (typeof key === "object") for (const [k, v] of Object.entries(key)) data.set(k, structuredClone(v));
      else data.set(key, structuredClone(value));
    },
    async list({ prefix }) {
      return new Map([...data].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    async setAlarm(at) { alarm = at; },
    async getAlarm() { return alarm; },
    clearAlarm() { alarm = null; },
    async deleteAll() { data.clear(); },
  };
}

function fakeDb(rows) {
  return {
    prepare(sql) {
      return { bind: (...args) => ({ run: async () => rows.push({ sql, args }) }) };
    },
  };
}

function makeJob(rows) {
  const job = new LinkJob();
  job.ctx = { storage: fakeStorage() };
  job.env = { DB: fakeDb(rows) };
  return job;
}

async function runUntilFinished(job) {
  for (let i = 0; i < 20; i++) {
    const state = await job.ctx.storage.get("state");
    if (state?.status !== "running") return state;
    await job.alarm();
  }
  throw new Error("job did not finish");
}

test("a YouTube link job transcribes every clip on the server and saves one History row", async () => {
  env.GEMINI_API_KEYS = "key-one,key-two";
  env.GEMINI_API_BASE = "https://gemini.test";
  const seenStarts = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/models?")) {
      return new Response(JSON.stringify({ models: [{ name: "models/gemini-3.5-flash", supportedGenerationMethods: ["generateContent"] }] }));
    }
    const body = JSON.parse(init.body);
    const start = body.contents[0].parts[1].fileData && body.contents[0].parts[1].videoMetadata?.startOffset;
    seenStarts.push(start);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: `Part starting ${start}` }] } }] }));
  };
  try {
    const rows = [];
    const job = makeJob(rows);
    await job.start({
      id: "11111111-1111-1111-1111-111111111111",
      userId: "user-1",
      url: "https://www.youtube.com/watch?v=abcdefghijk",
      title: "Test video",
      duration: 900,
      mode: "smart",
      language: "English (US)",
      vocab: [],
      ranges: [{ start: 0, end: 300 }, { start: 300, end: 600 }, { start: 600, end: 900 }],
      createdAt: Date.now(),
    });
    assert.equal((await job.status("someone-else")), null);
    const state = await runUntilFinished(job);
    assert.equal(state.status, "done");
    assert.equal(seenStarts.length, 3);
    assert.equal(rows.length, 1);
    const transcript = rows[0].args[8];
    assert.equal(transcript, "Part starting 0s\n\nPart starting 300s\n\nPart starting 600s");
    const status = await job.status("user-1");
    assert.equal(status.done, 3);
    assert.equal(status.historyId, rows[0].args[0]);
  } finally {
    globalThis.fetch = original;
  }
});

const baseConfig = () => ({
  id: "22222222-2222-2222-2222-222222222222",
  userId: "user-1",
  url: "https://www.youtube.com/watch?v=abcdefghijk",
  title: "Long video",
  duration: 600,
  mode: "smart",
  language: "English (US)",
  vocab: [],
  ranges: [{ start: 0, end: 300 }, { start: 300, end: 600 }],
  createdAt: Date.now(),
});

test("a YouTube job whose parts keep timing out fails with a clear message instead of hanging", async () => {
  env.GEMINI_API_KEYS = "key-one,key-two";
  env.GEMINI_API_BASE = "https://gemini.test";
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/models?")) {
      return new Response(JSON.stringify({ models: [{ name: "models/gemini-3.5-flash", supportedGenerationMethods: ["generateContent"] }] }));
    }
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  };
  try {
    const rows = [];
    const job = makeJob(rows);
    await job.start(baseConfig());
    const state = await runUntilFinished(job);
    assert.equal(state.status, "failed");
    assert.match(state.error, /could not read this YouTube video in time/);
    assert.equal(rows.length, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test("checking a running job restarts it when its alarm was dropped", async () => {
  const job = makeJob([]);
  await job.start(baseConfig());
  job.ctx.storage.clearAlarm();
  assert.equal(await job.ctx.storage.getAlarm(), null);
  const status = await job.status("user-1");
  assert.equal(status.status, "running");
  assert.ok(await job.ctx.storage.getAlarm());
});

test("an MP4 link is transcribed from its sound only and saved under the job's own id", async () => {
  env.GEMINI_API_KEYS = "key-one,key-two";
  env.GEMINI_API_BASE = "https://gemini.test";
  const { bytes, pieces, duration } = makeMp4({ samples: 300 });
  const sent = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://files.example.com/")) return serveFile(bytes, init.headers);
    if (String(url).includes("/models?")) {
      return new Response(JSON.stringify({ models: [{ name: "models/gemini-3.5-flash", supportedGenerationMethods: ["generateContent"] }] }));
    }
    sent.push(JSON.parse(init.body).contents[0].parts.find((p) => p.inlineData).inlineData);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Hello from the video" }] } }] }));
  };
  try {
    const rows = [];
    const job = makeJob(rows);
    const url = "https://files.example.com/lesson.mp4";
    await job.start({ ...baseConfig(), url, title: "lesson", duration: null, ranges: [], file: { kind: "url", url }, sourceType: "link" });
    const state = await runUntilFinished(job);
    assert.equal(state.status, "done", state.error);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].mimeType, "audio/aac");
    assert.deepEqual(new Uint8Array(Buffer.from(sent[0].data, "base64")), expectedAac(pieces));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].args[0], baseConfig().id);
    assert.ok(rows[0].args.includes("link") && rows[0].args.includes("Hello from the video"));
    assert.ok(Math.abs((await job.status("user-1")).duration - duration) < 1);
  } finally {
    globalThis.fetch = original;
  }
});

test("a file link that is not a recording fails with a clear message and saves nothing", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response("<!doctype html><title>Sign in</title>", { headers: { "content-type": "text/html" } });
  try {
    const rows = [];
    const job = makeJob(rows);
    const url = "https://files.example.com/page";
    await job.start({ ...baseConfig(), url, duration: null, ranges: [], file: { kind: "url", url }, sourceType: "link" });
    const state = await runUntilFinished(job);
    assert.equal(state.status, "failed");
    assert.ok(state.error.length > 10);
    assert.equal(rows.length, 0);
  } finally {
    globalThis.fetch = original;
  }
});
