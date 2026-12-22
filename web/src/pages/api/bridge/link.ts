import type { APIRoute } from "astro";
import { handler, json } from "../../../lib/http";
import { linkChoices, linkDevice, linkTeam } from "../../../lib/bridge";

/**
 * A fresh PC joins a team. No login: the team PIN (company code) is the proof.
 *   without "key": the team's name and the computers this PC may take over
 *   key "new" + name: a new computer of the team with that name
 *   key "device:..." / "computer:...": this PC takes that computer's place
 */
export const POST: APIRoute = handler(async (context) => {
  const body: any = await context.request.json().catch(() => ({}));
  const pin = String(body.pin || "");
  if (body.key) return json(await linkDevice(pin, String(body.key), body.name));
  const computers = await linkChoices(pin);
  return json({ computers, team: await linkTeam(pin) });
});
