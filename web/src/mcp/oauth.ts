/**
 * Sign-in for AI assistants (OAuth 2.1 with PKCE), so Claude, ChatGPT and others can use the transcriber
 * as the person who pressed "Allow" on /oauth/authorize.
 *
 *  1. The assistant registers itself (/oauth/register) and gets a public client id, no secret.
 *  2. The person signs in with Google as usual and presses Allow (pages/oauth/authorize.astro).
 *  3. The assistant swaps the one-time code for tokens (/oauth/token) and renews them by itself.
 *
 * Tokens are random and stored only as hashes. Refresh tokens change on every use.
 */
import { env } from "cloudflare:workers";
import type { User } from "../lib/auth";

export const SCOPE = "transcribe";
const CODE_MS = 5 * 60_000;
const ACCESS_MS = 3600_000;
/** An assistant that was not used for this long has to be allowed again. */
const REFRESH_IDLE_MS = 180 * 86400_000;
/** The previous refresh token still works this long, for when the answer with the new one got lost. */
const ROTATION_GRACE_MS = 5 * 60_000;
const UNUSED_CLIENT_MS = 7 * 86400_000;
const MAX_BODY_BYTES = 32 * 1024;

export const resourceUrl = (origin: string) => `${origin}/mcp`;

function randomToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

function base64url(data: Uint8Array): string {
  return btoa(String.fromCharCode(...data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

async function hash(value: string): Promise<string> {
  return [...(await digest(value))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- Where an assistant may send people back to ----------

const isLoopback = (url: URL) => url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
/** Desktop apps that open themselves through their own address type. */
const APP_SCHEMES = new Set(["cursor:", "vscode:", "vscode-insiders:", "claude:"]);

export function validRedirect(raw: unknown): boolean {
  if (typeof raw !== "string" || raw.length > 500 || !URL.canParse(raw)) return false;
  const url = new URL(raw);
  if (url.hash || url.username || url.password) return false;
  return url.protocol === "https:" || isLoopback(url) || APP_SCHEMES.has(url.protocol);
}

/** Exact match. Apps on the person's own computer use a new port every time, so there the port is ignored. */
export function redirectMatches(registered: string[], given: string): boolean {
  if (!validRedirect(given)) return false;
  if (registered.includes(given)) return true;
  const url = new URL(given);
  if (!isLoopback(url)) return false;
  return registered.some((raw) => {
    const known = new URL(raw);
    return isLoopback(known) && known.hostname === url.hostname && known.pathname === url.pathname && known.search === url.search;
  });
}

// ---------- Step 2: the Allow page ----------

export interface AuthorizeRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string | null;
  challenge: string;
}

/**
 * Checks the request behind the Allow page. A wrong client or address is shown on the page ("problem");
 * other mistakes are sent back to the assistant ("back").
 */
export async function readAuthorize(params: URLSearchParams, origin: string): Promise<{ request: AuthorizeRequest } | { problem: string } | { back: string }> {
  const clientId = params.get("client_id") || "";
  const client = clientId
    ? await env.DB.prepare("SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ?").bind(clientId).first<{ id: string; name: string; redirect_uris: string }>()
    : null;
  if (!client) return { problem: "This app is not known here. Remove the connector in your AI app and add it again." };
  const redirectUri = params.get("redirect_uri") || "";
  if (!redirectMatches(JSON.parse(client.redirect_uris), redirectUri)) {
    return { problem: "This app asked to return to an address it did not register, so the request was stopped." };
  }
  const state = params.get("state");
  const fail = (error: string, description: string) => ({ back: answerUrl(redirectUri, { error, error_description: description, state, iss: origin }) });
  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "Only response_type=code is supported.");
  const challenge = params.get("code_challenge") || "";
  if (params.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(challenge)) return fail("invalid_request", "PKCE with S256 is required.");
  if (!resourceOk(params.get("resource"), origin)) return fail("invalid_target", "Unknown resource.");
  return { request: { clientId: client.id, clientName: client.name, redirectUri, state, challenge } };
}

function resourceOk(resource: string | null, origin: string): boolean {
  return !resource || [resourceUrl(origin), origin].includes(resource.replace(/\/$/, ""));
}

function answerUrl(redirectUri: string, values: Record<string, string | null>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(values)) if (value !== null) url.searchParams.set(key, value);
  return url.toString();
}

/** The person pressed Allow: returns the address that brings them back to the assistant with a one-time code. */
export async function allow(request: AuthorizeRequest, user: User, origin: string): Promise<string> {
  const code = randomToken();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(await hash(code), request.clientId, user.id, request.redirectUri, request.challenge, now + CODE_MS),
    env.DB.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE id = ?").bind(now, request.clientId),
  ]);
  return answerUrl(request.redirectUri, { code, state: request.state, iss: origin });
}

export function deny(request: AuthorizeRequest, origin: string): string {
  return answerUrl(request.redirectUri, { error: "access_denied", state: request.state, iss: origin });
}

// ---------- Connected assistants (the AI assistants page) ----------

export interface Grant {
  id: string;
  client_name: string;
  created_at: number;
  last_used_at: number;
}

export async function listGrants(userId: string): Promise<Grant[]> {
  return (await env.DB.prepare("SELECT id, client_name, created_at, last_used_at FROM oauth_grants WHERE user_id = ? AND last_used_at > ? ORDER BY last_used_at DESC")
    .bind(userId, Date.now() - REFRESH_IDLE_MS).all<Grant>()).results;
}

export async function removeGrant(userId: string, grantId: string): Promise<void> {
  const owned = await env.DB.prepare("SELECT id FROM oauth_grants WHERE id = ? AND user_id = ?").bind(grantId, userId).first();
  if (owned) await dropGrant(grantId);
}

async function dropGrant(grantId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM oauth_access WHERE grant_id = ?").bind(grantId),
    env.DB.prepare("DELETE FROM oauth_grants WHERE id = ?").bind(grantId),
  ]);
}

/** Run by the nightly cron: removes everything that can no longer be used. */
export async function cleanOauth(now = Date.now()): Promise<void> {
  const db = env.DB;
  await db.batch([
    db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").bind(now),
    db.prepare("DELETE FROM oauth_access WHERE expires_at < ?").bind(now),
    db.prepare("DELETE FROM oauth_grants WHERE last_used_at < ?").bind(now - REFRESH_IDLE_MS),
    db.prepare("DELETE FROM oauth_clients WHERE last_used_at IS NULL AND created_at < ?").bind(now - UNUSED_CLIENT_MS),
    db.prepare("DELETE FROM mcp_jobs WHERE created_at < ?").bind(now - 30 * 86400_000),
  ]);
}

// ---------- Every request of an assistant ----------

/** The person behind an access token, or null when it is wrong, expired or was disconnected. */
export async function userOfToken(request: Request): Promise<User | null> {
  const token = request.headers.get("authorization")?.match(/^Bearer\s+([\w-]{20,200})$/i)?.[1];
  if (!token) return null;
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.picture, g.id AS grant_id, g.last_used_at AS used FROM oauth_access a
       JOIN oauth_grants g ON g.id = a.grant_id JOIN users u ON u.id = g.user_id
      WHERE a.token_hash = ? AND a.expires_at > ?`,
  ).bind(await hash(token), now).first<User & { grant_id: string; used: number }>();
  if (!row) return null;
  if (now - row.used > 3600_000) await env.DB.prepare("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?").bind(now, row.grant_id).run();
  return { id: row.id, email: row.email, name: row.name, picture: row.picture };
}

// ---------- Endpoints ----------

function reply(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

const refuse = (error: string, description: string, status = 400) => reply({ error, error_description: description }, status);

async function bodyText(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return null;
  const text = await request.text();
  return text.length > MAX_BODY_BYTES ? null : text;
}

export function resourceMetadata(origin: string): Response {
  return reply({
    resource: resourceUrl(origin),
    resource_name: "TEAMCRIBER",
    authorization_servers: [origin],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
  });
}

export function serverMetadata(origin: string): Response {
  return reply({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    scopes_supported: [SCOPE, "offline_access"],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
  });
}

/** Dynamic client registration (RFC 7591). Every app is a public client, whatever it asked for. */
export async function register(request: Request): Promise<Response> {
  const text = await bodyText(request);
  let body: any = null;
  try { body = JSON.parse(text || ""); } catch {}
  if (!body || typeof body !== "object") return refuse("invalid_client_metadata", "Send a JSON object.");
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(validRedirect)) {
    return refuse("invalid_redirect_uri", "Give 1 to 10 redirect_uris that use https, localhost or a known app.");
  }
  const name = (typeof body.client_name === "string" ? body.client_name : "").replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 80) || "AI app";
  const id = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)").bind(id, name, JSON.stringify(uris), now).run();
  return reply({
    client_id: id,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: SCOPE,
  }, 201);
}

export async function token(request: Request, origin: string): Promise<Response> {
  const text = await bodyText(request);
  if (text === null) return refuse("invalid_request", "The request is too large.", 413);
  const form = new URLSearchParams(text);
  if (!resourceOk(form.get("resource"), origin)) return refuse("invalid_target", "Unknown resource.");
  const type = form.get("grant_type");
  if (type === "authorization_code") return swapCode(form);
  if (type === "refresh_token") return refresh(form);
  return refuse("unsupported_grant_type", "Use authorization_code or refresh_token.");
}

async function swapCode(form: URLSearchParams): Promise<Response> {
  const now = Date.now();
  // Deleting first makes the code single use even if two requests race.
  const code = await env.DB.prepare("DELETE FROM oauth_codes WHERE code_hash = ? RETURNING client_id, user_id, redirect_uri, challenge, expires_at")
    .bind(await hash(form.get("code") || ""))
    .first<{ client_id: string; user_id: string; redirect_uri: string; challenge: string; expires_at: number }>();
  const verifier = form.get("code_verifier") || "";
  const givenRedirect = form.get("redirect_uri");
  if (!code || code.expires_at < now || code.client_id !== form.get("client_id") || (givenRedirect !== null && givenRedirect !== code.redirect_uri)
    || !/^[\w.~-]{43,128}$/.test(verifier) || base64url(await digest(verifier)) !== code.challenge) {
    return refuse("invalid_grant", "This code is wrong, was already used or has expired.");
  }
  const client = await env.DB.prepare("SELECT name FROM oauth_clients WHERE id = ?").bind(code.client_id).first<{ name: string }>();
  if (!client) return refuse("invalid_client", "This app is not known here.", 401);
  const grantId = crypto.randomUUID();
  const refreshToken = randomToken();
  await env.DB.prepare(
    "INSERT INTO oauth_grants (id, client_id, client_name, user_id, refresh_hash, rotated_at, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(grantId, code.client_id, client.name, code.user_id, await hash(refreshToken), now, now, now).run();
  return issue(grantId, refreshToken);
}

async function refresh(form: URLSearchParams): Promise<Response> {
  const now = Date.now();
  const given = await hash(form.get("refresh_token") || "");
  const grant = await env.DB.prepare("SELECT id, client_id, refresh_hash, rotated_at, last_used_at FROM oauth_grants WHERE refresh_hash = ? OR prev_refresh_hash = ?")
    .bind(given, given)
    .first<{ id: string; client_id: string; refresh_hash: string; rotated_at: number; last_used_at: number }>();
  const dead = () => refuse("invalid_grant", "This sign-in has ended. Connect the app again.");
  if (!grant || grant.client_id !== form.get("client_id") || now - grant.last_used_at > REFRESH_IDLE_MS) return dead();
  if (grant.refresh_hash !== given && now - grant.rotated_at > ROTATION_GRACE_MS) {
    // An old token came back long after it was replaced: someone may have copied it, so the connection ends.
    await dropGrant(grant.id);
    return dead();
  }
  const refreshToken = randomToken();
  // The WHERE keeps two refreshes at the same moment from overwriting each other's token.
  const changed = await env.DB.prepare(
    "UPDATE oauth_grants SET prev_refresh_hash = ?, refresh_hash = ?, rotated_at = ?, last_used_at = ? WHERE id = ? AND refresh_hash = ? RETURNING id",
  ).bind(given, await hash(refreshToken), now, now, grant.id, grant.refresh_hash).first();
  if (!changed) return refuse("temporarily_unavailable", "Please try again.", 503);
  return issue(grant.id, refreshToken);
}

async function issue(grantId: string, refreshToken: string): Promise<Response> {
  const accessToken = randomToken();
  await env.DB.prepare("INSERT INTO oauth_access (token_hash, grant_id, expires_at) VALUES (?, ?, ?)")
    .bind(await hash(accessToken), grantId, Date.now() + ACCESS_MS).run();
  return reply({ access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_MS / 1000, refresh_token: refreshToken, scope: SCOPE });
}
