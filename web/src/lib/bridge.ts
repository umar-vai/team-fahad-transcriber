/**
 * Bridge PCs: a small Windows app on each PC watches one folder. Every new audio file is cut into pieces of
 * about 5 minutes on the PC and sent here piece by piece. The Gemini key never leaves the server and the
 * audio is not stored. When all pieces are back, the PC sends them to /api/bridge/complete, which saves the
 * transcript to History and adds a row (with the date) to that PC's tab in Google Sheets.
 */
import { env, waitUntil } from "cloudflare:workers";
import { LANGUAGES } from "./gemini";
import { contains, HttpError } from "./http";
import { accountSpreadsheetId, appendSheetRow, createSheetTab, replaceFailedRow, sheetRow, sheetsConfigured, type SheetTab } from "./sheets";
import { clock, mergePieces, speakerTranscript, type PieceResult } from "./segments";
import { dayFromName, dayOf } from "./autodrive";
import type { BatchMode } from "../batch/runner";
import { limitProblem } from "./plans";
import { effectiveSpreadsheet, getWorkspace, type Workspace } from "./workspaces";
import { mediaKind } from "./analytics";
import { scoreFile } from "./scoring";

/** Runs work after the reply is sent (scoring). Outside a request (tests) it simply runs on. */
function background(work: Promise<unknown>): void {
  const safe = work.catch((error) => console.error("Background work failed:", error));
  try {
    waitUntil(safe);
  } catch {}
}

export const MAX_NAME_LENGTH = 60;

/** A computer name as people type it: trimmed, single spaces, at most 60 characters. */
export function cleanName(raw: unknown): string {
  return String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
}

/** Two PCs of one team may not share a name: the name is how the dashboards and the sheet tell them apart. */
async function assertNameFree(workspaceId: string, name: string, exceptId = ""): Promise<void> {
  const taken = await env.DB.prepare("SELECT 1 AS x FROM bridge_devices WHERE kind = 'team' AND workspace_id = ? AND LOWER(name) = LOWER(?) AND id != ? LIMIT 1")
    .bind(workspaceId, name, exceptId)
    .first();
  if (taken) throw new HttpError(409, `Another computer of this team is already called "${name}". Choose a different name.`);
}

/** Renames a PC (from the app or the website). The dashboards and History use the new name from now on. */
export async function renameDevice(device: Pick<BridgeDevice, "id" | "kind" | "workspace_id">, raw: unknown): Promise<string> {
  const name = cleanName(raw);
  if (name.length < 2) throw new HttpError(400, "Give the computer a name of at least 2 characters.");
  if (device.kind === "team") await assertNameFree(device.workspace_id || DEFAULT_WORKSPACE, name, device.id);
  await env.DB.prepare("UPDATE bridge_devices SET name = ? WHERE id = ?").bind(name, device.id).run();
  return name;
}

/** Team PCs made before teams existed belong to the original team. */
const DEFAULT_WORKSPACE = "team-fahad";

export const PAIRING_MINUTES = 15;
const MODE_LABELS: Record<string, string> = { smart: "Smart clean", detailed: "Subtitles (timed)" };
/** Output styles a person who signed in with Google can pick for their own PC. */
export const PERSONAL_MODES: Record<string, string> = { smart: "Smart clean transcript", detailed: "Subtitles + speakers (timed)", verbatim: "Exact verbatim transcript" };
export const LOGIN_MINUTES = 10;
const MAX_PIECES = 400;
const MAX_TRANSCRIPT_CHARS = 2_000_000;

export interface BridgeDevice {
  id: string;
  user_id: string;
  name: string;
  sheet_json: string | null;
  created_at: number;
  last_seen_at: number | null;
  version: string | null;
  watch_folder: string | null;
  queue_size: number;
  current_file: string | null;
  last_error: string | null;
  linked_computer_id?: string | null;
  /** team = a named PC of the team; personal = one person who signed in with Google. */
  kind: "team" | "personal";
  mode: string | null;
  language: string | null;
  sheet_enabled: number;
  /** The team of a team PC (personal PCs have none). */
  workspace_id: string | null;
}

async function deviceWorkspace(device: BridgeDevice): Promise<Workspace | null> {
  return device.kind === "personal" ? null : getWorkspace(device.workspace_id || DEFAULT_WORKSPACE);
}

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken(bytes: number): string {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return [...data].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A pairing code that is easy to type: 8 characters without look-alikes (no 0 O 1 I). */
function pairingCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const data = crypto.getRandomValues(new Uint8Array(8));
  return [...data].map((b) => alphabet[b % alphabet.length]).join("");
}

export const normalizeCode = (code: string) => String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

// ---------- Settings ----------

/** The output style and language a team's PCs use. */
export async function bridgeSettings(workspaceId: string): Promise<{ mode: BatchMode; language: string }> {
  const row = await env.DB.prepare("SELECT bridge_mode AS mode, bridge_language AS language FROM workspaces WHERE id = ?").bind(workspaceId).first<{ mode: BatchMode; language: string }>();
  return row || { mode: "smart", language: "Bangla (Bangladesh)" };
}

/** The style and language this PC uses: its team's setting, or the person's own choice on a personal PC. */
export async function settingsFor(device: BridgeDevice): Promise<{ mode: string; language: string }> {
  const shared = await bridgeSettings(device.workspace_id || DEFAULT_WORKSPACE);
  if (device.kind !== "personal") return shared;
  return {
    mode: device.mode && PERSONAL_MODES[device.mode] ? device.mode : "smart",
    language: device.language && LANGUAGES[device.language] ? device.language : shared.language,
  };
}

/** What the app shows in its settings: choices only exist for what this kind of PC may change. */
export async function deviceView(device: BridgeDevice) {
  const account = device.kind === "personal" ? await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(device.user_id).first<{ email: string }>() : null;
  const workspace = device.kind === "team" ? await deviceWorkspace(device) : null;
  return {
    name: device.name,
    team: workspace?.name || null,
    kind: device.kind,
    account: account?.email || null,
    sheetEnabled: device.kind === "team" && Boolean(device.sheet_enabled),
    settings: await settingsFor(device),
    choices: device.kind === "personal" ? { modes: PERSONAL_MODES, languages: Object.keys(LANGUAGES) } : null,
  };
}

/** The app changes its own settings: the sheet switch (team PC) or style and language (personal PC). */
export async function saveDevicePrefs(device: BridgeDevice, patch: { sheet?: unknown; mode?: unknown; language?: unknown; name?: unknown }): Promise<void> {
  if (patch.name !== undefined) device.name = await renameDevice(device, patch.name);
  if (patch.sheet !== undefined && device.kind === "team") {
    await env.DB.prepare("UPDATE bridge_devices SET sheet_enabled = ? WHERE id = ?").bind(patch.sheet ? 1 : 0, device.id).run();
  }
  if (device.kind === "personal") {
    if (patch.mode !== undefined) {
      if (!PERSONAL_MODES[String(patch.mode)]) throw new HttpError(400, "Choose one of the output styles in the list.");
      await env.DB.prepare("UPDATE bridge_devices SET mode = ? WHERE id = ?").bind(String(patch.mode), device.id).run();
    }
    if (patch.language !== undefined) {
      if (!LANGUAGES[String(patch.language)]) throw new HttpError(400, "Unknown language.");
      await env.DB.prepare("UPDATE bridge_devices SET language = ? WHERE id = ?").bind(String(patch.language), device.id).run();
    }
  }
}

/** The app is reset: a personal PC removes itself (a team PC stays on the website so it can be linked again). */
export async function leaveDevice(device: BridgeDevice): Promise<void> {
  if (device.kind === "personal") await env.DB.prepare("DELETE FROM bridge_devices WHERE id = ?").bind(device.id).run();
}

// ---------- Sign in with Google from the app ----------

const loginCode = () => pairingCode();

/** The app asks to be approved. It keeps the secret requestId; the person sees only the short code. */
export async function startLogin(rawName: string): Promise<{ requestId: string; userCode: string; expiresAt: number }> {
  const name = String(rawName || "").trim().slice(0, 60) || "My PC";
  const now = Date.now();
  await env.DB.prepare("DELETE FROM bridge_login WHERE expires_at < ?").bind(now).run();
  const requestId = randomToken(24);
  const userCode = loginCode();
  const expiresAt = now + LOGIN_MINUTES * 60_000;
  await env.DB.prepare("INSERT INTO bridge_login (id_hash, user_code, name, expires_at) VALUES (?, ?, ?, ?)").bind(await sha256(requestId), userCode, name, expiresAt).run();
  return { requestId, userCode, expiresAt };
}

export async function loginRequestInfo(rawCode: string): Promise<{ name: string; expiresAt: number } | null> {
  const row = await env.DB.prepare("SELECT name, expires_at FROM bridge_login WHERE user_code = ? AND expires_at >= ?").bind(normalizeCode(rawCode), Date.now()).first<{ name: string; expires_at: number }>();
  return row ? { name: row.name, expiresAt: row.expires_at } : null;
}

/** A signed-in person allows the computer that shows this code. */
export async function approveLogin(userId: string, rawCode: string): Promise<{ name: string }> {
  const code = normalizeCode(rawCode);
  const row = await env.DB.prepare("UPDATE bridge_login SET user_id = ? WHERE user_code = ? AND expires_at >= ? AND user_id IS NULL RETURNING name").bind(userId, code, Date.now()).first<{ name: string }>();
  if (!row) throw new HttpError(400, "This code is wrong, was already used or has expired. Press the Google button in the app again.");
  return { name: row.name };
}

/** The app asks whether it was approved. On approval it receives its token once. */
export async function pollLogin(requestId: string): Promise<{ pending: true } | { token: string; deviceId: string; name: string; account: string | null }> {
  const hash = await sha256(String(requestId || ""));
  const row = await env.DB.prepare("SELECT name, expires_at, user_id FROM bridge_login WHERE id_hash = ?").bind(hash).first<{ name: string; expires_at: number; user_id: string | null }>();
  if (!row || row.expires_at < Date.now()) throw new HttpError(410, "The approval time ran out. Press the Google button again.");
  if (!row.user_id) return { pending: true };
  // Deleting first makes the token single use even if two polls race.
  const claimed = await env.DB.prepare("DELETE FROM bridge_login WHERE id_hash = ? RETURNING user_id").bind(hash).first<{ user_id: string }>();
  if (!claimed) throw new HttpError(410, "This request was already used. Press the Google button again.");
  const token = randomToken(32);
  const deviceId = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare("INSERT INTO bridge_devices (id, user_id, name, token_hash, created_at, last_seen_at, kind, sheet_enabled) VALUES (?, ?, ?, ?, ?, ?, 'personal', 0)")
    .bind(deviceId, claimed.user_id, row.name, await sha256(token), now, now)
    .run();
  const user = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(claimed.user_id).first<{ email: string }>();
  return { token, deviceId, name: row.name, account: user?.email || null };
}

export async function saveBridgeSettings(workspaceId: string, patch: { mode?: string; language?: string }): Promise<void> {
  if (patch.mode !== undefined) {
    if (!(patch.mode in MODE_LABELS)) throw new HttpError(400, "Choose Smart clean or Subtitles (timed).");
    await env.DB.prepare("UPDATE workspaces SET bridge_mode = ? WHERE id = ?").bind(patch.mode, workspaceId).run();
  }
  if (patch.language !== undefined) {
    if (!LANGUAGES[patch.language]) throw new HttpError(400, "Unknown language.");
    await env.DB.prepare("UPDATE workspaces SET bridge_language = ? WHERE id = ?").bind(patch.language, workspaceId).run();
  }
}

async function assertBridgeOn(workspaceId: string): Promise<void> {
  const workspace = await getWorkspace(workspaceId);
  if (workspace && !workspace.feature_bridge) throw new HttpError(403, "Bridge PCs are switched off for this team. Ask your manager.");
}

/**
 * May this PC send a new file now? Asked before each file and each piece. The answer 429 makes the app keep the file
 * and try again later, so nothing is marked Failed because a switch was off or a month's minutes were used up.
 */
export async function assertMaySend(device: BridgeDevice): Promise<void> {
  if (device.kind === "personal") {
    const problem = await limitProblem(device.user_id);
    if (problem) throw new HttpError(429, problem);
    return;
  }
  const workspace = await deviceWorkspace(device);
  if (workspace && !workspace.feature_bridge) throw new HttpError(429, "Bridge PCs are switched off for this team. New files wait here until an admin switches them on again.");
}

// ---------- Pairing ----------

/** A manager of a team asks for a code for a new PC of that team. */
export async function createPairingCode(userId: string, workspaceId: string, name: string): Promise<{ code: string; expiresAt: number }> {
  const clean = name.trim().slice(0, 60);
  if (!clean) throw new HttpError(400, "Give the PC a name, for example PC-03.");
  await assertNameFree(workspaceId, clean);
  const now = Date.now();
  await env.DB.prepare("DELETE FROM bridge_pairing WHERE expires_at < ?").bind(now).run();
  const code = pairingCode();
  const expiresAt = now + PAIRING_MINUTES * 60_000;
  await env.DB.prepare("INSERT INTO bridge_pairing (code_hash, user_id, name, expires_at, workspace_id) VALUES (?, ?, ?, ?, ?)").bind(await sha256(code), userId, clean, expiresAt, workspaceId).run();
  return { code, expiresAt };
}

/** The bridge app swaps the code for a device token (shown once, stored only as a hash). */
export async function redeemPairingCode(rawCode: string): Promise<{ token: string; deviceId: string; name: string }> {
  const code = normalizeCode(rawCode);
  if (code.length !== 8) throw new HttpError(400, "The code has 8 letters and numbers.");
  const hash = await sha256(code);
  // Deleting first makes the code single use even if two requests race.
  const claimed = await env.DB.prepare("DELETE FROM bridge_pairing WHERE code_hash = ? AND expires_at >= ? RETURNING user_id, name, workspace_id").bind(hash, Date.now()).first<{ user_id: string; name: string; workspace_id: string | null }>();
  if (!claimed) throw new HttpError(400, "This code is wrong or has expired. Make a new one on the Auto page.");
  await assertBridgeOn(claimed.workspace_id || DEFAULT_WORKSPACE);
  const token = randomToken(32);
  const deviceId = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO bridge_devices (id, user_id, name, token_hash, created_at, last_seen_at, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(deviceId, claimed.user_id, claimed.name, await sha256(token), Date.now(), Date.now(), claimed.workspace_id || DEFAULT_WORKSPACE)
    .run();
  return { token, deviceId, name: claimed.name };
}

// ---------- Linking a PC to an existing computer ----------

export const MIN_PIN_LENGTH = 4;
const MAX_PIN_FAILS = 8;
const PIN_LOCK_MINUTES = 10;

/** A manager sets (or changes) the team PIN a fresh PC must type before it sees that team's list. */
export async function setLinkPin(workspaceId: string, userId: string, pin: string): Promise<void> {
  const clean = String(pin || "").trim();
  if (clean.length < MIN_PIN_LENGTH || clean.length > 40) throw new HttpError(400, `The PIN needs at least ${MIN_PIN_LENGTH} characters.`);
  // Each team needs its own PIN: the PIN is what tells the app which team a PC joins.
  for (const other of (await env.DB.prepare("SELECT id, link_pin_hash FROM workspaces WHERE id != ? AND link_pin_hash IS NOT NULL").bind(workspaceId).all<{ id: string; link_pin_hash: string }>()).results) {
    if (await pinMatches(other.link_pin_hash, clean)) throw new HttpError(400, "Another team already uses this PIN. Choose a different one.");
  }
  const salt = randomToken(8);
  await env.DB.prepare("UPDATE workspaces SET link_pin_hash = ?, link_user_id = ? WHERE id = ?")
    .bind(`${salt}:${await sha256(`${salt}:${clean}`)}`, userId, workspaceId)
    .run();
}

export async function linkPinIsSet(workspaceId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT link_pin_hash FROM workspaces WHERE id = ?").bind(workspaceId).first<{ link_pin_hash: string | null }>();
  return Boolean(row?.link_pin_hash);
}

async function pinMatches(stored: string, rawPin: string): Promise<boolean> {
  const [salt] = String(stored).split(":");
  const expected = String(stored).slice(salt.length + 1);
  const given = await sha256(`${salt}:${String(rawPin || "").trim()}`);
  let diff = given.length ^ expected.length;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ (expected.charCodeAt(i) || 0);
  return diff === 0;
}

/**
 * Checks the PIN against every team's PIN. Too many wrong tries lock linking for a few minutes (one shared
 * counter, since a wrong PIN belongs to no team). Returns the team and the person new PCs belong to.
 */
async function checkLinkPin(rawPin: string): Promise<{ workspaceId: string; userId: string }> {
  const lock = await env.DB.prepare("SELECT link_fail_count, link_locked_until FROM bridge_settings WHERE id = 1").first<any>();
  const now = Date.now();
  if (lock && lock.link_locked_until > now) throw new HttpError(429, `Too many wrong PINs. Try again in ${Math.ceil((lock.link_locked_until - now) / 60_000)} minutes.`);
  const teams = (await env.DB.prepare("SELECT id, link_pin_hash, link_user_id FROM workspaces WHERE link_pin_hash IS NOT NULL AND link_user_id IS NOT NULL").all<{ id: string; link_pin_hash: string; link_user_id: string }>()).results;
  if (!teams.length) throw new HttpError(403, "No team PIN is set yet. Open the Auto page on the website and set one first.");
  for (const team of teams) {
    if (await pinMatches(team.link_pin_hash, rawPin)) {
      if (lock?.link_fail_count) await env.DB.prepare("UPDATE bridge_settings SET link_fail_count = 0 WHERE id = 1").run();
      return { workspaceId: team.id, userId: team.link_user_id };
    }
  }
  const fails = Number(lock?.link_fail_count || 0) + 1;
  const locked = fails >= MAX_PIN_FAILS;
  await env.DB.prepare("UPDATE bridge_settings SET link_fail_count = ?, link_locked_until = ? WHERE id = 1").bind(locked ? 0 : fails, locked ? now + PIN_LOCK_MINUTES * 60_000 : 0).run();
  throw new HttpError(403, locked ? `Too many wrong PINs. Try again in ${PIN_LOCK_MINUTES} minutes.` : "The PIN is wrong.");
}

/** The name of the team a PIN belongs to (shown in the app before linking). */
export async function linkTeam(pin: string): Promise<string | null> {
  const { workspaceId } = await checkLinkPin(pin);
  return (await getWorkspace(workspaceId))?.name || null;
}

export interface LinkChoice {
  key: string;
  name: string;
}

/** Every computer a new PC can take over: earlier bridge PCs and Drive computers that no bridge PC has taken yet. */
export async function linkChoices(pin: string): Promise<LinkChoice[]> {
  const { workspaceId } = await checkLinkPin(pin);
  const devices = await env.DB.prepare("SELECT id, name FROM bridge_devices WHERE kind = 'team' AND workspace_id = ?").bind(workspaceId).all<{ id: string; name: string }>();
  const computers = await env.DB.prepare(
    `SELECT folder_id, name FROM drive_computers WHERE account_id IN (SELECT id FROM drive_accounts WHERE workspace_id = ?)
       AND folder_id NOT IN (SELECT linked_computer_id FROM bridge_devices WHERE linked_computer_id IS NOT NULL)`,
  ).bind(workspaceId).all<{ folder_id: string; name: string }>();
  const taken = new Set(devices.results.map((d) => d.name.toLowerCase()));
  return [
    ...devices.results.map((d) => ({ key: `device:${d.id}`, name: d.name })),
    ...computers.results.filter((c) => !taken.has(c.name.toLowerCase())).map((c) => ({ key: `computer:${c.folder_id}`, name: c.name })),
  ].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

/**
 * The new PC takes the place of the chosen computer: same name, same sheet tab, same History owner. A new token
 * replaces the old one, so a computer that was linked before stops working at once (only one PC per name).
 */
export async function linkDevice(pin: string, key: string, newName?: unknown): Promise<{ token: string; deviceId: string; name: string; team?: string }> {
  const { userId, workspaceId } = await checkLinkPin(pin);
  await assertBridgeOn(workspaceId);
  const [kind, id] = String(key || "").split(/:(.+)/);
  const token = randomToken(32);
  const tokenHash = await sha256(token);
  const now = Date.now();
  if (kind === "new") {
    // A brand new computer joins the team with the company code and the name it chose.
    const name = cleanName(newName);
    if (name.length < 2) throw new HttpError(400, "Give this computer a name of at least 2 characters, for example the representative's name.");
    await assertNameFree(workspaceId, name);
    const deviceId = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO bridge_devices (id, user_id, name, token_hash, created_at, last_seen_at, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(deviceId, userId, name, tokenHash, now, now, workspaceId)
      .run();
    return { token, deviceId, name };
  }
  if (kind === "device" && id) {
    const device = await env.DB.prepare("SELECT id, name FROM bridge_devices WHERE id = ? AND kind = 'team' AND workspace_id = ?").bind(id, workspaceId).first<{ id: string; name: string }>();
    if (!device) throw new HttpError(404, "This computer was removed from the website. Pick another one.");
    await env.DB.prepare("UPDATE bridge_devices SET token_hash = ?, last_seen_at = ?, queue_size = 0, current_file = NULL, last_error = NULL WHERE id = ?").bind(tokenHash, now, device.id).run();
    return { token, deviceId: device.id, name: device.name };
  }
  if (kind === "computer" && id) {
    const computer = await env.DB.prepare("SELECT folder_id, name, sheet_json FROM drive_computers WHERE folder_id = ? AND account_id IN (SELECT id FROM drive_accounts WHERE workspace_id = ?)")
      .bind(id, workspaceId)
      .first<{ folder_id: string; name: string; sheet_json: string | null }>();
    if (!computer) throw new HttpError(404, "This computer is not on the website any more. Pick another one.");
    const deviceId = crypto.randomUUID();
    try {
      await env.DB.prepare("INSERT INTO bridge_devices (id, user_id, name, token_hash, sheet_json, created_at, last_seen_at, linked_computer_id, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(deviceId, userId, computer.name, tokenHash, computer.sheet_json, now, now, computer.folder_id, workspaceId)
        .run();
    } catch {
      // Another PC took this computer a moment ago: the list now shows it as a normal PC.
      throw new HttpError(409, "Another PC just linked to this computer. Press Refresh and pick it again.");
    }
    return { token, deviceId, name: computer.name };
  }
  throw new HttpError(400, "Pick a computer from the list.");
}

// ---------- Join codes (the desktop app's "Join a team") ----------

export const INVITE_HOURS = 24;
const JOIN_CODE_LENGTH = 10;

/** A join code that is easy to read out and type: 10 characters without look-alikes. */
function joinCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const data = crypto.getRandomValues(new Uint8Array(JOIN_CODE_LENGTH));
  return [...data].map((b) => alphabet[b % alphabet.length]).join("");
}

/** How a join code is shown: ABCDE-FGHJK. */
export const showJoinCode = (code: string) => (code.length === JOIN_CODE_LENGTH ? `${code.slice(0, 5)}-${code.slice(5)}` : code);

/** The code from what a person pasted: the code itself, or a link that carries it (?code=...). */
export function joinCodeFrom(raw: unknown): string {
  const text = String(raw ?? "").trim();
  const fromLink = text.match(/[?&]code=([A-Za-z0-9-]+)/)?.[1];
  return normalizeCode(fromLink || text);
}

/** The team's reusable join code (null when there is none). */
export async function teamJoinCode(workspaceId: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT join_code FROM workspaces WHERE id = ?").bind(workspaceId).first<{ join_code: string | null }>();
  return row?.join_code || null;
}

/** A manager makes a new reusable code for the team. The old code stops working at once. */
export async function makeTeamJoinCode(workspaceId: string, userId: string): Promise<{ code: string }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = joinCode();
    try {
      await env.DB.prepare("UPDATE workspaces SET join_code = ?, join_user_id = ? WHERE id = ?").bind(code, userId, workspaceId).run();
      return { code };
    } catch {
      // Another team has this code (very unlikely): draw again.
    }
  }
  throw new HttpError(500, "Could not make a code. Please try again.");
}

/** Turns the team's reusable code off. PCs that already joined keep working. */
export async function removeTeamJoinCode(workspaceId: string): Promise<void> {
  await env.DB.prepare("UPDATE workspaces SET join_code = NULL, join_user_id = NULL WHERE id = ?").bind(workspaceId).run();
}

/** A one-time code: one PC can join with it within 24 hours. Shown once, stored only as a hash. */
export async function makeInviteCode(workspaceId: string, userId: string): Promise<{ code: string; expiresAt: number }> {
  const now = Date.now();
  await env.DB.prepare("DELETE FROM bridge_invites WHERE expires_at < ?").bind(now).run();
  const code = joinCode();
  const expiresAt = now + INVITE_HOURS * 3600_000;
  await env.DB.prepare("INSERT INTO bridge_invites (code_hash, workspace_id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256(code), workspaceId, userId, now, expiresAt)
    .run();
  return { code, expiresAt };
}

/** Wrong codes and PINs share one counter: too many wrong tries lock joining for a few minutes. */
async function assertNotLocked(): Promise<void> {
  const lock = await env.DB.prepare("SELECT link_locked_until FROM bridge_settings WHERE id = 1").first<any>();
  const now = Date.now();
  if (lock && lock.link_locked_until > now) throw new HttpError(429, `Too many wrong codes. Try again in ${Math.ceil((lock.link_locked_until - now) / 60_000)} minutes.`);
}

async function countWrongTry(message: string): Promise<never> {
  const lock = await env.DB.prepare("SELECT link_fail_count FROM bridge_settings WHERE id = 1").first<any>();
  const fails = Number(lock?.link_fail_count || 0) + 1;
  const locked = fails >= MAX_PIN_FAILS;
  await env.DB.prepare("UPDATE bridge_settings SET link_fail_count = ?, link_locked_until = ? WHERE id = 1").bind(locked ? 0 : fails, locked ? Date.now() + PIN_LOCK_MINUTES * 60_000 : 0).run();
  throw new HttpError(403, locked ? `Too many wrong codes. Try again in ${PIN_LOCK_MINUTES} minutes.` : message);
}

interface JoinTarget {
  workspaceId: string;
  userId: string;
  /** Set for a one-time code: the hash to claim when the PC really joins. */
  inviteHash: string | null;
}

async function findJoinCode(raw: unknown): Promise<JoinTarget> {
  await assertNotLocked();
  const code = joinCodeFrom(raw);
  if (code.length !== JOIN_CODE_LENGTH) throw new HttpError(400, "A join code has 10 letters and numbers, for example ABCDE-FGH23. You can also paste the whole link.");
  const team = await env.DB.prepare("SELECT id, join_user_id FROM workspaces WHERE join_code = ? AND join_user_id IS NOT NULL").bind(code).first<{ id: string; join_user_id: string }>();
  if (team) return { workspaceId: team.id, userId: team.join_user_id, inviteHash: null };
  const hash = await sha256(code);
  const invite = await env.DB.prepare("SELECT workspace_id, user_id FROM bridge_invites WHERE code_hash = ? AND expires_at >= ?").bind(hash, Date.now()).first<{ workspace_id: string; user_id: string }>();
  if (invite) return { workspaceId: invite.workspace_id, userId: invite.user_id, inviteHash: hash };
  return countWrongTry("This join code is wrong, was turned off or has expired. Ask your manager for a new one.");
}

/** What the app shows before joining: the team's name and whether the code works only once. */
export async function joinInfo(raw: unknown): Promise<{ team: string; once: boolean }> {
  const target = await findJoinCode(raw);
  const workspace = await getWorkspace(target.workspaceId);
  if (!workspace) throw new HttpError(404, "This team does not exist any more.");
  if (!workspace.feature_bridge) throw new HttpError(403, "Bridge PCs are switched off for this team. Ask your manager.");
  return { team: workspace.name, once: Boolean(target.inviteHash) };
}

/**
 * A PC joins a team with a join code and the name it chose. When that name is already a computer of the team,
 * the app must ask first ("replace": true): the PC then takes that computer's place (same name and sheet tab),
 * which is how a reinstalled PC gets its old place back.
 */
export async function joinWithCode(raw: unknown, rawName: unknown, replace = false): Promise<{ token: string; deviceId: string; name: string; team: string; replaced: boolean }> {
  const target = await findJoinCode(raw);
  const workspace = await getWorkspace(target.workspaceId);
  if (!workspace) throw new HttpError(404, "This team does not exist any more.");
  if (!workspace.feature_bridge) throw new HttpError(403, "Bridge PCs are switched off for this team. Ask your manager.");
  const name = cleanName(rawName);
  if (name.length < 2) throw new HttpError(400, "Give this computer a name of at least 2 characters, for example your name.");
  const existing = await env.DB.prepare("SELECT id, name FROM bridge_devices WHERE kind = 'team' AND workspace_id = ? AND LOWER(name) = LOWER(?) LIMIT 1")
    .bind(target.workspaceId, name)
    .first<{ id: string; name: string }>();
  if (existing && !replace) throw new HttpError(409, `${workspace.name} already has a computer called "${existing.name}". Choose another name, or take its place (the other computer then stops sending files).`);
  // A one-time code is used up here, before anything is created (deleting first makes it single use even if two PCs race).
  if (target.inviteHash) {
    const claimed = await env.DB.prepare("DELETE FROM bridge_invites WHERE code_hash = ? AND expires_at >= ? RETURNING workspace_id").bind(target.inviteHash, Date.now()).first();
    if (!claimed) throw new HttpError(403, "This one-time code was just used by another computer. Ask your manager for a new one.");
  }
  await env.DB.prepare("UPDATE bridge_settings SET link_fail_count = 0 WHERE id = 1 AND link_fail_count > 0").run();
  const token = randomToken(32);
  const tokenHash = await sha256(token);
  const now = Date.now();
  if (existing) {
    await env.DB.prepare("UPDATE bridge_devices SET token_hash = ?, last_seen_at = ?, queue_size = 0, current_file = NULL, last_error = NULL WHERE id = ?").bind(tokenHash, now, existing.id).run();
    return { token, deviceId: existing.id, name: existing.name, team: workspace.name, replaced: true };
  }
  const deviceId = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO bridge_devices (id, user_id, name, token_hash, created_at, last_seen_at, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(deviceId, target.userId, name, tokenHash, now, now, target.workspaceId)
    .run();
  return { token, deviceId, name, team: workspace.name, replaced: false };
}

// ---------- Device requests ----------

export async function authDevice(request: Request): Promise<BridgeDevice> {
  const header = request.headers.get("authorization") || "";
  const token = header.match(/^Bearer\s+([a-f0-9]{64})$/i)?.[1];
  if (!token) throw new HttpError(401, "This PC is not connected. Pair it again with a new code.");
  const device = await env.DB.prepare("SELECT * FROM bridge_devices WHERE token_hash = ?").bind(await sha256(token.toLowerCase())).first<BridgeDevice>();
  if (!device) throw new HttpError(401, "This PC was removed, or another computer took its place. Link it again.");
  return device;
}

export async function recordHeartbeat(device: BridgeDevice, info: { version?: string; folder?: string; queue?: number; current?: string | null; error?: string | null }): Promise<void> {
  await env.DB.prepare("UPDATE bridge_devices SET last_seen_at = ?, version = ?, watch_folder = ?, queue_size = ?, current_file = ?, last_error = ? WHERE id = ?")
    .bind(
      Date.now(),
      String(info.version || "").slice(0, 30) || null,
      String(info.folder || "").slice(0, 300) || null,
      Math.max(0, Math.floor(Number(info.queue) || 0)),
      info.current ? String(info.current).slice(0, 300) : null,
      info.error ? String(info.error).slice(0, 400) : null,
      device.id,
    )
    .run();
}

// ---------- Saving a finished file ----------

export interface FileInfo {
  fingerprint: string;
  name: string;
  mtimeMs: number;
}

export function readFileInfo(body: any): FileInfo {
  const fingerprint = String(body?.fingerprint || "");
  if (!/^[a-f0-9]{16,64}$/.test(fingerprint)) throw new HttpError(400, "Missing file fingerprint.");
  const name = String(body?.name || "").trim().slice(0, 300);
  if (!name) throw new HttpError(400, "Missing file name.");
  const mtimeMs = Number(body?.mtimeMs) || Date.now();
  return { fingerprint, name, mtimeMs };
}

/** The recording date: from the file name if it has one, otherwise the day the file was last changed (Bangladesh time). */
export function fileDay(info: FileInfo): string {
  return dayFromName(info.name) || dayOf(info.mtimeMs);
}

async function deviceSheet(device: BridgeDevice): Promise<SheetTab | null> {
  const workspace = await deviceWorkspace(device);
  // The team's own spreadsheet; only the original team falls back to the shared team spreadsheet.
  const sheet = effectiveSpreadsheet(null, workspace);
  if (!sheetsConfigured(sheet)) return null;
  // A tab saved for another spreadsheet (the team's link changed since) is not used any more.
  const usable = (saved: string | null | undefined): SheetTab | null => {
    const tab: SheetTab | null = saved ? JSON.parse(saved) : null;
    return tab && (!tab.spreadsheetId || tab.spreadsheetId === accountSpreadsheetId(sheet)) ? tab : null;
  };
  const known = usable(device.sheet_json);
  if (known) return known;
  // Another request may have created the tab a moment ago.
  const fresh = await env.DB.prepare("SELECT sheet_json FROM bridge_devices WHERE id = ?").bind(device.id).first<{ sheet_json: string | null }>();
  const other = usable(fresh?.sheet_json);
  if (other) return other;
  const tab = await createSheetTab(device.name, true, sheet);
  await env.DB.prepare("UPDATE bridge_devices SET sheet_json = ? WHERE id = ?").bind(JSON.stringify(tab), device.id).run();
  device.sheet_json = JSON.stringify(tab);
  return tab;
}

interface FileRow {
  row_no: number;
  status: string;
  sheet_done: number;
  history_id: string | null;
}

/** The file's row number, created once so every repeat (after a network error) lands on the same row. */
/** Where a transcript came from: a file in the folder, the mic recorder, or Live voice (dictation, not a call). */
const fileSource = (source: unknown): "folder" | "recorder" | "live" => (source === "recorder" || source === "live" ? source : "folder");

async function claimRow(device: BridgeDevice, info: FileInfo, status: "done" | "failed", extra: { historyId?: string; words?: number; error?: string; duration?: number; source?: string }): Promise<FileRow & { replacedFailed: boolean }> {
  const existing = await env.DB.prepare("SELECT row_no, status, sheet_done, history_id FROM bridge_files WHERE device_id = ? AND fingerprint = ?").bind(device.id, info.fingerprint).first<FileRow>();
  if (existing) {
    // A failed file that later works: keep its row number and replace the Failed row.
    if (existing.status === "failed" && status === "done") {
      await env.DB.prepare("UPDATE bridge_files SET status = 'done', history_id = ?, words = ?, duration = ?, error = NULL, sheet_done = 0, score_state = NULL WHERE device_id = ? AND fingerprint = ?")
        .bind(extra.historyId || null, extra.words || 0, extra.duration || null, device.id, info.fingerprint)
        .run();
      return { ...existing, status: "done", sheet_done: 0, history_id: extra.historyId || null, replacedFailed: true };
    }
    return { ...existing, replacedFailed: false };
  }
  await env.DB.prepare(
    `INSERT OR IGNORE INTO bridge_files (device_id, fingerprint, name, file_day, status, row_no, history_id, words, error, created_at, duration, media_kind, source, score_state)
     VALUES (?1, ?2, ?3, ?4, ?5, CASE WHEN ?12 = 'live' THEN 0 ELSE (SELECT COALESCE(MAX(row_no), 0) + 1 FROM bridge_files WHERE device_id = ?1) END, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
  )
    .bind(device.id, info.fingerprint, info.name, fileDay(info), status, extra.historyId || null, extra.words || 0, extra.error || null, Date.now(),
      extra.duration || null, mediaKind(info.name), fileSource(extra.source), status === "done" && extra.source !== "live" ? null : "skip")
    .run();
  const row = await env.DB.prepare("SELECT row_no, status, sheet_done, history_id FROM bridge_files WHERE device_id = ? AND fingerprint = ?").bind(device.id, info.fingerprint).first<FileRow>();
  return { ...row!, replacedFailed: false };
}

async function writeSheetRow(device: BridgeDevice, info: FileInfo, file: FileRow & { replacedFailed: boolean }, row: Parameters<typeof sheetRow>[0]): Promise<void> {
  // Personal PCs never use the team sheet, and a team PC can switch it off in the app.
  const tab = device.kind === "personal" || !device.sheet_enabled ? null : await deviceSheet(device);
  if (tab) {
    const cells = sheetRow(row);
    const replaced = file.replacedFailed ? await replaceFailedRow(tab, file.row_no, cells, row.date).catch(() => false) : false;
    if (!replaced) await appendSheetRow(tab, cells);
  }
  await env.DB.prepare("UPDATE bridge_files SET sheet_done = 1 WHERE device_id = ? AND fingerprint = ?").bind(device.id, info.fingerprint).run();
}

export interface CompleteBody {
  pieces: PieceResult[];
  duration?: number;
  language?: string;
}

/** All pieces are transcribed: merge, save to History and add the Sheets row. Safe to repeat. */
export async function completeFile(device: BridgeDevice, rawBody: any): Promise<{ ok: true; duplicate?: boolean; words?: number; failed?: boolean }> {
  const info = readFileInfo(rawBody);
  const pieces: PieceResult[] = (Array.isArray(rawBody?.pieces) ? rawBody.pieces : []).slice(0, MAX_PIECES).map((p: any) => ({
    offset: Number(p?.offset) || 0,
    duration: Number(p?.duration) || 0,
    transcript: String(p?.transcript || ""),
    segments: Array.isArray(p?.segments) ? p.segments : [],
  }));
  if (!pieces.length) throw new HttpError(400, "No transcript pieces were sent.");
  const source = fileSource(rawBody?.source);
  const chosen = await settingsFor(device);
  // Live voice has no speaker labels or times.
  const settings = source === "live" && chosen.mode === "detailed" ? { ...chosen, mode: "verbatim" } : chosen;
  const detailed = settings.mode === "detailed";
  const merged = mergePieces(pieces, detailed);
  const day = fileDay(info);
  const duration = Number(rawBody?.duration) > 0 ? Number(rawBody.duration) : pieces.reduce((end, p) => Math.max(end, p.offset + p.duration), 0);

  if (!merged.transcript.trim()) {
    if (source === "live") throw new HttpError(400, "No speech was found in this recording.");
    await failFile(device, { ...info, error: "No speech was found in this recording.", permanent: true }, duration);
    return { ok: true, failed: true };
  }
  if (merged.transcript.length > MAX_TRANSCRIPT_CHARS) throw new HttpError(413, "This transcript is too large.");

  const historyId = `bridge-${device.id}-${info.fingerprint}`;
  const words = (merged.transcript.match(/\S+/g) || []).length;
  const file = await claimRow(device, info, "done", { historyId, words, duration, source });
  if (file.status === "done" && file.sheet_done) return { ok: true, duplicate: true, words };

  const language = LANGUAGES[String(rawBody?.language || "")] ? String(rawBody.language) : settings.language;
  await env.DB.prepare(
    `INSERT OR IGNORE INTO transcriptions (id, user_id, title, source_type, source_ref, mode, language, duration, transcript, segments_json, extras_json, created_at, workspace_id)
     VALUES (?, ?, ?, 'bridge', ?, ?, ?, ?, ?, ?, '{}', ?, ?)`,
  )
    // A team PC's transcripts belong to the team (its Auto page), not to anyone's personal History.
    .bind(historyId, device.user_id, info.name.slice(0, 200), `${device.name}: ${info.name}`.slice(0, 300), settings.mode, language, duration || null, merged.transcript, JSON.stringify(merged.segments), Date.now(),
      device.kind === "personal" ? null : device.workspace_id || DEFAULT_WORKSPACE)
    .run();

  if (source === "live") {
    // Dictated text is not a call: it gets no sheet row and no score.
    await env.DB.prepare("UPDATE bridge_files SET sheet_done = 1 WHERE device_id = ? AND fingerprint = ?").bind(device.id, info.fingerprint).run();
    return { ok: true, words };
  }
  await writeSheetRow(device, info, file, {
    index: file.row_no,
    title: info.name,
    duration: duration ? clock(duration) : "",
    style: (MODE_LABELS[settings.mode] || PERSONAL_MODES[settings.mode] || settings.mode),
    status: "Done",
    words,
    driveUrl: device.name,
    notionUrl: "",
    transcript: detailed && merged.segments.length ? speakerTranscript(merged.segments) : merged.transcript,
    date: day,
  });
  // The fluency and proficiency score is worked out after the reply, so the PC does not wait for it.
  background(scoreFile(device.id, info.fingerprint));
  return { ok: true, words };
}

/** A file that cannot be transcribed (no audio, corrupt): list it as Failed so nothing silently goes missing. */
export async function failFile(device: BridgeDevice, rawBody: any, duration = 0): Promise<{ ok: true }> {
  const info = readFileInfo(rawBody);
  const error = String(rawBody?.error || "Could not transcribe this file.").slice(0, 400);
  const settings = await settingsFor(device);
  const file = await claimRow(device, info, "failed", { error, duration, source: rawBody?.source });
  if (file.sheet_done) return { ok: true };
  await writeSheetRow(device, info, file, {
    index: file.row_no,
    title: info.name,
    duration: duration ? clock(duration) : "",
    style: (MODE_LABELS[settings.mode] || PERSONAL_MODES[settings.mode] || settings.mode),
    status: "Failed",
    words: 0,
    driveUrl: device.name,
    notionUrl: "",
    transcript: error,
    date: fileDay(info),
  });
  return { ok: true };
}

/** Which of these fingerprints does the server already have? The PC skips them (safe to re-scan after a reinstall). */
/**
 * Was a file with this name already transcribed for this computer? Either by this PC, or from Drive by the
 * nightly automation (same computer name). Drive stores the name as "Folder / file.mp3" (a path with spaces around the slash). Such a file is not
 * transcribed again, only brand new files are.
 */
export async function knownName(device: BridgeDevice, rawName: unknown): Promise<boolean> {
  const name = String(rawName || "").trim().slice(0, 300);
  if (!name) return false;
  const own = await env.DB.prepare("SELECT 1 AS x FROM bridge_files WHERE device_id = ? AND status = 'done' AND name = ? LIMIT 1").bind(device.id, name).first();
  if (own) return true;
  if (device.kind !== "team") return false;
  const drive = await env.DB.prepare(
    `SELECT 1 AS x FROM drive_files f WHERE (f.name = ?1 OR SUBSTR(f.name, -LENGTH(?1) - 3) = ' / ' || ?1 OR SUBSTR(f.name, -LENGTH(?1) - 1) = '/' || ?1)
       AND f.computer_id IN (SELECT folder_id FROM drive_computers WHERE (folder_id = ?2 OR LOWER(name) = LOWER(?3))
             AND account_id IN (SELECT id FROM drive_accounts WHERE workspace_id = ?4)) LIMIT 1`,
  ).bind(name, device.linked_computer_id || "", device.name, device.workspace_id || DEFAULT_WORKSPACE).first();
  return Boolean(drive);
}

export async function knownFingerprints(device: BridgeDevice, list: unknown): Promise<string[]> {
  const prints = (Array.isArray(list) ? list : []).map(String).filter((f) => /^[a-f0-9]{16,64}$/.test(f)).slice(0, 200);
  if (!prints.length) return [];
  const rows = await env.DB.prepare(`SELECT fingerprint FROM bridge_files WHERE device_id = ? AND status = 'done' AND sheet_done = 1 AND fingerprint IN (${prints.map(() => "?").join(",")})`)
    .bind(device.id, ...prints)
    .all<{ fingerprint: string }>();
  return rows.results.map((r) => r.fingerprint);
}

// ---------- This PC's own history (the History page of the Bridge app) ----------

export interface DeviceFile {
  fingerprint: string;
  name: string;
  day: string;
  status: string;
  error: string | null;
  words: number;
  duration: number | null;
  source: string | null;
  score: number | null;
  createdAt: number;
}

/** The files this PC has sent, newest first, in pages of up to 100. Search by part of the file name. */
export async function deviceFiles(device: BridgeDevice, opts: { q?: unknown; before?: unknown; limit?: unknown }): Promise<{ files: DeviceFile[]; more: boolean; total: number }> {
  const limit = Math.max(1, Math.min(100, Number(opts.limit) || 50));
  const before = Number(opts.before) > 0 ? Number(opts.before) : Number.MAX_SAFE_INTEGER;
  const q = String(opts.q ?? "").trim().slice(0, 100);
  const where = `device_id = ?1 AND (?2 = '' OR ${contains("name", "?2")})`;
  const rows = await env.DB.prepare(
    `SELECT fingerprint, name, file_day, status, error, words, duration, source, score_overall, created_at FROM bridge_files
     WHERE ${where} AND created_at < ?3 ORDER BY created_at DESC LIMIT ?4`,
  ).bind(device.id, q, before, limit + 1).all<any>();
  const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM bridge_files WHERE ${where}`).bind(device.id, q).first<{ n: number }>();
  const list = rows.results.slice(0, limit).map((r) => ({
    fingerprint: r.fingerprint, name: r.name, day: r.file_day, status: r.status, error: r.error || null, words: r.words || 0,
    duration: r.duration ?? null, source: r.source || null, score: r.score_overall ?? null, createdAt: r.created_at,
  }));
  return { files: list, more: rows.results.length > limit, total: count?.n || 0 };
}

/** One file of this PC with its full transcript. Only this PC's own files can be read. */
export async function deviceFile(device: BridgeDevice, rawFingerprint: unknown) {
  const fingerprint = String(rawFingerprint || "");
  if (!/^[a-f0-9]{16,64}$/.test(fingerprint)) throw new HttpError(400, "Missing file fingerprint.");
  const row = await env.DB.prepare(
    `SELECT f.fingerprint, f.name, f.file_day, f.status, f.error, f.words, f.duration, f.source, f.created_at,
            f.score_fluency, f.score_proficiency, f.score_professional, f.score_overall, f.score_note,
            t.transcript, t.segments_json, t.mode, t.language
     FROM bridge_files f LEFT JOIN transcriptions t ON t.id = f.history_id
     WHERE f.device_id = ? AND f.fingerprint = ?`,
  ).bind(device.id, fingerprint).first<any>();
  if (!row) throw new HttpError(404, "This file is not in this computer's history.");
  let segments: unknown[] = [];
  try {
    segments = JSON.parse(row.segments_json || "[]");
  } catch {}
  return {
    fingerprint: row.fingerprint, name: row.name, day: row.file_day, status: row.status, error: row.error || null, words: row.words || 0,
    duration: row.duration ?? null, source: row.source || null, createdAt: row.created_at, mode: row.mode || null, language: row.language || null,
    transcript: row.transcript || "", segments: Array.isArray(segments) ? segments : [],
    scores: { fluency: row.score_fluency ?? null, proficiency: row.score_proficiency ?? null, professionalism: row.score_professional ?? null, overall: row.score_overall ?? null, note: row.score_note || null },
  };
}
