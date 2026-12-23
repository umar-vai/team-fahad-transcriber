import type { APIRoute } from "astro";
import { handler, json } from "../../../lib/http";
import { assertMaySend, authDevice, deviceView, knownFingerprints, knownName, recordHeartbeat } from "../../../lib/bridge";

/**
 * Every minute from each PC: what it is doing. The reply carries the current settings and tells the PC
 * which of the fingerprints it asks about are already finished on the server.
 */
export const POST: APIRoute = handler(async (context) => {
  const device = await authDevice(context.request);
  const body: any = await context.request.json().catch(() => ({}));
  await recordHeartbeat(device, { version: body.version, folder: body.folder, queue: body.queue, current: body.current, error: body.error });
  // The app asks about a file ("check") right before it starts on it.
  if (Array.isArray(body.check) && body.check.length) await assertMaySend(device);
  return json({ ok: true, ...(await deviceView(device)), known: await knownFingerprints(device, body.check), knownName: await knownName(device, body.checkName), serverTime: Date.now() });
});
