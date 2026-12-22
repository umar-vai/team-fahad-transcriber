import { HttpError } from "./http";
import { driveFileId } from "./drivename";
import { linkSource, MAX_LINK_BYTES } from "./link-source";

const PAGE_BYTES = 4 * 1024 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const FACEBOOK_PAGES = new Set(["facebook.com", "www.facebook.com", "m.facebook.com", "web.facebook.com", "fb.watch"]);
const INSTAGRAM_PAGES = new Set(["instagram.com", "www.instagram.com"]);
const INSTAGRAM_ORIGIN = "https://www.instagram.com";
const FACEBOOK_ORIGIN = "https://www.facebook.com";
const PAGE_HEADERS = { accept: "text/html,application/xhtml+xml", "accept-language": "en-US,en;q=0.8" };
// Workers send no user-agent by default; Facebook and Instagram then redirect to an "unsupported browser" page.
const USER_AGENT = "TEAMCRIBER/1.0";
const SOCIAL_HEADERS = { ...PAGE_HEADERS, "user-agent": USER_AGENT };

function allowed(url: URL, hostAllowed: (host: string) => boolean): boolean {
  return url.protocol === "https:" && !url.port && !url.username && !url.password && hostAllowed(url.hostname);
}

// Keep both page and media fetches on the provider's own hosts, including on redirects.
async function providerFetch(url: URL, hostAllowed: (host: string) => boolean, init?: RequestInit) {
  const signal = AbortSignal.timeout(25_000);
  for (let hop = 0; hop <= 5; hop++) {
    if (!allowed(url, hostAllowed)) throw new HttpError(422, "This link redirected outside its media provider.");
    const response = await fetch(url, { ...init, redirect: "manual", signal });
    if (!REDIRECTS.has(response.status)) return { response, url };
    const next = response.headers.get("location");
    await response.body?.cancel();
    if (!next || init?.method === "POST") break;
    url = new URL(next, url);
  }
  throw new HttpError(422, "This link did not lead to a public video.");
}

async function pageText(response: Response): Promise<string> {
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > PAGE_BYTES) {
    await response.body?.cancel();
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > PAGE_BYTES) return "";
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function entities(value: string): string {
  return value.replace(/&(amp|quot|apos|lt|gt|#\d+|#x[\da-f]+);/gi, (whole, code: string) => {
    const named: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
    if (code[0] !== "#") return named[code.toLowerCase()] ?? whole;
    const cp = /^#x/i.test(code) ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
  });
}

function metadata(html: string, property: string): string {
  for (const match of html.matchAll(/<meta\s[^>]+>/gi)) {
    const fields = Object.fromEntries(Array.from(match[0].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g),
      ([, key, double, single]) => [key.toLowerCase(), double ?? single]));
    if ((fields.property || fields.name) === property && fields.content) return entities(fields.content);
  }
  return "";
}

function jsonUrl(literal: string | undefined): string | undefined {
  if (!literal) return;
  try {
    return entities(JSON.parse(literal));
  } catch {
    return;
  }
}

interface Media {
  title: string;
  urls: (string | undefined)[];
  cdn: (host: string) => boolean;
}

function facebookCdn(host: string): boolean {
  return host.endsWith(".fbcdn.net") || host.endsWith(".fbsbx.com");
}

function instagramCdn(host: string): boolean {
  return host.endsWith(".cdninstagram.com") || facebookCdn(host);
}

function facebookUrls(html: string): Media["urls"] {
  return [
    // The embed's prefetch data often includes a much smaller AAC audio track.
    jsonUrl(html.match(/"audio"\s*:\s*\[\s*\{\s*"url"\s*:\s*("(?:[^"\\]|\\.)*")/i)?.[1]),
    ...["sd_src", "browser_native_sd_url", "playable_url", "hd_src", "browser_native_hd_url", "playable_url_quality_hd"].map((field) =>
      jsonUrl(html.match(new RegExp(`"${field}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`))?.[1])),
    metadata(html, "og:video:secure_url"),
    metadata(html, "og:video"),
  ];
}

async function facebookMedia(input: URL): Promise<Media> {
  let url = input;
  let html = "";
  if (url.hostname === "fb.watch" || url.pathname.startsWith("/share/")) {
    const share = await providerFetch(url, (host) => FACEBOOK_PAGES.has(host), { headers: SOCIAL_HEADERS });
    url = share.url;
    html = await pageText(share.response);
  }
  const path = url.pathname;
  if (!/\/(?:reels?|videos?)\//i.test(path) && !(/\/(?:watch|video\.php)\/?$/i.test(path) && /^\d+$/.test(url.searchParams.get("v") || ""))) {
    throw new HttpError(422, "Paste the public Facebook video, Reel, or video Share link.");
  }
  const canonical = new URL(FACEBOOK_ORIGIN);
  canonical.pathname = path;
  if (url.searchParams.has("v")) canonical.searchParams.set("v", url.searchParams.get("v")!);
  const embed = new URL("/plugins/video.php", FACEBOOK_ORIGIN);
  embed.searchParams.set("href", canonical.toString());
  const embedded = await providerFetch(embed, (host) => FACEBOOK_PAGES.has(host), { headers: SOCIAL_HEADERS });
  const embedHtml = await pageText(embedded.response);
  const urls = facebookUrls(embedHtml);
  if (!html && !urls.some(Boolean)) {
    const page = await providerFetch(canonical, (host) => FACEBOOK_PAGES.has(host), { headers: SOCIAL_HEADERS });
    html = await pageText(page.response);
  }
  urls.push(...facebookUrls(html));
  const reelId = path.match(/\/reels?\/(\d+)\/?$/i)?.[1];
  if (reelId && !urls.some(Boolean)) {
    const watch = new URL("/watch/", FACEBOOK_ORIGIN);
    watch.searchParams.set("v", reelId);
    embed.searchParams.set("href", watch.toString());
    const fallback = await providerFetch(embed, (host) => FACEBOOK_PAGES.has(host), { headers: SOCIAL_HEADERS });
    urls.push(...facebookUrls(await pageText(fallback.response)));
  }
  return { title: metadata(html, "og:title") || metadata(embedHtml, "og:title") || "Facebook video", urls, cdn: facebookCdn };
}

const SHORTCODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const IG_QUERY = "PolarisLoggedOutDesktopWWWPostRootContentQuery";
interface InstagramPost {
  caption?: { text?: string };
  user?: { username?: string };
  video_versions?: { url?: string }[];
  video_url?: string;
  video_dash_manifest?: string;
  dash_info?: { video_dash_manifest?: string };
}

function instagramAudio(manifest: string | undefined): string | undefined {
  for (const [, attributes, body] of manifest?.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi) ?? []) {
    if (!/(mimeType|contentType)="audio\b/i.test(attributes) && !/mimeType="audio\//i.test(body)) continue;
    const base = body.match(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/i);
    if (base) return entities(base[1]);
  }
}

async function instagramMedia(input: URL): Promise<Media> {
  let url = input;
  if (url.pathname.startsWith("/share/")) {
    const share = await providerFetch(url, (host) => INSTAGRAM_PAGES.has(host), { headers: SOCIAL_HEADERS });
    url = share.url;
    await share.response.body?.cancel();
  }
  const shortcode = url.pathname.match(/\/(?:p|reels?|tv)\/([\w-]{5,22})(?:\/|$)/i)?.[1];
  if (!shortcode) throw new HttpError(422, "Paste a public Instagram Reel or video post link.");
  const canonical = new URL(`/p/${shortcode}/`, INSTAGRAM_ORIGIN);
  const page = await providerFetch(canonical, (host) => INSTAGRAM_PAGES.has(host), { headers: SOCIAL_HEADERS });
  const html = await pageText(page.response);
  const meta = metadata(html, "og:video:secure_url") || metadata(html, "og:video");
  let title = metadata(html, "og:title") || "Instagram video";
  if (meta) return { title, urls: [meta], cdn: instagramCdn };

  // Use Instagram's logged-out post query. Restrict selection to this post and
  // its public result because the response can also include recommended videos.
  const token = html.match(/\["LSD",\[\],\{"token":"([\w-]+)"/)?.[1];
  if (token) {
    const id = [...shortcode].reduce((number, char) => number * 64n + BigInt(SHORTCODE_ALPHABET.indexOf(char)), 0n);
    const { response } = await providerFetch(new URL("/api/graphql", INSTAGRAM_ORIGIN), (host) => INSTAGRAM_PAGES.has(host), {
      method: "POST",
      headers: {
        "user-agent": USER_AGENT,
        "X-IG-App-ID": "936619743392459",
        "X-ASBD-ID": "359341",
        "X-IG-WWW-Claim": "0",
        "X-FB-Friendly-Name": IG_QUERY,
        "X-FB-LSD": token,
        "X-Requested-With": "XMLHttpRequest",
        Origin: INSTAGRAM_ORIGIN,
        Referer: canonical.toString(),
      },
      body: new URLSearchParams({
        lsd: token,
        fb_api_caller_class: "RelayModern",
        fb_api_req_friendly_name: IG_QUERY,
        server_timestamps: "true",
        variables: JSON.stringify({ media_id: id.toString() }),
        doc_id: "27130156389949648",
      }),
    }).catch((error: unknown) => {
      if (error instanceof HttpError && error.status === 422) return { response: new Response(null, { status: 422 }) };
      throw error;
    });
    let data: { data?: { xig_polaris_media?: { code?: string; if_not_gated_logged_out?: InstagramPost } } } | undefined;
    try {
      data = JSON.parse((await pageText(response)).split("\n", 1)[0]);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const root = data?.data?.xig_polaris_media;
    const post = root?.code === shortcode ? root.if_not_gated_logged_out : undefined;
    if (post) {
      title = post.caption?.text || (post.user?.username ? `@${post.user.username} on Instagram` : title);
      return {
        title,
        urls: [instagramAudio(post.video_dash_manifest || post.dash_info?.video_dash_manifest), post.video_url, ...(post.video_versions?.map((video) => video.url) ?? [])],
        cdn: instagramCdn,
      };
    }
  }
  return { title, urls: [], cdn: instagramCdn };
}

function driveMedia(url: URL): Media {
  if (/\/folders?\//.test(url.pathname)) throw new HttpError(400, "For a Google Drive folder, use the Drive folder tab.");
  const id = driveFileId(url.toString());
  if (!id || id.length > 128) throw new HttpError(400, "Paste the share link for one Google Drive media file.");
  const file = new URL("https://drive.usercontent.google.com/download");
  file.search = new URLSearchParams({ id, export: "download", confirm: "t" }).toString();
  const key = url.searchParams.get("resourcekey");
  if (key) file.searchParams.set("resourcekey", key);
  return {
    title: "Linked media",
    urls: [file.toString()],
    cdn: (host) => host === "drive.usercontent.google.com" || host.endsWith(".googleusercontent.com"),
  };
}

interface OpenedMedia {
  response: Response;
  url: URL;
  title: string;
  length: number;
}

/** Finds the media file behind a public link and starts downloading it. */
async function openMedia(input: URL, prefer?: "video"): Promise<OpenedMedia> {
  const source = linkSource(input);
  if (!["https:", "http:"].includes(input.protocol) || input.port || input.username || input.password) {
    throw new HttpError(400, "Paste a public link without credentials or a custom port.");
  }
  input = new URL(input);
  input.protocol = "https:";
  const media = source === "facebook" ? await facebookMedia(input) :
    source === "instagram" ? await instagramMedia(input) :
    source === "drive" ? driveMedia(input) : null;
  if (!media) throw new HttpError(400, "Use a public Facebook, Instagram or Google Drive file link here.");

  // The sound-only file is smaller but often in a streaming format that only browsers can open.
  if (prefer === "video" && media.urls.length > 1) media.urls.push(media.urls.shift());
  let tooLarge = false;
  for (const raw of new Set(media.urls.filter((url): url is string => Boolean(url)))) {
    const url = URL.canParse(raw) ? new URL(raw) : null;
    if (!url || !allowed(url, media.cdn)) continue;
    const headers = source === "drive" ? undefined : { "user-agent": USER_AGENT };
    const asset = await providerFetch(url, media.cdn, { headers }).catch((error: unknown) => {
      if (error instanceof HttpError && error.status === 422) return null;
      throw error;
    });
    if (!asset) continue;
    const { response } = asset;
    const type = response.headers.get("content-type")?.split(";", 1)[0].toLowerCase() || "";
    const length = Number(response.headers.get("content-length"));
    if (length > MAX_LINK_BYTES) tooLarge = true;
    if (response.ok && response.body && length <= MAX_LINK_BYTES &&
        (/^(audio|video)\//.test(type) || type === "application/octet-stream" || type === "application/mp4")) {
      return { response, url: asset.url, length, title: Array.from(media.title.trim().split("\n")[0]).slice(0, 180).join("").toWellFormed() };
    }
    await response.body?.cancel();
  }
  if (tooLarge) throw new HttpError(413, "Linked media exceeds 2 GB. Download it and upload an audio-only file instead.");
  const provider = source === "facebook" ? "Facebook" : source === "instagram" ? "Instagram" : "Google Drive";
  throw new HttpError(422, `${provider} did not provide downloadable media. Check that the video is public, or upload the file instead.`);
}

export async function publicMedia(input: URL): Promise<Response> {
  const { response, title, length } = await openMedia(input);
  const headers = new Headers({
    "content-type": "application/octet-stream",
    "content-disposition": "attachment",
    "cache-control": "no-store",
    "x-media-title": encodeURIComponent(title),
  });
  if (length > 0) headers.set("content-length", String(length));
  return new Response(response.body, { headers });
}

/** The direct address and title of a public Facebook or Instagram video, for reading it in parts on the server. */
export async function publicMediaLink(input: URL): Promise<{ url: string; title: string }> {
  const { response, url, title } = await openMedia(input, "video");
  await response.body?.cancel().catch(() => undefined);
  return { url: url.toString(), title };
}
