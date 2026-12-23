/** Starts a LinkJob for a YouTube video. Used by the website (/api/jobs) and the AI connector. */
import { env } from "cloudflare:workers";
import type { Mode } from "./gemini";
import { youtubeInfo } from "./media";
import { requireMinutes } from "./plans";

/** Clip length for YouTube links, same as the browser's audio pieces. */
const CLIP_SECONDS = 300;
/** Longest video length accepted from outside (12 hours). */
export const MAX_VIDEO_SECONDS = 12 * 3600;

export interface YoutubeJobOptions {
  userId: string;
  videoId: string;
  mode: Mode;
  language: string;
  vocab: string[];
  /** The length as the caller knows it, for when YouTube does not tell our server. */
  knownDuration?: number;
  /** Return null instead of starting when nobody knows the length. */
  needDuration?: boolean;
}

export async function startYoutubeJob(options: YoutubeJobOptions): Promise<{ id: string; title: string; total: number } | null> {
  const { videoId, userId, mode, language, vocab } = options;
  const info = await youtubeInfo(videoId);
  // YouTube often shows its bot check to Cloudflare's servers, so the page has no length. Without a
  // length the whole video went to Gemini in one request, which kept timing out on long videos.
  const known = Number(options.knownDuration);
  if (!info.duration && Number.isFinite(known) && known > 0 && known <= MAX_VIDEO_SECONDS) info.duration = Math.ceil(known);
  if (!info.duration) {
    if (options.needDuration) return null;
    console.warn(`YouTube ${videoId}: length unknown, sending the whole video as one part.`);
  }
  await requireMinutes(userId, info.duration);
  const ranges: { start?: number; end?: number }[] = [];
  if (info.duration && info.duration > CLIP_SECONDS * 1.5) {
    for (let start = 0; start < info.duration; start += CLIP_SECONDS) ranges.push({ start, end: Math.min(info.duration, start + CLIP_SECONDS) });
  } else ranges.push({});

  const id = crypto.randomUUID();
  await env.LINK_JOB.getByName(id).start({
    id, userId, url: `https://www.youtube.com/watch?v=${videoId}`, title: info.title, duration: info.duration, mode, language, vocab, ranges, createdAt: Date.now(),
  });
  return { id, title: info.title, total: ranges.length };
}
