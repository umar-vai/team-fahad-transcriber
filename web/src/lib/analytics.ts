/**
 * Numbers for businesses: how many files each Bridge PC sent and transcribed (audio or video, minutes, words),
 * how well its representative speaks (scores from the transcripts), and the PC's rank in its team.
 *
 * Days are Bangladesh days (UTC+6), the same as the rest of the app. A file counts on the day it was transcribed.
 */
import { env } from "cloudflare:workers";
import { HttpError } from "./http";
import { dayOf, dayStart } from "./autodrive";

const DAY_MS = 86_400_000;
const OFFSET_MS = 6 * 3600_000;
const ONLINE_WITHIN_MS = 150_000;
const VIDEO_EXT = /\.(mp4|m4v|mkv|webm|mov|avi|3gp)$/i;
/** SQL for the Bangladesh day of a row's created_at. */
const DAY_SQL = `date((created_at + ${OFFSET_MS}) / 1000, 'unixepoch')`;

export const mediaKind = (name: string): "audio" | "video" => (VIDEO_EXT.test(String(name || "")) ? "video" : "audio");

export interface Range {
  from: string;
  to: string;
  start: number;
  end: number;
  days: number;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A range of whole days, both ends included. Defaults to the last `fallbackDays` days up to today. */
export function rangeOf(fromRaw?: string | null, toRaw?: string | null, fallbackDays = 30, now = Date.now()): Range {
  const today = dayOf(now);
  let to = toRaw && DAY_RE.test(toRaw) ? toRaw : today;
  let from = fromRaw && DAY_RE.test(fromRaw) ? fromRaw : dayOf(dayStart(to) - (fallbackDays - 1) * DAY_MS);
  if (from > to) [from, to] = [to, from];
  const start = dayStart(from);
  const end = dayStart(to) + DAY_MS;
  const days = Math.round((end - start) / DAY_MS);
  if (days > 400) throw new HttpError(400, "Choose a range of at most 400 days.");
  return { from, to, start, end, days };
}

/** The last n days up to today (n = 1 is today only). */
export const lastDays = (n: number, now = Date.now()) => rangeOf(dayOf(now - (n - 1) * DAY_MS), dayOf(now), n, now);

export interface Totals {
  sent: number;
  done: number;
  failed: number;
  audio: number;
  video: number;
  recorded: number;
  minutes: number;
  words: number;
  scored: number;
  fluency: number | null;
  proficiency: number | null;
  professionalism: number | null;
  overall: number | null;
}

/** Live voice (dictation) is not a call: it never counts in the numbers, scores or ranks. */
const notLive = (p = "") => `COALESCE(${p}source, '') != 'live'`;

const aggSql = (p = "") => `COALESCE(SUM(${p}status = 'done'), 0) AS done,
  COALESCE(SUM(${p}status = 'failed'), 0) AS failed,
  COALESCE(SUM(CASE WHEN ${p}status = 'done' AND ${p}media_kind = 'video' THEN 1 ELSE 0 END), 0) AS video,
  COALESCE(SUM(CASE WHEN ${p}status = 'done' AND COALESCE(${p}media_kind, 'audio') != 'video' THEN 1 ELSE 0 END), 0) AS audio,
  COALESCE(SUM(CASE WHEN ${p}status = 'done' AND ${p}source = 'recorder' THEN 1 ELSE 0 END), 0) AS recorded,
  COALESCE(SUM(CASE WHEN ${p}status = 'done' THEN ${p}duration ELSE 0 END), 0) AS seconds,
  COALESCE(SUM(CASE WHEN ${p}status = 'done' THEN ${p}words ELSE 0 END), 0) AS words,
  COUNT(${p}score_overall) AS scored,
  AVG(${p}score_fluency) AS fluency, AVG(${p}score_proficiency) AS proficiency, AVG(${p}score_professional) AS professional, AVG(${p}score_overall) AS overall`;
const AGG_SQL = aggSql();

const round = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v)));

function totalsOf(row: any): Totals {
  const done = Number(row?.done || 0);
  const failed = Number(row?.failed || 0);
  return {
    sent: done + failed,
    done,
    failed,
    audio: Number(row?.audio || 0),
    video: Number(row?.video || 0),
    recorded: Number(row?.recorded || 0),
    minutes: Math.round(Number(row?.seconds || 0) / 60),
    words: Number(row?.words || 0),
    scored: Number(row?.scored || 0),
    fluency: round(row?.fluency),
    proficiency: round(row?.proficiency),
    professionalism: round(row?.professional),
    overall: round(row?.overall),
  };
}

/** Totals of many rows, with scores weighted by how many files were scored. */
function sumTotals(list: Totals[]): Totals {
  const sum = (key: keyof Totals) => list.reduce((t, x) => t + Number(x[key] || 0), 0);
  const scored = sum("scored");
  const avg = (key: "fluency" | "proficiency" | "professionalism" | "overall") =>
    scored ? Math.round(list.reduce((t, x) => t + (x[key] ?? 0) * x.scored, 0) / scored) : null;
  return {
    sent: sum("sent"), done: sum("done"), failed: sum("failed"), audio: sum("audio"), video: sum("video"), recorded: sum("recorded"),
    minutes: sum("minutes"), words: sum("words"), scored,
    fluency: avg("fluency"), proficiency: avg("proficiency"), professionalism: avg("professionalism"), overall: avg("overall"),
  };
}

export interface RankedDevice {
  id: string;
  name: string;
  online: boolean;
  last_seen_at: number | null;
  version: string | null;
  queue_size: number;
  current_file: string | null;
  last_error: string | null;
  totals: Totals;
  /** 0 to 100: half quality (fluency and proficiency), half workload (files and minutes, against the busiest PC). */
  rankScore: number;
  rank: number;
}

/**
 * Balanced ranking: 50% quality (average of fluency and proficiency) and 50% workload (files and minutes, each
 * compared with the busiest PC of the team in the same period). A PC without scores gets only the workload half.
 */
export function rankDevices<T extends { totals: Totals }>(rows: T[]): (T & { rankScore: number; rank: number })[] {
  const maxFiles = Math.max(1, ...rows.map((r) => r.totals.done));
  const maxMinutes = Math.max(1, ...rows.map((r) => r.totals.minutes));
  const scored = rows.map((r) => {
    const t = r.totals;
    const quality = t.fluency === null || t.proficiency === null ? 0 : (t.fluency + t.proficiency) / 2;
    const workload = 100 * (0.5 * (t.done / maxFiles) + 0.5 * (t.minutes / maxMinutes));
    return { ...r, rankScore: t.done ? Math.round(0.5 * quality + 0.5 * workload) : 0, rank: 0 };
  });
  scored.sort((a, b) => b.rankScore - a.rankScore || b.totals.done - a.totals.done || a.totals.failed - b.totals.failed);
  scored.forEach((r, i) => {
    const prev = scored[i - 1];
    r.rank = prev && prev.rankScore === r.rankScore && prev.totals.done === r.totals.done ? prev.rank : i + 1;
  });
  return scored;
}

/** Every team PC of a business with its numbers in the range, ranked, plus team totals and numbers per day. */
export async function teamStats(workspaceId: string, range: Range, now = Date.now()) {
  const devices = (
    await env.DB.prepare(
      `SELECT id, name, last_seen_at, version, queue_size, current_file, last_error FROM bridge_devices WHERE kind = 'team' AND workspace_id = ? ORDER BY name COLLATE NOCASE`,
    ).bind(workspaceId).all<any>()
  ).results;
  const agg = (
    await env.DB.prepare(
      `SELECT device_id, ${AGG_SQL} FROM bridge_files
        WHERE device_id IN (SELECT id FROM bridge_devices WHERE kind = 'team' AND workspace_id = ?) AND ${notLive()} AND created_at >= ? AND created_at < ?
        GROUP BY device_id`,
    ).bind(workspaceId, range.start, range.end).all<any>()
  ).results;
  const byDevice = new Map(agg.map((row) => [row.device_id, totalsOf(row)]));
  const ranked = rankDevices(
    devices.map((d) => ({
      id: d.id,
      name: d.name,
      online: Boolean(d.last_seen_at && now - d.last_seen_at < ONLINE_WITHIN_MS),
      last_seen_at: d.last_seen_at,
      version: d.version,
      queue_size: Number(d.queue_size || 0),
      current_file: d.current_file,
      last_error: d.last_error,
      totals: byDevice.get(d.id) || totalsOf(null),
    })),
  );
  const daily = (
    await env.DB.prepare(
      `SELECT ${DAY_SQL} AS day, COALESCE(SUM(status = 'done'), 0) AS done, COALESCE(SUM(status = 'failed'), 0) AS failed,
          COALESCE(SUM(CASE WHEN status = 'done' THEN duration ELSE 0 END), 0) AS seconds, AVG(score_overall) AS overall
        FROM bridge_files WHERE device_id IN (SELECT id FROM bridge_devices WHERE kind = 'team' AND workspace_id = ?) AND ${notLive()} AND created_at >= ? AND created_at < ?
        GROUP BY day ORDER BY day`,
    ).bind(workspaceId, range.start, range.end).all<any>()
  ).results;
  return {
    range: { from: range.from, to: range.to, days: range.days },
    totals: sumTotals(ranked.map((r) => r.totals)),
    pcs: ranked.length,
    online: ranked.filter((r) => r.online).length,
    devices: ranked,
    daily: fillDays(range, daily),
  };
}

/** One point per day of the range, zeros on days without files (for charts). */
function fillDays(range: Range, rows: any[]) {
  const map = new Map(rows.map((r) => [r.day, r]));
  const out: { day: string; done: number; failed: number; minutes: number; overall: number | null }[] = [];
  for (let t = range.start; t < range.end; t += DAY_MS) {
    const day = dayOf(t);
    const r = map.get(day);
    out.push({ day, done: Number(r?.done || 0), failed: Number(r?.failed || 0), minutes: Math.round(Number(r?.seconds || 0) / 60), overall: round(r?.overall) });
  }
  return out;
}

/** One PC in a range: totals, numbers per day and its files with their scores. */
export async function deviceDetail(deviceId: string, range: Range) {
  const totals = totalsOf(
    await env.DB.prepare(`SELECT ${AGG_SQL} FROM bridge_files WHERE device_id = ? AND ${notLive()} AND created_at >= ? AND created_at < ?`).bind(deviceId, range.start, range.end).first<any>(),
  );
  const daily = (
    await env.DB.prepare(
      `SELECT ${DAY_SQL} AS day, COALESCE(SUM(status = 'done'), 0) AS done, COALESCE(SUM(status = 'failed'), 0) AS failed,
          COALESCE(SUM(CASE WHEN status = 'done' THEN duration ELSE 0 END), 0) AS seconds, AVG(score_overall) AS overall
        FROM bridge_files WHERE device_id = ? AND ${notLive()} AND created_at >= ? AND created_at < ? GROUP BY day ORDER BY day`,
    ).bind(deviceId, range.start, range.end).all<any>()
  ).results;
  const files = (
    await env.DB.prepare(
      `SELECT name, file_day, status, words, duration, media_kind, source, error, created_at, history_id,
          score_fluency, score_proficiency, score_professional, score_overall, score_note, score_state
        FROM bridge_files WHERE device_id = ? AND ${notLive()} AND created_at >= ? AND created_at < ? ORDER BY created_at DESC LIMIT 300`,
    ).bind(deviceId, range.start, range.end).all<any>()
  ).results;
  return { range: { from: range.from, to: range.to, days: range.days }, totals, daily: fillDays(range, daily), files };
}

export const PERIODS = [
  { key: "today", label: "Today", days: 1 },
  { key: "7d", label: "7 days", days: 7 },
  { key: "15d", label: "15 days", days: 15 },
  { key: "30d", label: "30 days", days: 30 },
] as const;

/**
 * What the Bridge app shows about its own PC: numbers and scores for today, 7, 15 and 30 days, its rank in the team
 * for each period, numbers per day for the last 30 days and the latest advice from the scores.
 */
export async function myStats(device: { id: string; name: string; kind: string; workspace_id: string | null }, now = Date.now()) {
  const team = device.kind === "team" && device.workspace_id ? device.workspace_id : null;
  const workspace = team ? await env.DB.prepare("SELECT name FROM workspaces WHERE id = ?").bind(team).first<{ name: string }>() : null;
  const periods = [];
  for (const period of PERIODS) {
    const range = lastDays(period.days, now);
    let totals: Totals;
    let rank: number | null = null;
    let rankScore: number | null = null;
    let teamSize: number | null = null;
    let teamTotals: Totals | null = null;
    if (team) {
      const stats = await teamStats(team, range, now);
      const me = stats.devices.find((d) => d.id === device.id);
      totals = me?.totals || totalsOf(null);
      rank = me?.rank ?? null;
      rankScore = me?.rankScore ?? null;
      teamSize = stats.pcs;
      teamTotals = stats.totals;
    } else {
      totals = totalsOf(
        await env.DB.prepare(`SELECT ${AGG_SQL} FROM bridge_files WHERE device_id = ? AND ${notLive()} AND created_at >= ? AND created_at < ?`).bind(device.id, range.start, range.end).first<any>(),
      );
    }
    periods.push({ key: period.key, label: period.label, from: range.from, to: range.to, totals, rank, rankScore, teamSize, teamTotals });
  }
  const month = lastDays(30, now);
  const daily = (await deviceDetail(device.id, month)).daily;
  const notes = (
    await env.DB.prepare(
      `SELECT name, score_overall AS overall, score_note AS note, created_at FROM bridge_files
        WHERE device_id = ? AND score_state = 'done' AND score_note IS NOT NULL AND score_note != '' ORDER BY created_at DESC LIMIT 5`,
    ).bind(device.id).all<any>()
  ).results;
  return { name: device.name, team: workspace?.name || null, periods, daily, notes, serverTime: now };
}

/** Admin: every business with its PCs and usage in the range. */
export async function adminUsage(range: Range, now = Date.now()) {
  const teams = (
    await env.DB.prepare(
      `SELECT w.id, w.name, w.kind,
          (SELECT COUNT(*) FROM bridge_devices d WHERE d.workspace_id = w.id AND d.kind = 'team') AS pcs,
          (SELECT COUNT(*) FROM bridge_devices d WHERE d.workspace_id = w.id AND d.kind = 'team' AND d.last_seen_at > ?) AS online
        FROM workspaces w ORDER BY w.is_default DESC, w.name COLLATE NOCASE`,
    ).bind(now - ONLINE_WITHIN_MS).all<any>()
  ).results;
  const bridge = (
    await env.DB.prepare(
      `SELECT d.workspace_id AS workspace_id, ${aggSql("f.")}
        FROM bridge_files f JOIN bridge_devices d ON d.id = f.device_id
        WHERE d.kind = 'team' AND ${notLive("f.")} AND f.created_at >= ? AND f.created_at < ? GROUP BY d.workspace_id`,
    ).bind(range.start, range.end).all<any>()
  ).results;
  const all = (
    await env.DB.prepare(
      `SELECT workspace_id, COUNT(*) AS n, COALESCE(SUM(duration), 0) AS seconds,
          COALESCE(SUM(source_type = 'bridge'), 0) AS bridge, COALESCE(SUM(source_type = 'drive'), 0) AS drive
        FROM transcriptions WHERE workspace_id IS NOT NULL AND created_at >= ? AND created_at < ? GROUP BY workspace_id`,
    ).bind(range.start, range.end).all<any>()
  ).results;
  const bridgeBy = new Map(bridge.map((r) => [r.workspace_id, totalsOf(r)]));
  const allBy = new Map(all.map((r) => [r.workspace_id, r]));
  const rows = teams.map((t) => {
    const a = allBy.get(t.id);
    return {
      id: t.id,
      name: t.name,
      kind: t.kind,
      pcs: Number(t.pcs || 0),
      online: Number(t.online || 0),
      bridge: bridgeBy.get(t.id) || totalsOf(null),
      transcripts: Number(a?.n || 0),
      fromDrive: Number(a?.drive || 0),
      minutes: Math.round(Number(a?.seconds || 0) / 60),
    };
  });
  return {
    range: { from: range.from, to: range.to, days: range.days },
    teams: rows,
    totals: {
      teams: rows.length,
      pcs: rows.reduce((t, r) => t + r.pcs, 0),
      online: rows.reduce((t, r) => t + r.online, 0),
      transcripts: rows.reduce((t, r) => t + r.transcripts, 0),
      minutes: rows.reduce((t, r) => t + r.minutes, 0),
      bridge: sumTotals(rows.map((r) => r.bridge)),
    },
  };
}
