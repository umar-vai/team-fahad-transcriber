/**
 * The paid media container was removed to stop its cost, so link downloads and large
 * uploads are off. Google Drive folders of MP3/WAV files are handled by the batch runner
 * without any container. These helpers stay so the old API routes answer with a clear message.
 */
import { HttpError } from "./http";

const JOB_ID = /^[A-Za-z0-9-]{16,64}$/;

export function checkJobId(job: string | null): string {
  if (!job || !JOB_ID.test(job)) throw new HttpError(400, "Invalid job id.");
  return job;
}

export function mediaFetch(_job: string, _path: string, _init?: RequestInit): Promise<Response> {
  throw new HttpError(503, "Link downloads and very large uploads are turned off to avoid hosting costs. Use a Google Drive folder with MP3 or WAV files, or upload short audio pieces.");
}

export function youtubeId(raw: string): string | null {
  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/^www\.|^m\.|^music\./, "");
    if (host === "youtu.be") return url.pathname.slice(1).split("/")[0] || null;
    if (host === "youtube.com" || host === "youtube-nocookie.com") {
      if (url.searchParams.get("v")) return url.searchParams.get("v");
      const match = url.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{6,})/);
      return match ? match[1] : null;
    }
  } catch {}
  return null;
}

/** Best-effort title and length of a public YouTube video. */
export async function youtubeInfo(id: string): Promise<{ title: string; duration: number | null }> {
  let title = "YouTube video";
  let duration: number | null = null;
  try {
    const page = await fetch(`https://www.youtube.com/watch?v=${id}&hl=en`, {
      headers: { "accept-language": "en-US,en;q=0.8", "user-agent": "Mozilla/5.0" },
    });
    const html = await page.text();
    const seconds = html.match(/"lengthSeconds":"(\d+)"/);
    if (seconds) duration = Number(seconds[1]);
    const name = html.match(/<meta name="title" content="([^"]*)"/) || html.match(/<title>([^<]*)<\/title>/);
    // The bot check page has an empty title: keep the placeholder, so oEmbed is asked below.
    title = name?.[1].replace(/\s*-?\s*YouTube$/, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim() || title;
  } catch {}
  if (title === "YouTube video") {
    // The watch page may be YouTube's bot check; oEmbed still gives the title.
    try {
      const response = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`);
      const data: any = response.ok ? await response.json() : null;
      if (typeof data?.title === "string" && data.title.trim()) title = data.title.trim();
    } catch {}
  }
  return { title, duration };
}
