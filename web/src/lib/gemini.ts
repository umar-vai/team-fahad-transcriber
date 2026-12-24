/**
 * Gemini calls for transcription and AI tools.
 *
 * - Asks the API which models each key can use, so retired models
 *   (for example gemini-2.5-flash-lite) are skipped automatically.
 * - Remembers the model that worked, so later requests go straight to it.
 * - Keeps model "thinking" minimal, which makes transcription much faster.
 * - Spreads requests over all configured keys and fails over on quota errors.
 */
import { env } from "cloudflare:workers";
import { transcriptionQualityIssue } from "./transcription-quality";
import { cleanShayari, formatShayari, isEmptyShayari, type ShayariSections } from "./shayari";

const DEFAULT_API = "https://generativelanguage.googleapis.com/v1beta";

export const MODES = {
  smart: "Smart clean transcript",
  detailed: "Detailed subtitles + speakers",
  verbatim: "Exact verbatim transcript",
  shayari: "Shayari transcribe (Urdu/Hindi in Bangla + English letters)",
} as const;
export type Mode = keyof typeof MODES;

export const LANGUAGES: Record<string, string[]> = {
  "Auto detect / mixed language": [],
  "Bangla (Bangladesh)": ["bn-BD"],
  "English (US)": ["en-US"],
  "English (UK)": ["en-GB"],
  Arabic: ["ar-EG"],
  Hindi: ["hi-IN"],
};

export interface Segment {
  start: number;
  end: number;
  text: string;
  speaker?: string | null;
}

export interface TranscribeResult {
  transcript: string;
  segments: Segment[];
  model: string;
  shayari?: ShayariSections;
}

export type AudioInput =
  | { kind: "inline"; mimeType: string; data: ArrayBuffer }
  | {
      kind: "youtube";
      url: string;
      startSeconds?: number;
      endSeconds?: number;
      /** Epoch ms after which no new Gemini attempt is started (keeps server jobs inside their time limit). */
      deadline?: number;
    };

/** Gemini fetches and watches the YouTube video itself, which takes longer than reading uploaded audio. */
const YOUTUBE_TIMEOUT_MS = 115_000;

// gemini-flash-latest is not first: it rejects minimal thinking, and with full thinking a
// transcription request ran into a 125 second timeout (Worker logs, 2026-11-14).
const PREFERRED_MODELS = [
  "gemini-3.5-flash",
  "gemini-3-flash-preview",
  "gemini-flash-lite-latest",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
  // Last: it cannot keep thinking low, and its calls often ran into the 125 second timeout (Worker logs, 2026-11-19).
  "gemini-flash-latest",
];
const SKIP_WORDS = ["image", "tts", "live", "audio", "embedding", "transcribe", "thinking-exp"];

interface GenerateOptions {
  schema?: unknown;
  json?: boolean;
  mediaResolutionLow?: boolean;
  fastThinking?: boolean;
  /** Caps runaway output (a model repeating lines until its limit can take minutes). */
  maxOutputTokens?: number;
  /** Per-request timeout for generateContent (default 80 seconds). */
  timeoutMs?: number;
  /** Epoch ms: start no new attempt after this, and cut the last one short. */
  deadline?: number;
}

/** Thrown when a request runs out of its time budget; the caller retries later. */
export class GeminiDeadlineError extends Error {
  constructor() {
    super("Gemini timed out for this part (time budget used up); it will be tried again.");
  }
}

export class GeminiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export class UserFacingError extends Error {}
export class TranscriptionQualityError extends UserFacingError {}

// Per-isolate caches. Isolates are short-lived, so these are only a speed-up.
const modelListCache = new Map<string, { at: number; models: string[] }>();
const workingModel = new Map<string, string>();
const badModels = new Map<string, Set<string>>();
const noThinkingModels = new Set<string>(); // Reject every low-thinking setting.
const lowThinkingModels = new Set<string>(); // Reject MINIMAL but accept LOW.
const keyCooldownUntil = new Map<string, number>();
let keyCursor = 0;

export function apiKeys(): string[] {
  const raw = [env.GEMINI_API_KEYS, env.GEMINI_API_KEY].filter(Boolean).join(",");
  return [...new Set(raw.split(/[\s,]+/).map((k) => k.trim()).filter(Boolean))];
}

function keyId(key: string): string {
  return key.slice(-8);
}

/** Gemini refused the request because of where the server is (see lib/geminirelay.ts). */
export function isLocationBlocked(status: number, text: string): boolean {
  return status === 400 && /location is not supported/i.test(text);
}

// Once Gemini has refused this isolate's location, later requests go straight to the relay.
let relayFirst = false;
let relayCursor = 0;
const RELAY_INSTANCES = 4;

async function sendDirect(url: string, key: string, method: string, body: string | undefined, timeoutMs: number) {
  const response = await fetch(url, {
    method,
    headers: { "x-goog-api-key": key, "content-type": "application/json" },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: response.status, statusText: response.statusText, text: await response.text() };
}

function sendViaRelay(url: string, key: string, method: string, body: string | undefined, timeoutMs: number) {
  const name = `enam-${relayCursor++ % RELAY_INSTANCES}`;
  return env.GEMINI_RELAY!.getByName(name, { locationHint: "enam" }).send(url, key, method, body, timeoutMs);
}

export async function geminiFetch(key: string, path: string, body?: unknown, requestTimeoutMs?: number): Promise<any> {
  const base = env.GEMINI_API_BASE || DEFAULT_API; // Overridable for local tests only.
  const url = `${base}/${path}`;
  const method = body === undefined ? "GET" : "POST";
  const bodyText = body === undefined ? undefined : JSON.stringify(body);
  // Fail fast instead of waiting for Google's 125 second gateway timeout, so the next key is tried sooner.
  const timeoutMs = requestTimeoutMs ?? (body === undefined ? 20_000 : 80_000);
  const canRelay = Boolean(env.GEMINI_RELAY);
  let response = canRelay && relayFirst ? null : await sendDirect(url, key, method, bodyText, timeoutMs);
  if (canRelay && (!response || isLocationBlocked(response.status, response.text))) {
    if (response && !relayFirst) console.warn("Gemini refused this server's location; using the North America relay from now on.");
    relayFirst = true;
    response = await sendViaRelay(url, key, method, bodyText, timeoutMs);
  }
  const { status, statusText, text } = response!;
  let payload: any = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { error: { message: text.slice(0, 300) } };
  }
  if (status < 200 || status >= 300) {
    throw new GeminiError(status, String(payload?.error?.message || statusText || "Gemini error"));
  }
  return payload;
}

async function listModels(key: string): Promise<string[]> {
  const cached = modelListCache.get(keyId(key));
  if (cached && Date.now() - cached.at < 6 * 3600_000) return cached.models;
  try {
    const payload = await geminiFetch(key, "models?pageSize=1000");
    const models = (payload.models || [])
      .filter((m: any) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m: any) => String(m.name || "").replace(/^models\//, ""))
      .filter(Boolean);
    modelListCache.set(keyId(key), { at: Date.now(), models });
    return models;
  } catch (error) {
    if (error instanceof GeminiError && [400, 401, 403].includes(error.status)) throw error;
    return [];
  }
}

async function candidateModels(key: string): Promise<string[]> {
  const preferred = [env.GEMINI_MODEL, ...PREFERRED_MODELS].filter(Boolean) as string[];
  const available = await listModels(key);
  let candidates: string[];
  if (available.length) {
    const listed = preferred.filter((m) => available.includes(m));
    const extra = available
      .filter((m) => m.includes("flash") && !listed.includes(m) && !SKIP_WORDS.some((w) => m.includes(w)))
      .sort()
      .reverse();
    candidates = [...listed, ...extra];
  } else {
    candidates = preferred;
  }
  const bad = badModels.get(keyId(key)) || new Set();
  candidates = candidates.filter((m) => !bad.has(m));
  if (!candidates.length) candidates = preferred;
  const working = workingModel.get(keyId(key));
  if (working && !bad.has(working)) candidates = [working, ...candidates.filter((m) => m !== working)];
  return [...new Set(candidates)];
}

function thinkingConfig(model: string): Record<string, unknown> | undefined {
  if (noThinkingModels.has(model)) return undefined;
  if (model.includes("2.5")) return { thinkingBudget: 0 };
  return { thinkingLevel: lowThinkingModels.has(model) ? "LOW" : "MINIMAL" };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run one generateContent request, trying models until one works for this key. */
async function generateWithKey(
  key: string,
  parts: unknown[],
  options: GenerateOptions,
): Promise<{ text: string; model: string }> {
  const failures: string[] = [];
  let rateLimited: GeminiError | null = null;
  let timedOut = false;

  // Models that cannot keep thinking low are tried last, with their default (slow) thinking.
  const queue = (await candidateModels(key)).map((model) => ({ model, slow: false }));
  for (let index = 0; index < queue.length; index++) {
    const { model, slow } = queue[index];
    let useThinking = options.fastThinking !== false && !slow;
    if (useThinking && noThinkingModels.has(model)) {
      queue.push({ model, slow: true });
      continue;
    }
    let useSchema = Boolean(options.schema);
    for (let attempt = 0; attempt < 5; attempt++) {
      const generationConfig: Record<string, unknown> = {};
      if (options.json || options.schema) generationConfig.responseMimeType = "application/json";
      if (useSchema) generationConfig.responseSchema = options.schema;
      const thinking = useThinking ? thinkingConfig(model) : undefined;
      if (thinking) generationConfig.thinkingConfig = thinking;
      if (options.mediaResolutionLow) generationConfig.mediaResolution = "MEDIA_RESOLUTION_LOW";
      if (options.maxOutputTokens) generationConfig.maxOutputTokens = options.maxOutputTokens;
      const started = Date.now();
      const left = options.deadline ? options.deadline - started : Infinity;
      if (left < 15_000) throw new GeminiDeadlineError();
      const requestTimeout = Math.min(options.timeoutMs ?? 80_000, left);
      // One line per Gemini attempt in Cloudflare Worker logs, to see where time goes.
      const logAttempt = (status: string | number, payload?: any) => {
        const usage = payload?.usageMetadata || {};
        console.log(JSON.stringify({
          gemini: model, keyNumber: apiKeys().indexOf(key) + 1, attempt, status, ms: Date.now() - started,
          thinking: thinking ? JSON.stringify(thinking) : "default", finish: payload?.candidates?.[0]?.finishReason,
          inTokens: usage.promptTokenCount, outTokens: usage.candidatesTokenCount, thoughtTokens: usage.thoughtsTokenCount,
        }));
      };
      try {
        const payload = await geminiFetch(key, `models/${model}:generateContent`, {
          contents: [{ role: "user", parts }],
          generationConfig,
        }, requestTimeout);
        logAttempt("ok", payload);
        const text = (payload.candidates?.[0]?.content?.parts || [])
          .filter((p: any) => !p.thought)
          .map((p: any) => p.text || "")
          .join("")
          .trim();
        if (!text) {
          const reason = payload.promptFeedback?.blockReason || payload.candidates?.[0]?.finishReason || "empty result";
          failures.push(`${model}: ${reason}`);
          break;
        }
        workingModel.set(keyId(key), model);
        return { text, model };
      } catch (error) {
        logAttempt(error instanceof GeminiError ? error.status : "network");
        if (!(error instanceof GeminiError)) {
          // Timeout or network trouble with this key: try the next model, then the next key.
          failures.push(`${model}: timed out`);
          timedOut = true;
          break;
        }
        const message = error.message.toLowerCase();
        if (error.status === 401 || error.status === 403 || (error.status === 400 && message.includes("api key"))) {
          throw error; // A bad key fails the same way for every model.
        }
        if (error.status === 400 && useThinking && message.includes("think")) {
          if (thinking?.thinkingLevel === "MINIMAL") {
            lowThinkingModels.add(model);
            continue; // Retry with LOW thinking.
          }
          // Full thinking is slow; try the other models first and keep this one as a last resort.
          noThinkingModels.add(model);
          queue.push({ model, slow: true });
          failures.push(`${model}: no low thinking`);
          break;
        }
        if (error.status === 400 && useSchema) {
          useSchema = false;
          continue;
        }
        if ((error.status === 500 || error.status === 503) && attempt === 0) {
          await sleep(1500);
          continue;
        }
        if (error.status === 429) {
          rateLimited = error;
          failures.push(`${model}: quota or rate limit`);
          break;
        }
        const retired =
          error.status === 404 ||
          message.includes("no longer available") ||
          (error.status === 400 && (message.includes("model") || message.includes("not supported")));
        if (retired) {
          if (!badModels.has(keyId(key))) badModels.set(keyId(key), new Set());
          badModels.get(keyId(key))!.add(model);
          failures.push(`${model}: not available for this key`);
          break;
        }
        if (error.status >= 500) {
          failures.push(`${model}: Google server busy`);
          break;
        }
        // Problems with the media itself (too long, unreadable) are not model problems.
        throw new UserFacingError(error.message);
      }
    }
  }
  if (rateLimited) throw rateLimited;
  if (timedOut || failures.some((f) => f.includes("busy"))) {
    throw new GeminiError(503, `Gemini is busy on this key (${failures.slice(0, 4).join("; ")})`);
  }
  throw new UserFacingError(
    "No Gemini model could handle this request with the configured API key. " +
      "Check that the key is valid and has quota in Google AI Studio, or add a backup key." +
      (failures.length ? ` Tried: ${failures.slice(0, 6).join("; ")}.` : ""),
  );
}

/** Try every configured key, starting from a rotating position to spread load. */
async function generate(
  parts: unknown[],
  options: GenerateOptions = {},
) {
  const keys = apiKeys();
  if (!keys.length) throw new UserFacingError("No Gemini API key is configured on the server (GEMINI_API_KEYS).");
  const start = keyCursor++ % keys.length;
  const ordered = [...keys.slice(start), ...keys.slice(0, start)];
  const now = Date.now();
  const ready = ordered.filter((k) => (keyCooldownUntil.get(keyId(k)) || 0) <= now);
  let lastRateLimit: GeminiError | null = null;
  for (const key of ready.length ? ready : ordered) {
    try {
      return await generateWithKey(key, parts, options);
    } catch (error) {
      if (error instanceof GeminiDeadlineError) throw error;
      if (error instanceof GeminiError && (error.status === 429 || error.status === 503)) {
        lastRateLimit = error;
        const daily = error.status === 429 && /per day|daily|rpd/i.test(error.message);
        keyCooldownUntil.set(keyId(key), Date.now() + (daily ? 12 * 3600_000 : error.status === 503 ? 20_000 : 60_000));
        continue;
      }
      if (error instanceof GeminiError) throw new UserFacingError(error.message);
      throw error;
    }
  }
  throw new UserFacingError(
    "All configured Gemini API keys have reached their rate limit. Please try again in a minute or add another key." +
      (lastRateLimit ? ` (${lastRateLimit.message.slice(0, 200)})` : ""),
  );
}

function languageHint(codes: string[]): string {
  return codes.length ? codes.join(", ") : "auto-detect spoken languages and preserve code-switching";
}

const SEGMENT_SCHEMA = {
  type: "OBJECT",
  properties: {
    transcript: { type: "STRING" },
    segments: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          speaker: { type: "STRING" },
          start_seconds: { type: "NUMBER" },
          end_seconds: { type: "NUMBER" },
          text: { type: "STRING" },
        },
        required: ["start_seconds", "end_seconds", "text"],
      },
    },
  },
  required: ["transcript", "segments"],
};

/**
 * Shayari parts. The website asks for "pron" (Bangla + English letters) from the audio, then
 * translates that text with shayariMeaning(): writing all three sections in one audio call is
 * about three times slower. "all" is one call (used by live voice).
 */
export const SHAYARI_PARTS = ["all", "pron"] as const;
export type ShayariPart = (typeof SHAYARI_PARTS)[number];

const SHAYARI_FIELDS: Record<ShayariPart, ("bangla" | "english" | "meaning")[]> = {
  all: ["bangla", "english", "meaning"],
  pron: ["bangla", "english"],
};

function shayariSchema(part: ShayariPart) {
  const fields = SHAYARI_FIELDS[part];
  return {
    type: "OBJECT",
    properties: Object.fromEntries(fields.map((f) => [f, { type: "STRING" }])),
    required: fields,
  };
}

const SHAYARI_FIELD_RULES = {
  bangla: `"bangla": the recited Urdu/Hindi words written phonetically in Bengali letters (বাংলা লিপি),
  so a Bangla reader pronounces it exactly like the reciter. This is transliteration, NOT translation:
  keep every Urdu/Hindi word, only change the letters. Example: "দিল-এ-নাদাঁ তুঝে হুয়া ক্যা হ্যায়".
  Show Urdu sounds as closely as Bengali allows (ز/ذ/ظ/ض as জ, ف as ফ, خ as খ, غ as গ, ق as ক, ع silent or as the vowel heard),
  use ঁ for nasal sounds and keep the long vowels that are heard.`,
  english: `"english": the recited words written in simple, common Roman (English) letters, the way
  Urdu poetry is usually written on social media, without diacritic marks. Example: "dil-e-naadaan tujhe hua kya hai".`,
  meaning: `"meaning": a natural Bangla translation of the meaning of what is recited, line by line
  (one Bangla line for each recited line). Example: "হে অবুঝ মন, তোমার কী হয়েছে".`,
};

function buildShayariPrompt(vocabulary: string[], strictRetry: boolean, part: ShayariPart): string {
  const vocab = vocabulary.length
    ? `\nUse these names only when they match the audio: ${vocabulary.slice(0, 100).join(", ")}`
    : "";
  const fields = SHAYARI_FIELDS[part];
  const task = "Listen carefully and write down exactly what is recited, keeping the original Urdu/Hindi words and pronunciation.\nDo NOT write Urdu (Nastaliq) or Devanagari script.";
  const fieldWord = fields.length === 1 ? "one field" : `${fields.length} fields`;
  return `This audio contains Urdu or Hindi poetry (shayari, sher, ghazal, nazm) recited or sung.
${task}
Return JSON with ${fieldWord}:

${fields.map((f) => SHAYARI_FIELD_RULES[f]).join("\n")}

Line rules${fields.length > 1 ? " (all fields must have the same line structure)" : ""}:
- Put each misra (line of poetry) on its own line.
- Leave one empty line between two shers / stanzas.
- If the reciter repeats a line for effect, write it only once, unless the repetition is part of the poem.
- If there is spoken introduction or commentary in Urdu/Hindi, include it the same way as its own lines.
- Skip music, applause and audience reactions such as "wah wah", "kya baat hai", "mukarrar".
The AUDIO is the only source of truth. Never add verses from memory that are not audible, never complete
a famous poem beyond what is recited, and never invent text for silence or music.
If there is no speech, return ${fields.length === 1 ? "the field as an empty string" : "every field as an empty string"}.${strictRetry ? "\nSTRICT SECOND PASS: listen again from the beginning and follow the rules exactly." : ""}${vocab}`;
}

function buildPrompt(mode: Mode, codes: string[], vocabulary: string[], strictRetry = false): string {
  const vocab = vocabulary.length
    ? `\nUse these names only when they match the audio: ${vocabulary.slice(0, 100).join(", ")}`
    : "";
  const lang = languageHint(codes);
  const languageRule = codes.includes("bn-BD")
    ? "This recording is primarily in Bangla (Bangladesh). Write spoken Bangla in বাংলা লিপি (Bengali script). Never translate Bangla into English or render Bengali sounds in Arabic, Urdu or Hindi script. Preserve short English words only when actually spoken in English."
    : "For every utterance, identify the language actually spoken in the AUDIO. Write Bangla speech in Bengali script, English speech in English, and so on. Never translate or romanize Bangla speech.";
  const audioRule = "The AUDIO is the only source of truth. Never continue from imagination, background silence, music, or a previous chunk. Never insert examples, lectures, interviews, conversations or transcript instructions that are not audible. For silence or unintelligible audio, output no invented text.";
  const retryRule = strictRetry
    ? "STRICT SECOND PASS: The earlier recognition was unreliable. Listen to this audio clip independently from the beginning. Do not rely on the previous transcript. Be especially careful to preserve Bengali speech in Bengali script. If no words are clearly audible, return the no-speech response."
    : "";
  if (mode === "detailed") {
    return `Transcribe all audible speech from this audio in its original language(s).
Language guidance: ${lang}.
${languageRule}
${audioRule}
${retryRule}
Return JSON with "transcript" (complete transcription) and "segments"
(array with "start_seconds", "end_seconds", "text", and "speaker").
Times are in seconds from the start of this audio clip.
Use short subtitle segments of at most about 7 seconds. Label speakers as Speaker 1, Speaker 2, etc
only when discernible. Do not translate, summarize, invent or omit speech.
If there is no speech, return an empty transcript and no segments.${vocab}`;
  }
  if (mode === "smart") {
    return `Transcribe the complete audio in its original language(s).
Language guidance: ${lang}.
${languageRule}
${audioRule}
${retryRule}
Preserve facts, names, numbers and meaning.
Remove filler words, stutters and false starts; use clear punctuation and paragraphs.
Do not summarize, translate, invent words or omit complete ideas.
If there is no speech, return exactly: [no speech]
Return only the transcript.${vocab}`;
  }
  return `Transcribe the complete audio VERBATIM in its original language(s).
Language guidance: ${lang}.
${languageRule}
${audioRule}
${retryRule}
Preserve fillers, repetitions, false starts,
names, numbers, and the exact wording as spoken. Do not clean up, summarize,
translate or invent content. If there is no speech, return exactly: [no speech]
Return only the transcript.${vocab}`;
}

function audioParts(input: AudioInput): unknown[] {
  if (input.kind === "inline") {
    const data = Buffer.from(input.data).toString("base64");
    return [{ inlineData: { mimeType: input.mimeType, data } }];
  }
  const part: Record<string, unknown> = { fileData: { fileUri: input.url, mimeType: "video/*" } };
  if (input.startSeconds !== undefined || input.endSeconds !== undefined) {
    const meta: Record<string, string> = {};
    if (input.startSeconds !== undefined) meta.startOffset = `${Math.floor(input.startSeconds)}s`;
    if (input.endSeconds !== undefined) meta.endOffset = `${Math.ceil(input.endSeconds)}s`;
    part.videoMetadata = meta;
  }
  return [part];
}

function youtubeTiming(input: AudioInput): Pick<GenerateOptions, "timeoutMs" | "deadline"> {
  return input.kind === "youtube" ? { timeoutMs: YOUTUBE_TIMEOUT_MS, deadline: input.deadline } : {};
}

function stripFences(text: string): string {
  return text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
}

export async function transcribe(
  input: AudioInput,
  mode: Mode,
  languageCodes: string[],
  vocabulary: string[],
  clipDuration?: number,
  strictRetry = false,
): Promise<TranscribeResult> {
  if (mode === "shayari") return transcribeShayari(input, vocabulary, "all", strictRetry);
  const prompt = buildPrompt(mode, languageCodes, vocabulary, strictRetry);
  const parts = [{ text: prompt }, ...audioParts(input)];
  const mediaResolutionLow = input.kind === "youtube";
  const transcriptionOptions = { mediaResolutionLow, fastThinking: !strictRetry, ...youtubeTiming(input) };
  const enforceLanguage = async (transcript: string): Promise<TranscribeResult | null> => {
    const issue = transcriptionQualityIssue(transcript, languageCodes);
    if (!issue) return null;
    if (!strictRetry) {
      // Re-listen to the same AUDIO with a stricter prompt, not to the
      // model-generated words. Never persist the questionable first result.
      return transcribe(input, mode, languageCodes, vocabulary, clipDuration, true);
    }
    throw new TranscriptionQualityError(
      "This audio part produced an unreliable transcript after a second pass (unexpected language or unrelated text). " +
      "It was not added to your transcript. Retry this item; if the speaker actually changed languages, select Auto detect / mixed language.",
    );
  };

  if (mode !== "detailed") {
    const { text, model } = await generate(parts, transcriptionOptions);
    const transcript = /^\[no speech\]$/i.test(text.trim()) ? "" : text.trim();
    const recovered = await enforceLanguage(transcript);
    if (recovered) return recovered;
    return { transcript, segments: [], model };
  }

  const { text, model } = await generate(parts, { ...transcriptionOptions, schema: SEGMENT_SCHEMA });
  let payload: any;
  try {
    payload = JSON.parse(stripFences(text));
  } catch {
    // The model ignored JSON mode; keep the text and estimate timings later.
    const fallbackTranscript = stripFences(text);
    const recovered = await enforceLanguage(fallbackTranscript);
    if (recovered) return recovered;
    return { transcript: fallbackTranscript, segments: [], model };
  }
  const clipStart = input.kind === "youtube" ? input.startSeconds || 0 : 0;
  let segments: Segment[] = [];
  for (const item of Array.isArray(payload?.segments) ? payload.segments : []) {
    const start = Math.max(0, Number(item?.start_seconds) || 0);
    const end = Math.max(start, Number(item?.end_seconds) || start);
    const value = String(item?.text || "").trim();
    if (!value) continue;
    segments.push({ start, end, text: value, speaker: String(item?.speaker || "").trim() || null });
  }
  // YouTube clips sometimes come back with times measured from the video start.
  if (clipStart > 0 && segments.length && Math.min(...segments.map((s) => s.start)) >= clipStart - 5) {
    segments = segments.map((s) => ({ ...s, start: s.start - clipStart, end: s.end - clipStart }));
  }
  if (clipDuration) {
    segments = segments
      .map((s) => ({ ...s, start: Math.min(Math.max(0, s.start), clipDuration), end: Math.min(Math.max(0, s.end), clipDuration) }))
      .filter((s) => s.end > s.start);
  }
  let transcript = String(payload?.transcript || "").trim();
  if (!transcript && segments.length) transcript = segments.map((s) => s.text).join("\n");
  const recovered = await enforceLanguage(transcript);
  if (recovered) return recovered;
  return { transcript, segments, model };
}

/** Shayari mode ignores the language setting: the audio is Urdu/Hindi poetry by definition. */
export async function transcribeShayari(
  input: AudioInput,
  vocabulary: string[],
  part: ShayariPart = "all",
  strictRetry = false,
): Promise<TranscribeResult> {
  const parts = [{ text: buildShayariPrompt(vocabulary, strictRetry, part) }, ...audioParts(input)];
  const { text, model } = await generate(parts, {
    schema: shayariSchema(part),
    mediaResolutionLow: input.kind === "youtube",
    fastThinking: !strictRetry,
    maxOutputTokens: SHAYARI_MAX_TOKENS,
    ...youtubeTiming(input),
  });
  let payload: any;
  try {
    payload = JSON.parse(stripFences(text));
  } catch {
    if (!strictRetry) return transcribeShayari(input, vocabulary, part, true);
    throw new UserFacingError("The shayari result could not be read. Please retry this item.");
  }
  const shayari = cleanShayari(payload);
  const transcript = formatShayari(shayari);
  // Only the prompt-echo check applies here: the output is meant to be Bangla/Roman letters for Urdu speech.
  if (transcriptionQualityIssue(transcript, [])) {
    if (!strictRetry) return transcribeShayari(input, vocabulary, part, true);
    throw new TranscriptionQualityError("This audio part produced an unreliable shayari result. Please retry this item.");
  }
  return { transcript, segments: [], model, shayari: isEmptyShayari(shayari) ? undefined : shayari };
}

// A 5 minute piece of poetry needs far less; this only stops runaway repetition.
const SHAYARI_MAX_TOKENS = 8192;

/** Bangla meaning of shayari, translated from its romanized (and Bengali-letter) text. Text only, so it is fast. */
export async function shayariMeaning(english: string, bangla: string): Promise<string> {
  const prompt = `Below is Urdu/Hindi poetry (shayari) written in Roman letters, and the same lines written in Bengali letters.
Translate its MEANING into natural, simple Bangla (বাংলা).
Write exactly one Bangla line for each poetry line, in the same order, and keep the empty lines between shers.
Do not add explanations, headings or extra lines. Return JSON with one field "meaning".

ROMAN LETTERS:
${english}

BENGALI LETTERS:
${bangla}`;
  const { text } = await generate([{ text: prompt }], {
    schema: { type: "OBJECT", properties: { meaning: { type: "STRING" } }, required: ["meaning"] },
    fastThinking: true,
    maxOutputTokens: SHAYARI_MAX_TOKENS,
  });
  try {
    return cleanShayari({ meaning: JSON.parse(stripFences(text)).meaning }).meaning;
  } catch {
    throw new UserFacingError("The Bangla meaning could not be read. Please try again.");
  }
}

export async function aiText(prompt: string): Promise<string> {
  const { text } = await generate([{ text: prompt }], { fastThinking: false });
  return text;
}

export interface SpeechScore {
  fluency: number;
  proficiency: number;
  professionalism: number;
  overall: number;
  note: string;
}

const SCORE_SCHEMA = {
  type: "OBJECT",
  properties: {
    fluency: { type: "INTEGER" },
    proficiency: { type: "INTEGER" },
    professionalism: { type: "INTEGER" },
    note: { type: "STRING" },
  },
  required: ["fluency", "proficiency", "professionalism", "note"],
};

const clampScore = (value: unknown) => Math.max(0, Math.min(100, Math.round(Number(value) || 0)));

/**
 * Scores how well the representative (the staff member on the PC) speaks in one recorded call, from its transcript.
 * Text only: the audio is not sent again, so this is fast and cheap.
 */
export async function scoreConversation(transcript: string): Promise<SpeechScore> {
  const text = transcript.length > 40_000 ? `${transcript.slice(0, 30_000)}\n…\n${transcript.slice(-10_000)}` : transcript;
  const prompt = `You review recorded calls of a customer service team. Below is the transcript of one recording made on a
representative's computer. It may be in Bangla, English, Hindi, Urdu, Arabic or a mix.

Score the REPRESENTATIVE (the staff member who serves the customer, not the customer) from 0 to 100:
- fluency: speaks smoothly and clearly, complete sentences, few fillers, stops, repeats or broken phrases.
- proficiency: knows the subject, answers correctly and confidently, explains well, solves the customer's need.
- professionalism: polite greeting and closing, respectful tone, patience, no rude or careless words.

Be fair and consistent: 85-100 excellent, 70-84 good, 50-69 needs practice, below 50 poor.
If you cannot tell who the representative is, score the main speaker.
"note" is one short sentence in simple English: the most useful advice for this representative.
Return JSON only.

TRANSCRIPT:
${text}`;
  const { text: answer } = await generate([{ text: prompt }], { schema: SCORE_SCHEMA, fastThinking: true, maxOutputTokens: 1024 });
  let data: any;
  try {
    data = JSON.parse(stripFences(answer));
  } catch {
    throw new UserFacingError("The score could not be read.");
  }
  const fluency = clampScore(data.fluency);
  const proficiency = clampScore(data.proficiency);
  const professionalism = clampScore(data.professionalism);
  return {
    fluency,
    proficiency,
    professionalism,
    overall: Math.round((fluency + proficiency + professionalism) / 3),
    note: String(data.note || "").trim().slice(0, 300),
  };
}

// ---------- Call center insights (SmartComm) ----------

export const CALL_PURPOSES = ["new_inquiry", "booking", "follow_up", "reschedule_cancel", "complaint", "support", "other"] as const;
export const CALL_OUTCOMES = ["booked", "interested", "follow_up", "not_interested", "info_only", "complaint", "other"] as const;
export const OBJECTIONS = ["price", "location", "timing", "trust", "family", "not_needed", "competitor", "unclear_info", "other"] as const;
const LOST_REASONS = [...OBJECTIONS, "none"] as const;
const SENTIMENTS = ["positive", "neutral", "negative"] as const;
const PRIORITIES = ["high", "medium", "low"] as const;

export interface CallInsight {
  summary: string;
  customer_name: string;
  customer_need: string;
  services: string[];
  purpose: (typeof CALL_PURPOSES)[number];
  outcome: (typeof CALL_OUTCOMES)[number];
  chance: number;
  sentiment: (typeof SENTIMENTS)[number];
  price_objection: boolean;
  price_detail: string;
  objections: (typeof OBJECTIONS)[number][];
  lost_reason: (typeof LOST_REASONS)[number];
  lost_detail: string;
  callback: boolean;
  callback_reason: string;
  callback_priority: (typeof PRIORITIES)[number];
  next_step: string;
  missed_opportunity: string;
  agent: { greeting: number; understanding: number; knowledge: number; selling: number; politeness: number; closing: number; overall: number; strength: string; improve: string };
}

const str = { type: "STRING" };
const int = { type: "INTEGER" };
const bool = { type: "BOOLEAN" };
const oneOf = (values: readonly string[]) => ({ type: "STRING", enum: [...values] });
const CALL_SCHEMA = {
  type: "OBJECT",
  properties: {
    summary: str,
    customer_name: str,
    customer_need: str,
    services: { type: "ARRAY", items: str },
    purpose: oneOf(CALL_PURPOSES),
    outcome: oneOf(CALL_OUTCOMES),
    chance: int,
    sentiment: oneOf(SENTIMENTS),
    price_objection: bool,
    price_detail: str,
    objections: { type: "ARRAY", items: oneOf(OBJECTIONS) },
    lost_reason: oneOf(LOST_REASONS),
    lost_detail: str,
    callback: bool,
    callback_reason: str,
    callback_priority: oneOf(PRIORITIES),
    next_step: str,
    missed_opportunity: str,
    agent: {
      type: "OBJECT",
      properties: { greeting: int, understanding: int, knowledge: int, selling: int, politeness: int, closing: int, strength: str, improve: str },
      required: ["greeting", "understanding", "knowledge", "selling", "politeness", "closing", "strength", "improve"],
    },
  },
  required: ["summary", "customer_need", "services", "purpose", "outcome", "chance", "sentiment", "price_objection", "objections", "lost_reason", "callback", "callback_priority", "agent"],
};

const pick = <T extends string>(values: readonly T[], value: unknown, fallback: T): T => (values.includes(value as T) ? (value as T) : fallback);
const line = (value: unknown, max = 400) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** Turns the model's answer into a safe, complete insight (wrong or missing values get defaults). */
export function cleanInsight(data: any): CallInsight {
  const a = data?.agent || {};
  const scores = ["greeting", "understanding", "knowledge", "selling", "politeness", "closing"].map((k) => clampScore(a[k]));
  const services = [...new Set((Array.isArray(data?.services) ? data.services : []).map((s: unknown) => line(s, 60)).filter(Boolean))].slice(0, 6) as string[];
  const objections = [...new Set((Array.isArray(data?.objections) ? data.objections : []).filter((o: unknown) => OBJECTIONS.includes(o as any)))] as CallInsight["objections"];
  const outcome = pick(CALL_OUTCOMES, data?.outcome, "other");
  const priceObjection = Boolean(data?.price_objection) || objections.includes("price");
  if (priceObjection && !objections.includes("price")) objections.unshift("price");
  return {
    summary: line(data?.summary, 600),
    customer_name: line(data?.customer_name, 80),
    customer_need: line(data?.customer_need, 300),
    services,
    purpose: pick(CALL_PURPOSES, data?.purpose, "other"),
    outcome,
    chance: outcome === "booked" ? 100 : clampScore(data?.chance),
    sentiment: pick(SENTIMENTS, data?.sentiment, "neutral"),
    price_objection: priceObjection,
    price_detail: line(data?.price_detail, 300),
    objections,
    lost_reason: outcome === "booked" ? "none" : pick(LOST_REASONS, data?.lost_reason, "none"),
    lost_detail: outcome === "booked" ? "" : line(data?.lost_detail, 300),
    callback: Boolean(data?.callback),
    callback_reason: line(data?.callback_reason, 300),
    callback_priority: pick(PRIORITIES, data?.callback_priority, "medium"),
    next_step: line(data?.next_step, 300),
    missed_opportunity: line(data?.missed_opportunity, 300),
    agent: {
      greeting: scores[0],
      understanding: scores[1],
      knowledge: scores[2],
      selling: scores[3],
      politeness: scores[4],
      closing: scores[5],
      overall: Math.round(scores.reduce((t, v) => t + v, 0) / scores.length),
      strength: line(a.strength, 300),
      improve: line(a.improve, 300),
    },
  };
}

/**
 * Reads one call center call (agent and customer) and returns what the business needs to know: what the customer
 * wants, how likely they are to book, their objections, whether to call back, and how well the agent did.
 * Text only (the transcript), so it is fast and cheap. `knownServices` keeps service names the same across calls.
 */
export async function analyzeCall(
  transcript: string,
  meta: { business: string; callType: string; duration: number; knownServices: string[] },
): Promise<CallInsight> {
  const text = transcript.length > 40_000 ? `${transcript.slice(0, 30_000)}\n…\n${transcript.slice(-10_000)}` : transcript;
  const known = meta.knownServices.length ? `\nService names already used for this business (reuse the same name when it is the same service): ${meta.knownServices.join(", ")}.` : "";
  const prompt = `You are a sales and customer service analyst for "${meta.business}", a business in Bangladesh.
Below is the transcript of one ${meta.callType === "outgoing" ? "OUTGOING call (the agent called the customer)" : "INCOMING call (the customer called)"}
between a call center AGENT of the business and a CUSTOMER, about ${Math.round(meta.duration / 60) || 1} minute(s) long.
It is mostly Bangla and may mix English, Hindi, Urdu or Arabic. Speaker labels may be wrong: decide from what is said.

Fill every field. Write all free text in simple Bangla (বাংলা), short and concrete. Use "" when something is not said.
- summary: 1 or 2 sentences: what happened in the call.
- customer_name: only if said in the call.
- customer_need: what the customer wants or their problem.
- services: the services or products the customer asked about, each as a short name (2 to 4 words).${known}
- purpose: why the call happened.
- outcome: booked = the customer booked or confirmed a service or purchase; interested = positive but did not book yet;
  follow_up = asked to be called later or will decide later; not_interested = refused; info_only = only asked for information;
  complaint = a complaint about a service; other.
- chance: 0 to 100, how likely this customer is to book or buy soon (booked = 100).
- sentiment: the customer's mood at the end of the call.
- price_objection: true when the customer found the price too high, asked for a discount or hesitated because of cost. price_detail: what they said.
- objections: every reason the customer hesitated.
- lost_reason: the main reason the customer did not book (none when booked or no reason). lost_detail: in their words.
- callback: true when someone should call this customer again (interested but not booked, asked for a call back, unanswered question,
  complaint not solved, a good lead that was lost). callback_reason: why, and what to say. callback_priority: high for hot leads.
- next_step: the best next action for the business.
- missed_opportunity: what the agent could have done to win this customer ("" if nothing).
- agent: score the AGENT 0 to 100 (85-100 excellent, 70-84 good, 50-69 needs practice, below 50 poor):
  greeting (polite opening, introduces the business), understanding (listens, asks the right questions),
  knowledge (explains the service, price and process correctly), selling (builds value, handles objections, guides to booking),
  politeness (respectful, patient tone), closing (clear next step, confirms booking or follow up).
  strength: what the agent did best. improve: the one most useful advice.
Return JSON only.

TRANSCRIPT:
${text}`;
  const { text: answer } = await generate([{ text: prompt }], { schema: CALL_SCHEMA, fastThinking: true, maxOutputTokens: 4096 });
  try {
    return cleanInsight(JSON.parse(stripFences(answer)));
  } catch {
    throw new UserFacingError("The call analysis could not be read.");
  }
}
