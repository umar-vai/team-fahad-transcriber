import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handler, HttpError, json } from "../../../lib/http";
import { requireAdmin } from "../../../lib/workspaces";
import { assignStatement, endOfDay, getPlan, type Assignment } from "../../../lib/plans";

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Put people (one or many emails) on a plan, with an optional end date and note. */
export const POST: APIRoute = handler(async (context) => {
  const admin = requireAdmin(context);
  const body: any = await context.request.json().catch(() => ({}));
  const plan = await getPlan(String(body.plan || ""));
  if (!plan) throw new HttpError(404, "Choose a plan.");
  const emails = [...new Set(String(body.email || "").split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (!emails.length) throw new HttpError(400, "Type at least one email address.");
  const bad = emails.filter((e) => !EMAIL.test(e));
  if (bad.length) throw new HttpError(400, `Not an email address: ${bad.join(", ")}`);
  if (emails.length > 100) throw new HttpError(400, "Add at most 100 people at once.");
  let expires: number | null = null;
  if (body.expiresAt) {
    expires = endOfDay(body.expiresAt);
    if (!Number.isFinite(expires)) throw new HttpError(400, "The end date is not a valid date.");
    if (expires < Date.now()) throw new HttpError(400, "The end date is already over. Choose a date in the future.");
  }
  const note = String(body.note || "").trim().slice(0, 200) || null;
  // "keep": only the plan changes (the dropdown in the table). The end date and note stay, unless the date is over.
  const kept = new Map<string, Assignment>();
  if (body.keep) {
    const rows = await env.DB.prepare(`SELECT * FROM user_plans WHERE email IN (${emails.map(() => "?").join(",")})`).bind(...emails).all<Assignment>();
    for (const row of rows.results) kept.set(row.email, row);
  }
  await env.DB.batch(emails.map((email) => {
    const old = kept.get(email);
    const end = old?.expires_at && old.expires_at > Date.now() ? old.expires_at : null;
    return assignStatement(email, plan.id, old ? end : expires, old ? old.note : note, admin.email);
  }));
  return json({ ok: true, added: emails.length });
});

/** Take someone off their plan: they go back to the default plan. */
export const DELETE: APIRoute = handler(async (context) => {
  requireAdmin(context);
  await env.DB.prepare("DELETE FROM user_plans WHERE email = ?").bind((context.url.searchParams.get("email") || "").toLowerCase()).run();
  return json({ ok: true });
});
