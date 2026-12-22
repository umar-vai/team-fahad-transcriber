import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { env } from "./stubs/cloudflare-workers.mjs";
import { agentName, agentSheetCells, requeueShort, sheetCells, bdTimeMs, connectAccount, dueDay, getAccount, pumpAccount, retryFailed, syncNow, accountView, insertCall } from "../src/lib/smartcomm.ts";
import { callInsights, callbackList, callList, callTranscript, customerHistory, setCallbackDone, agentStats } from "../src/lib/callinsights.ts";
import { cleanInsight } from "../src/lib/gemini.ts";
import { rangeOf } from "../src/lib/analytics.ts";
import { wavFile } from "../src/lib/audiosplit.ts";

const MIGRATIONS = ["0001_init", "0002_drive_batches", "0003_auto_drive", "0004_auto_notion_toggle", "0005_auto_dashboard", "0006_bridge", "0007_bridge_link", "0008_bridge_personal", "0009_drive_accounts", "0010_workspaces", "0011_plans", "0012_bridge_analytics", "0013_join_codes", "0014_smartcomm", "0015_smartcomm_agents"];
const DAY = 86_400_000;
// 10:00 on 15 December 2026 in Bangladesh.
const NOW = Date.parse("2026-12-15T04:00:00Z");

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of MIGRATIONS) db.exec(readFileSync(new URL(`../migrations/${file}.sql`, import.meta.url), "utf8"));
  const wrap = (sql, args = []) => ({
    bind: (...values) => wrap(sql, values),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  db.prepare("INSERT INTO users (id, google_sub, email, created_at, last_login_at) VALUES ('u1','g1','a@b.c',1,1)").run();
  db.prepare("INSERT INTO workspaces (id, name, kind, created_at) VALUES ('sukun','Sukun Life','customer',1)").run();
  env.DB = { prepare: (sql) => wrap(sql), batch: async (list) => Promise.all(list.map((s) => s.run())) };
  env.SHEETS_SPREADSHEET_ID = undefined;
  env.GOOGLE_SERVICE_ACCOUNT_JSON = undefined;
  env.GEMINI_API_KEYS = "test-key";
  env.GEMINI_API_BASE = "https://gemini.test";
  return db;
}

/** 60 seconds of 8 kHz mono silence as a WAV file. */
const WAV = wavFile({ audioFormat: 1, channels: 1, sampleRate: 8000, bitsPerSample: 16, blockAlign: 2 }, new Uint8Array(8000 * 2 * 60));

const BANGLA = "আসসালামু আলাইকুম, আমি হিজামা সেবা সম্পর্কে জানতে চাই। আপনাদের দাম কত এবং কবে আসতে পারি জানাবেন। ".repeat(3);
const INSIGHT = {
  summary: "গ্রাহক হিজামার দাম জানতে চেয়েছেন।",
  customer_name: "রহিম",
  customer_need: "হিজামা করাতে চান",
  services: ["হিজামা", "রুকইয়া"],
  purpose: "new_inquiry",
  outcome: "interested",
  chance: 70,
  sentiment: "positive",
  price_objection: true,
  price_detail: "দাম একটু বেশি মনে হয়েছে",
  objections: ["timing"],
  lost_reason: "price",
  lost_detail: "দাম বেশি",
  callback: true,
  callback_reason: "অফার জানিয়ে আবার ফোন করুন",
  callback_priority: "high",
  next_step: "শুক্রবারে ফোন করুন",
  missed_opportunity: "অফার বলা হয়নি",
  agent: { greeting: 80, understanding: 70, knowledge: 90, selling: 60, politeness: 100, closing: 50, strength: "ভদ্র", improve: "বুকিং চাইতে হবে" },
};

/**
 * Fakes SmartComm (call list, recordings) and Gemini. `calls` is the list for every day; `audio` decides how a
 * recording link answers: "range" (206), "whole" (ignores Range) or "missing" (404).
 */
function fakeWorld({ calls = [], audio = "range", key = "good-key-1234", insight = INSIGHT } = {}) {
  const real = globalThis.fetch;
  const seen = { pages: 0, audio: 0, transcribe: 0, analyze: 0, urls: [] };
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    seen.urls.push(url);
    if (url.includes("/api/external/call-histories")) {
      seen.pages++;
      if ((init.headers?.authorization || "") !== `Bearer ${key}`) return new Response(JSON.stringify({ message: "Unauthenticated." }), { status: 401 });
      const params = new URL(url).searchParams;
      const day = params.get("from_datetime").slice(0, 10);
      const page = Number(params.get("page") || 1);
      const mine = calls.filter((c) => c.created_at.startsWith(day));
      const data = mine.slice((page - 1) * 2, page * 2);
      return new Response(JSON.stringify({ data, current_page: page, per_page: 2, total: mine.length, next_page_url: page * 2 < mine.length ? `${url}&page=${page + 1}` : null }));
    }
    if (url.startsWith("https://rec.test/")) {
      seen.audio++;
      if (audio === "missing" || url.includes("gone")) return new Response("Not Found", { status: 404 });
      const range = init.headers?.range?.match(/bytes=(\d+)-(\d+)/);
      if (audio === "range" && range) {
        const start = Number(range[1]);
        const end = Math.min(Number(range[2]) + 1, WAV.length);
        return new Response(WAV.slice(start, end), { status: 206, headers: { "content-type": "audio/wav", "content-range": `bytes ${start}-${end - 1}/${WAV.length}` } });
      }
      return new Response(WAV, { status: 200, headers: { "content-type": "audio/wav", "content-length": String(WAV.length) } });
    }
    if (url.includes("/models?")) return new Response(JSON.stringify({ models: [{ name: "models/gemini-test", supportedGenerationMethods: ["generateContent"] }] }));
    if (url.startsWith("https://gemini.test/")) {
      const body = String(init.body || "");
      let text;
      if (body.includes("inlineData")) {
        seen.transcribe++;
        text = JSON.stringify({ transcript: BANGLA, segments: [{ start_seconds: 0, end_seconds: 20, speaker: "Agent", text: BANGLA }] });
      } else {
        seen.analyze++;
        text = JSON.stringify(insight);
      }
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] }));
    }
    throw new Error(`Unexpected fetch ${url}`);
  };
  return { seen, restore: () => (globalThis.fetch = real) };
}

const rawCall = (id, at, extra = {}) => ({
  id, call_id: `c${id}`, customer_mobile_no: `0171000000${id % 10}`, agent_id: 1, agent_email: "rahim.ahmed@sukun.test",
  call_type: "incoming", status: "finished", created_at: at, call_start_time: at, call_end_time: at, duration: 120,
  audio_link: `https://rec.test/call-recording/${id}.wav`, ...extra,
});

test("Bangladesh times, due day and agent names", () => {
  assert.equal(bdTimeMs("2026-12-07 10:21:49"), Date.parse("2026-12-07T04:21:49Z"));
  assert.ok(Number.isNaN(bdTimeMs("yesterday")));
  // 00:10 in Bangladesh: yesterday is not due yet; 00:40: it is.
  assert.equal(dueDay(Date.parse("2026-12-14T18:10:00Z")), null);
  assert.equal(dueDay(Date.parse("2026-12-14T18:40:00Z")), "2026-12-14");
  assert.equal(agentName("rahim.ahmed@x.com"), "Rahim Ahmed");
  assert.equal(agentName(null), "No agent");
});

test("connect checks the key and queues the last 30 days", async () => {
  const db = setup();
  const world = fakeWorld();
  try {
    await assert.rejects(() => connectAccount("sukun", "u1", "wrong-key-0000", undefined, NOW), /did not accept this key/);
    await connectAccount("sukun", "u1", "good-key-1234", undefined, NOW);
    const days = db.prepare("SELECT day FROM smartcomm_days WHERE workspace_id = 'sukun' ORDER BY day").all().map((r) => r.day);
    assert.equal(days.length, 29);
    assert.equal(days[0], "2026-11-16");
    assert.equal(days.at(-1), "2026-12-14");
    const view = await accountView("sukun", NOW);
    assert.equal(view.connected, true);
    assert.equal(view.keyHint, "••••1234");
    assert.ok(!JSON.stringify(view).includes("good-key-1234"), "the key is never sent to the page");
  } finally {
    world.restore();
  }
});

test("a run lists every page, skips short calls, transcribes, analyzes and never adds a call twice", async () => {
  const db = setup();
  const calls = [
    rawCall(101, "2026-12-14 10:00:00"),
    rawCall(102, "2026-12-14 11:00:00", { duration: 12 }),
    rawCall(103, "2026-12-14 12:00:00", { agent_email: "karim@sukun.test", call_type: "outgoing" }),
    rawCall(104, "2026-12-14 13:00:00", { audio_link: "https://rec.test/gone.wav" }),
    rawCall(105, "2026-12-14 14:00:00", { audio_link: null }),
  ];
  const world = fakeWorld({ calls });
  try {
    await connectAccount("sukun", "u1", "good-key-1234", undefined, NOW);
    const account = await getAccount("sukun");
    const result = await pumpAccount(account, NOW, 10);
    assert.equal(result.error, undefined);
    assert.equal(result.done, 2);
    assert.equal(result.failed, 1);
    const rows = db.prepare("SELECT id, state, error, insight_state, outcome, history_id FROM smartcomm_calls ORDER BY id").all();
    assert.deepEqual(rows.map((r) => r.state), ["done", "skipped", "done", "failed", "skipped"]);
    assert.match(rows[1].error, /Shorter than 30/);
    assert.match(rows[3].error, /Recording not available/);
    assert.equal(rows[0].insight_state, "done");
    assert.equal(rows[0].outcome, "interested");
    const tx = db.prepare("SELECT * FROM transcriptions WHERE id = ?").get(rows[0].history_id);
    assert.equal(tx.workspace_id, "sukun");
    assert.equal(tx.source_type, "smartcomm");
    assert.equal(tx.user_id, "u1");
    assert.ok(tx.transcript.includes("হিজামা"));
    // Repeat: nothing new is added, nothing is transcribed again.
    db.prepare("UPDATE smartcomm_days SET state = 'pending' WHERE day = '2026-12-14'").run();
    const before = world.seen.transcribe;
    await pumpAccount(await getAccount("sukun"), NOW + 60_000, 10);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM smartcomm_calls").get().n, 5);
    assert.equal(world.seen.transcribe, before);
    // Failed recordings that SmartComm no longer has are not retried.
    assert.equal(await retryFailed("sukun", NOW), 0);
  } finally {
    world.restore();
  }
});

test("a recording server that ignores Range is read once and cut in memory", async () => {
  setup();
  const world = fakeWorld({ calls: [rawCall(201, "2026-12-14 09:00:00")], audio: "whole" });
  try {
    await connectAccount("sukun", "u1", "good-key-1234", undefined, NOW);
    const result = await pumpAccount(await getAccount("sukun"), NOW, 5);
    assert.equal(result.done, 1);
    assert.equal(world.seen.urls.filter((u) => u.startsWith("https://rec.test/")).length, 1);
  } finally {
    world.restore();
  }
});

test("insights: totals, services, reasons, call backs and agents", async () => {
  const db = setup();
  const calls = [
    rawCall(301, "2026-12-14 10:00:00"),
    rawCall(302, "2026-12-14 11:00:00", { agent_email: "karim@sukun.test" }),
  ];
  const world = fakeWorld({ calls });
  try {
    await connectAccount("sukun", "u1", "good-key-1234", undefined, NOW);
    await pumpAccount(await getAccount("sukun"), NOW, 5);
    db.prepare("UPDATE smartcomm_calls SET outcome = 'booked', chance = 100, callback = 0, lost_reason = 'none', price_objection = 0 WHERE id = 302").run();
    const range = rangeOf("2026-12-08", "2026-12-15", 7, NOW);
    const d = await callInsights("sukun", range);
    assert.equal(d.totals.transcribed, 2);
    assert.equal(d.totals.booked, 1);
    assert.equal(d.totals.conversion, 50);
    assert.equal(d.totals.callbacks, 1);
    assert.equal(d.totals.urgent, 1);
    assert.equal(d.totals.price, 1);
    assert.deepEqual(d.services.map((s) => [s.name, s.calls, s.booked]).sort(), [["রুকইয়া", 2, 1], ["হিজামা", 2, 1]].sort());
    assert.deepEqual(d.lostReasons, [{ key: "price", n: 1 }]);
    assert.ok(d.objections.some((o) => o.key === "price") && d.objections.some((o) => o.key === "timing"));
    assert.equal(d.daily.length, 8);
    assert.equal(d.hotLeads.length, 1);
    assert.equal(d.agents[0].name, "Karim", "the agent who booked ranks first");
    assert.equal(d.agents[0].conversion, 100);
    const only = await callInsights("sukun", range, { agent: "rahim.ahmed@sukun.test" });
    assert.equal(only.totals.transcribed, 1);

    const open = await callbackList("sukun", range);
    assert.equal(open.length, 1);
    assert.equal(open[0].customer_mobile, "01710000001");
    assert.ok(await setCallbackDone("sukun", 301, true, "a@b.c"));
    assert.equal((await callbackList("sukun", range)).length, 0);
    assert.equal((await callbackList("sukun", range, { done: true })).length, 1);
    assert.equal(await setCallbackDone("sukun", 302, true, "a@b.c"), false, "a call without a call back");

    const list = await callList("sukun", range, { q: "হিজামা" });
    assert.equal(list.items.length, 2);
    assert.deepEqual(list.items[0].services, ["হিজামা", "রুকইয়া"]);
    assert.equal((await callList("sukun", range, { outcome: "booked" })).items.length, 1);
    assert.equal((await agentStats("sukun", range)).length, 2);
  } finally {
    world.restore();
  }
});

test("sync now lists today so far without waiting for the night", async () => {
  const db = setup();
  const world = fakeWorld({ calls: [rawCall(401, "2026-12-15 08:00:00")] });
  try {
    await connectAccount("sukun", "u1", "good-key-1234", undefined, NOW);
    const r = await syncNow("sukun", NOW);
    assert.equal(r.today, 1);
    assert.equal(r.added, 1);
    assert.equal(db.prepare("SELECT state FROM smartcomm_calls WHERE id = 401").get().state, "done");
    const asked = world.seen.urls.filter((u) => u.includes("call-histories")).map((u) => new URL(u).searchParams.get("to_datetime"));
    assert.ok(asked.includes("2026-12-15 10:00:00"), "today is listed up to now (Bangladesh time)");
  } finally {
    world.restore();
  }
});

test("calls older than 30 days are listed as skipped", async () => {
  const db = setup();
  await insertCall({ workspace_id: "sukun", min_seconds: 30 }, rawCall(501, "2026-11-01 10:00:00"), NOW);
  assert.match(db.prepare("SELECT error FROM smartcomm_calls WHERE id = 501").get().error, /Older than 30 days/);
});

test("a wrong answer from the model becomes a safe insight", () => {
  const i = cleanInsight({ outcome: "maybe", chance: 400, objections: ["price", "weather"], services: [" Hijama ", "Hijama", ""], agent: { greeting: -5, knowledge: "90" } });
  assert.equal(i.outcome, "other");
  assert.equal(i.chance, 100);
  assert.deepEqual(i.objections, ["price"]);
  assert.equal(i.price_objection, true);
  assert.deepEqual(i.services, ["Hijama"]);
  assert.equal(i.agent.greeting, 0);
  assert.equal(i.agent.knowledge, 90);
  const booked = cleanInsight({ outcome: "booked", chance: 20, lost_reason: "price", lost_detail: "x" });
  assert.equal(booked.chance, 100);
  assert.equal(booked.lost_reason, "none");
});

test("customer history, one call's transcript and the agent's sheet row", async () => {
  const db = setup();
  // 311 and 321 are the same customer number (ends in 1), with two agents.
  const calls = [rawCall(311, "2026-12-13 10:00:00"), rawCall(321, "2026-12-14 11:00:00", { agent_email: "karim@sukun.test" }), rawCall(312, "2026-12-14 12:00:00")];
  const world = fakeWorld({ calls });
  try {
    await connectAccount("sukun", "u1", "good-key-1234", undefined, NOW);
    await pumpAccount(await getAccount("sukun"), NOW, 5);
    const h = await customerHistory("sukun", "01710000001");
    assert.equal(h.calls, 2);
    assert.deepEqual(h.items.map((r) => r.id), [321, 311], "newest first");
    assert.deepEqual(h.agents.sort(), ["Karim", "Rahim Ahmed"]);
    assert.equal(h.name, "রহিম");
    assert.equal((await customerHistory("other-team", "01710000001")).calls, 0, "never another team's calls");
    const text = await callTranscript("sukun", 311);
    assert.ok(text && text.length > 10);
    assert.equal(await callTranscript("other-team", 311), null);

    const row = db.prepare("SELECT * FROM smartcomm_calls WHERE id = 311").get();
    const all = sheetCells(row, "T");
    const mine = agentSheetCells(row, "T");
    assert.equal(mine.length, 14);
    assert.equal(mine[4], "01710000001");
    assert.equal(mine[11], row.agent_improve);
    assert.equal(mine[13], all[15]);
  } finally {
    world.restore();
  }
});

test("calls skipped as short are queued again when the minimum goes down", async () => {
  const db = setup();
  const world = fakeWorld({ calls: [rawCall(331, "2026-12-14 10:00:00", { duration: 20 }), rawCall(332, "2026-12-14 10:05:00", { duration: 8 })] });
  try {
    await connectAccount("sukun", "u1", "good-key-1234", undefined, NOW);
    await pumpAccount(await getAccount("sukun"), NOW, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM smartcomm_calls WHERE state = 'skipped'").get().n, 2);
    assert.equal(await requeueShort("sukun", 15, NOW), 1);
    assert.equal(db.prepare("SELECT state FROM smartcomm_calls WHERE id = 331").get().state, "queued");
    assert.equal(db.prepare("SELECT state FROM smartcomm_calls WHERE id = 332").get().state, "skipped");
  } finally {
    world.restore();
  }
});
