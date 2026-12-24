import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Bridge } from "../src/bridge.js";
import { Store } from "../src/store.js";
import { startUi } from "../src/ui.js";

process.env.BRIDGE_QUIET = "1";

async function setup(port) {
  const got = [];
  const site = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, "http://x");
    got.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization, type: req.headers["content-type"], body });
    const reply = (status, data) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(data)));
    if (url.pathname === "/api/bridge/live") return site.full ? reply(429, { error: "No minutes left." }) : reply(200, { url: "wss://x", setup: {}, format: true });
    if (url.pathname === "/api/bridge/live-listen") return reply(200, { text: "ভালো।", heard: true });
    if (url.pathname === "/api/bridge/piece") return reply(200, { transcript: "piece", segments: [] });
    if (url.pathname === "/api/bridge/complete") return reply(200, { ok: true, words: 2 });
    reply(404, {});
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-live-")));
  store.saveConfig({ server: `http://127.0.0.1:${site.address().port}`, token: "a".repeat(64), deviceName: "PC-01" });
  const ui = await startUi(new Bridge(store), store, { port });
  const post = (p, body, headers = { "x-bridge": "1" }) => fetch(`http://127.0.0.1:${port}${p}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { got, site, ui, post, close: () => (ui.close(), site.close(), ui.closeAllConnections(), site.closeAllConnections()) };
}

test("live voice: connection, fallback piece and saving go to the website with the PC's token", async () => {
  const s = await setup(47941);
  try {
    assert.equal((await s.post("/api/live/token", {}, {})).status, 403, "other pages cannot ask for a connection");
    assert.equal((await (await s.post("/api/live/token", { attempt: 2 })).json()).url, "wss://x");
    assert.deepEqual(JSON.parse(s.got[0].body), { attempt: 2 });
    assert.equal(s.got[0].auth, `Bearer ${"a".repeat(64)}`);

    const wav = Buffer.from("RIFF-test");
    assert.equal((await (await s.post("/api/live/piece", { wav: wav.toString("base64"), duration: 7.5 })).json()).transcript, "piece");
    assert.equal(s.got[1].type, "audio/wav");
    assert.equal(s.got[1].query.duration, "7.5");
    assert.deepEqual(s.got[1].body, wav);

    assert.equal((await s.post("/api/live/save", { transcript: "  " })).status, 400);
    const id = "b".repeat(32);
    assert.equal((await s.post("/api/live/save", { id, transcript: "হ্যালো।", duration: 12, name: "Live voice today" })).status, 200);
    const saved = JSON.parse(s.got[2].body);
    assert.equal(saved.fingerprint, id);
    assert.equal(saved.source, "live");
    assert.equal(saved.pieces[0].transcript, "হ্যালো।");

    const audio = Buffer.alloc(16000 * 2 * 60, 1).toString("base64"); // One minute, the most that is sent at once.
    assert.equal((await (await s.post("/api/live/listen", { audio, draft: "ভালু" })).json()).text, "ভালো।");
    const listened = s.got.find((g) => g.path === "/api/bridge/live-listen");
    assert.deepEqual(JSON.parse(listened.body), { audio, draft: "ভালু" });

    s.site.full = true;
    const refused = await s.post("/api/live/token", {});
    assert.equal(refused.status, 429);
    assert.equal((await refused.json()).error, "No minutes left.");
  } finally {
    s.close();
  }
});

test("updates wait while live voice is on", async () => {
  const s = await setup(47942);
  try {
    assert.equal(s.ui.liveActive(), false);
    await s.post("/api/live/active", { on: true });
    assert.equal(s.ui.liveActive(), true);
    await s.post("/api/live/active", { on: false });
    assert.equal(s.ui.liveActive(), false);
  } finally {
    s.close();
  }
});

test("the window gets the engine as a script", async () => {
  const s = await setup(47943);
  try {
    const r = await fetch("http://127.0.0.1:47943/live-engine.js");
    assert.match(r.headers.get("content-type"), /javascript/);
    assert.match(await r.text(), /export class LiveTranscriber/);
    // Checked here too, so the app is never built with an old copy.
    const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
    assert.equal(read("../src/live-engine.js"), read("../../web/src/scripts/live-engine.js"));
  } finally {
    s.close();
  }
});
