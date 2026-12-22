/**
 * Reads a byte range of a Google Drive file. Used to cut MP3 and WAV files into pieces
 * without downloading the whole file at once and without any container.
 *
 * Ways to reach the file, in order:
 *  1. the connected Drive account's token (private files of the Auto page)
 *  2. the team service account
 *  3. a Drive API key (file shared as "Anyone with the link")
 *  4. Drive's public download address
 */
import { env } from "cloudflare:workers";
import { googleAccessToken, serviceAccount } from "./google";

export interface DriveBytes {
  bytes: Uint8Array;
  /** Whole file size when the server told us. */
  total: number | null;
}

interface Source {
  label: string;
  url: string;
  headers: Record<string, string>;
}

async function sources(fileId: string, token?: string): Promise<Source[]> {
  const id = encodeURIComponent(fileId);
  const api = `${env.DRIVE_API_BASE || "https://www.googleapis.com/drive/v3"}/files/${id}`;
  const params = { alt: "media", supportsAllDrives: "true", acknowledgeAbuse: "true" };
  const list: Source[] = [];
  if (token) list.push({ label: "Drive account", url: `${api}?${new URLSearchParams(params)}`, headers: { authorization: `Bearer ${token}` } });
  else if (serviceAccount()) {
    try {
      list.push({ label: "service account", url: `${api}?${new URLSearchParams(params)}`, headers: { authorization: `Bearer ${await googleAccessToken()}` } });
    } catch (error) {
      console.warn("Service account token failed:", error);
    }
  }
  if (env.GOOGLE_DRIVE_API_KEY) {
    list.push({ label: "API key", url: `${api}?${new URLSearchParams({ ...params, key: env.GOOGLE_DRIVE_API_KEY })}`, headers: {} });
  }
  list.push({ label: "public link", url: `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`, headers: {} });
  return list;
}

export async function readUpTo(response: Response, skip: number, length: number): Promise<Uint8Array> {
  const out = new Uint8Array(length);
  const reader = response.body!.getReader();
  let seen = 0;
  let filled = 0;
  while (filled < length) {
    const { done, value } = await reader.read();
    if (done) break;
    let chunk = value;
    if (seen < skip) {
      const drop = Math.min(skip - seen, chunk.length);
      seen += drop;
      chunk = chunk.subarray(drop);
    }
    const take = Math.min(chunk.length, length - filled);
    out.set(chunk.subarray(0, take), filled);
    filled += take;
    seen += take;
  }
  await reader.cancel().catch(() => undefined);
  return out.subarray(0, filled);
}

export interface OpenedRange {
  response: Response;
  /** Bytes to drop first: the server ignored the range and sends the file from its beginning. */
  skip: number;
  /** Whole file size when the server told us. */
  total: number | null;
}

/** Asks one address for the bytes [start, end). Null means the range is past the end of the file. */
export async function openRange(request: (headers: Record<string, string>) => Promise<Response>, start: number, end: number): Promise<OpenedRange | null> {
  const response = await request({ range: `bytes=${start}-${end - 1}` });
  if (response.status === 416) return null;
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${response.status}`);
  }
  if ((response.headers.get("content-type") || "").includes("text/html")) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("a web page came back instead of the file");
  }
  if (response.status === 206) {
    const range = response.headers.get("content-range")?.match(/\/(\d+)$/);
    return { response, skip: 0, total: range ? Number(range[1]) : null };
  }
  return { response, skip: start, total: Number(response.headers.get("content-length")) || null };
}

/** Reads an opened range into memory. */
export async function readRange(opened: OpenedRange | null, length: number): Promise<DriveBytes> {
  if (!opened) return { bytes: new Uint8Array(0), total: null };
  const { response, skip, total } = opened;
  if (response.status === 206) return { bytes: new Uint8Array(await response.arrayBuffer()), total };
  // The server ignored Range and sends the whole file: read only what is needed, then stop.
  return { bytes: await readUpTo(response, skip, length), total };
}

/** Tries every way to reach a Drive file until one works. Throws an Error with a plain message on failure. */
async function fromDrive<T>(fileId: string, start: number, end: number, token: string | undefined, use: (opened: OpenedRange | null) => Promise<T>): Promise<T> {
  const problems: string[] = [];
  for (const source of await sources(fileId, token)) {
    try {
      return await use(await openRange((headers) => fetch(source.url, { headers: { ...source.headers, ...headers } }), start, end));
    } catch (error) {
      problems.push(`${source.label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(
    `Could not read this file from Google Drive. Check that it is shared with the app or as "Anyone with the link". (${problems.join("; ").slice(0, 300)})`,
  );
}

/** Bytes [start, end) of a Drive file. */
export function driveRange(fileId: string, start: number, end: number, token?: string): Promise<DriveBytes> {
  return fromDrive(fileId, start, end, token, (opened) => readRange(opened, end - start));
}

/** The same bytes as a stream, for reading past a video's picture without keeping it in memory. */
export function driveOpen(fileId: string, start: number, end: number, token?: string): Promise<OpenedRange | null> {
  return fromDrive(fileId, start, end, token, async (opened) => opened);
}
