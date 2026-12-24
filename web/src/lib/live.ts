/**
 * Live voice: makes a short-lived, single-use Gemini token, so the browser or the Bridge app can stream the
 * microphone straight to Gemini's streaming transcription model. The audio does not pass through our server
 * (every hop would add delay) and the API key never leaves it.
 */
import { env } from "cloudflare:workers";
import { apiKeys, geminiFetch, GeminiError, LANGUAGES, type Mode } from "./gemini";
import { HttpError } from "./http";

const LIVE_MODEL = "gemini-transcribe-live-1";
const OLDER_LIVE_MODEL = "gemini-3.5-transcribe-live";
const SOCKET_HOST = "wss://generativelanguage.googleapis.com";
/** A token may wait this long before its connection is opened (it is fetched when the Live voice page opens). */
const OPEN_WITHIN_MS = 5 * 60_000;
/** Gemini ends a transcription connection after 10 minutes; the app changes to a new one before that. */
const TOKEN_LIFE_MS = 20 * 60_000;
const MAX_VOCABULARY = 100;

export interface LiveSessionInfo {
  url: string;
  setup: Record<string, unknown>;
  /** For Bridge 2.2.1, which has the text formatted (live-format.ts). Newer apps use the second listening (live-listen.ts). */
  format: boolean;
  /** Always false: apps from before "format" read it as "every text replaces the one before". */
  smart: false;
  openBefore: number;
}

/** The settings of one connection. A later attempt asks for less, in case Gemini refuses one of the extras. */
export function liveSetup(options: { mode: Mode; codes: string[]; vocabulary: string[]; attempt: number }) {
  const step = Math.abs(Math.floor(options.attempt) || 0) % 3;
  // Gemini's own SMART mode sends the whole text again after every pause. It is slow, leaves out sentences and fails
  // ("high demand") after about half a minute of speech (seen 2026-12-24). The exact words are fast and complete.
  const transcription: Record<string, unknown> = { mode: "VERBATIM" };
  const codes = step === 0 ? options.codes : step === 1 ? options.codes.map((code) => code.split("-")[0]) : [];
  if (codes.length) transcription.languageCodes = codes;
  if (options.vocabulary.length) transcription.customVocabulary = options.vocabulary.slice(0, MAX_VOCABULARY);
  const setup: Record<string, unknown> = {
    model: `models/${step === 2 ? OLDER_LIVE_MODEL : LIVE_MODEL}`,
    generationConfig: { responseModalities: ["TEXT"] },
    inputAudioTranscription: transcription,
  };
  // A short pause is enough to finish a sentence, so the corrected text arrives soon after it.
  if (step === 0) setup.realtimeInputConfig = { automaticActivityDetection: { silenceDurationMs: 500, prefixPaddingMs: 200 } };
  return { setup, format: options.mode === "smart" };
}

let keyCursor = 0;

export async function createLiveSession(options: { mode: Mode; codes: string[]; vocabulary: string[]; attempt: number }): Promise<LiveSessionInfo> {
  const keys = apiKeys();
  if (!keys.length) throw new HttpError(503, "Live voice is not available: no Gemini key is set up.");
  const { setup, format } = liveSetup(options);
  const now = Date.now();
  const openBefore = now + OPEN_WITHIN_MS;
  const body = {
    uses: 1,
    expireTime: new Date(now + TOKEN_LIFE_MS).toISOString(),
    newSessionExpireTime: new Date(openBefore).toISOString(),
    // The token is locked to these settings: it cannot be used for anything but this transcription.
    bidiGenerateContentSetup: setup,
  };
  const first = keyCursor++;
  let last: unknown;
  for (let i = 0; i < Math.min(keys.length, 5); i++) {
    const key = keys[(first + i) % keys.length];
    try {
      const token = await geminiFetch(key, "auth_tokens", body, 6000);
      if (!token?.name) throw new Error("Gemini returned no token.");
      const host = env.GEMINI_API_BASE ? new URL(env.GEMINI_API_BASE).origin.replace(/^http/, "ws") : SOCKET_HOST; // Overridable for local tests only.
      const url = `${host}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(token.name)}`;
      return { url, setup, format, smart: false, openBefore };
    } catch (error) {
      last = error;
      console.warn(JSON.stringify({ live: "token", attempt: options.attempt, keyNumber: keys.indexOf(key) + 1, status: error instanceof GeminiError ? error.status : "network", message: error instanceof Error ? error.message.slice(0, 200) : "" }));
      // Refused settings are refused with every key: the next attempt asks for less.
      if (error instanceof GeminiError && error.status === 400 && !/api key/i.test(error.message)) break;
    }
  }
  const busy = last instanceof GeminiError && last.status === 429;
  throw new HttpError(503, busy ? "Gemini is busy right now. Try again in a moment." : "The live connection could not be prepared.");
}

export const readVocabulary = (vocab: unknown): string[] =>
  String(vocab || "").split(/[\n,]+/).map((v) => v.trim()).filter(Boolean).slice(0, MAX_VOCABULARY);

/** Reads the settings a page sends. Shayari has its own prompt, which a streaming model cannot follow. */
export function readLiveOptions(body: any) {
  const mode = String(body?.mode || "smart");
  if (!["smart", "verbatim", "detailed"].includes(mode)) throw new HttpError(400, "This output style does not work with live voice.");
  const codes = LANGUAGES[String(body?.language || "Auto detect / mixed language")];
  if (!codes) throw new HttpError(400, "Unknown language.");
  return { mode: mode as Mode, codes, vocabulary: readVocabulary(body?.vocab), attempt: Number(body?.attempt) || 0 };
}
