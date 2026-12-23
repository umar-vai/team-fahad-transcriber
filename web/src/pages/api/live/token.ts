import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handler, json, requireUser } from "../../../lib/http";

const TTL_SECONDS = 600;

function base64url(bytes: Uint8Array | string): string {
  const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let text = "";
  for (const byte of data) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Short-lived signed token for the Python live speech server (live-stt/). */
export const GET: APIRoute = handler(async (context) => {
  requireUser(context);
  const url = env.LIVE_STT_URL;
  const secret = env.LIVE_STT_SECRET;
  if (!url || !secret) return json({ enabled: false });
  const body = base64url(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + TTL_SECONDS }));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return json({ enabled: true, url, token: `${body}.${base64url(signature)}` });
});
