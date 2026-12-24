import type { APIRoute } from "astro";
import { handler, json, requireUser } from "../../lib/http";
import { formatLiveText } from "../../lib/live-format";
import { readVocabulary } from "../../lib/live";

/** Punctuation, paragraphs and spelling for live voice text. Body: { text, vocab }. */
export const POST: APIRoute = handler(async (context) => {
  requireUser(context);
  const body: any = await context.request.json().catch(() => ({}));
  return json(await formatLiveText(body?.text, readVocabulary(body?.vocab)));
});
