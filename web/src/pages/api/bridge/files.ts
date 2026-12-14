import type { APIRoute } from "astro";
import { handler, json } from "../../../lib/http";
import { authDevice, deviceFile, deviceFiles } from "../../../lib/bridge";

/**
 * The Bridge app's History page: the files this PC has sent (name, date, Done or Failed), newest first.
 * ?fingerprint=... returns one of them with its full transcript. A PC only ever sees its own files.
 */
export const GET: APIRoute = handler(async (context) => {
  const device = await authDevice(context.request);
  const params = context.url.searchParams;
  if (params.get("fingerprint")) return json(await deviceFile(device, params.get("fingerprint")));
  return json(await deviceFiles(device, { q: params.get("q"), before: params.get("before"), limit: params.get("limit") }));
});
