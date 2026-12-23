import type { APIRoute } from "astro";
import { handler, json, requireUser } from "../../../lib/http";
import { cancelRequest, requestPlan } from "../../../lib/plans";

/** Ask for a plan. An admin sees it on the Pricing page and turns the plan on. */
export const POST: APIRoute = handler(async (context) => {
  const user = requireUser(context);
  const body: any = await context.request.json().catch(() => ({}));
  await requestPlan(user.id, body);
  return json({ ok: true });
});

export const DELETE: APIRoute = handler(async (context) => {
  await cancelRequest(requireUser(context).id);
  return json({ ok: true });
});
