/**
 * This PC's own numbers from the website: transcriptions for today, 7, 15 and 30 days, speaking scores and the rank in
 * the team. Kept in stats.json, so the window and the wallpaper still show the last numbers while offline.
 */
import fs from "node:fs";
import path from "node:path";
import { log } from "./log.js";

const REFRESH_MS = 10 * 60_000;
/** A refresh asked for by the window is not repeated more often than this. */
const MIN_GAP_MS = 30_000;

export class Stats {
  constructor(store, api, { file = path.join(store.dir, "stats.json") } = {}) {
    this.store = store;
    this.api = api;
    this.file = file;
    this.data = null;
    this.fetchedAt = 0;
    this.error = null;
    this.busy = null;
    this.listeners = new Set();
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      this.data = saved.data || null;
      this.fetchedAt = Number(saved.fetchedAt) || 0;
    } catch {}
  }

  /** Called with the new numbers after every successful refresh (the wallpaper listens). */
  onChange(fn) {
    this.listeners.add(fn);
  }

  start() {
    setTimeout(() => this.refresh().catch(() => {}), 8_000).unref?.();
    this.timer = setInterval(() => this.refresh().catch(() => {}), REFRESH_MS);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  /** Forget the numbers (after a reset: they belong to another computer). */
  clear() {
    this.data = null;
    this.fetchedAt = 0;
    fs.rmSync(this.file, { force: true });
  }

  view() {
    return { data: this.data, fetchedAt: this.fetchedAt, error: this.error };
  }

  async refresh({ force = false } = {}) {
    if (!this.store.paired) return this.view();
    if (this.busy) return this.busy;
    if (!force && Date.now() - this.fetchedAt < MIN_GAP_MS) return this.view();
    this.busy = (async () => {
      try {
        this.data = await this.api.me();
        this.fetchedAt = Date.now();
        this.error = null;
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file, JSON.stringify({ data: this.data, fetchedAt: this.fetchedAt }));
        for (const fn of this.listeners) {
          try {
            fn(this.data);
          } catch (error) {
            log(`Stats listener failed: ${error.message}`);
          }
        }
      } catch (error) {
        this.error = error.status === 0 ? "offline" : error.message;
      } finally {
        this.busy = null;
      }
      return this.view();
    })();
    return this.busy;
  }
}
