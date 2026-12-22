import type { APIRoute } from "astro";
import { handler, json } from "../../../lib/http";
import { joinInfo, joinWithCode } from "../../../lib/bridge";

/**
 * The desktop app joins a team with a join code (or the join link). No login: the code is the proof.
 *   { code }                       the team's name, to show before joining
 *   { code, name, replace? }       join as a new computer with that name (replace: take the place of the
 *                                  team's computer that already has this name)
 */
export const POST: APIRoute = handler(async (context) => {
  const body: any = await context.request.json().catch(() => ({}));
  if (body.name === undefined) return json(await joinInfo(body.code));
  return json(await joinWithCode(body.code, body.name, Boolean(body.replace)));
});
