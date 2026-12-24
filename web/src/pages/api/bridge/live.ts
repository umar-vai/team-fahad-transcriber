import type { APIRoute } from "astro";
import { handler, json } from "../../../lib/http";
import { assertMaySend, authDevice, settingsFor } from "../../../lib/bridge";
import { createLiveSession, readLiveOptions } from "../../../lib/live";

/** One live voice connection for a PC, with the PC's own output style and language. Body: { attempt }. */
export const POST: APIRoute = handler(async (context) => {
  const device = await authDevice(context.request);
  await assertMaySend(device);
  const body: any = await context.request.json().catch(() => ({}));
  const settings = await settingsFor(device);
  return json(await createLiveSession(readLiveOptions({ ...settings, attempt: body?.attempt })));
});
