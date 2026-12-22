import type { APIRoute } from "astro";
import { handler, HttpError, json } from "../../../lib/http";
import { rangeOf } from "../../../lib/analytics";
import { callbackList, callList, callTranscript, customerHistory, setCallbackDone } from "../../../lib/callinsights";
import { requireWorkspace } from "../../../lib/workspaces";

/**
 * Calls of a team with their insights. ?view=callbacks: the customers to call again (&done=1 for the ones already called).
 * ?view=customer&mobile=: every call with one customer (all dates). ?view=transcript&id=: one call's transcript.
 * Otherwise every call, newest first (&outcome=, &q=, &before=ms for the next page). Same range and filters as /api/calls.
 */
export const GET: APIRoute = handler(async (context) => {
  const access = await requireWorkspace(context);
  const params = context.url.searchParams;
  if (params.get("view") === "customer") return json(await customerHistory(access.workspace.id, params.get("mobile") || ""));
  if (params.get("view") === "transcript") {
    const transcript = await callTranscript(access.workspace.id, Math.trunc(Number(params.get("id"))));
    if (transcript === null) throw new HttpError(404, "This call has no transcript yet.");
    return json({ transcript });
  }
  const range = rangeOf(params.get("from"), params.get("to"), 7);
  const filter = { agent: params.get("agent"), type: params.get("type") };
  if (params.get("view") === "callbacks") {
    return json({ items: await callbackList(access.workspace.id, range, { ...filter, done: params.get("done") === "1" }) });
  }
  return json(await callList(access.workspace.id, range, { ...filter, outcome: params.get("outcome"), q: params.get("q"), before: Number(params.get("before")) || null }));
});

/** Any team member ticks a call back as done (body: { id, done }). */
export const PATCH: APIRoute = handler(async (context) => {
  const access = await requireWorkspace(context);
  const body: any = await context.request.json().catch(() => ({}));
  const id = Math.trunc(Number(body.id));
  if (!(id > 0)) throw new HttpError(400, "Which call?");
  if (!(await setCallbackDone(access.workspace.id, id, body.done !== false, access.user.email))) throw new HttpError(404, "This call has no call back.");
  return json({ ok: true });
});
