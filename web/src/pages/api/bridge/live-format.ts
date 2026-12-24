import type { APIRoute } from "astro";
import { handler, json } from "../../../lib/http";
import { assertMaySend, authDevice } from "../../../lib/bridge";
import { formatLiveText } from "../../../lib/live-format";

/** Punctuation, paragraphs and spelling for a PC's live voice text. Body: { text }. */
export const POST: APIRoute = handler(async (context) => {
  await assertMaySend(await authDevice(context.request));
  const body: any = await context.request.json().catch(() => ({}));
  return json(await formatLiveText(body?.text));
});
