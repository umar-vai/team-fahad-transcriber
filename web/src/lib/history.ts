/** A person's own transcripts (History page and /api/history). */
import { env } from "cloudflare:workers";
import { fixDriveTitles } from "./drivename";
import { contains } from "./http";
import { SOURCE_LABEL } from "./labels";
import type { Segment } from "./segments";

export const HISTORY_PAGE = 50;

export async function listHistory(userId: string, options: { q?: string | null; source?: string | null; page?: number; limit?: number }): Promise<{ items: any[]; total: number; page: number; pages: number }> {
  const q = String(options.q || "").trim().slice(0, 200);
  const source = SOURCE_LABEL[String(options.source || "")] ? String(options.source) : "";
  const limit = options.limit || HISTORY_PAGE;
  const where = `user_id = ?1 AND workspace_id IS NULL AND (?2 = '' OR ${contains("title", "?2")} OR ${contains("transcript", "?2")}) AND (?3 = '' OR source_type = ?3)`;
  const values = [userId, q, source];
  const total = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM transcriptions WHERE ${where}`).bind(...values).first<{ n: number }>())?.n || 0;
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(options.page) || 1)));
  const { results } = await env.DB.prepare(
    `SELECT id, title, source_type, source_ref, mode, language, duration, created_at, substr(transcript, 1, 220) AS preview
       FROM transcriptions WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ?4 OFFSET ?5`,
  ).bind(...values, limit, (page - 1) * limit).all<any>();
  // Old Drive link transcripts were saved as "google_drive_media": show (and save) the file's real name.
  await fixDriveTitles(results).catch((error) => console.warn("Drive titles", error));
  return { items: results, total, page, pages };
}

/** Subtitle lines sent by the browser after an edit, or null when they are not usable. */
export function cleanSegments(raw: unknown): Segment[] | null {
  if (!Array.isArray(raw) || raw.length > 20000) return null;
  const segments: Segment[] = [];
  for (const line of raw) {
    const start = Number(line?.start), end = Number(line?.end), text = String(line?.text ?? "").trim();
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0) return null;
    if (!text) continue;
    const speaker = String(line?.speaker ?? "").trim().slice(0, 80);
    segments.push({ start, end: Math.max(start, end), text: text.slice(0, 5000), ...(speaker ? { speaker } : {}) });
  }
  return segments;
}
