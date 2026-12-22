/**
 * Fluency, proficiency and professionalism scores for Bridge files. A file is scored right after it is saved
 * (in the background), and the 5 minute cron scores anything that was missed (Gemini busy, a deploy, older files).
 */
import { env } from "cloudflare:workers";
import { scoreConversation } from "./gemini";

/** Shorter recordings do not say enough about how someone speaks. */
const MIN_WORDS = 25;
const MAX_TRIES = 4;

interface Pending {
  device_id: string;
  fingerprint: string;
  history_id: string | null;
  words: number;
  score_tries: number;
}

async function setState(row: Pending, state: string, extra = ""): Promise<void> {
  await env.DB.prepare(`UPDATE bridge_files SET score_state = ?, score_tries = score_tries + 1 ${extra} WHERE device_id = ? AND fingerprint = ?`)
    .bind(state, row.device_id, row.fingerprint)
    .run();
}

/** Scores one file. Returns true when a score was saved. Never throws. */
export async function scoreRow(row: Pending): Promise<boolean> {
  try {
    if (!row.history_id || Number(row.words || 0) < MIN_WORDS) {
      await setState(row, "skip");
      return false;
    }
    const tx = await env.DB.prepare("SELECT transcript FROM transcriptions WHERE id = ?").bind(row.history_id).first<{ transcript: string }>();
    if (!tx?.transcript?.trim()) {
      await setState(row, "skip");
      return false;
    }
    const score = await scoreConversation(tx.transcript);
    await env.DB.prepare(
      `UPDATE bridge_files SET score_fluency = ?, score_proficiency = ?, score_professional = ?, score_overall = ?, score_note = ?,
          score_state = 'done', score_tries = score_tries + 1 WHERE device_id = ? AND fingerprint = ?`,
    )
      .bind(score.fluency, score.proficiency, score.professionalism, score.overall, score.note || null, row.device_id, row.fingerprint)
      .run();
    return true;
  } catch (error) {
    console.error("Scoring failed:", error);
    // NULL keeps it in the queue for the cron; after a few tries it stops.
    await env.DB.prepare("UPDATE bridge_files SET score_tries = score_tries + 1, score_state = CASE WHEN score_tries + 1 >= ? THEN 'error' ELSE NULL END WHERE device_id = ? AND fingerprint = ?")
      .bind(MAX_TRIES, row.device_id, row.fingerprint)
      .run()
      .catch(() => {});
    return false;
  }
}

export async function scoreFile(deviceId: string, fingerprint: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT device_id, fingerprint, history_id, words, score_tries FROM bridge_files WHERE device_id = ? AND fingerprint = ? AND status = 'done' AND score_state IS NULL")
    .bind(deviceId, fingerprint)
    .first<Pending>();
  return row ? scoreRow(row) : false;
}

/** The cron: score a few waiting files, newest first. */
export async function scorePending(limit = 12): Promise<number> {
  const rows = await env.DB.prepare(
    `SELECT device_id, fingerprint, history_id, words, score_tries FROM bridge_files
      WHERE score_state IS NULL AND status = 'done' AND created_at > ? ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(Date.now() - 31 * 86_400_000, limit)
    .all<Pending>();
  let scored = 0;
  for (const row of rows.results) if (await scoreRow(row)) scored++;
  return scored;
}
