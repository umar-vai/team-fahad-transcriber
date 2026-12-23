/**
 * Lists the MP3 and WAV audio files inside a public Google Drive folder (and its subfolders).
 *
 * Order of methods:
 *  1. Drive API with the team service account (GOOGLE_SERVICE_ACCOUNT_JSON), no file limit
 *  2. Drive API with an API key (GOOGLE_DRIVE_API_KEY), no file limit
 *  3. Drive's public "embedded folder view" page, which needs no key
 */
import { env } from "cloudflare:workers";
import { googleApi, serviceAccount } from "./google";
import { HttpError } from "./http";

export interface DriveFile {
  id: string;
  name: string;
  /** Name with its subfolder, e.g. "Week 2 / Class 5.mp4". */
  path: string;
  mimeType?: string;
  size?: number;
}

export interface DriveFolder {
  id: string;
  name: string;
  files: DriveFile[];
  method: "account" | "service-account" | "api-key" | "public-page";
}

/** MP3 and WAV can be cut by bytes; FLAC is sent whole (up to 12 MB). No container is needed to prepare them. */
const MEDIA_EXT = /\.(mp3|wav|flac)$/i;
const FOLDER_MIME = "application/vnd.google-apps.folder";
const MAX_FILES = 5000;
const MAX_DEPTH = 4;

/**
 * The folder id of a Google Drive folder link. The link may sit inside other pasted text
 * ("ijtima audio: https://drive.google.com/..."), lack https://, or have extra parts (u/0, ?usp=sharing).
 */
export function driveFolderId(raw: string): string | null {
  const found = String(raw || "").match(/(?:https?:\/\/)?(?:[\w-]+\.)*drive\.google\.com\/[^\s<>"'`]*/i);
  if (!found) return null;
  let link = found[0].replace(/[).,;:!?\]]+$/, "");
  if (!/^https?:\/\//i.test(link)) link = `https://${link}`;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (!/(^|\.)drive\.google\.com$/i.test(url.hostname)) return null;
  const match = url.pathname.match(/\/folders\/([\w-]{10,})/);
  if (match) return match[1];
  const id = url.searchParams.get("id");
  if (/\/(open|embeddedfolderview|folderview)\/?$/.test(url.pathname) && id && /^[\w-]{10,}$/.test(id)) return id;
  return null;
}

export function driveFileUrl(id: string): string {
  return `https://drive.google.com/file/d/${id}/view`;
}

export function driveFolderUrl(id: string): string {
  return `https://drive.google.com/drive/folders/${id}`;
}

export function isMedia(name: string, mimeType?: string): boolean {
  if (MEDIA_EXT.test(name)) return true;
  return Boolean(mimeType && /^audio\/(mpeg|mp3|wav|x-wav|wave|vnd\.wave|flac|x-flac)$/i.test(mimeType));
}

/** MP4, M4A and MOV: the server reads only their sound (see mp4audio.ts). Off for website folders and the nightly job. */
export function isMp4Media(name: string, mimeType?: string): boolean {
  return /\.(mp4|m4a|m4v|mov)$/i.test(name) || Boolean(mimeType && /^(video\/(mp4|quicktime|x-m4v)|audio\/(mp4|x-m4a|m4a))$/i.test(mimeType));
}

type Wanted = (name: string, mimeType?: string) => boolean;

function naturalSort(files: DriveFile[]): DriveFile[] {
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return files.sort((a, b) => collator.compare(a.path, b.path));
}

// ---------- Drive API ----------

/** Overridable for local tests only. */
function driveBase(): string {
  return env.DRIVE_API_BASE || "https://www.googleapis.com/drive/v3";
}

export type ApiGet = (path: string, params: Record<string, string>) => Promise<any>;

export function apiWithServiceAccount(): ApiGet {
  return (path, params) => googleApi(`${driveBase()}/${path}?${new URLSearchParams(params)}`);
}

export function apiWithKey(key: string): ApiGet {
  return async (path, params) => {
    const response = await fetch(`${driveBase()}/${path}?${new URLSearchParams({ ...params, key })}`);
    const payload: any = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(String(payload?.error?.message || `Drive API error ${response.status}`));
      (error as any).status = response.status;
      throw error;
    }
    return payload;
  };
}

async function listWithApi(folderId: string, get: ApiGet, wanted: Wanted): Promise<{ name: string; files: DriveFile[] }> {
  const shared = { supportsAllDrives: "true" };
  const root = await get(`files/${folderId}`, { ...shared, fields: "id,name,mimeType" });
  if (root.mimeType !== FOLDER_MIME) throw new HttpError(400, "This Drive link is a file, not a folder. Paste the folder link.");
  const files: DriveFile[] = [];
  const walk = async (id: string, prefix: string, depth: number) => {
    let pageToken = "";
    do {
      const page = await get("files", {
        ...shared,
        includeItemsFromAllDrives: "true",
        q: `'${id}' in parents and trashed = false`,
        fields: "nextPageToken,files(id,name,mimeType,size,shortcutDetails)",
        pageSize: "1000",
        ...(pageToken ? { pageToken } : {}),
      });
      for (const item of page.files || []) {
        const name = String(item.name || "");
        let fileId = String(item.id);
        let mimeType = String(item.mimeType || "");
        if (mimeType === "application/vnd.google-apps.shortcut" && item.shortcutDetails) {
          fileId = String(item.shortcutDetails.targetId);
          mimeType = String(item.shortcutDetails.targetMimeType || "");
        }
        if (mimeType === FOLDER_MIME) {
          if (depth < MAX_DEPTH) await walk(fileId, `${prefix}${name} / `, depth + 1);
        } else if (wanted(name, mimeType) && files.length < MAX_FILES) {
          files.push({ id: fileId, name, path: prefix + name, mimeType, size: item.size ? Number(item.size) : undefined });
        }
      }
      pageToken = page.nextPageToken || "";
    } while (pageToken && files.length < MAX_FILES);
  };
  await walk(folderId, "", 0);
  return { name: String(root.name || "Drive folder"), files };
}

// ---------- Public page (no key) ----------

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .trim();
}

/** Parse Drive's embedded folder view page into folders and files. */
export function parseEmbeddedFolderView(html: string): { name: string; entries: { id: string; name: string; folder: boolean }[] } {
  const titleMatch = html.match(/<title>([^<]*)<\/title>/i);
  const name = decodeHtml(titleMatch ? titleMatch[1] : "").replace(/\s+-\s+Google Drive$/i, "") || "Drive folder";
  const entries: { id: string; name: string; folder: boolean }[] = [];
  const blocks = html.split(/<div class="flip-entry"/).slice(1);
  for (const block of blocks) {
    const id = block.match(/id="entry-([\w-]+)"/)?.[1];
    const title = block.match(/<div class="flip-entry-title">([^<]*)<\/div>/)?.[1];
    const href = block.match(/<a href="([^"]+)"/)?.[1] || "";
    if (!id || title === undefined) continue;
    entries.push({ id, name: decodeHtml(title), folder: /\/folders\//.test(href) });
  }
  return { name, entries };
}

async function listWithPublicPage(folderId: string, wanted: Wanted): Promise<{ name: string; files: DriveFile[] }> {
  const files: DriveFile[] = [];
  let rootName = "Drive folder";
  const walk = async (id: string, prefix: string, depth: number) => {
    const response = await fetch(`https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(id)}`, {
      headers: { "user-agent": "Mozilla/5.0", "accept-language": "en-US,en;q=0.8" },
    });
    if (!response.ok) {
      if (depth === 0) {
        throw new HttpError(400, "Could not open this Drive folder. Make sure it is shared as \"Anyone with the link\".");
      }
      return;
    }
    const page = parseEmbeddedFolderView(await response.text());
    if (depth === 0) rootName = page.name;
    for (const entry of page.entries) {
      if (entry.folder) {
        if (depth < MAX_DEPTH) await walk(entry.id, `${prefix}${entry.name} / `, depth + 1);
      } else if (wanted(entry.name) && files.length < MAX_FILES) {
        files.push({ id: entry.id, name: entry.name, path: prefix + entry.name });
      }
    }
  };
  await walk(folderId, "", 0);
  return { name: rootName, files };
}

/** get: read the folder with this connected account instead. mp4: also list MP4, M4A and MOV files. */
export async function listDriveFolder(folderId: string, options: { get?: ApiGet; mp4?: boolean } = {}): Promise<DriveFolder> {
  const wanted: Wanted = options.mp4 ? (name, mime) => isMedia(name, mime) || isMp4Media(name, mime) : isMedia;
  if (options.get) {
    const result = await listWithApi(folderId, options.get, wanted);
    return { id: folderId, name: result.name, files: naturalSort(result.files), method: "account" };
  }
  const attempts: { method: DriveFolder["method"]; run: () => Promise<{ name: string; files: DriveFile[] }> }[] = [];
  if (serviceAccount()) attempts.push({ method: "service-account", run: () => listWithApi(folderId, apiWithServiceAccount(), wanted) });
  if (env.GOOGLE_DRIVE_API_KEY) attempts.push({ method: "api-key", run: () => listWithApi(folderId, apiWithKey(env.GOOGLE_DRIVE_API_KEY!), wanted) });
  attempts.push({ method: "public-page", run: () => listWithPublicPage(folderId, wanted) });

  let lastError: unknown = null;
  for (const attempt of attempts) {
    try {
      const result = await attempt.run();
      return { id: folderId, name: result.name, files: naturalSort(result.files), method: attempt.method };
    } catch (error) {
      if (error instanceof HttpError && error.message.includes("not a folder")) throw error;
      console.warn(`Drive listing with ${attempt.method} failed:`, error);
      lastError = error;
    }
  }
  if (lastError instanceof HttpError) throw lastError;
  throw new HttpError(400, "Could not read this Drive folder. Make sure it is shared as \"Anyone with the link\".");
}
