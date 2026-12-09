/**
 * Worker entry: the Astro site, the BatchRunner Durable Object that transcribes
 * Google Drive folders in the background, and the cron jobs of the nightly Drive automation.
 */
import { handle } from "@astrojs/cloudflare/handler";
import { NIGHTLY_CRON, nightlyRun, pumpJobs } from "./lib/autodrive";
import { scorePending } from "./lib/scoring";

export { BatchRunner } from "./batch/runner";
export { LinkJob } from "./batch/linkjob";
export { GeminiRelay } from "./lib/geminirelay";

export default {
  fetch: handle,
  async scheduled(controller, _env, ctx) {
    // 23:50 Bangladesh time: find the day's new files and queue them. Every 5 minutes: keep the queue moving.
    const work = controller.cron === NIGHTLY_CRON ? nightlyRun() : pumpJobs();
    ctx.waitUntil(work.catch((error) => console.error(`Scheduled run (${controller.cron}) failed:`, error)));
    // Fluency and proficiency scores for Bridge files that were not scored right away.
    if (controller.cron !== NIGHTLY_CRON) ctx.waitUntil(scorePending().catch((error) => console.error("Scoring run failed:", error)));
  },
} satisfies ExportedHandler<Env>;
