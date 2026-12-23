import type { APIRoute } from "astro";
import { handler, json, requireUser } from "../../../lib/http";
import { accountUsage, usageProblem } from "../../../lib/plans";

/** The signed-in person's plan and minutes. ?seconds= asks whether a recording of that length may run. */
export const GET: APIRoute = handler(async (context) => {
  const usage = await accountUsage(requireUser(context));
  return json({
    plan: usage.plan?.name || null,
    used: usage.used,
    limit: usage.limit,
    left: usage.left,
    maxFile: usage.maxFile,
    enforced: usage.enforced,
    problem: usageProblem(usage, Number(context.url.searchParams.get("seconds")) || null),
  });
});
