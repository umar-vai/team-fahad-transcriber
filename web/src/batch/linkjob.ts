/**
 * LinkJob: one Durable Object per pasted link (YouTube), or per file sent by an AI assistant
 * through the MCP connector (Google Drive files and direct media links).
 *
 * The browser only starts the job and then polls its progress, so the customer can open
 * other pages, switch tabs or even close the browser: the job keeps running on the server
 * and the finished transcript is saved to History.
 *
 * Each alarm transcribes a few 5 minute clips at the same time, stores them and sets the
 * next alarm. When every clip is back, the transcript is merged and saved to History.
 * The job's storage is deleted a day later (History keeps the transcript).
 */
import { DurableObject } from "cloudflare:workers";
import { GeminiDeadlineError, LANGUAGES, TranscriptionQualityError, UserFacingError, shayariMeaning, transcribe, transcribeShayari, type Mode } from "../lib/gemini";
import { inferBanglaLanguage } from "../lib/transcription-quality";
import { mergePieces, type PieceResult } from "../lib/segments";
import { formatShayari, mergeShayari } from "../lib/shayari";
import { UnsupportedAudioError, type AudioInfo, type PartPlan } from "../lib/audiosplit";
import { fileSource, probeFile, readPart, type FileRef } from "../lib/filesource";
import { HttpError } from "../lib/http";
import { requireMinutes } from "../lib/plans";

export interface LinkJobConfig {
  id: string;
  userId: string;
  url: string;
  title: string;
  duration: number | null;
  mode: Mode;
  language: string;
  vocab: string[];
  /** Clip ranges in seconds; an empty range means the whole video. Empty for a file until its header was read. */
  ranges: { start?: number; end?: number }[];
  /** A media file instead of a YouTube video: the server reads it in parts. */
  file?: FileRef;
  /** What History shows as the source ("youtube" when left out). */
  sourceType?: string;
  createdAt: number;
}

interface LinkJobState {
  status: "running" | "done" | "failed";
  /** Clip index to how many temporary failures it had. */
  errors: Record<number, number>;
  languageDecided: boolean;
  lockedLanguage: string | null;
  error?: string;
  historyId?: string;
  finishedAt?: number;
  /** The first time Gemini kept refusing (quota, busy); the job gives up after QUOTA_WAIT_MS. */
  waitingSince?: number;
  /** Clip index to how many rounds it ran out of time. */
  timeouts?: Record<number, number>;
  /** When the last step started; a step that never saved (killed) is noticed by status(). */
  stepStartedAt?: number;
  /** Files only: the format and the parts, once the header was read. */
  audio?: AudioInfo;
  parts?: PartPlan[];
  prepareErrors?: number;
}

/** Clips transcribed at the same time. Server side, so several keys share the load. */
const PARALLEL = 8;
const MAX_CLIP_ERRORS = 5;
const MAX_PREPARE_ERRORS = 5;
/** Parts of a file are held in memory (up to 10 MB each), so fewer run at once than YouTube clips. */
const PARALLEL_FILE_PARTS = 4;
/** A clip that keeps timing out (Gemini cannot read the video) fails the job after this many rounds. */
const MAX_CLIP_TIMEOUTS = 4;
const QUOTA_WAIT_MS = 15 * 60_000;
/**
 * Time one alarm may spend on Gemini. A Durable Object alarm is stopped after 15 minutes and
 * then nothing is saved, so the same clips were tried again and again forever (Worker logs,
 * 2026-12-18: "exceededWallTime" while every model waited 80 seconds on a 40 minute video).
 */
const STEP_BUDGET_MS = 6 * 60_000;
/** A running job whose alarm has not fired for this long is restarted when someone checks it. */
const STALE_ALARM_MS = 20 * 60_000;
const CLEANUP_AFTER_MS = 24 * 3600_000;
const AUTO_LANGUAGE = "Auto detect / mixed language";
const SHAYARI_LANGUAGE = "Urdu / Hindi shayari";
const TRANSIENT_RE = /rate limit|quota|busy|overload|unavailable|timed out|timeout|deadline|try again|temporar|\b(429|500|502|503|504|524)\b|fetch failed|network|connection|location is not supported/i;

const clipKey = (index: number) => `clip:${String(index).padStart(4, "0")}`;

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export class LinkJob extends DurableObject<Env> {
  private config(): Promise<LinkJobConfig | undefined> {
    return this.ctx.storage.get<LinkJobConfig>("config");
  }

  private state(): Promise<LinkJobState | undefined> {
    return this.ctx.storage.get<LinkJobState>("state");
  }

  private async clips(): Promise<Map<number, PieceResult>> {
    const map = await this.ctx.storage.list<PieceResult & { index: number }>({ prefix: "clip:" });
    return new Map([...map.values()].map((clip) => [clip.index, clip]));
  }

  // ---------- RPC (called by /api/jobs) ----------

  async start(config: LinkJobConfig): Promise<void> {
    if (await this.config()) return;
    const decided = config.language !== AUTO_LANGUAGE || config.mode === "shayari" || (!config.file && config.ranges.length < 2);
    const state: LinkJobState = { status: "running", errors: {}, languageDecided: decided, lockedLanguage: null };
    await this.ctx.storage.put({ config, state });
    await this.ctx.storage.setAlarm(Date.now());
  }

  async status(userId: string) {
    const config = await this.config();
    if (!config || config.userId !== userId) return null;
    const state = (await this.state())!;
    if (state.status === "running") {
      // Cloudflare gives up on an alarm that failed several times; start it again so the job never hangs.
      const alarm = await this.ctx.storage.getAlarm();
      const lastStep = state.stepStartedAt || config.createdAt;
      if (alarm === null || (alarm < Date.now() - 60_000 && Date.now() - lastStep > STALE_ALARM_MS)) {
        await this.ctx.storage.setAlarm(Date.now());
      }
    }
    const done = (await this.ctx.storage.list({ prefix: "clip:" })).size;
    return {
      id: config.id,
      title: config.title,
      url: config.url,
      status: state.status,
      done,
      total: config.ranges.length,
      duration: config.duration,
      error: state.error || null,
      historyId: state.historyId || null,
      waiting: Boolean(state.waitingSince),
    };
  }

  // ---------- The work ----------

  async alarm(): Promise<void> {
    const config = await this.config();
    const state = await this.state();
    if (!config || !state) return;
    if (state.status !== "running") {
      // Finished a day ago: History has the transcript, so the job's own storage can go.
      if (state.finishedAt && Date.now() - state.finishedAt >= CLEANUP_AFTER_MS - 60_000) await this.ctx.storage.deleteAll();
      return;
    }
    try {
      await this.step(config, state);
    } catch (error) {
      console.error(`Link job ${config.id} step failed:`, error);
      await this.ctx.storage.setAlarm(Date.now() + 10_000);
    }
  }

  private settingsFor(config: LinkJobConfig, state: LinkJobState) {
    const language = state.lockedLanguage || config.language;
    return { codes: LANGUAGES[language] || [], language };
  }

  private async runClip(config: LinkJobConfig, state: LinkJobState, index: number, deadline: number): Promise<PieceResult> {
    const range = config.ranges[index];
    const input = config.file
      ? await readPart(await fileSource(config.file), state.audio!, state.parts![index])
      : { kind: "youtube" as const, url: config.url, startSeconds: range.start, endSeconds: range.end, deadline };
    const clipDuration = range.start !== undefined && range.end !== undefined ? range.end - range.start : undefined;
    const result =
      config.mode === "shayari"
        ? await transcribeShayari(input, config.vocab, "pron")
        : await transcribe(input, config.mode, this.settingsFor(config, state).codes, config.vocab, clipDuration);
    const offset = range.start ?? 0;
    return {
      offset,
      duration: (range.end ?? config.duration ?? 0) - offset,
      transcript: result.transcript,
      segments: result.segments,
      shayari: result.shayari,
    };
  }

  /** Files only: read the header, then plan the parts. */
  private async prepare(config: LinkJobConfig, state: LinkJobState): Promise<void> {
    state.stepStartedAt = Date.now();
    let delay = 0;
    try {
      const { audio, parts } = await probeFile(await fileSource(config.file!));
      state.audio = audio;
      state.parts = parts;
      config.ranges = parts.map((part) => ({ start: part.offset, end: part.offset + part.duration }));
      config.duration = Math.round(audio.duration);
      // The length of a file is only known here. A refusal (HttpError) ends the job with its message.
      await requireMinutes(config.userId, audio.duration);
      if (parts.length < 2) state.languageDecided = true;
    } catch (error) {
      state.prepareErrors = (state.prepareErrors || 0) + 1;
      delay = 5000 * state.prepareErrors;
      if (error instanceof UnsupportedAudioError || error instanceof HttpError || state.prepareErrors >= MAX_PREPARE_ERRORS) {
        state.status = "failed";
        state.error = message(error);
        state.finishedAt = Date.now();
        delay = CLEANUP_AFTER_MS;
      }
    }
    await this.ctx.storage.put({ config, state });
    await this.ctx.storage.setAlarm(Date.now() + delay);
  }

  private async step(config: LinkJobConfig, state: LinkJobState): Promise<void> {
    if (config.file && !state.parts) return this.prepare(config, state);
    const done = await this.clips();
    const pending = config.ranges.map((_, i) => i).filter((i) => !done.has(i));
    if (!pending.length) return this.finish(config, state, done);

    // Auto language: the first spoken clip decides the language for all others (as in the browser).
    const batch = state.languageDecided ? pending.slice(0, config.file ? PARALLEL_FILE_PARTS : PARALLEL) : pending.slice(0, 1);
    state.stepStartedAt = Date.now();
    await this.ctx.storage.put("state", state);
    const deadline = Date.now() + STEP_BUDGET_MS;
    // Hard stop a little after the budget, in case a request ignores its own timeout.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hardStop = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new GeminiDeadlineError()), STEP_BUDGET_MS + 30_000);
    });
    hardStop.catch(() => {});
    const results = await Promise.allSettled(
      batch.map((index) => Promise.race([this.runClip(config, state, index, deadline), hardStop])),
    );
    clearTimeout(timer);

    let fatal: string | null = null;
    let anyTransient = false;
    const puts: Record<string, unknown> = {};
    results.forEach((outcome, n) => {
      const index = batch[n];
      if (outcome.status === "fulfilled") {
        puts[clipKey(index)] = { index, ...outcome.value };
        if (!state.languageDecided) {
          state.lockedLanguage = inferBanglaLanguage(outcome.value.transcript);
          // A silent opening clip says nothing about the language: let the next clip decide.
          if (state.lockedLanguage || outcome.value.transcript.trim() || done.size + 1 >= 2) state.languageDecided = true;
        }
        return;
      }
      const text = message(outcome.reason);
      const timedOut = outcome.reason instanceof GeminiDeadlineError || /timed out/i.test(text);
      if (timedOut) {
        state.timeouts ||= {};
        state.timeouts[index] = (state.timeouts[index] || 0) + 1;
        if (state.timeouts[index] >= MAX_CLIP_TIMEOUTS) {
          fatal = config.file ? "Gemini kept timing out on this file. Please try again later." : "Gemini could not read this YouTube video in time (it kept timing out). Please try again later, or download the video and upload the file.";
        }
        anyTransient = true;
        return;
      }
      const transient = TRANSIENT_RE.test(text) && !(outcome.reason instanceof TranscriptionQualityError);
      state.errors[index] = (state.errors[index] || 0) + 1;
      if (transient) anyTransient = true;
      else if (outcome.reason instanceof UnsupportedAudioError || state.errors[index] >= (outcome.reason instanceof UserFacingError ? 2 : MAX_CLIP_ERRORS)) fatal = text;
    });

    if (anyTransient && !Object.keys(puts).length) state.waitingSince ||= Date.now();
    else if (Object.keys(puts).length) state.waitingSince = undefined;
    if (state.waitingSince && Date.now() - state.waitingSince > QUOTA_WAIT_MS) {
      fatal = "Gemini stayed busy or out of quota for too long. Please try this link again later.";
    }
    if (fatal) {
      state.status = "failed";
      state.error = fatal;
      state.finishedAt = Date.now();
      await this.ctx.storage.put({ ...puts, state });
      await this.ctx.storage.setAlarm(Date.now() + CLEANUP_AFTER_MS);
      return;
    }
    await this.ctx.storage.put({ ...puts, state });
    // Back off a little while Gemini is refusing; go straight on otherwise.
    await this.ctx.storage.setAlarm(Date.now() + (state.waitingSince ? 20_000 : 0));
  }

  private async finish(config: LinkJobConfig, state: LinkJobState, done: Map<number, PieceResult>): Promise<void> {
    const pieces = [...done.values()];
    const merged = mergePieces(pieces, config.mode === "detailed");
    let language = this.settingsFor(config, state).language;
    if (config.mode === "shayari") {
      language = SHAYARI_LANGUAGE;
      const sections = mergeShayari([...pieces].sort((a, b) => a.offset - b.offset).map((p) => p.shayari));
      if (sections.english || sections.bangla) {
        try {
          sections.meaning = await shayariMeaning(sections.english, sections.bangla);
        } catch (error) {
          console.warn(`Link job ${config.id}: Bangla meaning failed`, error);
        }
      }
      merged.transcript = formatShayari(sections);
      merged.segments = [];
    }
    state.finishedAt = Date.now();
    if (!merged.transcript.trim()) {
      state.status = "failed";
      state.error = `No speech was found in this ${config.file ? "file" : "video"}.`;
    } else {
      // The same id as the job, so the transcript is still found after the job's own storage is gone.
      state.historyId ||= config.id;
      await this.env.DB.prepare(
        `INSERT OR IGNORE INTO transcriptions (id, user_id, title, source_type, source_ref, mode, language, duration, transcript, segments_json, extras_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          state.historyId,
          config.userId,
          config.title.slice(0, 200),
          config.sourceType || "youtube",
          config.url,
          config.mode,
          language,
          config.duration,
          merged.transcript,
          JSON.stringify(merged.segments.slice(0, 20000)),
          JSON.stringify({}),
          Date.now(),
        )
        .run();
      state.status = "done";
    }
    await this.ctx.storage.put("state", state);
    await this.ctx.storage.setAlarm(Date.now() + CLEANUP_AFTER_MS);
  }
}
