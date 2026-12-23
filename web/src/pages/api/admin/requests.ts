import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handler, HttpError, json } from "../../../lib/http";
import { requireAdmin } from "../../../lib/workspaces";
import { assignStatement, endOfDay, getPlan, type PlanRequest } from "../../../lib/plans";

/** Answer a plan request: {id, action: "approve" | "decline", expiresAt?, note?}. Approving puts the person on the plan. */
export const POST: APIRoute = handler(async (context) => {
  const admin = requireAdmin(context);
  const body: any = await context.request.json().catch(() => ({}));
  const request = await env.DB.prepare(
    "SELECT r.*, u.email FROM plan_requests r JOIN users u ON u.id = r.user_id WHERE r.id = ? AND r.status = 'open'",
  ).bind(String(body.id || "")).first<PlanRequest & { email: string }>();
  if (!request) throw new HttpError(404, "This request was already answered or taken back.");
  const close = (status: string) =>
    env.DB.prepare("UPDATE plan_requests SET status = ?, decided_at = ?, decided_by = ? WHERE id = ?").bind(status, Date.now(), admin.email.toLowerCase(), request.id);
  if (body.action === "decline") {
    await close("declined").run();
    return json({ ok: true });
  }
  if (body.action !== "approve") throw new HttpError(400, "Unknown action.");
  const plan = await getPlan(request.plan_id);
  if (!plan) throw new HttpError(404, "This plan was deleted. Decline the request, or give the person another plan.");
  let expires: number | null = null;
  if (body.expiresAt) {
    expires = endOfDay(body.expiresAt);
    if (!Number.isFinite(expires) || expires < Date.now()) throw new HttpError(400, "Choose an end date in the future.");
  }
  await env.DB.batch([
    assignStatement(request.email, plan.id, expires, String(body.note || "").trim().slice(0, 200) || null, admin.email),
    close("approved"),
  ]);
  return json({ ok: true });
});
