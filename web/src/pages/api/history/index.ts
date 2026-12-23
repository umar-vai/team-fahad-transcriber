import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handler, HttpError, json, requireUser } from "../../../lib/http";
import { betterTitle } from "../../../lib/drivename";
import { listHistory } from "../../../lib/history";

export const GET: APIRoute = handler(async (context) => {
  const user = requireUser(context);
  const query = context.url.searchParams;
  return json(await listHistory(user.id, { q: query.get("q"), source: query.get("source"), page: Number(query.get("page")), limit: 200 }));
});

export const POST: APIRoute = handler(async (context) => {
  const user = requireUser(context);
  const body: any = await context.request.json().catch(() => ({}));
  const transcript = String(body.transcript || "");
  if (!transcript.trim()) throw new HttpError(400, "Nothing to save.");
  if (transcript.length > 1_500_000) throw new HttpError(413, "Transcript too large to save.");
  const segments = Array.isArray(body.segments) ? body.segments.slice(0, 20000) : [];
  // The browser's own id makes a repeated save land on the same entry.
  const id = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(String(body.id || "")) ? String(body.id) : crypto.randomUUID();
  let title = String(body.title || "Untitled").slice(0, 200);
  // A Drive link without a real title: use the file's name in Drive, so History can be searched by it.
  title = (await betterTitle(title, body.sourceRef ? String(body.sourceRef) : null).catch(() => null)) || title;
  await env.DB.prepare(
    `INSERT OR IGNORE INTO transcriptions (id, user_id, title, source_type, source_ref, mode, language, duration, transcript, segments_json, extras_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      user.id,
      title,
      String(body.sourceType || "upload").slice(0, 20),
      body.sourceRef ? String(body.sourceRef).slice(0, 1000) : null,
      String(body.mode || "smart").slice(0, 20),
      String(body.language || "").slice(0, 60),
      Number(body.duration) || null,
      transcript,
      JSON.stringify(segments),
      JSON.stringify({}),
      Date.now(),
    )
    .run();
  return json({ id });
});
