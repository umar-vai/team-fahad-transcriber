import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handler, HttpError, json } from "../../../lib/http";
import { requireWorkspace } from "../../../lib/workspaces";

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_MEMBERS = 200;

/** Who is in this team. Managers see it on the People tab. */
export const GET: APIRoute = handler(async (context) => {
  const access = await requireWorkspace(context, { manage: true });
  const rows = await env.DB.prepare(
    `SELECT m.email, m.role, m.added_at, u.name, u.picture, u.last_login_at
       FROM workspace_members m LEFT JOIN users u ON LOWER(u.email) = m.email WHERE m.workspace_id = ? ORDER BY m.role, m.added_at`,
  ).bind(access.workspace.id).all<any>();
  return json({
    me: access.user.email.toLowerCase(),
    members: rows.results.map((m) => ({ email: m.email, role: m.role, name: m.name || null, picture: m.picture || null, lastLoginAt: m.last_login_at || null })),
  });
});

/** A manager lets people look at this team. They always come in as viewers: only an admin makes managers. */
export const POST: APIRoute = handler(async (context) => {
  const access = await requireWorkspace(context, { manage: true });
  const body: any = await context.request.json().catch(() => ({}));
  const emails = [...new Set(String(body.email || "").split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (!emails.length) throw new HttpError(400, "Type at least one email address.");
  const bad = emails.filter((e) => !EMAIL.test(e));
  if (bad.length) throw new HttpError(400, `Not an email address: ${bad.join(", ")}`);
  const count = (await env.DB.prepare("SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id = ?").bind(access.workspace.id).first<{ n: number }>())?.n || 0;
  if (emails.length > 50 || count + emails.length > MAX_MEMBERS) throw new HttpError(400, `A team can have up to ${MAX_MEMBERS} people, added 50 at a time.`);
  // Someone who is already in the team keeps their role.
  const results = await env.DB.batch(emails.map((email) =>
    env.DB.prepare("INSERT OR IGNORE INTO workspace_members (workspace_id, email, role, added_at) VALUES (?, ?, 'viewer', ?)").bind(access.workspace.id, email, Date.now())));
  return json({ ok: true, added: results.reduce((n, r) => n + Number(r.meta?.changes || 0), 0) });
});

/** A manager takes a viewer out of the team. */
export const DELETE: APIRoute = handler(async (context) => {
  const access = await requireWorkspace(context, { manage: true });
  const email = (context.url.searchParams.get("email") || "").toLowerCase();
  const result = await env.DB.prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND email = ? AND role = 'viewer'").bind(access.workspace.id, email).run();
  if (!result.meta?.changes) throw new HttpError(403, "Only an admin can remove a manager.");
  return json({ ok: true });
});
