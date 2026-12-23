import type { APIRoute } from "astro";
import { LANGUAGES, MODES, type Mode } from "../../../lib/gemini";
import { handler, HttpError, json, requireUser } from "../../../lib/http";
import { youtubeId } from "../../../lib/media";
import { startYoutubeJob } from "../../../lib/youtubejob";

/**
 * Start transcribing a link on the server (LinkJob Durable Object).
 * The browser only polls /api/jobs/:id, so leaving the page does not stop the job;
 * the finished transcript is saved to History.
 */
export const POST: APIRoute = handler(async (context) => {
  const user = requireUser(context);
  const body: any = await context.request.json().catch(() => ({}));
  let url: URL;
  try {
    url = new URL(String(body.url || "").trim());
  } catch {
    throw new HttpError(400, "Please paste a valid link.");
  }
  if (/(^|\.)drive\.google\.com$/.test(url.hostname) && /\/folders?\//.test(url.pathname)) {
    throw new HttpError(400, "This is a Google Drive folder link. Use the Drive folder tab to transcribe every file in it.");
  }
  const ytId = youtubeId(url.toString());
  if (!ytId) {
    throw new HttpError(
      400,
      "Only YouTube links can be transcribed from a link right now. For Facebook or other sites, download the video and upload the file instead.",
    );
  }
  const mode = String(body.mode || "smart") as Mode;
  if (!(mode in MODES)) throw new HttpError(400, "Unknown transcription mode.");
  const language = String(body.language || "Auto detect / mixed language");
  if (!LANGUAGES[language]) throw new HttpError(400, "Unknown language.");
  const vocab = String(body.vocab || "")
    .split(/[\n,]+/)
    .map((v) => v.trim())
    .filter(Boolean)
    .slice(0, 100);

  // The browser reads the length with YouTube's own player, for when YouTube does not tell our server.
  return json(await startYoutubeJob({ userId: user.id, videoId: ytId, mode, language, vocab, knownDuration: Number(body.duration) }));
});
