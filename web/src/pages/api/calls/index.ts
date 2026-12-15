import type { APIRoute } from "astro";
import { waitUntil } from "cloudflare:workers";
import { handler, HttpError, json } from "../../../lib/http";
import { rangeOf } from "../../../lib/analytics";
import { callInsights } from "../../../lib/callinsights";
import { accountView, connectAccount, disconnectAccount, getAccount, pumpAccount, retryFailed, saveSettings, syncNow } from "../../../lib/smartcomm";
import { requireWorkspace } from "../../../lib/workspaces";

/**
 * A team's SmartComm call center: the connection status and the business insights for a range of days
 * (?from=YYYY-MM-DD&to=YYYY-MM-DD, default the last 7 days; optional &agent=email or none, &type=incoming|outgoing).
 * Every member of the team (and every admin) may read it.
 */
export const GET: APIRoute = handler(async (context) => {
  const access = await requireWorkspace(context);
  const params = context.url.searchParams;
  const range = rangeOf(params.get("from"), params.get("to"), 7);
  const account = await accountView(access.workspace.id);
  return json({
    canManage: access.canManage,
    account,
    insights: account.connected || params.get("always") ? await callInsights(access.workspace.id, range, { agent: params.get("agent"), type: params.get("type") }) : null,
  });
});

/**
 * Managers: { action: "connect", apiKey, baseUrl? } | { action: "sync" } | { action: "retry" } | { action: "disconnect" }
 * | { action: "settings", enabled?, minSeconds?, language? }
 */
export const POST: APIRoute = handler(async (context) => {
  const access = await requireWorkspace(context, { manage: true });
  const body: any = await context.request.json().catch(() => ({}));
  const id = access.workspace.id;
  switch (body.action) {
    case "connect": {
      await connectAccount(id, access.user.id, body.apiKey, body.baseUrl);
      // Start on the last 30 days right away instead of waiting for the next 5 minute run.
      const account = await getAccount(id);
      if (account) waitUntil(pumpAccount(account, Date.now(), 3).catch((error) => console.error("SmartComm first run failed:", error)));
      return json({ ok: true, account: await accountView(id) });
    }
    case "sync":
      return json({ ok: true, ...(await syncNow(id)), account: await accountView(id) });
    case "retry":
      return json({ ok: true, retried: await retryFailed(id), account: await accountView(id) });
    case "disconnect":
      await disconnectAccount(id);
      return json({ ok: true, account: await accountView(id) });
    case "settings":
      await saveSettings(id, { enabled: body.enabled, min_seconds: body.minSeconds, language: body.language });
      return json({ ok: true, account: await accountView(id) });
    default:
      throw new HttpError(400, "Unknown action.");
  }
});
