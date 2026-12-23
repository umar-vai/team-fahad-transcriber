import type { APIRoute } from "astro";
import { handler, HttpError, json } from "../../../lib/http";
import { requireAdmin } from "../../../lib/workspaces";
import { setLimits } from "../../../lib/plans";

/** Switch the plan limits on or off for everyone. */
export const PATCH: APIRoute = handler(async (context) => {
  const admin = requireAdmin(context);
  const body: any = await context.request.json().catch(() => ({}));
  if (typeof body.limits !== "boolean") throw new HttpError(400, "Nothing to change.");
  await setLimits(body.limits, admin.email.toLowerCase());
  return json({ ok: true });
});
