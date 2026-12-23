/**
 * One media file somewhere on the internet (a Google Drive file or a direct link), read in small pieces.
 * Shared by the link jobs and the folder batches, so both understand the same formats.
 */
import { driveAccessToken } from "./autodrive";
import { MP3_SLACK, PROBE_BYTES, UnsupportedAudioError, buildPart, planParts, probeAudioWith, type AudioInfo, type PartPlan } from "./audiosplit";
import { driveOpen, driveRange, openRange, readRange, type DriveBytes, type OpenedRange } from "./drivefetch";
import { cachedTrack, isMp4, probeMp4, readMp4Part } from "./mp4audio";
import { HttpError } from "./http";

export type FileRef =
  /** accountId: the connected Drive account that may open this private file ("" = the first connected one). */
  | { kind: "drive"; id: string; accountId?: string }
  | { kind: "url"; url: string };

export interface FileSource {
  key: string;
  range(start: number, end: number): Promise<DriveBytes>;
  open(start: number, end: number): Promise<OpenedRange | null>;
}

const LINK_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

/** Only normal public web addresses: https, no password, no custom port, no bare IP address or local name. */
export function checkPublicUrl(raw: string): URL {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || url.protocol !== "https:") throw new HttpError(400, "Use a full public link that starts with https://");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (url.username || url.password || url.port || !host.includes(".") || host.startsWith("[") || /^[\d.]+$/.test(host) || /\.(local|localhost|internal|lan|home|arpa)$/.test(host)) {
    throw new HttpError(400, "This link does not point to a public website.");
  }
  return url;
}

/** Follows redirects by hand, so every address on the way is checked too. */
async function fetchPublic(raw: string, headers: Record<string, string>): Promise<Response> {
  let url = checkPublicUrl(raw);
  // The time limit is for the answer to begin; reading a long file may take longer.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error("The website timed out.")), LINK_TIMEOUT_MS);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const response = await fetch(url, { headers: { "user-agent": "TEAMCRIBER/1.0", ...headers }, redirect: "manual", signal: abort.signal });
      const next = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get("location") : null;
      if (!next) return response;
      await response.body?.cancel().catch(() => undefined);
      url = checkPublicUrl(new URL(next, url).toString());
    }
  } finally {
    clearTimeout(timer);
  }
  throw new Error("This link redirects too many times.");
}

export async function fileSource(ref: FileRef): Promise<FileSource> {
  if (ref.kind === "drive") {
    const token = ref.accountId !== undefined ? await driveAccessToken(ref.accountId) : undefined;
    return {
      key: `drive:${ref.id}`,
      range: (start, end) => driveRange(ref.id, start, end, token),
      open: (start, end) => driveOpen(ref.id, start, end, token),
    };
  }
  const open = async (start: number, end: number) => {
    try {
      return await openRange((headers) => fetchPublic(ref.url, headers), start, end);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new Error(`Could not read the file from this link (${error instanceof Error ? error.message : String(error)}).`);
    }
  };
  return { key: `url:${ref.url}`, open, range: async (start, end) => readRange(await open(start, end), end - start) };
}

/** Reads the header of the file and plans parts of about 5 minutes. */
export async function probeFile(source: FileSource): Promise<{ audio: AudioInfo; parts: PartPlan[] }> {
  const head = await source.range(0, PROBE_BYTES);
  if (!head.bytes.length) throw new UnsupportedAudioError("This file is empty.");
  if (isMp4(head.bytes)) return probeMp4(head.bytes, head.total ?? Infinity, async (start, end) => (await source.range(start, end)).bytes);
  const audio = await probeAudioWith(head.bytes, head.total ?? head.bytes.length, async (start, end) => (await source.range(start, end)).bytes);
  return { audio, parts: planParts(audio) };
}

/** The sound of one part, as a small file Gemini can read. */
export async function readPart(source: FileSource, audio: AudioInfo, part: PartPlan): Promise<{ kind: "inline"; mimeType: string; data: ArrayBuffer }> {
  const { data, mimeType } = audio.kind === "mp4" ? await readMp4(source, audio, part) : await readPlain(source, audio, part);
  return { kind: "inline", mimeType, data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer };
}

async function readPlain(source: FileSource, audio: AudioInfo, part: PartPlan) {
  const isLast = part.end >= audio.dataEnd;
  // MP3 pieces are read a little past their end so the cut can move to the next frame.
  const wanted = audio.kind === "mp3" && !isLast ? part.end + MP3_SLACK : part.end;
  const fetched = await source.range(part.start, Math.min(wanted, audio.dataEnd));
  if (!fetched.bytes.length) throw new Error("The file returned no data for this part. Please try again.");
  return buildPart(audio, part, fetched.bytes, isLast);
}

async function readMp4(source: FileSource, audio: AudioInfo, part: PartPlan) {
  const track = await cachedTrack(source.key, audio.mp4!, async (start, end) => (await source.range(start, end)).bytes);
  return readMp4Part(track, part, async (start, end) => {
    const opened = await source.open(start, end);
    if (!opened?.response.body) throw new Error("The file returned no data for this part. Please try again.");
    return { body: opened.response.body, skip: opened.skip };
  });
}
