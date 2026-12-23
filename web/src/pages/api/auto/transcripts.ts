import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { contains, handler, json } from "../../../lib/http";
import { SOURCE_LABEL } from "../../../lib/labels";
import { requireWorkspace } from "../../../lib/workspaces";

const PAGE = 60;

/**
 * The team's transcripts (nightly Drive jobs, team Bridge PCs and SmartComm calls), newest first.
 * q: text to find, source: one kind, before: the cursor of the previous page ("time_id").
 */
export const GET: APIRoute = handler(async (context) => {
  const access = await requireWorkspace(context);
  const query = context.url.searchParams;
  const q = (query.get("q") || "").trim().slice(0, 200);
  const source = SOURCE_LABEL[query.get("source") || ""] ? query.get("source") : "";
  // The id settles the order of transcripts saved in the same moment, so no page skips one.
  const [, time, id] = (query.get("before") || "").match(/^(\d+)_(.+)$/) || [];
  const rows = await env.DB.prepare(
    `SELECT id, title, source_type, source_ref, mode, language, duration, created_at, substr(transcript, 1, 200) AS preview
       FROM transcriptions
      WHERE workspace_id = ?1 AND (created_at < ?2 OR (created_at = ?2 AND id < ?3))
        AND (?4 = '' OR ${contains("title", "?4")} OR ${contains("source_ref", "?4")} OR ${contains("transcript", "?4")})
        AND (?5 = '' OR source_type = ?5)
      ORDER BY created_at DESC, id DESC LIMIT ?6`,
  )
    .bind(access.workspace.id, Number(time) || Number.MAX_SAFE_INTEGER, id || "", q, source, PAGE + 1)
    .all<any>();
  const items = rows.results.slice(0, PAGE);
  const last = items[items.length - 1];
  return json({ items, next: rows.results.length > PAGE ? `${last.created_at}_${last.id}` : null });
});
