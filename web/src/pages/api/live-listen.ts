import type { APIRoute } from "astro";
import { handler, json, requireUser } from "../../lib/http";
import { listenAgain } from "../../lib/live-listen";
import { requireMinutes } from "../../lib/plans";

/** Second listening of a part of live voice. Body: see listenAgain(). The audio is not stored. */
export const POST: APIRoute = handler(async (context) => {
  await requireMinutes(requireUser(context).id);
  return json(await listenAgain(await context.request.json().catch(() => ({}))));
});
