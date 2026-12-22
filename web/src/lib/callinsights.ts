/**
 * Business insights from a team's SmartComm calls, for its "Call insights" tab:
 * customer intelligence (what customers want, which services, why they do not book),
 * sales intelligence (booking chance, price objections, lost reasons, who to call back)
 * and agent performance (how each agent handles calls and how many they convert).
 *
 * A call counts on the Bangladesh day it was made (called_ms).
 */
import { env } from "cloudflare:workers";
import type { Range } from "./analytics";
import { dayOf } from "./autodrive";
import { speakerTranscript } from "./segments";
import { agentName } from "./smartcomm";

const DAY_MS = 86_400_000;
const OFFSET_MS = 6 * 3600_000;
const DAY_SQL = `date((called_ms + ${OFFSET_MS}) / 1000, 'unixepoch')`;

export interface Filter {
  agent?: string | null;
  type?: string | null;
}

/** WHERE clause and values for a team, a range and the optional agent and call type filters. */
function where(workspaceId: string, range: Range, filter: Filter, prefix = "") {
  const parts = [`${prefix}workspace_id = ?`, `${prefix}called_ms >= ?`, `${prefix}called_ms < ?`];
  const values: unknown[] = [workspaceId, range.start, range.end];
  if (filter.agent === "none") parts.push(`${prefix}agent_email IS NULL`);
  else if (filter.agent) {
    parts.push(`${prefix}agent_email = ?`);
    values.push(filter.agent.toLowerCase());
  }
  if (filter.type === "incoming" || filter.type === "outgoing") {
    parts.push(`${prefix}call_type = ?`);
    values.push(filter.type);
  }
  return { sql: parts.join(" AND "), values };
}

const n = (v: unknown) => Number(v || 0);
const avg = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v)));
const pct = (part: number, whole: number) => (whole ? Math.round((100 * part) / whole) : null);

async function counts(sql: string, values: unknown[]): Promise<{ key: string; n: number }[]> {
  return (await env.DB.prepare(sql).bind(...values).all<{ key: string; n: number }>()).results.map((r) => ({ key: String(r.key ?? ""), n: n(r.n) }));
}

/** Everything the Call insights tab shows for a range of days. */
export async function callInsights(workspaceId: string, range: Range, filter: Filter = {}) {
  const w = where(workspaceId, range, filter);
  const A = `${w.sql} AND state = 'done' AND insight_state = 'done'`;
  const t = await env.DB.prepare(
    `SELECT COUNT(*) AS listed,
        COALESCE(SUM(state = 'done'), 0) AS transcribed,
        COALESCE(SUM(state = 'skipped'), 0) AS skipped,
        COALESCE(SUM(state = 'failed'), 0) AS failed,
        COALESCE(SUM(state IN ('queued', 'running')), 0) AS waiting,
        COALESCE(SUM(CASE WHEN state = 'done' THEN duration ELSE 0 END), 0) AS seconds,
        COALESCE(SUM(call_type = 'incoming'), 0) AS incoming,
        COALESCE(SUM(call_type = 'outgoing'), 0) AS outgoing,
        COALESCE(SUM(state = 'done' AND insight_state = 'done'), 0) AS analyzed,
        COALESCE(SUM(insight_state = 'done' AND outcome = 'booked'), 0) AS booked,
        COALESCE(SUM(insight_state = 'done' AND outcome IN ('interested', 'follow_up')), 0) AS warm,
        COALESCE(SUM(insight_state = 'done' AND outcome = 'not_interested'), 0) AS lost,
        COALESCE(SUM(insight_state = 'done' AND price_objection = 1), 0) AS price,
        COALESCE(SUM(insight_state = 'done' AND callback = 1 AND callback_done = 0), 0) AS callbacks,
        COALESCE(SUM(insight_state = 'done' AND callback = 1 AND callback_done = 0 AND callback_priority = 'high'), 0) AS urgent,
        COALESCE(SUM(insight_state = 'done' AND sentiment = 'negative'), 0) AS unhappy,
        AVG(CASE WHEN insight_state = 'done' AND outcome != 'booked' THEN chance END) AS chance,
        AVG(CASE WHEN insight_state = 'done' THEN agent_overall END) AS agent,
        COUNT(DISTINCT CASE WHEN state = 'done' THEN customer_mobile END) AS customers
      FROM smartcomm_calls WHERE ${w.sql}`,
  ).bind(...w.values).first<any>();
  const analyzed = n(t?.analyzed);
  const totals = {
    listed: n(t?.listed), transcribed: n(t?.transcribed), skipped: n(t?.skipped), failed: n(t?.failed), waiting: n(t?.waiting),
    minutes: Math.round(n(t?.seconds) / 60), incoming: n(t?.incoming), outgoing: n(t?.outgoing), customers: n(t?.customers),
    analyzed, booked: n(t?.booked), warm: n(t?.warm), lost: n(t?.lost), price: n(t?.price), callbacks: n(t?.callbacks), urgent: n(t?.urgent),
    unhappy: n(t?.unhappy), conversion: pct(n(t?.booked), analyzed), pricePct: pct(n(t?.price), analyzed),
    chance: avg(t?.chance), agent: avg(t?.agent),
  };

  const daily = (
    await env.DB.prepare(
      `SELECT ${DAY_SQL} AS day, COALESCE(SUM(state = 'done'), 0) AS calls, COALESCE(SUM(insight_state = 'done' AND outcome = 'booked'), 0) AS booked,
          COALESCE(SUM(CASE WHEN state = 'done' THEN duration ELSE 0 END), 0) AS seconds
        FROM smartcomm_calls WHERE ${w.sql} GROUP BY day ORDER BY day`,
    ).bind(...w.values).all<any>()
  ).results;
  const byDay = new Map(daily.map((r) => [r.day, r]));
  const days: { day: string; calls: number; booked: number; minutes: number }[] = [];
  for (let ms = range.start; ms < range.end; ms += DAY_MS) {
    const day = dayOf(ms);
    const r = byDay.get(day);
    days.push({ day, calls: n(r?.calls), booked: n(r?.booked), minutes: Math.round(n(r?.seconds) / 60) });
  }

  const services = (
    await env.DB.prepare(
      `SELECT j.value AS name, COUNT(*) AS calls, COALESCE(SUM(c.outcome = 'booked'), 0) AS booked, AVG(c.chance) AS chance, COALESCE(SUM(c.price_objection), 0) AS price
        FROM smartcomm_calls c, json_each(c.services_json) j WHERE ${where(workspaceId, range, filter, "c.").sql} AND c.insight_state = 'done'
        GROUP BY j.value ORDER BY calls DESC, booked DESC LIMIT 15`,
    ).bind(...w.values).all<any>()
  ).results.map((r) => ({ name: String(r.name), calls: n(r.calls), booked: n(r.booked), conversion: pct(n(r.booked), n(r.calls)), chance: avg(r.chance), price: n(r.price) }));

  const objections = await counts(
    `SELECT j.value AS key, COUNT(*) AS n FROM smartcomm_calls c, json_each(c.objections_json) j
      WHERE ${where(workspaceId, range, filter, "c.").sql} AND c.insight_state = 'done' GROUP BY j.value ORDER BY n DESC`,
    w.values,
  );
  const outcomes = await counts(`SELECT outcome AS key, COUNT(*) AS n FROM smartcomm_calls WHERE ${A} GROUP BY outcome ORDER BY n DESC`, w.values);
  const purposes = await counts(`SELECT purpose AS key, COUNT(*) AS n FROM smartcomm_calls WHERE ${A} GROUP BY purpose ORDER BY n DESC`, w.values);
  const sentiment = await counts(`SELECT sentiment AS key, COUNT(*) AS n FROM smartcomm_calls WHERE ${A} GROUP BY sentiment ORDER BY n DESC`, w.values);
  const lostReasons = await counts(
    `SELECT lost_reason AS key, COUNT(*) AS n FROM smartcomm_calls WHERE ${A} AND outcome != 'booked' AND lost_reason IS NOT NULL AND lost_reason != 'none' GROUP BY lost_reason ORDER BY n DESC`,
    w.values,
  );

  const pick = `id, customer_mobile, customer_name, agent_email, call_type, called_at, duration, history_id, summary, customer_need, outcome, chance`;
  const priceQuotes = (
    await env.DB.prepare(`SELECT ${pick}, price_detail FROM smartcomm_calls WHERE ${A} AND price_objection = 1 AND price_detail IS NOT NULL ORDER BY called_ms DESC LIMIT 8`)
      .bind(...w.values).all<any>()
  ).results;
  const lostQuotes = (
    await env.DB.prepare(`SELECT ${pick}, lost_reason, lost_detail FROM smartcomm_calls WHERE ${A} AND outcome != 'booked' AND lost_detail IS NOT NULL ORDER BY called_ms DESC LIMIT 8`)
      .bind(...w.values).all<any>()
  ).results;
  const missed = (
    await env.DB.prepare(`SELECT ${pick}, missed_opportunity FROM smartcomm_calls WHERE ${A} AND missed_opportunity IS NOT NULL AND missed_opportunity != '' ORDER BY chance DESC, called_ms DESC LIMIT 8`)
      .bind(...w.values).all<any>()
  ).results;
  const needs = (
    await env.DB.prepare(`SELECT ${pick} FROM smartcomm_calls WHERE ${A} AND customer_need IS NOT NULL AND customer_need != '' ORDER BY called_ms DESC LIMIT 10`)
      .bind(...w.values).all<any>()
  ).results;
  const hotLeads = (
    await env.DB.prepare(`SELECT ${pick}, next_step FROM smartcomm_calls WHERE ${A} AND outcome != 'booked' AND chance >= 60 ORDER BY chance DESC, called_ms DESC LIMIT 10`)
      .bind(...w.values).all<any>()
  ).results;

  return {
    range: { from: range.from, to: range.to, days: range.days },
    totals,
    daily: days,
    services,
    objections,
    outcomes,
    purposes,
    sentiment,
    lostReasons,
    priceQuotes,
    lostQuotes,
    missed,
    needs,
    hotLeads,
    agents: await agentStats(workspaceId, range, filter.type),
  };
}

/**
 * Every agent in the range: calls, talk time, bookings, conversion and the average of their call scores.
 * Ranked half on quality (average agent score) and half on results (conversion).
 */
export async function agentStats(workspaceId: string, range: Range, type?: string | null) {
  const w = where(workspaceId, range, { type });
  const rows = (
    await env.DB.prepare(
      `SELECT agent_email, COUNT(*) AS listed, COALESCE(SUM(state = 'done'), 0) AS calls,
          COALESCE(SUM(CASE WHEN state = 'done' THEN duration ELSE 0 END), 0) AS seconds,
          COALESCE(SUM(insight_state = 'done'), 0) AS analyzed,
          COALESCE(SUM(insight_state = 'done' AND outcome = 'booked'), 0) AS booked,
          COALESCE(SUM(insight_state = 'done' AND callback = 1 AND callback_done = 0), 0) AS callbacks,
          COALESCE(SUM(insight_state = 'done' AND price_objection = 1), 0) AS price,
          AVG(CASE WHEN insight_state = 'done' THEN agent_overall END) AS overall,
          AVG(CASE WHEN insight_state = 'done' THEN agent_greeting END) AS greeting,
          AVG(CASE WHEN insight_state = 'done' THEN agent_understanding END) AS understanding,
          AVG(CASE WHEN insight_state = 'done' THEN agent_knowledge END) AS knowledge,
          AVG(CASE WHEN insight_state = 'done' THEN agent_selling END) AS selling,
          AVG(CASE WHEN insight_state = 'done' THEN agent_politeness END) AS politeness,
          AVG(CASE WHEN insight_state = 'done' THEN agent_closing END) AS closing,
          AVG(CASE WHEN insight_state = 'done' AND outcome != 'booked' THEN chance END) AS chance
        FROM smartcomm_calls WHERE ${w.sql} AND state != 'skipped' GROUP BY agent_email`,
    ).bind(...w.values).all<any>()
  ).results;
  const tips = (
    await env.DB.prepare(
      `SELECT agent_email, agent_improve, agent_strength FROM smartcomm_calls
        WHERE ${w.sql} AND insight_state = 'done' AND agent_improve IS NOT NULL ORDER BY called_ms DESC LIMIT 400`,
    ).bind(...w.values).all<any>()
  ).results;
  const tipOf = new Map<string, { improve: string; strength: string }>();
  for (const tip of tips) if (!tipOf.has(tip.agent_email || "")) tipOf.set(tip.agent_email || "", { improve: tip.agent_improve, strength: tip.agent_strength });
  const agents = rows.map((r) => {
    const analyzed = n(r.analyzed);
    const conversion = pct(n(r.booked), analyzed);
    const overall = avg(r.overall);
    return {
      email: r.agent_email || null,
      name: agentName(r.agent_email),
      calls: n(r.calls),
      minutes: Math.round(n(r.seconds) / 60),
      analyzed,
      booked: n(r.booked),
      conversion,
      callbacks: n(r.callbacks),
      price: n(r.price),
      chance: avg(r.chance),
      scores: {
        overall, greeting: avg(r.greeting), understanding: avg(r.understanding), knowledge: avg(r.knowledge),
        selling: avg(r.selling), politeness: avg(r.politeness), closing: avg(r.closing),
      },
      tip: tipOf.get(r.agent_email || "") || null,
      rankScore: analyzed ? Math.round(0.5 * (overall ?? 0) + 0.5 * (conversion ?? 0)) : 0,
      rank: 0,
    };
  });
  agents.sort((a, b) => b.rankScore - a.rankScore || b.booked - a.booked || b.calls - a.calls);
  agents.forEach((a, i) => (a.rank = i > 0 && agents[i - 1].rankScore === a.rankScore && agents[i - 1].booked === a.booked ? agents[i - 1].rank : i + 1));
  return agents;
}

/** Customers to call again, most urgent first. Open ones by default; done=1 shows the ones already called. */
export async function callbackList(workspaceId: string, range: Range, filter: Filter & { done?: boolean } = {}) {
  const w = where(workspaceId, range, filter);
  return (
    await env.DB.prepare(
      `SELECT id, customer_mobile, customer_name, agent_email, call_type, called_at, called_ms, duration, history_id, summary, customer_need,
          outcome, chance, callback_reason, callback_priority, next_step, callback_done, callback_done_at, callback_done_by,
          (SELECT COUNT(*) FROM smartcomm_calls o WHERE o.workspace_id = smartcomm_calls.workspace_id AND o.customer_mobile = smartcomm_calls.customer_mobile AND o.state = 'done') AS customer_calls
        FROM smartcomm_calls WHERE ${w.sql} AND insight_state = 'done' AND callback = 1 AND callback_done = ?
        ORDER BY CASE callback_priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, chance DESC, called_ms DESC LIMIT 200`,
    ).bind(...w.values, filter.done ? 1 : 0).all<any>()
  ).results;
}

/** Calls of the range, newest first, with their insights. Filters: outcome, search (number, name, summary). */
export async function callList(workspaceId: string, range: Range, filter: Filter & { outcome?: string | null; q?: string | null; before?: number | null; limit?: number } = {}) {
  const w = where(workspaceId, range, filter);
  let sql = `${w.sql} AND state != 'skipped'`;
  const values = [...w.values];
  if (filter.outcome === "failed") sql += " AND state = 'failed'";
  else if (filter.outcome === "waiting") sql += " AND state IN ('queued', 'running')";
  else if (filter.outcome) {
    sql += " AND outcome = ?";
    values.push(filter.outcome);
  }
  const q = String(filter.q || "").trim().slice(0, 80);
  if (q) {
    sql += " AND (customer_mobile LIKE ? OR customer_name LIKE ? OR summary LIKE ? OR customer_need LIKE ? OR services_json LIKE ? OR agent_email LIKE ?)";
    const like = `%${q.replace(/[%_]/g, "")}%`;
    values.push(like, like, like, like, like, like);
  }
  if (filter.before) {
    sql += " AND called_ms < ?";
    values.push(filter.before);
  }
  const limit = Math.min(Math.max(Number(filter.limit) || 40, 1), 100);
  const rows = (
    await env.DB.prepare(
      `SELECT id, customer_mobile, customer_name, agent_email, call_type, called_at, called_ms, duration, state, error, history_id, insight_state,
          summary, customer_need, services_json, purpose, outcome, chance, sentiment, price_objection, price_detail, objections_json, lost_reason,
          lost_detail, callback, callback_reason, callback_priority, callback_done, next_step, missed_opportunity,
          agent_greeting, agent_understanding, agent_knowledge, agent_selling, agent_politeness, agent_closing, agent_overall, agent_strength, agent_improve
        FROM smartcomm_calls WHERE ${sql} ORDER BY called_ms DESC LIMIT ?`,
    ).bind(...values, limit + 1).all<any>()
  ).results;
  const parse = (v: string | null) => {
    try {
      return v ? JSON.parse(v) : [];
    } catch {
      return [];
    }
  };
  return {
    items: rows.slice(0, limit).map(({ services_json, objections_json, ...r }) => ({ ...r, agent: agentName(r.agent_email), services: parse(services_json), objections: parse(objections_json) })),
    more: rows.length > limit,
  };
}

/** Every call with one customer number (all dates, newest first), so the whole history with them is in one place. */
export async function customerHistory(workspaceId: string, mobile: string) {
  const number = String(mobile || "").trim().slice(0, 40);
  if (!number) return { mobile: "", name: null, items: [] };
  const rows = (
    await env.DB.prepare(
      `SELECT id, customer_mobile, customer_name, agent_email, call_type, called_at, called_ms, duration, state, error, history_id, insight_state,
          summary, customer_need, services_json, outcome, chance, sentiment, price_detail, lost_detail, callback, callback_reason, callback_priority,
          callback_done, next_step, agent_overall
        FROM smartcomm_calls WHERE workspace_id = ? AND customer_mobile = ? AND state != 'skipped' ORDER BY called_ms DESC LIMIT 100`,
    ).bind(workspaceId, number).all<any>()
  ).results;
  const items = rows.map(({ services_json, ...r }) => {
    let services: string[] = [];
    try {
      services = services_json ? JSON.parse(services_json) : [];
    } catch {}
    return { ...r, agent: agentName(r.agent_email), services };
  });
  const booked = items.some((r) => r.outcome === "booked");
  return {
    mobile: number,
    name: items.find((r) => r.customer_name)?.customer_name || null,
    agents: [...new Set(items.map((r) => r.agent))],
    calls: items.length,
    seconds: items.reduce((sum, r) => sum + Number(r.duration || 0), 0),
    booked,
    first: items.length ? items[items.length - 1].called_at : null,
    items,
  };
}

/** The transcript of one call of this team, with speakers and times. */
export async function callTranscript(workspaceId: string, id: number): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT t.transcript, t.segments_json FROM smartcomm_calls c JOIN transcriptions t ON t.id = c.history_id WHERE c.workspace_id = ? AND c.id = ?`,
  ).bind(workspaceId, id).first<{ transcript: string; segments_json: string | null }>();
  if (!row) return null;
  try {
    const segments = row.segments_json ? JSON.parse(row.segments_json) : [];
    if (segments.length) return speakerTranscript(segments);
  } catch {}
  return row.transcript || "";
}

/** A team member marks a call back as done (or opens it again). */
export async function setCallbackDone(workspaceId: string, id: number, done: boolean, email: string): Promise<boolean> {
  const result = await env.DB.prepare(
    "UPDATE smartcomm_calls SET callback_done = ?, callback_done_at = ?, callback_done_by = ? WHERE workspace_id = ? AND id = ? AND callback = 1",
  ).bind(done ? 1 : 0, done ? Date.now() : null, done ? email : null, workspaceId, id).run();
  return Number(result.meta?.changes || 0) > 0;
}

/** Admin page: calls per team in the range. */
export async function adminCallUsage(range: Range) {
  return (
    await env.DB.prepare(
      `SELECT workspace_id, COALESCE(SUM(state = 'done'), 0) AS calls, COALESCE(SUM(CASE WHEN state = 'done' THEN duration ELSE 0 END), 0) AS seconds,
          COALESCE(SUM(insight_state = 'done' AND outcome = 'booked'), 0) AS booked, COALESCE(SUM(insight_state = 'done'), 0) AS analyzed
        FROM smartcomm_calls WHERE called_ms >= ? AND called_ms < ? GROUP BY workspace_id`,
    ).bind(range.start, range.end).all<any>()
  ).results;
}
