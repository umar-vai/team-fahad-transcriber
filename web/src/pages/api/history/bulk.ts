import type { APIRoute } from "astro";
import { handler, HttpError, json, requireUser } from "../../../lib/http";
import { deletePersonalTranscripts } from "../../../lib/plans";

/** Delete several of the person's own transcripts at once: {ids: [...]}. */
export const DELETE: APIRoute = handler(async (context) => {
  const user = requireUser(context);
  const body: any = await context.request.json().catch(() => ({}));
  const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter(Boolean).slice(0, 200);
  if (!ids.length) throw new HttpError(400, "Choose at least one transcript.");
  return json({ ok: true, deleted: await deletePersonalTranscripts(user.id, ids) });
});
