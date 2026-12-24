import type { APIRoute } from "astro";
import { assertMaySend, authDevice, settingsFor } from "../../../lib/bridge";
import { handler, json } from "../../../lib/http";
import { listenAgain } from "../../../lib/live-listen";

/** Second listening of a part of a PC's live voice, with the PC's own output style and language. Body: { audio, draft }. */
export const POST: APIRoute = handler(async (context) => {
  const device = await authDevice(context.request);
  await assertMaySend(device);
  const body: any = await context.request.json().catch(() => ({}));
  const { mode, language } = await settingsFor(device);
  return json(await listenAgain({ audio: body?.audio, draft: body?.draft, mode, language }));
});
