/**
 * The addresses AI assistants talk to. They are answered before the website, because assistants send no
 * cookies and no Origin header, which the website's form protection would refuse.
 *
 *   /mcp                                      the connector itself (Streamable HTTP, needs an access token)
 *   /.well-known/oauth-protected-resource     where to sign in
 *   /.well-known/oauth-authorization-server   how to sign in
 *   /oauth/register, /oauth/token             registration and tokens
 *
 * The Allow page (/oauth/authorize) is a normal website page.
 */
import { createMcpHandler } from "@modelcontextprotocol/server";
import { SCOPE, register, resourceMetadata, serverMetadata, token, userOfToken } from "./oauth";
import { buildServer } from "./tools";
import type { User } from "../lib/auth";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name, last-event-id",
  "access-control-expose-headers": "www-authenticate, mcp-protocol-version, mcp-session-id",
  "access-control-max-age": "86400",
};

function withCors(response: Response): Response {
  const open = new Response(response.body, response);
  for (const [name, value] of Object.entries(CORS)) open.headers.set(name, value);
  open.headers.set("x-content-type-options", "nosniff");
  return open;
}

const wrongMethod = (allowed: string) => new Response("Method not allowed.", { status: 405, headers: { allow: allowed } });

async function mcp(request: Request, origin: string): Promise<Response> {
  const user = await userOfToken(request);
  if (!user) {
    const sent = request.headers.has("authorization");
    const challenge = `Bearer ${sent ? 'error="invalid_token", error_description="The sign-in has ended", ' : ""}resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"`;
    return new Response(JSON.stringify({ error: sent ? "invalid_token" : "unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json", "cache-control": "no-store", "www-authenticate": challenge },
    });
  }
  return handlerFor(user, origin).fetch(request);
}

/** A new handler per request: it is built for one person and keeps nothing between requests. */
function handlerFor(user: User, origin: string) {
  return createMcpHandler(() => buildServer(user, origin), {
    maxRequestBodySize: 256 * 1024,
    onerror: (error) => console.warn("MCP request:", error.message),
  });
}

/** Answers the connector's own addresses. Null: the request is for the website. */
export async function mcpRoutes(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : url.pathname;
  const isMetadata = path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp" || path === "/.well-known/oauth-authorization-server";
  if (!isMetadata && path !== "/mcp" && path !== "/oauth/register" && path !== "/oauth/token") return null;
  // Tokens never travel over plain http, except on a developer's own computer.
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) return null;
  // Someone who opens the connector address in a browser gets the page that explains it.
  if (path === "/mcp" && request.method === "GET" && request.headers.get("accept")?.includes("text/html")) return Response.redirect(`${url.origin}/connect`, 302);
  if (request.method === "OPTIONS") return withCors(new Response(null, { status: 204 }));
  try {
    if (isMetadata) {
      if (request.method !== "GET" && request.method !== "HEAD") return withCors(wrongMethod("GET"));
      return withCors(path.includes("authorization-server") ? serverMetadata(url.origin) : resourceMetadata(url.origin));
    }
    if (path === "/mcp") return withCors(await mcp(request, url.origin));
    if (request.method !== "POST") return withCors(wrongMethod("POST"));
    return withCors(path === "/oauth/register" ? await register(request) : await token(request, url.origin));
  } catch (error) {
    console.error(`Connector request ${path} failed:`, error);
    return withCors(new Response(JSON.stringify({ error: "server_error" }), { status: 500, headers: { "content-type": "application/json" } }));
  }
}
