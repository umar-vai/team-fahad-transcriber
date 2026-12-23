/**
 * SmartComm call center: recorded calls of a team are listed from SmartComm's API, every recording is downloaded
 * into memory only, transcribed with speakers, read for business insights (customer needs, booking chance,
 * objections, call backs, agent scores) and then dropped. The audio is never stored anywhere.
 *
 * Flow (all driven by the 5 minute cron, so nothing depends on one long request):
 *  1. Days to list: on connect the last 30 days (SmartComm keeps recordings 30 days), then every day after 00:30
 *     Bangladesh time the day before (a call that started before midnight has finished by then).
 *  2. A listed day stores one row per call (SmartComm's id is the key, so a repeat never adds a call twice).
 *     Calls without a recording or shorter than the team's minimum are kept as "skipped" so counts stay honest.
 *  3. A few queued calls per run: download, split, transcribe, save to the team's transcripts, analyze.
 *  4. Finished calls get a row in the team spreadsheet's "SmartComm calls" tab (when the team has a spreadsheet).
 *
 * Every day here is a Bangladesh day (UTC+6), the same as SmartComm's times.
 */
import { env } from "cloudflare:workers";
import { DAY_OFFSET_MS, dayOf, dayStart } from "./autodrive";
import { MP3_SLACK, PROBE_BYTES, UnsupportedAudioError, buildPart, planParts, probeAudioWith } from "./audiosplit";
import { readUpTo } from "./drivefetch";
import { LANGUAGES, TranscriptionQualityError, analyzeCall, transcribe, type CallInsight } from "./gemini";
import { googleApi } from "./google";
import { HttpError } from "./http";
import { clock, mergePieces, speakerTranscript, type PieceResult } from "./segments";
import { accountSpreadsheetId, safeTabTitle, sheetsConfigured, type SheetTab } from "./sheets";
import { effectiveSpreadsheet, getWorkspace } from "./workspaces";

export const DEFAULT_BASE_URL = "https://apisukunlife.smartcomm.ai";
const DAY_MS = 86_400_000;
/** SmartComm deletes recordings after 30 days. */
export const KEEP_DAYS = 30;
/** Yesterday is listed from 00:30 Bangladesh time, as SmartComm recommends. */
const LIST_AFTER_MS = 30 * 60_000;
/** SmartComm allows 100 requests a minute; one page every 0.7 s stays well under it. */
const PAGE_GAP_MS = 700;
const MAX_PAGES = 200;
const DAYS_PER_RUN = 8;
const CALLS_PER_RUN = 12;
const PARALLEL_CALLS = 4;
const PARALLEL_PIECES = 2;
const MAX_TRIES = 4;
const LEASE_MS = 20 * 60_000;
/** A server that ignores byte ranges: files up to this size are read once and cut in memory. */
const MAX_WHOLE_BYTES = 60 * 1024 * 1024;
const MAX_TRANSCRIPT_CHARS = 400_000;
const SHEET_TAB = "SmartComm calls";
const SHEET_HEADER = ["Date", "Time", "Call ID", "Type", "Agent", "Customer", "Duration", "Outcome", "Booking chance", "Services", "Price objection", "Call back", "Call back reason", "Agent score", "Summary", "Transcript"];
const SHEET_WIDTHS = [95, 70, 80, 80, 180, 120, 70, 110, 90, 200, 160, 70, 240, 80, 360, 600];
const AGENT_HEADER = ["Date", "Time", "Call ID", "Type", "Customer", "Duration", "Outcome", "Booking chance", "Services", "Call back", "Agent score", "To improve", "Summary", "Transcript"];
const AGENT_WIDTHS = [95, 70, 80, 80, 120, 70, 110, 90, 200, 160, 80, 260, 360, 600];
const CELL_LIMIT = 45_000;

export interface SmartCommAccount {
  workspace_id: string;
  api_key: string;
  base_url: string;
  user_id: string;
  enabled: number;
  min_seconds: number;
  language: string;
  sheet_json: string | null;
  /** A spreadsheet for the call center alone (link or id). NULL = the team's spreadsheet. */
  spreadsheet?: string | null;
  last_list_at: number | null;
  last_error: string | null;
  created_at: number;
}

export interface RawCall {
  id: number;
  call_id?: string | null;
  customer_mobile_no?: string | null;
  agent_id?: number | null;
  agent_email?: string | null;
  call_type?: string | null;
  status?: string | null;
  created_at?: string | null;
  call_start_time?: string | null;
  call_end_time?: string | null;
  duration?: number | null;
  audio_link?: string | null;
}

export interface CallRow {
  workspace_id: string;
  id: number;
  call_id: string | null;
  customer_mobile: string | null;
  agent_email: string | null;
  call_type: string | null;
  called_at: string | null;
  day: string;
  called_ms: number;
  duration: number;
  audio_link: string | null;
  state: string;
  tries: number;
  history_id: string | null;
  insight_tries: number;
  [key: string]: unknown;
}

/** A problem that will not go away by trying again (no recording, unreadable file). */
export class PermanentCallError extends Error {}
class RateLimited extends Error {}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** "2026-12-07 10:21:49" in Bangladesh time, as ms since 1970. */
export function bdTimeMs(text: string): number {
  const m = String(text || "").match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/);
  if (!m) return NaN;
  return Date.parse(`${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}Z`) - DAY_OFFSET_MS;
}

/** "agent.rahim@x.com" -> "Agent Rahim". Calls without an agent are "No agent". */
export function agentName(email: string | null | undefined): string {
  const local = String(email || "").split("@")[0];
  if (!local) return "No agent";
  return local.split(/[._\-+]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}

export function keyHint(key: string): string {
  const k = String(key || "");
  return k.length > 8 ? `••••${k.slice(-4)}` : "••••";
}

export function cleanBaseUrl(raw: unknown): string {
  const value = String(raw || "").trim().replace(/\/+$/, "");
  if (!value) return DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, "The SmartComm address must look like https://yourname.smartcomm.ai");
  }
  if (url.protocol !== "https:") throw new HttpError(400, "The SmartComm address must start with https://");
  return url.origin;
}

// ---------- Account ----------

export async function getAccount(workspaceId: string): Promise<SmartCommAccount | null> {
  return env.DB.prepare("SELECT * FROM smartcomm_accounts WHERE workspace_id = ?").bind(workspaceId).first<SmartCommAccount>();
}

/** Days from `from` to `to`, both included. */
function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = dayStart(from); t <= dayStart(to); t += DAY_MS) out.push(dayOf(t));
  return out;
}

async function addDays(workspaceId: string, days: string[]): Promise<void> {
  for (const day of days) {
    await env.DB.prepare("INSERT OR IGNORE INTO smartcomm_days (workspace_id, day) VALUES (?, ?)").bind(workspaceId, day).run();
  }
}

/** Connects a team to SmartComm. The key is checked with a real request first. Lists the last 30 days. */
export async function connectAccount(workspaceId: string, userId: string, rawKey: unknown, rawBase?: unknown, now = Date.now()): Promise<void> {
  const apiKey = String(rawKey || "").trim().replace(/^Bearer\s+/i, "");
  if (apiKey.length < 8) throw new HttpError(400, "Paste the SmartComm API key.");
  const baseUrl = cleanBaseUrl(rawBase);
  const today = dayOf(now);
  try {
    await fetchPage({ api_key: apiKey, base_url: baseUrl }, today, 1);
  } catch (error) {
    throw new HttpError(400, `SmartComm did not accept this key: ${message(error)}`);
  }
  await env.DB.prepare(
    `INSERT INTO smartcomm_accounts (workspace_id, api_key, base_url, user_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(workspace_id) DO UPDATE SET api_key = ?2, base_url = ?3, user_id = ?4, enabled = 1, last_error = NULL`,
  ).bind(workspaceId, apiKey, baseUrl, userId, now).run();
  // Recordings are kept 30 days: list every day that still has them, up to yesterday.
  const yesterday = dayOf(now - DAY_MS);
  await addDays(workspaceId, daysBetween(dayOf(now - (KEEP_DAYS - 1) * DAY_MS), yesterday));
}

export async function saveSettings(workspaceId: string, patch: { enabled?: unknown; min_seconds?: unknown; language?: unknown }): Promise<void> {
  if (!(await getAccount(workspaceId))) throw new HttpError(400, "Connect SmartComm first.");
  if (patch.enabled !== undefined) await env.DB.prepare("UPDATE smartcomm_accounts SET enabled = ? WHERE workspace_id = ?").bind(patch.enabled ? 1 : 0, workspaceId).run();
  if (patch.min_seconds !== undefined) {
    const seconds = Math.round(Number(patch.min_seconds));
    if (!(seconds >= 0 && seconds <= 600)) throw new HttpError(400, "Choose between 0 and 600 seconds.");
    await env.DB.prepare("UPDATE smartcomm_accounts SET min_seconds = ? WHERE workspace_id = ?").bind(seconds, workspaceId).run();
    await requeueShort(workspaceId, seconds);
  }
  if (patch.language !== undefined) {
    const language = String(patch.language);
    if (!LANGUAGES[language]) throw new HttpError(400, "Choose a language from the list.");
    await env.DB.prepare("UPDATE smartcomm_accounts SET language = ? WHERE workspace_id = ?").bind(language, workspaceId).run();
  }
}

/** Calls skipped only for being short that are now long enough are transcribed after all. */
export async function requeueShort(workspaceId: string, minSeconds: number, now = Date.now()): Promise<number> {
  const result = await env.DB.prepare(
    `UPDATE smartcomm_calls SET state = 'queued', tries = 0, next_try_at = 0, error = NULL
      WHERE workspace_id = ? AND state = 'skipped' AND error LIKE 'Shorter than%' AND duration >= ? AND audio_link IS NOT NULL AND called_ms > ?`,
  ).bind(workspaceId, minSeconds, now - KEEP_DAYS * DAY_MS).run();
  return Number(result.meta?.changes || 0);
}

/** Stops the sync. Transcripts and insights already made are kept. */
export async function disconnectAccount(workspaceId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM smartcomm_accounts WHERE workspace_id = ?").bind(workspaceId),
    env.DB.prepare("DELETE FROM smartcomm_days WHERE workspace_id = ? AND state != 'done'").bind(workspaceId),
    env.DB.prepare("UPDATE smartcomm_calls SET state = 'skipped', error = 'SmartComm was disconnected.' WHERE workspace_id = ? AND state IN ('queued', 'running')").bind(workspaceId),
  ]);
}

/** Failed calls get another go (recordings SmartComm no longer has are left alone). */
export async function retryFailed(workspaceId: string, now = Date.now()): Promise<number> {
  const result = await env.DB.prepare(
    `UPDATE smartcomm_calls SET state = 'queued', tries = 0, next_try_at = 0, error = NULL
      WHERE workspace_id = ? AND state = 'failed' AND called_ms > ? AND COALESCE(error, '') NOT LIKE 'Recording not available%'`,
  ).bind(workspaceId, now - KEEP_DAYS * DAY_MS).run();
  await env.DB.prepare("UPDATE smartcomm_calls SET insight_state = NULL, insight_tries = 0 WHERE workspace_id = ? AND state = 'done' AND insight_state = 'error'").bind(workspaceId).run();
  await env.DB.prepare("UPDATE smartcomm_days SET state = 'pending', tries = 0 WHERE workspace_id = ? AND state = 'error'").bind(workspaceId).run();
  return Number(result.meta?.changes || 0);
}

// ---------- Listing calls ----------

async function fetchPage(account: Pick<SmartCommAccount, "api_key" | "base_url">, day: string, page: number, to?: string): Promise<{ data: RawCall[]; next: boolean; total: number }> {
  const params = new URLSearchParams({
    from_datetime: `${day} 00:00:00`,
    to_datetime: to || `${day} 23:59:59`,
    has_recording: "true",
    sort_column: "id",
    sort_dir: "asc",
    page: String(page),
  });
  const response = await fetch(`${account.base_url}/api/external/call-histories?${params}`, {
    headers: { authorization: `Bearer ${account.api_key}`, accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let body: any = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  if (response.status === 401) throw new Error("the API key is missing or wrong (401).");
  if (response.status === 429) throw new RateLimited("SmartComm says too many requests (429). It continues in a few minutes.");
  if (response.status === 422) throw new Error(`a parameter was refused: ${String(body?.message || text).slice(0, 200)}`);
  if (!response.ok) throw new Error(`SmartComm answered HTTP ${response.status}.`);
  if (!Array.isArray(body?.data)) throw new Error("SmartComm sent an answer without a call list.");
  return { data: body.data, next: Boolean(body.next_page_url), total: Number(body.total || body.data.length) };
}

/** Saves one listed call. Returns true when it is new. */
export async function insertCall(account: Pick<SmartCommAccount, "workspace_id" | "min_seconds">, raw: RawCall, now = Date.now()): Promise<boolean> {
  const id = Math.trunc(Number(raw?.id));
  if (!(id > 0)) return false;
  const calledAt = String(raw.created_at || raw.call_start_time || "");
  let calledMs = bdTimeMs(calledAt);
  if (!Number.isFinite(calledMs)) calledMs = now;
  const duration = Math.max(0, Math.round(Number(raw.duration) || 0));
  let state = "queued";
  let error: string | null = null;
  if (!raw.audio_link) [state, error] = ["skipped", "No recording."];
  else if (raw.status && raw.status !== "finished") [state, error] = ["skipped", `Not answered (${raw.status}).`];
  else if (duration < Number(account.min_seconds || 0)) [state, error] = ["skipped", `Shorter than ${account.min_seconds} seconds.`];
  else if (calledMs < now - KEEP_DAYS * DAY_MS) [state, error] = ["skipped", "Older than 30 days: SmartComm no longer keeps the recording."];
  const result = await env.DB.prepare(
    `INSERT OR IGNORE INTO smartcomm_calls (workspace_id, id, call_id, customer_mobile, agent_id, agent_email, call_type, call_status,
        called_at, day, called_ms, duration, audio_link, state, error, listed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(account.workspace_id, id, raw.call_id || null, raw.customer_mobile_no ? String(raw.customer_mobile_no).slice(0, 40) : null,
      raw.agent_id ?? null, raw.agent_email ? String(raw.agent_email).toLowerCase().slice(0, 200) : null,
      raw.call_type === "outgoing" ? "outgoing" : "incoming", raw.status || null, calledAt || null, dayOf(calledMs), calledMs, duration,
      raw.audio_link ? String(raw.audio_link).slice(0, 1000) : null, state, error, now)
    .run();
  return Number(result.meta?.changes || 0) > 0;
}

/** Lists one day (or today until `to`), every page. Returns how many calls SmartComm has and how many were new. */
export async function listDay(account: SmartCommAccount, day: string, to?: string, now = Date.now()): Promise<{ calls: number; added: number }> {
  let calls = 0;
  let added = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    if (page > 1) await sleep(PAGE_GAP_MS);
    const result = await fetchPage(account, day, page, to);
    for (const raw of result.data) {
      calls++;
      if (await insertCall(account, raw, now)) added++;
    }
    if (!result.next || !result.data.length) break;
  }
  return { calls, added };
}

/** After 00:30 Bangladesh time, yesterday is due to be listed. */
export function dueDay(now = Date.now()): string | null {
  const today = dayOf(now);
  return now - dayStart(today) >= LIST_AFTER_MS ? dayOf(now - DAY_MS) : null;
}

async function listPendingDays(account: SmartCommAccount, now: number): Promise<number> {
  const due = dueDay(now);
  if (due && due >= dayOf(account.created_at)) await addDays(account.workspace_id, [due]);
  const days = (
    await env.DB.prepare("SELECT day, tries FROM smartcomm_days WHERE workspace_id = ? AND state = 'pending' ORDER BY day DESC LIMIT ?")
      .bind(account.workspace_id, DAYS_PER_RUN)
      .all<{ day: string; tries: number }>()
  ).results;
  let listed = 0;
  for (const { day, tries } of days) {
    try {
      const { calls } = await listDay(account, day, undefined, now);
      await env.DB.prepare("UPDATE smartcomm_days SET state = 'done', calls = ?, error = NULL, listed_at = ? WHERE workspace_id = ? AND day = ?")
        .bind(calls, now, account.workspace_id, day).run();
      listed++;
    } catch (error) {
      if (error instanceof RateLimited) break;
      await env.DB.prepare("UPDATE smartcomm_days SET tries = tries + 1, error = ?, state = CASE WHEN ? >= 5 THEN 'error' ELSE 'pending' END WHERE workspace_id = ? AND day = ?")
        .bind(message(error).slice(0, 300), tries + 1, account.workspace_id, day).run();
      throw error;
    }
  }
  if (days.length) await env.DB.prepare("UPDATE smartcomm_accounts SET last_list_at = ?, last_error = NULL WHERE workspace_id = ?").bind(now, account.workspace_id).run();
  return listed;
}

// ---------- One recording ----------

interface Fetched {
  bytes: Uint8Array;
  total: number | null;
  /** The server sent the whole file instead of the asked range. */
  whole: boolean;
}

/** Bytes [start, end) of a recording, straight into memory. Never stored. */
export async function audioRange(url: string, start: number, end: number): Promise<Fetched> {
  const response = await fetch(url, { headers: { range: `bytes=${start}-${end - 1}` }, signal: AbortSignal.timeout(60_000) });
  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel().catch(() => undefined);
    throw new PermanentCallError("Recording not available (SmartComm answered 404).");
  }
  if (response.status === 416) return { bytes: new Uint8Array(0), total: null, whole: false };
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`The recording server answered HTTP ${response.status}.`);
  }
  const type = (response.headers.get("content-type") || "").toLowerCase();
  if (type && !type.startsWith("audio/") && !type.startsWith("application/octet-stream")) {
    await response.body?.cancel().catch(() => undefined);
    throw new PermanentCallError(`Recording not available (the link sent ${type.split(";")[0]} instead of audio).`);
  }
  if (response.status === 206) {
    const total = response.headers.get("content-range")?.match(/\/(\d+)$/);
    return { bytes: new Uint8Array(await response.arrayBuffer()), total: total ? Number(total[1]) : null, whole: false };
  }
  const length = Number(response.headers.get("content-length")) || null;
  if (start === 0 && (length === null || length <= MAX_WHOLE_BYTES)) {
    const bytes = await readUpTo(response, 0, length ?? MAX_WHOLE_BYTES);
    return { bytes, total: length ?? bytes.length, whole: true };
  }
  return { bytes: await readUpTo(response, start, end - start), total: length, whole: false };
}

async function inParallel<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]);
    }
  }));
  return out;
}

/** Downloads one recording into memory, cuts it into pieces and transcribes them with speakers. */
export async function transcribeRecording(url: string, language: string): Promise<{ transcript: string; segments: PieceResult["segments"]; duration: number }> {
  const head = await audioRange(url, 0, PROBE_BYTES);
  if (!head.bytes.length) throw new PermanentCallError("The recording is empty.");
  const whole = head.whole ? head.bytes : null;
  const size = whole ? whole.length : head.total;
  if (!size) throw new Error("The recording server did not say how big the file is.");
  const info = await probeAudioWith(head.bytes, size, async (start, end) => whole ? whole.subarray(start, end) : (await audioRange(url, start, end)).bytes);
  const parts = planParts(info);
  const codes = LANGUAGES[language] || LANGUAGES["Bangla (Bangladesh)"];
  const pieces = await inParallel(parts, PARALLEL_PIECES, async (part) => {
    const isLast = part.index === parts.length - 1;
    const wanted = Math.min(info.kind === "mp3" && !isLast ? part.end + MP3_SLACK : part.end, info.dataEnd);
    const bytes = whole ? whole.subarray(part.start, wanted) : (await audioRange(url, part.start, wanted)).bytes;
    if (!bytes.length) throw new Error("The recording server sent no data for a piece.");
    const piece = buildPart(info, part, bytes, isLast);
    const data = piece.data.buffer.slice(piece.data.byteOffset, piece.data.byteOffset + piece.data.byteLength) as ArrayBuffer;
    const result = await transcribe({ kind: "inline", mimeType: piece.mimeType, data }, "detailed", codes, [], part.duration);
    return { offset: part.offset, duration: part.duration, transcript: result.transcript, segments: result.segments };
  });
  const merged = mergePieces(pieces, true);
  return { transcript: merged.transcript, segments: merged.segments, duration: info.duration };
}

async function knownServices(workspaceId: string): Promise<string[]> {
  const rows = (
    await env.DB.prepare(
      `SELECT j.value AS name, COUNT(*) AS n FROM smartcomm_calls c, json_each(c.services_json) j
        WHERE c.workspace_id = ? AND c.insight_state = 'done' AND c.called_ms > ? GROUP BY j.value ORDER BY n DESC LIMIT 25`,
    ).bind(workspaceId, Date.now() - 90 * DAY_MS).all<{ name: string }>()
  ).results;
  return rows.map((r) => String(r.name)).filter(Boolean);
}

async function saveInsight(call: CallRow, insight: CallInsight): Promise<void> {
  const a = insight.agent;
  await env.DB.prepare(
    `UPDATE smartcomm_calls SET insight_state = 'done', insight_tries = insight_tries + 1, summary = ?, customer_name = ?, customer_need = ?,
        services_json = ?, purpose = ?, outcome = ?, chance = ?, sentiment = ?, price_objection = ?, price_detail = ?, objections_json = ?,
        lost_reason = ?, lost_detail = ?, callback = ?, callback_reason = ?, callback_priority = ?, next_step = ?, missed_opportunity = ?,
        agent_greeting = ?, agent_understanding = ?, agent_knowledge = ?, agent_selling = ?, agent_politeness = ?, agent_closing = ?,
        agent_overall = ?, agent_strength = ?, agent_improve = ?
      WHERE workspace_id = ? AND id = ?`,
  )
    .bind(insight.summary, insight.customer_name || null, insight.customer_need, JSON.stringify(insight.services), insight.purpose, insight.outcome,
      insight.chance, insight.sentiment, insight.price_objection ? 1 : 0, insight.price_detail || null, JSON.stringify(insight.objections),
      insight.lost_reason, insight.lost_detail || null, insight.callback ? 1 : 0, insight.callback_reason || null, insight.callback_priority,
      insight.next_step || null, insight.missed_opportunity || null, a.greeting, a.understanding, a.knowledge, a.selling, a.politeness, a.closing,
      a.overall, a.strength || null, a.improve || null, call.workspace_id, call.id)
    .run();
}

/** Reads the business insights of one transcribed call. Never throws. */
export async function analyzeRow(call: CallRow, business: string): Promise<boolean> {
  try {
    const tx = call.history_id
      ? await env.DB.prepare("SELECT transcript, segments_json FROM transcriptions WHERE id = ?").bind(call.history_id).first<{ transcript: string; segments_json: string | null }>()
      : null;
    if (!tx?.transcript?.trim()) {
      await env.DB.prepare("UPDATE smartcomm_calls SET insight_state = 'error', insight_tries = insight_tries + 1 WHERE workspace_id = ? AND id = ?").bind(call.workspace_id, call.id).run();
      return false;
    }
    const segments = tx.segments_json ? JSON.parse(tx.segments_json) : [];
    const text = segments.length ? speakerTranscript(segments) : tx.transcript;
    const insight = await analyzeCall(text, { business, callType: call.call_type || "incoming", duration: call.duration, knownServices: await knownServices(call.workspace_id) });
    await saveInsight(call, insight);
    return true;
  } catch (error) {
    console.error(`SmartComm call ${call.id}: analysis failed:`, error);
    await env.DB.prepare(
      "UPDATE smartcomm_calls SET insight_tries = insight_tries + 1, insight_state = CASE WHEN insight_tries + 1 >= ? THEN 'error' ELSE NULL END WHERE workspace_id = ? AND id = ?",
    ).bind(MAX_TRIES, call.workspace_id, call.id).run().catch(() => {});
    return false;
  }
}

/** Transcribes one claimed call, saves the transcript and its insights. Never throws. */
export async function processCall(account: SmartCommAccount, call: CallRow, business: string, now = Date.now()): Promise<"done" | "failed" | "retry"> {
  try {
    if (!call.audio_link) throw new PermanentCallError("No recording.");
    if (call.called_ms < now - KEEP_DAYS * DAY_MS) throw new PermanentCallError("Recording not available: older than 30 days.");
    const result = await transcribeRecording(call.audio_link, account.language);
    if (!result.transcript.trim()) throw new PermanentCallError("No speech was found in this recording.");
    if (result.transcript.length > MAX_TRANSCRIPT_CHARS) throw new PermanentCallError("This transcript is too large.");
    const historyId = `smartcomm-${call.workspace_id}-${call.id}`;
    const words = (result.transcript.match(/\S+/g) || []).length;
    const kind = call.call_type === "outgoing" ? "Outgoing" : "Incoming";
    const title = `${kind} call · ${call.customer_mobile || "unknown number"} · ${agentName(call.agent_email)}`;
    await env.DB.prepare(
      `INSERT OR REPLACE INTO transcriptions (id, user_id, title, source_type, source_ref, mode, language, duration, transcript, segments_json, extras_json, created_at, workspace_id)
       VALUES (?, ?, ?, 'smartcomm', ?, 'detailed', ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(historyId, account.user_id, title.slice(0, 200), `SmartComm #${call.id} · ${call.called_at || call.day}`.slice(0, 300), account.language,
        call.duration || result.duration || null, result.transcript, JSON.stringify(result.segments),
        JSON.stringify({ smartcomm: { id: call.id, call_id: call.call_id, agent: call.agent_email, customer: call.customer_mobile, type: call.call_type } }),
        call.called_ms, call.workspace_id)
      .run();
    await env.DB.prepare(
      "UPDATE smartcomm_calls SET state = 'done', history_id = ?, words = ?, error = NULL, lease_until = NULL, done_at = ?, insight_state = NULL, insight_tries = 0 WHERE workspace_id = ? AND id = ?",
    ).bind(historyId, words, Date.now(), call.workspace_id, call.id).run();
    await analyzeRow({ ...call, history_id: historyId, insight_tries: 0 }, business);
    return "done";
  } catch (error) {
    const permanent = error instanceof PermanentCallError || error instanceof UnsupportedAudioError || error instanceof TranscriptionQualityError;
    const giveUp = permanent || call.tries >= MAX_TRIES;
    console.error(`SmartComm call ${call.id} failed${giveUp ? "" : ", will retry"}:`, error);
    await env.DB.prepare("UPDATE smartcomm_calls SET state = ?, error = ?, lease_until = NULL, next_try_at = ? WHERE workspace_id = ? AND id = ?")
      .bind(giveUp ? "failed" : "queued", message(error).slice(0, 300), Date.now() + 10 * 60_000 * Math.max(1, call.tries), call.workspace_id, call.id)
      .run()
      .catch(() => {});
    return giveUp ? "failed" : "retry";
  }
}

/** Claims up to `limit` calls that are due (newest first), so two runs never work on the same call. */
async function claimCalls(workspaceId: string, limit: number, now: number): Promise<CallRow[]> {
  return (
    await env.DB.prepare(
      `UPDATE smartcomm_calls SET state = 'running', lease_until = ?1, tries = tries + 1
        WHERE workspace_id = ?2 AND id IN (
          SELECT id FROM smartcomm_calls WHERE workspace_id = ?2
            AND ((state = 'queued' AND next_try_at <= ?3) OR (state = 'running' AND lease_until < ?3))
          ORDER BY called_ms DESC LIMIT ?4)
        RETURNING *`,
    ).bind(now + LEASE_MS, workspaceId, now, limit).all<CallRow>()
  ).results;
}

// ---------- Google Sheets ----------

const sheetsBase = () => env.SHEETS_API_BASE || "https://sheets.googleapis.com/v4/spreadsheets";

/** The spreadsheet the call center writes to, or null when the team has none. */
function callSpreadsheet(account: SmartCommAccount, workspace: Awaited<ReturnType<typeof getWorkspace>>): string | null {
  const own = effectiveSpreadsheet(account.spreadsheet || null, workspace);
  return sheetsConfigured(own) ? accountSpreadsheetId(own) : null;
}

/** Adds a tab with a bold header row and column widths. */
async function addTab(spreadsheetId: string, name: string, header: string[], widths: number[]): Promise<SheetTab> {
  const base = sheetsBase();
  const meta = await googleApi(`${base}/${spreadsheetId}?fields=sheets.properties(sheetId,title)`);
  const taken = new Set<string>((meta.sheets || []).map((s: any) => String(s.properties?.title || "").toLowerCase()));
  const title = safeTabTitle(name, taken);
  const added = await googleApi(`${base}/${spreadsheetId}:batchUpdate`, { body: { requests: [{ addSheet: { properties: { title, gridProperties: { frozenRowCount: 1 } } } }] } });
  const sheetId = Number(added.replies?.[0]?.addSheet?.properties?.sheetId);
  await googleApi(`${base}/${spreadsheetId}:batchUpdate`, {
    body: {
      requests: [
        {
          updateCells: {
            start: { sheetId, rowIndex: 0, columnIndex: 0 },
            fields: "userEnteredValue,userEnteredFormat",
            rows: [{ values: header.map((text) => ({ userEnteredValue: { stringValue: text }, userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.9, green: 0.93, blue: 0.98 } } })) }],
          },
        },
        ...widths.map((pixelSize, index) => ({
          updateDimensionProperties: { range: { sheetId, dimension: "COLUMNS", startIndex: index, endIndex: index + 1 }, properties: { pixelSize }, fields: "pixelSize" },
        })),
        { repeatCell: { range: { sheetId, startRowIndex: 1, startColumnIndex: 0, endColumnIndex: 20 }, cell: { userEnteredFormat: { verticalAlignment: "TOP", wrapStrategy: "CLIP" } }, fields: "userEnteredFormat(verticalAlignment,wrapStrategy)" } },
      ],
    },
  });
  return { spreadsheetId, sheetId, title, url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${sheetId}` };
}

async function sheetTab(account: SmartCommAccount, id: string): Promise<SheetTab> {
  if (account.sheet_json) {
    const saved: SheetTab = JSON.parse(account.sheet_json);
    if (saved.spreadsheetId === id) return saved;
  }
  const tab = await addTab(id, SHEET_TAB, SHEET_HEADER, SHEET_WIDTHS);
  await env.DB.prepare("UPDATE smartcomm_accounts SET sheet_json = ? WHERE workspace_id = ?").bind(JSON.stringify(tab), account.workspace_id).run();
  account.sheet_json = JSON.stringify(tab);
  return tab;
}

/** "Agent - Rahim": every call of one agent, made the first time that agent has a finished call. */
async function agentTab(account: SmartCommAccount, id: string, email: string | null): Promise<SheetTab> {
  const key = email || "none";
  const saved = await env.DB.prepare("SELECT sheet_id, title FROM smartcomm_agent_tabs WHERE workspace_id = ? AND agent_key = ? AND spreadsheet_id = ?")
    .bind(account.workspace_id, key, id).first<{ sheet_id: number; title: string }>();
  if (saved) return { spreadsheetId: id, sheetId: saved.sheet_id, title: saved.title, url: `https://docs.google.com/spreadsheets/d/${id}/edit#gid=${saved.sheet_id}` };
  const tab = await addTab(id, `Agent - ${agentName(email)}`, AGENT_HEADER, AGENT_WIDTHS);
  await env.DB.prepare("INSERT OR REPLACE INTO smartcomm_agent_tabs (workspace_id, agent_key, spreadsheet_id, sheet_id, title) VALUES (?, ?, ?, ?, ?)")
    .bind(account.workspace_id, key, id, tab.sheetId, tab.title).run();
  return tab;
}

export const OUTCOME_LABELS: Record<string, string> = {
  booked: "Booked", interested: "Interested", follow_up: "Follow up", not_interested: "Not interested",
  info_only: "Information only", complaint: "Complaint", other: "Other",
};

export function sheetCells(call: any, transcript: string): (string | number)[] {
  const services = (() => {
    try {
      return (JSON.parse(call.services_json || "[]") as string[]).join(", ");
    } catch {
      return "";
    }
  })();
  return [
    call.day, String(call.called_at || "").slice(11, 16), call.id, call.call_type === "outgoing" ? "Outgoing" : "Incoming",
    agentName(call.agent_email), call.customer_mobile || "", clock(call.duration || 0),
    call.insight_state === "done" ? OUTCOME_LABELS[call.outcome] || call.outcome || "" : "",
    call.chance ?? "", services, call.price_objection ? call.price_detail || "Yes" : "",
    call.callback ? (call.callback_priority === "high" ? "Yes, urgent" : "Yes") : "", call.callback_reason || "", call.agent_overall ?? "",
    call.summary || "", transcript.slice(0, CELL_LIMIT),
  ];
}

export function agentSheetCells(call: any, transcript: string): (string | number)[] {
  const all = sheetCells(call, transcript);
  // Same values as the calls tab, without the agent and with the agent's advice.
  return [all[0], all[1], all[2], all[3], all[5], all[6], all[7], all[8], all[9], all[11] ? `${all[11]}: ${all[12]}` : "", all[13], call.agent_improve || "", all[14], all[15]];
}

const cellsOf = (cells: (string | number)[]) => ({ values: cells.map((v) => ({ userEnteredValue: typeof v === "number" ? { numberValue: v } : { stringValue: String(v) } })) });
const transcriptOf = (row: any) => {
  const segments = row.segments_json ? JSON.parse(row.segments_json) : [];
  return segments.length ? speakerTranscript(segments) : row.transcript || "";
};

/** Adds finished calls to the team spreadsheet: the "SmartComm calls" tab and each agent's own tab. */
async function writeSheets(account: SmartCommAccount, limit = 40): Promise<number> {
  const rows = (
    await env.DB.prepare(
      `SELECT c.*, t.transcript, t.segments_json FROM smartcomm_calls c LEFT JOIN transcriptions t ON t.id = c.history_id
        WHERE c.workspace_id = ? AND c.state = 'done' AND c.insight_state IS NOT NULL AND (c.sheet_done = 0 OR c.agent_sheet_done = 0) ORDER BY c.called_ms LIMIT ?`,
    ).bind(account.workspace_id, limit).all<any>()
  ).results;
  if (!rows.length) return 0;
  const id = callSpreadsheet(account, await getWorkspace(account.workspace_id));
  if (!id) return 0;
  const base = sheetsBase();
  for (const row of rows) row.text = transcriptOf(row);
  const main = rows.filter((r) => !r.sheet_done);
  if (main.length) {
    const tab = await sheetTab(account, id);
    await googleApi(`${base}/${tab.spreadsheetId}:batchUpdate`, { body: { requests: [{ appendCells: { sheetId: tab.sheetId, rows: main.map((r) => cellsOf(sheetCells(r, r.text))), fields: "userEnteredValue" } }] } });
    for (const row of main) await env.DB.prepare("UPDATE smartcomm_calls SET sheet_done = 1 WHERE workspace_id = ? AND id = ?").bind(row.workspace_id, row.id).run();
  }
  const byAgent = new Map<string, any[]>();
  for (const row of rows.filter((r) => !r.agent_sheet_done)) {
    const key = row.agent_email || "";
    byAgent.set(key, [...(byAgent.get(key) || []), row]);
  }
  for (const [email, list] of byAgent) {
    try {
      const tab = await agentTab(account, id, email || null);
      await googleApi(`${base}/${id}:batchUpdate`, { body: { requests: [{ appendCells: { sheetId: tab.sheetId, rows: list.map((r) => cellsOf(agentSheetCells(r, r.text))), fields: "userEnteredValue" } }] } });
      for (const row of list) await env.DB.prepare("UPDATE smartcomm_calls SET agent_sheet_done = 1 WHERE workspace_id = ? AND id = ?").bind(row.workspace_id, row.id).run();
    } catch (error) {
      console.error(`SmartComm agent tab (${email || "no agent"}) failed:`, error);
    }
  }
  return rows.length;
}

// ---------- The cron ----------

export interface PumpResult {
  team: string;
  daysListed: number;
  done: number;
  failed: number;
  retry: number;
  analyzed: number;
  sheetRows: number;
  error?: string;
}

/** One run for one team: list due days, transcribe a few calls, analyze any left over, fill the sheet. */
export async function pumpAccount(account: SmartCommAccount, now = Date.now(), callsPerRun = CALLS_PER_RUN): Promise<PumpResult> {
  const result: PumpResult = { team: account.workspace_id, daysListed: 0, done: 0, failed: 0, retry: 0, analyzed: 0, sheetRows: 0 };
  const workspace = await getWorkspace(account.workspace_id);
  const business = workspace?.name || "the business";
  try {
    result.daysListed = await listPendingDays(account, now);
  } catch (error) {
    result.error = message(error);
    await env.DB.prepare("UPDATE smartcomm_accounts SET last_error = ? WHERE workspace_id = ?").bind(`Listing calls: ${result.error}`.slice(0, 300), account.workspace_id).run();
  }
  const claimed = await claimCalls(account.workspace_id, callsPerRun, now);
  // A call whose run kept stopping halfway (for example a deploy or a crash) is not tried forever.
  const stuck = claimed.filter((c) => c.tries > MAX_TRIES + 1);
  for (const call of stuck) {
    await env.DB.prepare("UPDATE smartcomm_calls SET state = 'failed', error = 'Stopped halfway too many times.', lease_until = NULL WHERE workspace_id = ? AND id = ?").bind(call.workspace_id, call.id).run();
    result.failed++;
  }
  const calls = claimed.filter((c) => !stuck.includes(c));
  for (const outcome of await inParallel(calls, PARALLEL_CALLS, (call) => processCall(account, call, business, now))) result[outcome]++;
  const waiting = (
    await env.DB.prepare("SELECT * FROM smartcomm_calls WHERE workspace_id = ? AND state = 'done' AND insight_state IS NULL ORDER BY called_ms DESC LIMIT 8")
      .bind(account.workspace_id).all<CallRow>()
  ).results;
  for (const call of waiting) if (await analyzeRow(call, business)) result.analyzed++;
  try {
    result.sheetRows = await writeSheets(account);
  } catch (error) {
    console.error("SmartComm sheet rows failed:", error);
  }
  return result;
}

/** The 5 minute cron: every connected team. One cheap D1 read when nothing is connected. */
export async function pumpSmartComm(now = Date.now()): Promise<PumpResult[]> {
  const accounts = (await env.DB.prepare("SELECT * FROM smartcomm_accounts WHERE enabled = 1").all<SmartCommAccount>()).results;
  const out: PumpResult[] = [];
  for (const account of accounts) out.push(await pumpAccount(account, now));
  return out;
}

/** "Sync now": lists today so far and any due days, then works on a few calls. */
export async function syncNow(workspaceId: string, now = Date.now()): Promise<{ today: number; added: number; result: PumpResult }> {
  const account = await getAccount(workspaceId);
  if (!account) throw new HttpError(400, "Connect SmartComm first.");
  const today = dayOf(now);
  const time = new Date(now + DAY_OFFSET_MS).toISOString().slice(11, 19);
  let listed = { calls: 0, added: 0 };
  try {
    listed = await listDay(account, today, `${today} ${time}`, now);
  } catch (error) {
    throw new HttpError(502, `SmartComm: ${message(error)}`);
  }
  const result = await pumpAccount(account, now, 3);
  return { today: listed.calls, added: listed.added, result };
}

// ---------- Status for the page ----------

export async function accountView(workspaceId: string, now = Date.now()) {
  const account = await getAccount(workspaceId);
  if (!account) return { connected: false as const, defaultBaseUrl: DEFAULT_BASE_URL };
  const states = (
    await env.DB.prepare("SELECT state, COUNT(*) AS n FROM smartcomm_calls WHERE workspace_id = ? GROUP BY state").bind(workspaceId).all<{ state: string; n: number }>()
  ).results;
  const count = (s: string) => Number(states.find((r) => r.state === s)?.n || 0);
  const days = await env.DB.prepare(
    "SELECT COALESCE(SUM(state = 'pending'), 0) AS pending, COALESCE(SUM(state = 'error'), 0) AS errors, MIN(CASE WHEN state = 'done' THEN day END) AS first_day, MAX(CASE WHEN state = 'done' THEN day END) AS last_day FROM smartcomm_days WHERE workspace_id = ?",
  ).bind(workspaceId).first<any>();
  const insights = await env.DB.prepare(
    "SELECT COALESCE(SUM(insight_state IS NULL), 0) AS waiting, COALESCE(SUM(insight_state = 'error'), 0) AS errors FROM smartcomm_calls WHERE workspace_id = ? AND state = 'done'",
  ).bind(workspaceId).first<any>();
  const failures = (
    await env.DB.prepare("SELECT id, customer_mobile, agent_email, called_at, error FROM smartcomm_calls WHERE workspace_id = ? AND state = 'failed' ORDER BY called_ms DESC LIMIT 10")
      .bind(workspaceId).all<any>()
  ).results;
  return {
    connected: true as const,
    keyHint: keyHint(account.api_key),
    baseUrl: account.base_url,
    enabled: Boolean(account.enabled),
    minSeconds: account.min_seconds,
    language: account.language,
    lastListAt: account.last_list_at,
    lastError: account.last_error,
    connectedAt: account.created_at,
    sheetUrl: account.sheet_json ? (JSON.parse(account.sheet_json) as SheetTab).url : null,
    nextList: dueDay(now) ? "after 00:30 every night" : "tonight after 00:30",
    counts: { queued: count("queued") + count("running"), running: count("running"), done: count("done"), failed: count("failed"), skipped: count("skipped") },
    days: { pending: Number(days?.pending || 0), errors: Number(days?.errors || 0), first: days?.first_day || null, last: days?.last_day || null },
    insights: { waiting: Number(insights?.waiting || 0), errors: Number(insights?.errors || 0) },
    failures,
  };
}
