import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handler, HttpError, json } from "../../../lib/http";
import { renameDevice } from "../../../lib/bridge";
import { deviceDetail, rangeOf, teamStats } from "../../../lib/analytics";
import { requireWorkspace } from "../../../lib/workspaces";

async function teamDevice(workspaceId: string, id: string) {
  const device = await env.DB.prepare(
    `SELECT id, name, kind, workspace_id, created_at, last_seen_at, version, watch_folder, queue_size, current_file, last_error, sheet_json, sheet_enabled
       FROM bridge_devices WHERE id = ? AND kind = 'team' AND workspace_id = ?`,
  ).bind(id, workspaceId).first<any>();
  if (!device) throw new HttpError(404, "This PC was removed.");
  return device;
}

/**
 * A business's Bridge analytics for a range of days (?from=YYYY-MM-DD&to=YYYY-MM-DD, default the last 7 days):
 * team totals, every PC ranked, numbers per day. With ?id= one PC in detail.
 */
export const GET: APIRoute = handler(async (context) => {
  const access = await requireWorkspace(context);
  if (!access.workspace.feature_bridge) throw new HttpError(403, "Bridge PCs are not switched on for this team.");
  const params = context.url.searchParams;
  const range = rangeOf(params.get("from"), params.get("to"), 7);
  const id = params.get("id");
  if (id) {
    const device = await teamDevice(access.workspace.id, id);
    const team = await teamStats(access.workspace.id, range);
    const ranked = team.devices.find((d) => d.id === id);
    return json({
      device: { ...device, sheet_url: device.sheet_json ? JSON.parse(device.sheet_json).url : null, sheet_json: undefined, sheet_enabled: Boolean(device.sheet_enabled) },
      rank: ranked?.rank ?? null,
      rankScore: ranked?.rankScore ?? null,
      teamSize: team.pcs,
      teamTotals: team.totals,
      ...(await deviceDetail(id, range)),
    });
  }
  return json({ canManage: access.canManage, ...(await teamStats(access.workspace.id, range)) });
});

/** A manager renames a PC of the team. The app shows the new name within a minute. */
export const PATCH: APIRoute = handler(async (context) => {
  const access = await requireWorkspace(context, { manage: true });
  const id = context.url.searchParams.get("id") || "";
  const device = await teamDevice(access.workspace.id, id);
  const body: any = await context.request.json().catch(() => ({}));
  return json({ ok: true, name: await renameDevice(device, body.name) });
});
