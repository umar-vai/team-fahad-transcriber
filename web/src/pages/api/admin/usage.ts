import type { APIRoute } from "astro";
import { handler, json } from "../../../lib/http";
import { requireAdmin } from "../../../lib/workspaces";
import { adminUsage, rangeOf } from "../../../lib/analytics";

/** Admin: every business's PCs and transcriptions in a range of days (default: the last 30 days). */
export const GET: APIRoute = handler(async (context) => {
  requireAdmin(context);
  const params = context.url.searchParams;
  return json(await adminUsage(rangeOf(params.get("from"), params.get("to"), 30)));
});
