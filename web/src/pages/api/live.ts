import type { APIRoute } from "astro";
import { handler, json, requireUser } from "../../lib/http";
import { createLiveSession, readLiveOptions } from "../../lib/live";
import { requireMinutes } from "../../lib/plans";

/** One live voice connection for the signed-in person. Body: { mode, language, vocab, attempt }. */
export const POST: APIRoute = handler(async (context) => {
  const user = requireUser(context);
  const options = readLiveOptions(await context.request.json().catch(() => ({})));
  await requireMinutes(user.id);
  return json(await createLiveSession(options));
});
