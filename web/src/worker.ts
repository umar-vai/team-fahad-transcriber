/**
 * Worker entry: the Astro site, the BatchRunner Durable Object that transcribes
 * Google Drive folders in the background, the cron jobs of the nightly Drive automation,
 * and the connector for AI assistants (/mcp).
 */
import { handle } from "@astrojs/cloudflare/handler";
import { NIGHTLY_CRON, nightlyRun, pumpJobs } from "./lib/autodrive";
import { scorePending } from "./lib/scoring";
import { pumpSmartComm } from "./lib/smartcomm";
import { cleanOauth } from "./mcp/oauth";
import { mcpRoutes } from "./mcp/routes";

export { BatchRunner } from "./batch/runner";
export { LinkJob } from "./batch/linkjob";
export { GeminiRelay } from "./lib/geminirelay";

export default {
  async fetch(request, env, ctx) {
    return (await mcpRoutes(request)) ?? handle(request, env, ctx);
  },
  async scheduled(controller, _env, ctx) {
    // 23:50 Bangladesh time: find the day's new files and queue them. Every 5 minutes: keep the queue moving.
    const work = controller.cron === NIGHTLY_CRON ? nightlyRun() : pumpJobs();
    ctx.waitUntil(work.catch((error) => console.error(`Scheduled run (${controller.cron}) failed:`, error)));
    // Expired sign-ins of AI assistants.
    if (controller.cron === NIGHTLY_CRON) ctx.waitUntil(cleanOauth().catch((error) => console.error("Connector clean-up failed:", error)));
    // Fluency and proficiency scores for Bridge files that were not scored right away.
    if (controller.cron !== NIGHTLY_CRON) ctx.waitUntil(scorePending().catch((error) => console.error("Scoring run failed:", error)));
    // SmartComm call centers: list yesterday's calls after 00:30 Bangladesh time and transcribe a few calls each run.
    if (controller.cron !== NIGHTLY_CRON) ctx.waitUntil(pumpSmartComm().catch((error) => console.error("SmartComm run failed:", error)));
  },
} satisfies ExportedHandler<Env>;
