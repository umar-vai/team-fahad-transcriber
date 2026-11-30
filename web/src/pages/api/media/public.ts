import type { APIRoute } from "astro";
import { handler, HttpError, requireUser } from "../../../lib/http";
import { publicMedia } from "../../../lib/public-media";

export const POST: APIRoute = handler(async (context) => {
  requireUser(context);
  const body = await context.request.json().catch(() => null) as { url?: unknown } | null;
  const raw = typeof body?.url === "string" ? body.url.trim() : "";
  if (raw.length > 4096 || !URL.canParse(raw)) throw new HttpError(400, "Please paste a valid public media link.");
  try {
    return await publicMedia(new URL(raw));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "The video provider could not be reached. Retry the link, or upload the file instead.");
  }
});
