import type { APIRoute } from "astro";
import { handler, json } from "../../../lib/http";
import { authDevice } from "../../../lib/bridge";
import { myStats } from "../../../lib/analytics";

/** The Bridge app's own numbers: today, 7, 15 and 30 days, scores, rank in the team, numbers per day. */
export const GET: APIRoute = handler(async (context) => {
  const device = await authDevice(context.request);
  return json(await myStats(device));
});
