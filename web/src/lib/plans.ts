/**
 * Pricing plans. Admins create and edit plans on /admin/pricing and decide which plan each person is on.
 * The public home page shows the public plans. People without a plan of their own get the default plan.
 */
import { env } from "cloudflare:workers";
import { HttpError } from "./http";
import { isAdmin } from "./workspaces";

export interface Plan {
  id: string;
  name: string;
  tagline: string | null;
  price_monthly: number | null;
  price_yearly: number | null;
  currency: string;
  minutes_month: number | null;
  max_file_minutes: number | null;
  features: string;
  cta_label: string | null;
  highlighted: number;
  is_public: number;
  is_default: number;
  sort: number;
  created_at: number;
  updated_at: number;
}

export interface Assignment {
  email: string;
  plan_id: string;
  expires_at: number | null;
  note: string | null;
  assigned_by: string | null;
  assigned_at: number;
}

export const CURRENCIES: Record<string, { symbol: string; label: string }> = {
  BDT: { symbol: "৳", label: "Bangladeshi taka (৳)" },
  USD: { symbol: "$", label: "US dollar ($)" },
  EUR: { symbol: "€", label: "Euro (€)" },
  GBP: { symbol: "£", label: "British pound (£)" },
  INR: { symbol: "₹", label: "Indian rupee (₹)" },
  SAR: { symbol: "SAR ", label: "Saudi riyal (SAR)" },
  AED: { symbol: "AED ", label: "UAE dirham (AED)" },
};

/** "৳990" or "$9.99". Null price means a custom price. */
export function formatPrice(amount: number | null, currency: string): string {
  if (amount === null || amount === undefined) return "Custom";
  const symbol = CURRENCIES[currency]?.symbol ?? `${currency} `;
  const digits = Number.isInteger(amount) ? 0 : 2;
  return `${symbol}${amount.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function minutesLabel(minutes: number | null): string {
  if (minutes === null || minutes === undefined) return "Unlimited minutes";
  if (minutes >= 600 && minutes % 60 === 0) return `${(minutes / 60).toLocaleString("en-US")} hours a month`;
  return `${minutes.toLocaleString("en-US")} minutes a month`;
}

export function featureList(plan: Pick<Plan, "features">): string[] {
  return String(plan.features || "").split("\n").map((line) => line.trim()).filter(Boolean);
}

/** Missing table (migration not applied yet) must not break the home page. */
async function safe<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    console.warn("plans lookup failed", error);
    return fallback;
  }
}

export function listPlans(): Promise<Plan[]> {
  return safe(async () => (await env.DB.prepare("SELECT * FROM plans ORDER BY sort, created_at").all<Plan>()).results, []);
}

export async function publicPlans(): Promise<Plan[]> {
  return (await listPlans()).filter((plan) => plan.is_public);
}

export function getPlan(id: string): Promise<Plan | null> {
  return safe(() => env.DB.prepare("SELECT * FROM plans WHERE id = ?").bind(id).first<Plan>(), null);
}

/** The plan this person is on now: their own (if not expired), else the default plan. */
export async function planFor(email: string): Promise<{ plan: Plan | null; assignment: Assignment | null }> {
  return safe(async () => {
    const assignment = await env.DB.prepare("SELECT * FROM user_plans WHERE email = ?").bind(email.toLowerCase()).first<Assignment>();
    if (assignment && (!assignment.expires_at || assignment.expires_at > Date.now())) {
      const plan = await getPlan(assignment.plan_id);
      if (plan) return { plan, assignment };
    }
    const fallback = await env.DB.prepare("SELECT * FROM plans WHERE is_default = 1 ORDER BY sort LIMIT 1").first<Plan>();
    return { plan: fallback, assignment: null };
  }, { plan: null, assignment: null });
}

// ---------- Usage and limits ----------

/** Months follow Bangladesh time (UTC+6), like every other date in the app. */
const BD_OFFSET_MS = 6 * 3600_000;

export function monthStart(now = new Date()): number {
  const local = new Date(now.getTime() + BD_OFFSET_MS);
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - BD_OFFSET_MS;
}

export function nextMonthStart(now = new Date()): number {
  const local = new Date(now.getTime() + BD_OFFSET_MS);
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) - BD_OFFSET_MS;
}

/** "2026-12" for a moment, in Bangladesh time. */
export const monthKey = (at = Date.now()): string => new Date(at + BD_OFFSET_MS).toISOString().slice(0, 7);

/** The end of a day picked in a date field, so a plan that "ends on 31 December" works all of that day. */
export function endOfDay(value: string): number {
  const text = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T23:59:59.999+06:00`) : Number.NaN;
}

/** Minutes this person transcribed for themselves this month, deleted transcripts included. */
export async function minutesUsed(userId: string): Promise<number> {
  return safe(async () => {
    const row = await env.DB.prepare(
      `SELECT (SELECT COALESCE(SUM(duration), 0) FROM transcriptions WHERE user_id = ?1 AND workspace_id IS NULL AND created_at >= ?2)
            + (SELECT COALESCE(SUM(seconds), 0) FROM usage_removed WHERE user_id = ?1 AND month = ?3) AS seconds`,
    ).bind(userId, monthStart(), monthKey()).first<{ seconds: number }>();
    return Math.round((row?.seconds || 0) / 60);
  }, 0);
}

/** Deletes a person's own transcripts and keeps their minutes in this month's usage. Returns how many were deleted. */
export async function deletePersonalTranscripts(userId: string, ids: string[]): Promise<number> {
  let deleted = 0;
  // D1 takes at most 100 values in one statement.
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    const mine = `user_id = ? AND workspace_id IS NULL AND id IN (${part.map(() => "?").join(",")})`;
    const [, result] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO usage_removed (user_id, month, seconds)
           SELECT ?, ?, COALESCE(SUM(duration), 0) FROM transcriptions WHERE ${mine} AND created_at >= ?
         ON CONFLICT(user_id, month) DO UPDATE SET seconds = seconds + excluded.seconds`,
      ).bind(userId, monthKey(), userId, ...part, monthStart()),
      env.DB.prepare(`DELETE FROM transcriptions WHERE ${mine}`).bind(userId, ...part),
    ]);
    deleted += Number(result.meta?.changes || 0);
  }
  return deleted;
}

/** Are the plan limits switched on? Off until an admin turns them on (Pricing page). */
export function limitsOn(): Promise<boolean> {
  return safe(async () => (await env.DB.prepare("SELECT value FROM app_settings WHERE key = 'plan_limits'").first<{ value: string }>())?.value === "on", false);
}

export async function setLimits(on: boolean, by: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ('plan_limits', ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  ).bind(on ? "on" : "off", by, Date.now()).run();
}

export interface AccountUsage {
  plan: Plan | null;
  assignment: Assignment | null;
  used: number;
  /** Minutes a month; null = unlimited. */
  limit: number | null;
  left: number | null;
  maxFile: number | null;
  resetsAt: number;
  /** True when going over the limit stops new work (switched on, and not an admin). */
  enforced: boolean;
}

export async function accountUsage(user: { id: string; email: string }): Promise<AccountUsage> {
  const [{ plan, assignment }, used, on] = await Promise.all([planFor(user.email), minutesUsed(user.id), limitsOn()]);
  const admin = isAdmin(user);
  const limit = admin ? null : plan?.minutes_month ?? null;
  return {
    plan, assignment, used, limit,
    left: limit === null ? null : Math.max(0, limit - used),
    maxFile: admin ? null : plan?.max_file_minutes ?? null,
    resetsAt: nextMonthStart(),
    enforced: on && !admin && Boolean(plan),
  };
}

const dayLabel = (at: number) => new Date(at + BD_OFFSET_MS).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });

/** Why a recording of this length does not fit the plan, or null when it may run. */
export function usageProblem(usage: AccountUsage, seconds?: number | null): string | null {
  if (!usage.enforced || !usage.plan) return null;
  const name = usage.plan.name;
  const more = `New minutes start on ${dayLabel(usage.resetsAt)}. Open "My plan" to ask for a bigger plan.`;
  if (usage.left !== null && usage.left <= 0) return `You have used all ${usage.limit!.toLocaleString("en-US")} minutes of your ${name} plan this month. ${more}`;
  if (!seconds || !(seconds > 0)) return null;
  const minutes = Math.ceil(seconds / 60);
  // The last few seconds of a recording never decide it.
  if (usage.maxFile !== null && seconds > usage.maxFile * 60 + 30) {
    return `This recording is ${minutes} minutes long. Your ${name} plan takes files of up to ${usage.maxFile} minutes. Split the file, or open "My plan" to ask for a bigger plan.`;
  }
  if (usage.left !== null && seconds > usage.left * 60 + 30) {
    return `This recording needs ${minutes} minutes and your ${name} plan has ${usage.left} left this month. ${more}`;
  }
  return null;
}

/** The same check from a user id alone (jobs that run on the server without a signed-in request). */
export async function limitProblem(userId: string, seconds?: number | null): Promise<string | null> {
  if (!(await limitsOn())) return null;
  const user = await safe(() => env.DB.prepare("SELECT id, email FROM users WHERE id = ?").bind(userId).first<{ id: string; email: string }>(), null);
  return user ? usageProblem(await accountUsage(user), seconds) : null;
}

/** Stops a request that the person's plan does not cover. */
export async function requireMinutes(userId: string, seconds?: number | null): Promise<void> {
  const problem = await limitProblem(userId, seconds);
  if (problem) throw new HttpError(402, problem);
}

// ---------- Plan requests ----------

export interface PlanRequest {
  id: string;
  user_id: string;
  plan_id: string;
  period: "month" | "year";
  phone: string | null;
  message: string | null;
  status: "open" | "approved" | "declined" | "cancelled";
  created_at: number;
  decided_at: number | null;
}

/** The person's latest request, to show its state on My plan. */
export function latestRequest(userId: string): Promise<PlanRequest | null> {
  return safe(() => env.DB.prepare("SELECT * FROM plan_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(userId).first<PlanRequest>(), null);
}

export async function requestPlan(userId: string, body: { plan?: unknown; period?: unknown; phone?: unknown; message?: unknown }): Promise<void> {
  const plan = await getPlan(String(body.plan || ""));
  if (!plan || !plan.is_public) throw new HttpError(404, "Choose a plan from the list.");
  const text = (value: unknown, max: number) => String(value ?? "").trim().slice(0, max) || null;
  await env.DB.prepare(
    `INSERT INTO plan_requests (id, user_id, plan_id, period, phone, message, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?)
     ON CONFLICT(user_id) WHERE status = 'open' DO UPDATE SET plan_id = excluded.plan_id, period = excluded.period, phone = excluded.phone,
       message = excluded.message, created_at = excluded.created_at`,
  ).bind(crypto.randomUUID(), userId, plan.id, body.period === "year" && plan.price_yearly ? "year" : "month", text(body.phone, 40), text(body.message, 1000), Date.now()).run();
}

export async function cancelRequest(userId: string): Promise<void> {
  await env.DB.prepare("UPDATE plan_requests SET status = 'cancelled', decided_at = ? WHERE user_id = ? AND status = 'open'").bind(Date.now(), userId).run();
}

export function openRequestCount(): Promise<number> {
  return safe(async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM plan_requests WHERE status = 'open'").first<{ n: number }>())?.n || 0, 0);
}

/** An upsert that puts one email on a plan. */
export function assignStatement(email: string, planId: string, expires: number | null, note: string | null, by: string): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO user_plans (email, plan_id, expires_at, note, assigned_by, assigned_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET plan_id = excluded.plan_id, expires_at = excluded.expires_at, note = excluded.note,
       assigned_by = excluded.assigned_by, assigned_at = excluded.assigned_at`,
  ).bind(email.toLowerCase(), planId, expires, note, by.toLowerCase(), Date.now());
}

export function slugPlanId(name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "plan";
  return `${base}-${crypto.randomUUID().slice(0, 4)}`;
}
