import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./helpers/d1.mjs";
import { env } from "./stubs/cloudflare-workers.mjs";
import * as plans from "../src/lib/plans.ts";
import { contains, safeNext } from "../src/lib/http.ts";
import { cleanSegments, listHistory } from "../src/lib/history.ts";
import { mayUseSharedExports } from "../src/lib/workspaces.ts";
import { assertMaySend, createPairingCode, redeemPairingCode } from "../src/lib/bridge.ts";
import { GET as teamTranscripts } from "../src/pages/api/auto/transcripts.ts";
import * as members from "../src/pages/api/auto/members.ts";
import * as requests from "../src/pages/api/admin/requests.ts";
import * as planUsers from "../src/pages/api/admin/plan-users.ts";
import * as workspaces from "../src/pages/api/admin/workspaces.ts";
import * as entry from "../src/pages/api/history/[id].ts";
import * as history from "../src/pages/api/history/index.ts";

const rahim = { id: "u1", email: "rahim@example.com" };
const karim = { id: "u2", email: "karim@example.com" };
const boss = { id: "u3", email: "boss@example.com" };

function setup() {
  const d1 = fakeD1();
  env.DB = d1;
  env.ADMIN_EMAILS = boss.email;
  for (const u of [rahim, karim, boss]) d1.db.prepare("INSERT INTO users (id, google_sub, email, created_at, last_login_at) VALUES (?, ?, ?, 1, 1)").run(u.id, u.id, u.email);
  d1.db.prepare("UPDATE plans SET minutes_month = 60, max_file_minutes = 30 WHERE is_default = 1").run();
  return d1;
}
let made = 0;
function transcript(d1, user, { minutes = 10, workspace = null, title = "Call", text = "hello", at = Date.now(), source = "upload", id = `t${++made}`, mode = "smart" } = {}) {
  d1.db.prepare("INSERT INTO transcriptions (id, user_id, title, source_type, mode, language, duration, transcript, created_at, workspace_id) VALUES (?, ?, ?, ?, ?, 'x', ?, ?, ?, ?)")
    .run(id, user.id, title, source, mode, minutes * 60, text, at, workspace);
  return id;
}
/** Calls an API route the way Astro does. */
async function api(route, user, { url = "/", body, params = {} } = {}) {
  const response = await route({
    locals: { user, isAdmin: user === boss }, params, url: new URL(url, "https://x.test"),
    request: new Request(new URL(url, "https://x.test"), body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json() };
}

test("limits do nothing until an admin switches them on, and never stop admins", async () => {
  const d1 = setup();
  transcript(d1, rahim, { minutes: 70 });
  transcript(d1, boss, { minutes: 70 });
  await plans.requireMinutes("u1", 600);
  const usage = await plans.accountUsage(rahim);
  assert.deepEqual([usage.used, usage.limit, usage.left, usage.enforced], [70, 60, 0, false]);
  await plans.setLimits(true, boss.email);
  await assert.rejects(() => plans.requireMinutes("u1", 600), (e) => e.status === 402 && /used all 60 minutes/.test(e.message));
  await plans.requireMinutes("u3", 600);
  await plans.setLimits(false, boss.email);
  await plans.requireMinutes("u1", 600);
});

test("a file must fit the plan's longest file and the minutes that are left; team work and last month do not count", async () => {
  const d1 = setup();
  await plans.setLimits(true, boss.email);
  transcript(d1, rahim, { minutes: 45 });
  transcript(d1, rahim, { minutes: 500, workspace: "team-fahad" });
  transcript(d1, rahim, { minutes: 500, at: plans.monthStart() - 1 });
  assert.equal(await plans.limitProblem("u1", 15 * 60), null);
  assert.match(await plans.limitProblem("u1", 20 * 60), /needs 20 minutes and your .* plan has 15 left/);
  assert.match(await plans.limitProblem("u1", 40 * 60), /takes files of up to 30 minutes/);
  assert.equal(await plans.limitProblem("u1"), null);
});

test("deleting transcripts keeps their minutes, and nobody can delete someone else's", async () => {
  const d1 = setup();
  const mine = transcript(d1, rahim, { minutes: 20 });
  const old = transcript(d1, rahim, { minutes: 30, at: plans.monthStart() - 1 });
  const other = transcript(d1, karim, { minutes: 5 });
  const team = transcript(d1, rahim, { minutes: 5, workspace: "team-fahad" });
  assert.equal(await plans.deletePersonalTranscripts("u1", [mine, old, other, team]), 2);
  assert.equal(await plans.minutesUsed("u1"), 20);
  assert.equal(d1.db.prepare("SELECT COUNT(*) AS n FROM transcriptions").get().n, 2);
  const second = transcript(d1, rahim, { minutes: 7 });
  assert.equal((await api(entry.DELETE, rahim, { params: { id: second } })).status, 200);
  assert.equal(await plans.minutesUsed("u1"), 27);
});

test("a plan request is one per person, and accepting it turns the plan on until the end of that day", async () => {
  const d1 = setup();
  await assert.rejects(() => plans.requestPlan("u1", { plan: "nope" }), /Choose a plan/);
  await plans.requestPlan("u1", { plan: "pro", phone: "017" });
  await plans.requestPlan("u1", { plan: "team", period: "year" });
  assert.equal(await plans.openRequestCount(), 1);
  const open = await plans.latestRequest("u1");
  assert.deepEqual([open.plan_id, open.period], ["team", "year"]);
  assert.equal((await api(requests.POST, rahim, { body: { id: open.id, action: "approve" } })).status, 403);
  assert.equal((await api(requests.POST, boss, { body: { id: open.id, action: "approve", expiresAt: "2020-01-01" } })).status, 400);
  const day = new Date(Date.now() + 6 * 3600_000).toISOString().slice(0, 10);
  assert.equal((await api(requests.POST, boss, { body: { id: open.id, action: "approve", expiresAt: day, note: "bKash" } })).status, 200);
  const { plan, assignment } = await plans.accountUsage(rahim);
  assert.equal(plan.id, "team");
  assert.equal(assignment.expires_at, Date.parse(`${day}T23:59:59.999+06:00`));
  assert.equal((await api(requests.POST, boss, { body: { id: open.id, action: "decline" } })).status, 404);
  assert.equal(await plans.openRequestCount(), 0);
  // Changing only the plan in the table keeps the end date and the note.
  await api(planUsers.POST, boss, { body: { email: rahim.email, plan: "pro", keep: true } });
  const row = d1.db.prepare("SELECT * FROM user_plans").get();
  assert.deepEqual([row.plan_id, row.expires_at, row.note], ["pro", assignment.expires_at, "bKash"]);
});

test("sign-in never sends people to another website", () => {
  assert.equal(safeNext("/account?plan=pro#upgrade"), "/account?plan=pro#upgrade");
  for (const bad of ["//evil.com", "/\\evil.com", "/\t/evil.com", "https://evil.com", "javascript:alert(1)", "", null]) assert.equal(safeNext(bad), "/");
});

test("search finds long Bangla text and treats % and _ as plain text", async () => {
  const d1 = setup();
  const sentence = "আমরা আগামীকাল সকালে ঢাকা থেকে চট্টগ্রাম যাবো";
  transcript(d1, rahim, { text: `শুরু ${sentence} শেষ`, title: "Trip" });
  transcript(d1, rahim, { text: "Discount 50% today", title: "Sale", source: "youtube" });
  transcript(d1, karim, { text: sentence });
  assert.ok(!contains("title").includes("LIKE"));
  assert.deepEqual((await listHistory("u1", { q: sentence })).items.map((i) => i.title), ["Trip"]);
  assert.deepEqual((await listHistory("u1", { q: "50%" })).items.map((i) => i.title), ["Sale"]);
  assert.equal((await listHistory("u1", { q: "%" })).total, 1);
  assert.equal((await listHistory("u1", { q: "DISCOUNT" })).total, 1);
  assert.equal((await listHistory("u1", { source: "youtube" })).total, 1);
});

test("History pages hold every transcript once, and team transcripts page through equal times", async () => {
  const d1 = setup();
  for (let i = 0; i < 130; i++) {
    transcript(d1, rahim, { at: 1000 });
    transcript(d1, rahim, { at: 1000, workspace: "team-fahad" });
  }
  const seen = new Set();
  for (let page = 1; page <= 3; page++) for (const item of (await listHistory("u1", { page })).items) seen.add(item.id);
  assert.equal(seen.size, 130);
  assert.equal((await listHistory("u1", { page: 99 })).page, 3);
  const team = new Set();
  let before = "";
  do {
    const { data } = await api(teamTranscripts, boss, { url: `/?workspace=team-fahad&before=${encodeURIComponent(before)}` });
    for (const item of data.items) team.add(item.id);
    before = data.next;
  } while (before);
  assert.equal(team.size, 130);
});

test("a repeated save makes one History entry, and never touches someone else's", async () => {
  const d1 = setup();
  const id = crypto.randomUUID();
  const body = { id, title: "A", sourceType: "upload", mode: "smart", language: "English", transcript: "one", duration: 60, segments: [] };
  assert.equal((await api(history.POST, rahim, { body })).data.id, id);
  assert.equal((await api(history.POST, rahim, { body })).data.id, id);
  await api(history.POST, karim, { body: { ...body, transcript: "two" } });
  const rows = d1.db.prepare("SELECT user_id, transcript FROM transcriptions").all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ user_id: "u1", transcript: "one" }]);
});

test("a transcript can be corrected by its owner only", async () => {
  const d1 = setup();
  const id = transcript(d1, rahim);
  const body = { transcript: "fixed", segments: [{ start: 0, end: 2, text: "fixed", speaker: "Dr. Rahman" }, { start: 2, end: 3, text: " " }] };
  assert.equal((await api(entry.PATCH, karim, { params: { id }, body })).status, 404);
  assert.equal((await api(entry.PATCH, rahim, { params: { id }, body })).status, 200);
  const row = d1.db.prepare("SELECT transcript, segments_json FROM transcriptions").get();
  assert.equal(row.transcript, "fixed");
  assert.deepEqual(JSON.parse(row.segments_json), [{ start: 0, end: 2, text: "fixed", speaker: "Dr. Rahman" }]);
  assert.equal(cleanSegments([{ start: "x" }]), null);
});

test("only the original team's people and admins write to the shared Notion and spreadsheet", async () => {
  const d1 = setup();
  assert.equal(await mayUseSharedExports(rahim), false);
  assert.equal(await mayUseSharedExports(boss), true);
  d1.db.prepare("INSERT INTO workspace_members (workspace_id, email, role, added_at) VALUES ('team-fahad', ?, 'viewer', 1)").run(rahim.email);
  assert.equal(await mayUseSharedExports(rahim), true);
});

test("managers add and remove viewers, but cannot make or remove managers", async () => {
  const d1 = setup();
  const url = "/?workspace=team-fahad";
  const role = (email) => d1.db.prepare("SELECT role FROM workspace_members WHERE email = ?").get(email)?.role;
  d1.db.prepare("INSERT INTO workspace_members (workspace_id, email, role, added_at) VALUES ('team-fahad', ?, 'manager', 1)").run(rahim.email);
  assert.notEqual((await api(members.POST, karim, { url, body: { email: "x@example.com" } })).status, 200);
  assert.equal((await api(members.POST, rahim, { url, body: { email: "Karim@example.com, rahim@example.com", role: "manager" } })).data.added, 1);
  assert.equal(role(karim.email), "viewer");
  assert.equal(role(rahim.email), "manager");
  assert.equal((await api(members.POST, karim, { url, body: { email: "x@example.com" } })).status, 403);
  assert.equal((await api(members.DELETE, rahim, { url: `${url}&email=${rahim.email}` })).status, 403);
  assert.equal((await api(members.DELETE, rahim, { url: `${url}&email=${karim.email}` })).status, 200);
  assert.equal(role(karim.email), undefined);
});

test("deleting a team with transcripts needs its name and takes all of its data", async () => {
  const d1 = setup();
  d1.db.prepare("INSERT INTO workspaces (id, name, kind, created_at) VALUES ('shop', 'My Shop', 'customer', 1)").run();
  transcript(d1, boss, { workspace: "shop" });
  const keep = transcript(d1, rahim);
  const refused = await api(workspaces.DELETE, boss, { url: "/?id=shop" });
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, /1 transcripts/);
  const done = await api(workspaces.DELETE, boss, { url: "/?id=shop&confirm=My%20Shop" });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.deepEqual(d1.db.prepare("SELECT id FROM transcriptions").all().map((r) => r.id), [keep]);
  assert.equal(d1.db.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE id = 'shop'").get().n, 0);
});

test("a switched off team's PCs and people over their limit keep files waiting (429) instead of failing them", async () => {
  const d1 = setup();
  const { code } = await createPairingCode("u1", "team-fahad", "PC-01");
  await redeemPairingCode(code);
  await assert.rejects(() => createPairingCode("u1", "team-fahad", "PC-01"));
  const device = d1.db.prepare("SELECT * FROM bridge_devices").get();
  await assertMaySend(device);
  const late = await createPairingCode("u1", "team-fahad", "PC-02");
  d1.db.prepare("UPDATE workspaces SET feature_bridge = 0").run();
  await assert.rejects(() => assertMaySend(device), (e) => e.status === 429);
  await assert.rejects(() => redeemPairingCode(late.code), /switched off/);
  const own = { ...device, kind: "personal", workspace_id: null };
  transcript(d1, rahim, { minutes: 60 });
  await assertMaySend(own);
  await plans.setLimits(true, boss.email);
  await assert.rejects(() => assertMaySend(own), (e) => e.status === 429);
});
