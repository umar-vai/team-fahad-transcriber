import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { LANGUAGES } from "../../../lib/gemini";
import { handler, HttpError, json, requireUser } from "../../../lib/http";
import { driveFolderId, driveFolderUrl } from "../../../lib/drive";
import { findDriveFolder } from "../../../lib/driveaccess";
import { requireMinutes } from "../../../lib/plans";
import { mayUseSharedExports, NO_SHEET } from "../../../lib/workspaces";
import { BATCH_MODES, type BatchConfig, type BatchMode } from "../../../batch/runner";

/** Folder batches of the signed-in user (one small D1 query). */
export const GET: APIRoute = handler(async (context) => {
  const user = requireUser(context);
  const rows = await env.DB.prepare(
    `SELECT id, folder_name, folder_url, mode, total, done_count, failed_count, status, notion_url, sheet_url, created_at, finished_at
       FROM batches WHERE user_id = ? AND workspace_id IS NULL ORDER BY created_at DESC LIMIT 100`,
  )
    .bind(user.id)
    .all();
  return json({ items: rows.results });
});

/** Start transcribing every video in a public Google Drive folder. */
export const POST: APIRoute = handler(async (context) => {
  const user = requireUser(context);
  const body: any = await context.request.json().catch(() => ({}));
  const pasted = String(body.url || "").trim();
  const folderId = driveFolderId(pasted);
  if (!folderId) {
    if (/drive\.google\.com\/(file\/d\/|uc\?)/i.test(pasted)) {
      throw new HttpError(400, "This is the link of one file, not a folder. Paste it in the Paste links tab, or paste the folder's link here.");
    }
    throw new HttpError(400, pasted
      ? "This is not a Google Drive folder link. Open the folder in Google Drive, press Share, then Copy link, and paste that link here (it looks like drive.google.com/drive/folders/...)."
      : "Paste the Google Drive folder link first (drive.google.com/drive/folders/...).");
  }
  const mode = String(body.mode || "smart") as BatchMode;
  if (!(mode in BATCH_MODES)) throw new HttpError(400, "Choose Smart clean or Subtitles (timed).");
  const language = String(body.language || "Bangla (Bangladesh)");
  if (!LANGUAGES[language]) throw new HttpError(400, "Unknown language.");
  const vocab = String(body.vocab || "")
    .split(/[\n,]+/)
    .map((v) => v.trim())
    .filter(Boolean)
    .slice(0, 100);

  await requireMinutes(user.id);
  // Public folders, and private folders of a Drive account connected to a team this person manages.
  const folder = await findDriveFolder(user, folderId);
  if (!folder.files.length) {
    throw new HttpError(400, `No recordings were found in "${folder.name}" or its subfolders. Supported: MP3, WAV, FLAC, M4A, MP4 and MOV. If the files are there, share the folder as "Anyone with the link".`);
  }

  const shared = await mayUseSharedExports(user);
  const id = crypto.randomUUID();
  const config: BatchConfig = {
    id,
    userId: user.id,
    folderId,
    folderName: folder.name,
    folderUrl: driveFolderUrl(folderId),
    mode,
    language,
    vocab,
    appUrl: context.url.origin,
    createdAt: Date.now(),
    total: folder.files.length,
    authDrive: folder.accountId !== undefined,
    accountId: folder.accountId,
    // Other people's transcripts never go to the original team's Notion page and spreadsheet.
    ...(shared ? {} : { notion: false, spreadsheet: NO_SHEET }),
  };
  await env.DB.prepare(
    `INSERT INTO batches (id, user_id, folder_id, folder_name, folder_url, mode, language, total, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
  )
    .bind(id, user.id, folderId, folder.name.slice(0, 300), config.folderUrl, mode, language, config.total, config.createdAt)
    .run();
  await env.BATCH_RUNNER.getByName(id, { locationHint: "enam" }).start(config, folder.files.map((f) => ({ id: f.id, path: f.path, name: f.name })));
  return json({ id, folderName: folder.name, total: folder.files.length, listedWith: folder.method });
});
