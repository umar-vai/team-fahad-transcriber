/** Starts and follows transcription jobs for AI assistants. The work itself is done by LinkJob and BatchRunner. */
import { env } from "cloudflare:workers";
import type { BatchConfig, BatchMode } from "../batch/runner";
import type { User } from "../lib/auth";
import { driveFileUrl, driveFolderId, driveFolderUrl } from "../lib/drive";
import { findDriveFile, findDriveFolder } from "../lib/driveaccess";
import { driveFileId } from "../lib/drivename";
import { checkPublicUrl, type FileRef } from "../lib/filesource";
import type { Mode } from "../lib/gemini";
import { HttpError } from "../lib/http";
import { linkSource } from "../lib/link-source";
import { youtubeId } from "../lib/media";
import { requireMinutes } from "../lib/plans";
import { publicMediaLink } from "../lib/public-media";
import { NO_SHEET } from "../lib/workspaces";
import { MAX_VIDEO_SECONDS, startYoutubeJob } from "../lib/youtubejob";

/** Assistants repeat a call when an answer is slow: the same request within this time returns the same job. */
const SAME_REQUEST_MS = 6 * 3600_000;
/** A runaway assistant cannot use up the Gemini quota. */
const MAX_JOBS_PER_DAY = 200;
export const MAX_FOLDER_FILES = 500;

export interface JobOptions {
  mode: Mode;
  language: string;
  vocab: string[];
}

export interface JobView {
  id: string;
  kind: "file" | "folder";
  title: string;
  status: "running" | "done" | "failed" | "cancelled";
  done: number;
  total: number;
  waiting?: boolean;
  error?: string | null;
  transcriptId?: string | null;
  files?: { name: string; status: string; error: string | null; transcriptId: string | null; detail?: string | null }[];
}

interface JobRow {
  id: string;
  kind: "file" | "folder";
}

/** Returns the job that already answers this request, or runs `start` and remembers the new one. */
async function once(user: User, kind: JobRow["kind"], key: string, again: boolean, start: () => Promise<string>): Promise<{ job: JobView; reused: boolean }> {
  const now = Date.now();
  if (!again) {
    const earlier = await env.DB.prepare("SELECT id, kind FROM mcp_jobs WHERE user_id = ? AND request_key = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1")
      .bind(user.id, key, now - SAME_REQUEST_MS).first<JobRow>();
    const job = earlier && await viewJob(user, earlier);
    if (job && (job.status === "running" || job.status === "done")) return { job, reused: true };
  }
  const today = await env.DB.prepare("SELECT COUNT(*) AS n FROM mcp_jobs WHERE user_id = ? AND created_at > ?").bind(user.id, now - 86400_000).first<{ n: number }>();
  if ((today?.n || 0) >= MAX_JOBS_PER_DAY) throw new HttpError(429, `The daily limit of ${MAX_JOBS_PER_DAY} jobs from AI assistants is reached. Try again tomorrow, or use the website.`);
  await requireMinutes(user.id);
  const id = await start();
  await env.DB.prepare("INSERT INTO mcp_jobs (id, user_id, kind, request_key, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, user.id, kind, key, now).run();
  const job = await viewJob(user, { id, kind });
  if (!job) throw new Error("The new job could not be read.");
  return { job, reused: false };
}

const requestKey = (source: string, options: JobOptions) => JSON.stringify([source, options.mode, options.language, options.vocab]).slice(0, 4000);

async function startFile(user: User, options: JobOptions, info: { file: FileRef; url: string; title: string; sourceType: string }): Promise<string> {
  const id = crypto.randomUUID();
  await env.LINK_JOB.getByName(id).start({
    id, userId: user.id, url: info.url, title: info.title, duration: null, ranges: [], createdAt: Date.now(), file: info.file, sourceType: info.sourceType, ...options,
  });
  return id;
}

/** The last part of a link's path, as a title. */
function nameFromUrl(url: URL): string {
  const last = url.pathname.split("/").filter(Boolean).pop() || url.hostname;
  let name = last;
  try { name = decodeURIComponent(last); } catch {}
  return name.replace(/\.[A-Za-z0-9]{2,5}$/, "").slice(0, 200) || url.hostname;
}

export async function startLink(user: User, raw: string, options: JobOptions & { again: boolean; durationMinutes?: number }) {
  const { again, durationMinutes, ...job } = options;
  const link = raw.trim();
  if (!URL.canParse(link)) throw new HttpError(400, "This is not a link. Give the full address, starting with https://");
  const url = new URL(link);
  if (driveFolderId(link)) throw new HttpError(400, "This link is a Drive folder. Use transcribe_drive_folder for it.");
  const source = linkSource(url);

  if (source === "youtube") {
    const videoId = youtubeId(link);
    if (!videoId || !/^[\w-]{11}$/.test(videoId)) throw new HttpError(400, "This YouTube link has no video in it. Give the link of one video, not of a channel or playlist.");
    return once(user, "file", requestKey(`youtube:${videoId}`, job), again, async () => {
      const seconds = durationMinutes ? Math.min(durationMinutes * 60, MAX_VIDEO_SECONDS) : undefined;
      const started = await startYoutubeJob({ userId: user.id, videoId, ...job, knownDuration: seconds, needDuration: true });
      if (!started) throw new HttpError(400, "YouTube did not tell our server how long this video is. Find out its length (or ask the person), round it up, and call transcribe again with video_minutes.");
      return started.id;
    });
  }
  if (source === "drive") {
    const id = driveFileId(link);
    if (!id) throw new HttpError(400, "This Google link is not a Drive file. Use the share link of one recording.");
    return once(user, "file", requestKey(`drive:${id}`, job), again, async () => {
      const file = await findDriveFile(user, id);
      return startFile(user, job, { file: { kind: "drive", id: file.id, accountId: file.accountId }, url: driveFileUrl(file.id), title: file.title, sourceType: "drive" });
    });
  }
  const direct = checkPublicUrl(link).toString();
  return once(user, "file", requestKey(direct, job), again, async () => {
    if (source === "direct") return startFile(user, job, { file: { kind: "url", url: direct }, url: direct, title: nameFromUrl(url), sourceType: "link" });
    const media = await publicMediaLink(url);
    return startFile(user, job, { file: { kind: "url", url: media.url }, url: direct, title: media.title, sourceType: "link" });
  });
}

/** A file the person attached in ChatGPT, which hands over a short-lived download address. */
export async function startAttachment(user: User, file: { download_url: string; file_id: string; file_name?: string }, options: JobOptions & { again: boolean }) {
  const { again, ...job } = options;
  const url = checkPublicUrl(file.download_url).toString();
  const name = (file.file_name || "Attached file").slice(0, 200);
  // The address itself is a key to the file, so only the file's name goes to History.
  return once(user, "file", requestKey(`attachment:${file.file_id}`, job), again, () =>
    startFile(user, job, { file: { kind: "url", url }, url: name, title: name.replace(/\.[A-Za-z0-9]{2,5}$/, ""), sourceType: "upload" }));
}

export async function startFolder(user: User, link: string, options: JobOptions & { again: boolean }) {
  const { again, ...job } = options;
  if (job.mode !== "smart" && job.mode !== "detailed") throw new HttpError(400, "Folders can be transcribed as clean or subtitles only.");
  const folderId = driveFolderId(link);
  if (!folderId || !/^[\w-]{10,128}$/.test(folderId)) throw new HttpError(400, "Give a Google Drive folder link (drive.google.com/drive/folders/...).");
  return once(user, "folder", requestKey(`folder:${folderId}`, job), again, async () => {
    const folder = await findDriveFolder(user, folderId);
    if (!folder.files.length) throw new HttpError(400, `No recordings were found in "${folder.name}". Supported: MP3, WAV, FLAC, M4A, MP4 and MOV.`);
    if (folder.files.length > MAX_FOLDER_FILES) throw new HttpError(400, `This folder has ${folder.files.length} recordings. Up to ${MAX_FOLDER_FILES} can be started from an AI assistant; use a smaller folder.`);
    const id = crypto.randomUUID();
    const config: BatchConfig = {
      id, userId: user.id, folderId, folderName: folder.name, folderUrl: driveFolderUrl(folderId), mode: job.mode as BatchMode, language: job.language, vocab: job.vocab,
      appUrl: "", createdAt: Date.now(), total: folder.files.length, authDrive: folder.accountId !== undefined, accountId: folder.accountId,
      // The assistant hands the text to the person, so no Notion page and no spreadsheet tab is made.
      notion: false, spreadsheet: NO_SHEET,
    };
    await env.DB.prepare(
      `INSERT INTO batches (id, user_id, folder_id, folder_name, folder_url, mode, language, total, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
    ).bind(id, user.id, folderId, folder.name.slice(0, 300), config.folderUrl, config.mode, config.language, config.total, config.createdAt).run();
    await env.BATCH_RUNNER.getByName(id, { locationHint: "enam" }).start(config, folder.files.map((f) => ({ id: f.id, path: f.path, name: f.name })));
    return id;
  });
}

async function viewJob(user: User, row: JobRow): Promise<JobView | null> {
  if (row.kind === "folder") {
    const status = await env.BATCH_RUNNER.getByName(row.id).status(user.id);
    if (!status) return null;
    const finished = status.items.filter((item) => item.status === "done" || item.status === "failed").length;
    return {
      id: row.id, kind: "folder", title: status.folderName, status: status.status, done: finished, total: status.items.length,
      files: status.items.map((item) => ({
        name: item.name, status: item.status, error: item.error, transcriptId: item.historyId,
        detail: item.detail || (item.parts ? `${item.partsDone} of ${item.parts} parts done` : null),
      })),
    };
  }
  const status = await env.LINK_JOB.getByName(row.id).status(user.id);
  if (status) {
    return {
      id: row.id, kind: "file", title: status.title, status: status.status, done: status.done, total: status.total,
      waiting: status.waiting, error: status.error, transcriptId: status.historyId,
    };
  }
  // The job's own storage is removed after a day; its transcript has the same id.
  const saved = await env.DB.prepare("SELECT id, title FROM transcriptions WHERE id = ? AND user_id = ?").bind(row.id, user.id).first<{ id: string; title: string }>();
  return saved ? { id: row.id, kind: "file", title: saved.title, status: "done", done: 1, total: 1, transcriptId: saved.id } : null;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The job's progress. Waits up to `seconds` for it to finish, so the assistant does not have to ask again and again. */
export async function followJob(user: User, id: string, seconds: number): Promise<JobView> {
  const row = await env.DB.prepare("SELECT id, kind FROM mcp_jobs WHERE id = ? AND user_id = ?").bind(id, user.id).first<JobRow>();
  const until = Date.now() + seconds * 1000;
  for (;;) {
    const job = row && await viewJob(user, row);
    if (!job) throw new HttpError(404, "This job was not found. Finished transcripts can be found with search_transcripts.");
    if (job.status !== "running" || Date.now() >= until) return job;
    await pause(Math.min(3000, Math.max(0, until - Date.now())));
  }
}
