import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { env, background } from "./stubs/cloudflare-workers.mjs";
import { authDevice, completeFile, createPairingCode, deviceView, failFile, linkDevice, redeemPairingCode, saveDevicePrefs, setLinkPin, renameDevice } from "../src/lib/bridge.ts";
import { adminUsage, deviceDetail, lastDays, mediaKind, myStats, rangeOf, rankDevices, teamStats } from "../src/lib/analytics.ts";
import { scorePending } from "../src/lib/scoring.ts";

const MIGRATIONS = ["0001_init", "0002_drive_batches", "0003_auto_drive", "0004_auto_notion_toggle", "0005_auto_dashboard", "0006_bridge", "0007_bridge_link", "0008_bridge_personal", "0009_drive_accounts", "0010_workspaces", "0011_plans", "0012_bridge_analytics"];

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
  env.DB = { prepare: (sql) => wrap(sql) };
  env.SHEETS_SPREADSHEET_ID = undefined;
  env.GOOGLE_SERVICE_ACCOUNT_JSON = undefined;
  env.GEMINI_API_KEYS = undefined;
  env.GEMINI_API_BASE = undefined;
  return db;
}

async function pair(name, team = "team-fahad") {
  const { code } = await createPairingCode("u1", team, name);
  const paired = await redeemPairingCode(code);
  return authDevice(new Request("https://x", { headers: { authorization: `Bearer ${paired.token}` } }));
}

const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
let fileNo = 0;
async function finish(device, { n = 40, seconds = 120, name } = {}) {
  fileNo++;
  return completeFile(device, {
    fingerprint: String(fileNo).padStart(32, "b"),
    name: name || `call-${fileNo}.mp3`,
    mtimeMs: Date.now(),
    duration: seconds,
    pieces: [{ offset: 0, duration: seconds, transcript: words(n), segments: [] }],
  });
}

/** A fake Gemini that returns fixed scores for any text request. */
function fakeGemini(scores) {
  const real = globalThis.fetch;
  env.GEMINI_API_KEYS = "test-key";
  env.GEMINI_API_BASE = "https://gemini.test";
  globalThis.fetch = async (url) => {
    if (String(url).includes("/models?")) return new Response(JSON.stringify({ models: [{ name: "models/gemini-test", supportedGenerationMethods: ["generateContent"] }] }));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(scores) }] }, finishReason: "STOP" }] }));
  };
  return () => {
    globalThis.fetch = real;
    env.GEMINI_API_KEYS = undefined;
  };
}

test("ranges are whole Bangladesh days and refuse more than 400 days", () => {
  const now = Date.parse("2026-12-09T20:00:00Z"); // 02:00 on 10 December in Bangladesh
  const week = lastDays(7, now);
  assert.equal(week.to, "2026-12-10");
  assert.equal(week.from, "2026-12-04");
  assert.equal(week.days, 7);
  assert.equal(week.end - week.start, 7 * 86_400_000);
  const swapped = rangeOf("2026-12-05", "2026-12-01", 7, now);
  assert.deepEqual([swapped.from, swapped.to, swapped.days], ["2026-12-01", "2026-12-05", 5]);
  assert.throws(() => rangeOf("2024-01-01", "2026-01-01"), /at most 400 days/);
  assert.equal(mediaKind("Call 1.MP4"), "video");
  assert.equal(mediaKind("call.m4a"), "audio");
});

test("balanced ranking: half quality, half workload; a PC without files is last", () => {
  const t = (done, minutes, fluency, proficiency) => ({ totals: { done, minutes, failed: 0, fluency, proficiency } });
  const ranked = rankDevices([
    { id: "busy", ...t(10, 100, 60, 60) },
    { id: "good", ...t(5, 50, 95, 95) },
    { id: "idle", ...t(0, 0, null, null) },
    { id: "noscore", ...t(10, 100, null, null) },
  ]);
  assert.deepEqual(ranked.map((r) => r.id), ["busy", "good", "noscore", "idle"]);
  assert.equal(ranked[0].rankScore, 80); // 0.5*60 + 0.5*100
  assert.equal(ranked[1].rankScore, 73); // 0.5*95 + 0.5*50 = 72.5, rounded
  assert.equal(ranked[2].rankScore, 50);
  assert.equal(ranked[3].rank, 4);
});

test("a new computer joins with the company code and its own name; names are unique per team and can change", async () => {
  setup();
  await setLinkPin("sukun", "u1", "SUKUN-2026");
  const joined = await linkDevice("SUKUN-2026", "new", "  Rahim   Desk ");
  assert.equal(joined.name, "Rahim Desk");
  await assert.rejects(() => linkDevice("SUKUN-2026", "new", "rahim desk"), /already called/);
  await assert.rejects(() => linkDevice("SUKUN-2026", "new", "x"), /at least 2 characters/);
  const device = await authDevice(new Request("https://x", { headers: { authorization: `Bearer ${joined.token}` } }));
  assert.equal(device.workspace_id, "sukun");
  const view = await deviceView(device);
  assert.equal(view.team, "Sukun Life");
  assert.equal(view.name, "Rahim Desk");

  await saveDevicePrefs(device, { name: "Karim" });
  assert.equal((await authDevice(new Request("https://x", { headers: { authorization: `Bearer ${joined.token}` } }))).name, "Karim");
  const other = await linkDevice("SUKUN-2026", "new", "Salma");
  await assert.rejects(() => renameDevice({ id: other.deviceId, kind: "team", workspace_id: "sukun" }, "KARIM"), /already called/);
});

test("finished files record minutes, audio or video and are scored in the background", async () => {
  const db = setup();
  const pc = await pair("PC-01");
  const restore = fakeGemini({ fluency: 80, proficiency: 70, professionalism: 90, note: "Greet the customer by name." });
  try {
    await finish(pc, { seconds: 600, name: "call.mp4" });
    await finish(pc, { n: 5 }); // too short to score
    await Promise.all(background.splice(0));
  } finally {
    restore();
  }
  const rows = db.prepare("SELECT media_kind, duration, source, score_state, score_overall, score_note FROM bridge_files ORDER BY created_at, rowid").all();
  assert.equal(rows[0].media_kind, "video");
  assert.equal(rows[0].duration, 600);
  assert.equal(rows[0].source, "folder");
  assert.equal(rows[0].score_state, "done");
  assert.equal(rows[0].score_overall, 80);
  assert.equal(rows[0].score_note, "Greet the customer by name.");
  assert.equal(rows[1].score_state, "skip");
});

test("scoring that fails stays queued for the cron, which scores it later", async () => {
  const db = setup();
  const pc = await pair("PC-01");
  await finish(pc); // no Gemini key: the background scoring fails
  await Promise.all(background.splice(0));
  assert.equal(db.prepare("SELECT score_state FROM bridge_files").get().score_state, null);
  const restore = fakeGemini({ fluency: 100, proficiency: 90, professionalism: 80, note: "" });
  try {
    assert.equal(await scorePending(), 1);
  } finally {
    restore();
  }
  assert.equal(db.prepare("SELECT score_overall FROM bridge_files").get().score_overall, 90);
});

test("team stats, PC detail, the app's own numbers with rank, and the admin summary", async () => {
  const db = setup();
  const a = await pair("Alpha");
  const b = await pair("Beta");
  await pair("Gamma");
  const restore = fakeGemini({ fluency: 90, proficiency: 90, professionalism: 90, note: "Well done." });
  try {
    await finish(a, { seconds: 300 });
    await finish(a, { seconds: 300, name: "rec.webm" });
    await finish(b, { seconds: 60 });
    await Promise.all(background.splice(0));
  } finally {
    restore();
  }
  await failFile(b, { fingerprint: "f".repeat(32), name: "broken.mp3", mtimeMs: Date.now(), error: "No audio" });
  // A file from 40 days ago is outside the 30 day numbers.
  db.prepare("UPDATE bridge_files SET created_at = ? WHERE device_id = ? AND status = 'done'").run(Date.now() - 40 * 86_400_000, b.id);

  const week = await teamStats("team-fahad", lastDays(7));
  assert.equal(week.pcs, 3);
  assert.equal(week.totals.done, 2);
  assert.equal(week.totals.failed, 1);
  assert.equal(week.totals.sent, 3);
  assert.equal(week.totals.video, 1);
  assert.equal(week.totals.minutes, 10);
  assert.equal(week.totals.overall, 90);
  assert.equal(week.daily.length, 7);
  assert.equal(week.daily.at(-1).done, 2);
  assert.equal(week.devices[0].name, "Alpha");
  assert.equal(week.devices[0].rank, 1);

  const detail = await deviceDetail(a.id, lastDays(30));
  assert.equal(detail.files.length, 2);
  assert.equal(detail.totals.done, 2);

  const mine = await myStats(b);
  assert.equal(mine.team, "Team Fahad");
  assert.deepEqual(mine.periods.map((p) => p.key), ["today", "7d", "15d", "30d"]);
  const today = mine.periods[0];
  assert.equal(today.teamSize, 3);
  assert.equal(today.totals.failed, 1);
  assert.equal(today.rank, 2);
  assert.equal(mine.daily.length, 30);

  const usage = await adminUsage(lastDays(30));
  const fahad = usage.teams.find((t) => t.id === "team-fahad");
  assert.equal(fahad.pcs, 3);
  assert.equal(fahad.bridge.done, 2);
  assert.equal(fahad.transcripts, 3); // History rows: the old one keeps its own date
  assert.equal(usage.teams.find((t) => t.id === "sukun").bridge.done, 0);
  assert.equal(usage.totals.pcs, 3);
});
