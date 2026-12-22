import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { env } from "./stubs/cloudflare-workers.mjs";
import { allow, cleanOauth, deny, listGrants, readAuthorize, redirectMatches, register, removeGrant, token, userOfToken, validRedirect } from "../src/mcp/oauth.ts";
import { followJob, startAttachment, startLink } from "../src/mcp/jobs.ts";
import { mcpRoutes } from "../src/mcp/routes.ts";
import { pages } from "../src/mcp/tools.ts";
import { fakeD1 } from "./helpers/d1.mjs";

const ORIGIN = "https://t.example.com";
const BACK = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(50);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const USER = { id: "u1", email: "a@b.c", name: null, picture: null };

function setup() {
  const d1 = fakeD1();
  for (const [id, email] of [["u1", "a@b.c"], ["u2", "d@e.f"]]) {
    d1.db.prepare("INSERT INTO users (id, google_sub, email, created_at, last_login_at) VALUES (?, ?, ?, 1, 1)").run(id, `g-${id}`, email);
  }
  env.DB = d1;
  return d1;
}

const post = (body) => new Request(`${ORIGIN}/oauth`, { method: "POST", body });
async function newClient(redirect = BACK) {
  const response = await register(post(JSON.stringify({ client_name: "Claude", redirect_uris: [redirect] })));
  assert.equal(response.status, 201);
  return (await response.json()).client_id;
}
const question = (client, changes = {}) => new URLSearchParams({
  client_id: client, redirect_uri: BACK, response_type: "code", state: "s1", code_challenge: CHALLENGE, code_challenge_method: "S256", resource: `${ORIGIN}/mcp`, ...changes,
});
async function newCode(client) {
  const { request } = await readAuthorize(question(client), ORIGIN);
  return new URL(await allow(request, USER, ORIGIN)).searchParams.get("code");
}
const swap = (client, code, changes = {}) => token(post(new URLSearchParams({ grant_type: "authorization_code", client_id: client, code, redirect_uri: BACK, code_verifier: VERIFIER, ...changes })), ORIGIN);
const renew = (client, refresh) => token(post(new URLSearchParams({ grant_type: "refresh_token", client_id: client, refresh_token: refresh })), ORIGIN);
const who = (access) => userOfToken(new Request(`${ORIGIN}/mcp`, { headers: { authorization: `Bearer ${access}` } }));
async function connect() {
  const client = await newClient();
  return { client, tokens: await (await swap(client, await newCode(client))).json() };
}

test("an assistant signs in as the person who allowed it, and only hashes are stored", async () => {
  const d1 = setup();
  const { tokens } = await connect();
  assert.deepEqual(await who(tokens.access_token), USER);
  assert.equal(await who("x".repeat(43)), null);
  const stored = JSON.stringify(["oauth_codes", "oauth_grants", "oauth_access"].map((table) => d1.db.prepare(`SELECT * FROM ${table}`).all()));
  assert.ok(!stored.includes(tokens.access_token) && !stored.includes(tokens.refresh_token));
  d1.db.prepare("UPDATE oauth_access SET expires_at = 1").run();
  assert.equal(await who(tokens.access_token), null);
});

test("a code works once, for the same app, address and secret only", async () => {
  const d1 = setup();
  const client = await newClient();
  const other = await newClient();
  const code = await newCode(client);
  assert.equal((await swap(client, code)).status, 200);
  assert.equal((await swap(client, code)).status, 400);
  assert.equal((await swap(client, await newCode(client), { code_verifier: "w".repeat(50) })).status, 400);
  assert.equal((await swap(client, await newCode(client), { redirect_uri: "https://evil.example/" })).status, 400);
  assert.equal((await swap(other, await newCode(client))).status, 400);
  assert.equal((await swap(client, await newCode(client), { resource: "https://other.example/mcp" })).status, 400);
  const late = await newCode(client);
  d1.db.prepare("UPDATE oauth_codes SET expires_at = 1").run();
  assert.equal((await swap(client, late)).status, 400);
});

test("refresh tokens change on every use, and a copied old one ends the connection", async () => {
  const d1 = setup();
  const { client, tokens } = await connect();
  const second = await (await renew(client, tokens.refresh_token)).json();
  assert.notEqual(second.refresh_token, tokens.refresh_token);
  assert.deepEqual(await who(second.access_token), USER);
  assert.equal((await renew("someone-else", second.refresh_token)).status, 400);
  // The answer got lost: the previous token still works for a few minutes.
  const third = await (await renew(client, tokens.refresh_token)).json();
  assert.ok(third.access_token);
  d1.db.prepare("UPDATE oauth_grants SET rotated_at = 1").run();
  assert.equal((await renew(client, tokens.refresh_token)).status, 400);
  assert.equal((await renew(client, third.refresh_token)).status, 400);
  assert.equal(await who(third.access_token), null);
});

test("disconnecting works at once, and only for the person's own assistants", async () => {
  setup();
  const { client, tokens } = await connect();
  const [grant] = await listGrants("u1");
  assert.equal(grant.client_name, "Claude");
  assert.equal((await listGrants("u2")).length, 0);
  await removeGrant("u2", grant.id);
  assert.ok(await who(tokens.access_token));
  await removeGrant("u1", grant.id);
  assert.equal(await who(tokens.access_token), null);
  assert.equal((await renew(client, tokens.refresh_token)).status, 400);
});

test("the Allow page refuses unknown apps and addresses, and requires PKCE", async () => {
  setup();
  const client = await newClient();
  assert.match((await readAuthorize(question("nobody"), ORIGIN)).problem, /not known/);
  assert.match((await readAuthorize(question(client, { redirect_uri: "https://evil.example/" }), ORIGIN)).problem, /did not register/);
  for (const [changes, error] of [[{ code_challenge_method: "plain" }, "invalid_request"], [{ response_type: "token" }, "unsupported_response_type"], [{ resource: "https://other.example" }, "invalid_target"]]) {
    const back = new URL((await readAuthorize(question(client, changes), ORIGIN)).back);
    assert.equal(back.searchParams.get("error"), error);
    assert.equal(back.searchParams.get("state"), "s1");
  }
  const { request } = await readAuthorize(question(client), ORIGIN);
  const refused = new URL(deny(request, ORIGIN));
  assert.equal(refused.origin + refused.pathname, BACK);
  assert.equal(refused.searchParams.get("error"), "access_denied");
});

test("return addresses: https, known apps, and any port on the person's own computer", async () => {
  for (const good of [BACK, "http://localhost:33418/callback", "http://127.0.0.1/cb", "cursor://anysphere.cursor/cb"]) assert.equal(validRedirect(good), true, good);
  for (const bad of ["http://example.com/cb", "javascript:alert(1)", "data:text/html,x", "https://a:b@example.com/", "https://example.com/#x", "", null]) assert.equal(validRedirect(bad), false, String(bad));
  assert.equal(redirectMatches(["http://localhost/callback"], "http://localhost:51000/callback"), true);
  assert.equal(redirectMatches(["http://localhost/callback"], "http://localhost:51000/other"), false);
  assert.equal(redirectMatches([BACK], "https://claude.ai:444/api/mcp/auth_callback"), false);
  setup();
  assert.equal((await register(post(JSON.stringify({ redirect_uris: ["javascript:alert(1)"] })))).status, 400);
  assert.equal((await register(post("not json"))).status, 400);
});

test("the nightly clean-up removes only what can no longer be used", async () => {
  const d1 = setup();
  const { tokens } = await connect();
  const unused = await newClient();
  await cleanOauth(Date.now() + 1000);
  assert.ok(await who(tokens.access_token));
  await cleanOauth(Date.now() + 8 * 86400_000);
  assert.equal(d1.db.prepare("SELECT COUNT(*) AS n FROM oauth_clients WHERE id = ?").get(unused).n, 0);
  assert.equal(d1.db.prepare("SELECT COUNT(*) AS n FROM oauth_clients").get().n, 1);
  assert.equal(d1.db.prepare("SELECT COUNT(*) AS n FROM oauth_access").get().n, 0);
  assert.equal(d1.db.prepare("SELECT COUNT(*) AS n FROM oauth_grants").get().n, 1);
});

test("a request without sign-in is told where to sign in", async () => {
  setup();
  const response = await mcpRoutes(new Request(`${ORIGIN}/mcp`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } }));
  assert.equal(response.status, 401);
  assert.match(response.headers.get("www-authenticate"), /^Bearer .*resource_metadata="https:\/\/t\.example\.com\/\.well-known\/oauth-protected-resource/);
  assert.ok(!(await mcpRoutes(new Request(`${ORIGIN}/history`))));
});

/** LinkJob look-alike that finishes at once. */
function fakeJobs() {
  const started = [];
  env.LINK_JOB = {
    getByName: (id) => ({
      start: async (config) => { started.push(config); },
      status: async (userId) => {
        const config = started.find((c) => c.id === id && c.userId === userId);
        return config ? { title: config.title, status: "done", done: 1, total: 1, waiting: false, error: null, historyId: id } : null;
      },
    }),
  };
  return started;
}
const options = { mode: "smart", language: "Bangla", vocab: [], again: false };

test("the same request gives the same job, unless the person asks for a new one", async () => {
  setup();
  const started = fakeJobs();
  const first = await startLink(USER, "https://example.com/talks/Class%2012.mp3", options);
  assert.equal(first.reused, false);
  assert.equal(first.job.title, "Class 12");
  const again = await startLink(USER, "https://example.com/talks/Class%2012.mp3", options);
  assert.deepEqual([again.reused, again.job.id], [true, first.job.id]);
  await startLink(USER, "https://example.com/talks/Class%2012.mp3", { ...options, language: "English (US)" });
  await startLink(USER, "https://example.com/talks/Class%2012.mp3", { ...options, again: true });
  assert.equal(started.length, 3);
  assert.equal((await followJob(USER, first.job.id, 0)).status, "done");
  await assert.rejects(() => followJob({ ...USER, id: "u2" }, first.job.id, 0), /not found/);
});

test("an attached file's private download address is not written to History", async () => {
  setup();
  const started = fakeJobs();
  await startAttachment(USER, { download_url: "https://files.example.com/x?sig=secret", file_id: "f1", file_name: "note.m4a" }, options);
  assert.equal(started[0].url, "note.m4a");
  assert.equal(started[0].title, "note");
  assert.equal(started[0].file.url, "https://files.example.com/x?sig=secret");
});

test("wrong links and too many jobs are refused before anything starts", async () => {
  const d1 = setup();
  const started = fakeJobs();
  await assert.rejects(() => startLink(USER, "hello", options), /not a link/);
  await assert.rejects(() => startLink(USER, "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp", options), /transcribe_drive_folder/);
  await assert.rejects(() => startLink(USER, "https://10.0.0.5/a.mp3", options), /public website/);
  const add = d1.db.prepare("INSERT INTO mcp_jobs (id, user_id, kind, request_key, created_at) VALUES (?, 'u1', 'file', ?, ?)");
  for (let i = 0; i < 200; i++) add.run(`j${i}`, `k${i}`, Date.now());
  await assert.rejects(() => startLink(USER, "https://example.com/a.mp3", options), /daily limit/);
  assert.equal(started.length, 0);
});

test("long transcripts are split into pages without losing a letter", () => {
  const text = Array.from({ length: 300 }, (_, i) => `লাইন ${i} এর লেখা`).join("\n");
  const list = pages(text, 500);
  assert.ok(list.length > 5 && list.every((page) => page.length <= 500));
  assert.equal(list.join(""), text);
  assert.ok(list.slice(0, -1).every((page) => page.endsWith("\n")));
  assert.equal(pages("x".repeat(1200), 500).join("").length, 1200);
  assert.deepEqual(pages(""), [""]);
});
