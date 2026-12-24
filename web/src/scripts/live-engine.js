// @ts-check
/**
 * Live voice engine: microphone in, text out while the person is still speaking.
 *
 * The microphone audio is streamed in 50 ms steps over one WebSocket straight to Gemini's streaming transcription
 * model. The socket is opened with a short-lived token that our server makes, so the API key never leaves the server.
 * Two kinds of text come back: "interim" (the words being spoken right now, replaced many times a second) and "final"
 * (the corrected and formatted text, after each short pause).
 *
 * This file is used by the website and by the Bridge app, which has no build step: plain JavaScript without imports.
 * web/src/scripts/live-engine.js is the original and bridge/src/live-engine.js is an exact copy (a test checks it).
 */

export const RATE = 16000;
/** Audio is sent in steps of this many samples (50 ms). */
const STEP = RATE / 20;
/** A microphone peak above this counts as speech. */
const LOUD = 0.012;
/** This many quiet steps in a row are the end of a phrase. */
const PHRASE_GAP = 6;

/**
 * @typedef {{ url: string, setup: Record<string, any>, format?: boolean }} LiveSession
 * What the server gives for one connection.
 *
 * @typedef {{
 *   ws: WebSocket | null, session: LiveSession | null, ready: boolean, closed: boolean, ending: boolean,
 *   queue: Step[], unsaved: Step[], sent: number, text: string, interim: string, heard: boolean, leaveBy: number,
 *   settle: (() => void) | null, idle: any, attempt: number,
 *   spare: string, asked: number, cut: number, deaf: number,
 *   saved: Step[], sections: { draft: string, text: string }[],
 * }} Connection
 *
 * @typedef {{ data: Int16Array, loud: boolean }} Step
 */

/** @param {Float32Array} samples */
export function toPcm16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

/** @param {Int16Array} pcm */
export function toBase64(pcm) {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

/** Adds a finished sentence to the text: one space between, none before punctuation. @param {string} text @param {string} more */
export function joinText(text, more) {
  const next = more.trim();
  if (!text || !next) return text || next;
  return /^[,.;:!?।…)\]}%]/.test(next) ? text + next : `${text} ${next}`;
}

const SENTENCE_END = /[.!?।…:"”)]$/;
const LIST_LINE = /^\s*(?:[-•*]|[0-9০-৯]{1,2}[.)])\s/;
const lastLine = (/** @type {string} */ text) => text.slice(text.lastIndexOf("\n") + 1);

/** A new part starts a paragraph when the part before it ended with a full sentence or a list. @param {string[]} parts */
export function joinParts(parts) {
  let text = "";
  for (const part of parts) {
    const next = part.trim();
    if (!next) continue;
    if (text && LIST_LINE.test(next) && LIST_LINE.test(lastLine(text))) text = `${text}\n${next}`; // The same list goes on.
    else text = !text ? next : SENTENCE_END.test(text) || LIST_LINE.test(lastLine(text)) ? `${text}\n\n${next}` : joinText(text, next);
  }
  return text;
}

// ---------- Microphone ----------

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.size = Math.round(sampleRate / 50); this.buffer = new Float32Array(this.size); this.used = 0; }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) for (let i = 0; i < channel.length; i++) {
      this.buffer[this.used++] = channel[i];
      if (this.used === this.size) { this.port.postMessage(this.buffer); this.buffer = new Float32Array(this.size); this.used = 0; }
    }
    return true;
  }
}
registerProcessor("tf-tap", Tap);
`;

/** Lowers the sample rate by averaging, so high sounds do not fold back into the speech. @param {number} from */
export function downsampler(from) {
  const ratio = from / RATE;
  let sum = 0;
  let count = 0;
  let next = ratio;
  let index = 0;
  return (/** @type {Float32Array} */ input) => {
    if (ratio === 1) return input;
    const out = [];
    for (let i = 0; i < input.length; i++) {
      sum += input[i];
      count++;
      index++;
      while (index >= next) {
        out.push(count ? sum / count : 0);
        sum = 0;
        count = 0;
        next += ratio;
      }
    }
    return Float32Array.from(out);
  };
}

/**
 * Opens the microphone and hands over 16 kHz mono samples about 50 times a second.
 * @param {(samples: Float32Array, peak: number) => void} onSamples
 */
export async function openMic(onSamples) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  /** @type {AudioContext | null} */
  let context = null;
  try {
    /** @type {MediaStreamAudioSourceNode} */
    let source;
    try {
      // The browser's own resampler is the best one. Firefox refuses a rate that differs from the microphone's.
      context = new AudioContext({ sampleRate: RATE, latencyHint: "interactive" });
      source = context.createMediaStreamSource(stream);
    } catch {
      await context?.close().catch(() => {});
      context = new AudioContext({ latencyHint: "interactive" });
      source = context.createMediaStreamSource(stream);
    }
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
    await context.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const node = new AudioWorkletNode(context, "tf-tap", { numberOfOutputs: 0 });
    const lower = downsampler(context.sampleRate);
    node.port.onmessage = (event) => {
      const samples = lower(event.data);
      let peak = 0;
      for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
      onSamples(samples, peak);
    };
    source.connect(node);
    await context.resume();
    const opened = context;
    return {
      async stop() {
        // The last samples are still on their way from the audio thread.
        await new Promise((resolve) => setTimeout(resolve, 60));
        node.port.onmessage = null;
        source.disconnect();
        stream.getTracks().forEach((track) => track.stop());
        await opened.close().catch(() => {});
      },
    };
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    await context?.close().catch(() => {});
    throw error;
  }
}

// ---------- Streaming ----------

/** @returns {Connection} */
function blank() {
  return {
    ws: null, session: null, ready: false, closed: false, ending: false, queue: [], unsaved: [], sent: 0,
    text: "", interim: "", heard: false, leaveBy: 0, settle: null, idle: 0, attempt: 0,
    spare: "", asked: 0, cut: 0, deaf: 0, saved: [], sections: [],
  };
}

/** The text of a connection: the parts that were heard a second time (or still will be), then what was said since. @param {Connection} c */
const shown = (c) => joinParts([...c.sections.map((section) => section.text), c.text]);

/** Long silence says nothing, and leaving it out makes the second listening faster. @param {Step[]} steps */
export function withoutSilence(steps, keep = 12) {
  let quiet = 0;
  return steps.filter((step) => (quiet = step.loud ? 0 : quiet + 1) <= keep);
}

/** Cuts audio into parts of at most `max` steps, in the quietest place of the last third. @param {Step[]} steps @param {number} max */
export function audioParts(steps, max) {
  const parts = [];
  let rest = steps;
  while (rest.length > max) {
    let at = max;
    for (let i = max; i > (max * 2) / 3; i--) {
      if (!rest[i].loud && !rest[i - 1].loud) {
        at = i;
        break;
      }
    }
    parts.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  return [...parts, rest];
}

/** @param {Step[]} steps */
function joinSteps(steps) {
  const samples = new Int16Array(steps.reduce((n, step) => n + step.data.length, 0));
  let at = 0;
  for (const step of steps) {
    samples.set(step.data, at);
    at += step.data.length;
  }
  return samples;
}

/**
 * The audio of the phrase that is still being spoken. A final text arrives shortly after a pause, and by then the
 * person may already be saying the next words, which that text does not have yet.
 * @param {Step[]} steps
 */
export function openPhrase(steps) {
  let quiet = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].loud) quiet = 0;
    else if (++quiet === PHRASE_GAP) {
      const tail = steps.slice(i + PHRASE_GAP - 2);
      return tail.some((s) => s.loud) ? tail : [];
    }
  }
  // No pause in sight: at most the last half second can be missing from the text.
  return steps.slice(-10);
}

const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Streams audio and keeps the text up to date.
 *
 * - Audio spoken before the connection is open is kept and sent as soon as it is.
 * - Gemini ends a connection after about 10 minutes, so a fresh one is opened well before that and takes over in a
 *   pause.
 * - The streaming model is fast, but it mishears quiet, distant or overlapping speech. So every 15 seconds or so (in a
 *   pause) `listen` gets the audio itself with that first draft, and its text takes the place of the draft.
 * - When a connection drops, the audio that has no final text yet is sent again on a new one.
 * - When streaming does not work at all, `onFallback` gets the audio that is not written yet, once.
 */
export class LiveTranscriber {
  /**
   * @param {{
   *   getSession: (attempt: number) => Promise<LiveSession>,
   *   listen?: (part: { samples: Int16Array, draft: string }) => Promise<string>,
   *   onText?: (text: { final: string, interim: string }) => void,
   *   onFallback?: (samples: Int16Array, reason: Error) => void,
   *   onProblem?: (error: Error) => void,
   *   WebSocketImpl?: typeof WebSocket,
   *   limits?: Partial<typeof LiveTranscriber.LIMITS>,
   * }} options
   */
  constructor(options) {
    this.options = options;
    this.limits = { ...LiveTranscriber.LIMITS, ...options.limits };
    /** @type {Connection[]} Every connection of this recording, in speaking order. Each one owns its part of the text. */
    this.connections = [];
    /** @type {Connection | null} Opened early, waiting for a pause to take over. */
    this.next = null;
    this.failures = 0;
    /** The variant of the settings that worked, so a later connection starts with it. */
    this.goodAttempt = 0;
    this.nextAfter = 0;
    /** Second listenings that are not finished. @type {Set<Promise<void>>} */
    this.listening = new Set();
    /** Set when the text was handed over: it must not change any more. */
    this.handedOver = false;
    /** Loudest speech of the last seconds, and how much louder the audio is made. */
    this.level = 0;
    this.gain = 1;
    this.quiet = 0;
    this.stopped = false;
    /** Set once streaming was given up. */
    this.gaveUp = false;
    /** Set when it ended with a message for the person (onProblem). */
    this.failed = false;
    /** @type {number[]} */
    this.partial = [];
    this.current = this.connect();
    this.connections.push(this.current);
  }

  static LIMITS = {
    /** Seconds of audio after which the next connection is prepared, and after which it takes over without a pause. */
    soft: 420, hard: 540,
    /** Steps (50 ms) of quiet that count as a pause. */
    pauseSteps: 12,
    /** Steps of speech without a pause after which the text is asked for, and the quiet that is enough for that. */
    phraseSteps: 400, gapSteps: 2,
    /** Failed connections in a row before streaming is given up. */
    failures: 6,
    /** Longest wait for the last words after stopping. */
    finishMs: 5000,
    openMs: 6000,
    /** Longest wait for a first word after stopping, when the sound may not have been speech. */
    silentMs: 2500,
    /** Steps of loud sound without any answer, in the middle of a sentence, after which a new connection is opened. */
    deafSteps: 100,
    /** Steps of audio that are listened to a second time together, and the most that is sent at once. */
    listenSteps: 300, listenMost: 1200,
    /** Longest wait for the last words of the stream when there is a second listening. */
    lastWordsMs: 900,
    /** Longest wait for the second listening after stopping. */
    listenMs: 14_000,
    /** Waits before the next try, by the number of failures so far. */
    retryMs: [0, 0, 500, 1500, 3000],
  };

  /** Final text of everything said so far. */
  get final() {
    return joinParts(this.connections.map(shown));
  }

  get interim() {
    return this.connections.map((c) => c.interim).filter(Boolean).join(" ");
  }

  /** Everything written so far, the unfinished words included. */
  get text() {
    return joinParts(this.connections.map((c) => joinText(shown(c), c.interim)));
  }

  emit() {
    this.options.onText?.({ final: this.final, interim: this.interim });
  }

  /**
   * Ends a part: its audio is listened to a second time, and the better text takes the place of the draft. When that
   * fails, the draft stays.
   * @param {Connection} c
   */
  endPart(c) {
    const { listen } = this.options;
    const steps = c.saved;
    c.saved = [];
    if (!listen || (!c.text && steps.filter((step) => step.loud).length < 6)) return;
    const section = { draft: c.text, text: c.text };
    c.sections.push(section);
    c.text = "";
    const parts = audioParts(withoutSilence(steps), this.limits.listenMost).map(joinSteps);
    // The draft cannot be divided over several parts.
    const draft = parts.length === 1 ? section.draft : "";
    const work = Promise.all(parts.map((samples) => listen({ samples, draft })))
      .then((texts) => {
        const text = joinParts(texts);
        if (!text || this.handedOver) return;
        section.text = text;
        this.emit();
      })
      .catch((error) => console.info("The second listening was not possible:", error instanceof Error ? error.message : error))
      .finally(() => this.listening.delete(work));
    this.listening.add(work);
  }

  /** @param {Float32Array} samples 16 kHz mono */
  push(samples) {
    if (this.gaveUp || this.stopped) return;
    for (let i = 0; i < samples.length; i++) {
      this.partial.push(samples[i]);
      if (this.partial.length === STEP) this.step();
    }
  }

  step() {
    const samples = Float32Array.from(this.partial);
    this.partial = [];
    let peak = 0;
    for (const s of samples) peak = Math.max(peak, Math.abs(s));
    // Quiet speech is made louder: Gemini does not notice it otherwise. Silence must not be, so only speech counts.
    if (peak >= LOUD) this.level = Math.max(peak, this.level * 0.99);
    const gain = this.level ? Math.min(10, Math.max(1, 0.4 / this.level)) : 1;
    for (let i = 0; i < samples.length; i++) samples[i] *= this.gain + ((gain - this.gain) * i) / samples.length;
    this.gain = gain;
    const loud = peak >= Math.max(LOUD, this.level * 0.1);
    this.quiet = loud ? 0 : this.quiet + 1;
    this.maybeSwitch();
    this.send(this.current, { data: toPcm16(samples), loud });
    this.askForText(this.current);
    // Sometimes Gemini falls silent in the middle of a sentence, without closing the connection.
    const c = this.current;
    if (loud && c.ready && c.interim && ++c.deaf >= this.limits.deafSteps) this.lost(c, new Error("Gemini stopped answering."));
  }

  /**
   * Somebody who speaks on and on without a pause would get no corrected text, and a lost connection would mean that
   * all of it has to be heard again. So after a while the text is asked for at the next small gap between two words.
   * @param {Connection} c
   */
  askForText(c) {
    if (!c.ready || !c.interim || this.quiet !== this.limits.gapSteps) return;
    if (c.unsaved.length < this.limits.phraseSteps || c.sent - c.asked < this.limits.phraseSteps) return;
    c.asked = c.sent;
    c.cut = c.unsaved.length;
    this.write(c, { realtimeInput: { audioStreamEnd: true } });
  }

  /** @param {Connection} c @param {Step} step */
  send(c, step) {
    c.unsaved.push(step);
    if (step.loud) c.heard = true;
    c.sent++;
    if (!c.ready) c.queue.push(step);
    else this.transmit(c, step);
  }

  /** @param {Connection} c @param {Step} step */
  transmit(c, step) {
    this.write(c, { realtimeInput: { audio: { mimeType: `audio/pcm;rate=${RATE}`, data: toBase64(step.data) } } });
  }

  /** @param {Connection} c @param {unknown} message */
  write(c, message) {
    if (c.ws && c.ws.readyState === 1) c.ws.send(JSON.stringify(message));
  }

  /** Prepares and starts a new connection in time. */
  maybeSwitch() {
    const c = this.current;
    if (!c.ready) return;
    const l = this.limits;
    const seconds = (c.sent * STEP) / RATE;
    const soon = seconds >= l.soft || c.leaveBy > 0;
    if (!soon) return;
    if (!this.next && Date.now() >= this.nextAfter) this.next = this.connect();
    const must = seconds >= l.hard || (c.leaveBy > 0 && Date.now() >= c.leaveBy);
    if (!this.next?.ready || (this.quiet < l.pauseSteps && !must)) return;
    const fresh = this.next;
    this.next = null;
    this.current = fresh;
    this.connections.push(fresh);
    this.end(c);
  }

  /** Tells Gemini that this connection gets no more audio, and closes it when its last text is in. @param {Connection} c */
  end(c) {
    if (c.ending) return;
    c.ending = true;
    if (c.ready) this.write(c, { realtimeInput: { audioStreamEnd: true } });
    void this.settled(c).then(() => this.close(c));
  }

  /** Resolves when nothing more is expected from this connection. @param {Connection} c @returns {Promise<void>} */
  settled(c) {
    return new Promise((resolve) => {
      let timer = /** @type {any} */ (0);
      const done = () => {
        clearTimeout(timer);
        c.settle = null;
        resolve();
      };
      // Every message restarts the short wait. Words without a final text wait longer.
      c.settle = () => {
        clearTimeout(c.idle);
        if (c.closed) return done();
        if (c.interim) return;
        // Speech without any words yet: they may still come, or the sound was only noise.
        if (c.heard) {
          if (c.ready) c.idle = setTimeout(done, this.limits.silentMs);
          return;
        }
        c.idle = setTimeout(done, c.unsaved.some((s) => s.loud) ? 900 : 300);
      };
      timer = setTimeout(done, this.limits.finishMs + (c.ready ? 0 : this.limits.openMs));
      c.settle();
    });
  }

  /** @param {Connection} c */
  close(c) {
    c.closed = true;
    clearTimeout(c.idle);
    // Words that never got a final text are kept as they were heard.
    let words = joinText(c.text, c.interim);
    // This connection had to hear the audio of a lost one again and did not get through it in time.
    if (!c.sections.length && words.length < c.spare.length * 0.8) words = c.spare;
    if (words !== c.text) {
      c.text = words;
      c.interim = "";
      this.emit();
    }
    if (!this.gaveUp) {
      c.saved.push(...c.unsaved);
      this.endPart(c);
    }
    c.unsaved = [];
    try {
      c.ws?.close(1000);
    } catch {}
  }

  /** @returns {Connection} */
  connect() {
    const c = blank();
    void this.open(c);
    return c;
  }

  /** @param {Connection} c */
  async open(c) {
    try {
      c.attempt = this.goodAttempt + this.failures;
      const session = await this.options.getSession(c.attempt);
      if (c.closed || this.gaveUp) return;
      c.session = session;
      const Socket = this.options.WebSocketImpl || WebSocket;
      const ws = new Socket(session.url);
      c.ws = ws;
      const slow = setTimeout(() => {
        // A blocked connection only shows after a long wait, so it counts twice.
        if (!c.closed) this.failures++;
        this.lost(c, new Error("The live connection did not open in time."));
      }, this.limits.openMs);
      ws.onopen = () => ws.send(JSON.stringify({ setup: session.setup }));
      let incoming = Promise.resolve();
      ws.onmessage = (event) => {
        // Gemini sends its JSON in binary frames. Reading those is asynchronous, so they are handled in order.
        incoming = incoming.then(async () => {
          const raw = typeof event.data === "string" ? event.data : await new Response(event.data).text();
          const message = JSON.parse(raw);
          if (message.setupComplete) clearTimeout(slow);
          this.receive(c, message);
        }).catch((error) => console.warn("Live message could not be read", error));
      };
      ws.onclose = (event) => {
        clearTimeout(slow);
        // After the last messages were handled.
        incoming = incoming.then(() => this.lost(c, new Error(event.reason || `The live connection closed (${event.code}).`)));
      };
      ws.onerror = () => {};
    } catch (error) {
      this.lost(c, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** @param {Connection} c @param {any} message */
  receive(c, message) {
    if (c.closed) return;
    if (message.setupComplete) {
      c.ready = true;
      for (const step of c.queue) this.transmit(c, step);
      c.queue = [];
      if (c.ending) this.write(c, { realtimeInput: { audioStreamEnd: true } });
    }
    if (message.goAway) {
      const left = parseFloat(message.goAway.timeLeft) || 5;
      c.leaveBy = Date.now() + Math.max(0, left - 2) * 1000;
    }
    const content = message.serverContent;
    if (content) {
      c.deaf = 0;
      let changed = false;
      if (content.interimInputTranscription) {
        const words = String(content.interimInputTranscription.text || "").trim();
        c.interim = words;
        changed = true;
      }
      if (content.inputTranscription) {
        const words = String(content.inputTranscription.text || "");
        c.text = joinText(c.text, words);
        c.interim = "";
        // The text that was asked for covers the audio up to that moment.
        const open = c.cut ? c.unsaved.slice(c.cut) : openPhrase(c.unsaved);
        if (this.options.listen) c.saved.push(...c.unsaved.slice(0, c.unsaved.length - open.length));
        c.unsaved = open;
        c.cut = 0;
        // After stopping this is most likely the last text; the short wait in settled() covers one more.
        c.heard = !c.ending && c.unsaved.some((s) => s.loud);
        // Not inside a word. After stopping, close() ends the part with all the audio that is left.
        if (!c.ending && c.saved.length >= this.limits.listenSteps && !c.saved[c.saved.length - 1].loud) this.endPart(c);
        changed = true;
      }
      if (changed) {
        this.goodAttempt = c.attempt;
        this.failures = 0;
        this.emit();
      }
      if (c.ending && content.turnComplete && !c.interim) c.heard = false;
    }
    c.settle?.();
  }

  /** The connection failed or was closed by the other side. @param {Connection} c @param {Error} error */
  lost(c, error) {
    if (c.closed) return;
    c.closed = true;
    clearTimeout(c.idle);
    try {
      c.ws?.close();
    } catch {}
    this.failures++;
    if (c === this.next) {
      // The one in use still works. A new one is prepared a little later.
      this.next = null;
      this.nextAfter = Date.now() + 2000 * this.failures;
      return;
    }
    if (this.gaveUp) return;
    // Audio without a final text goes to a new connection, so nothing that was said is lost.
    const again = c.unsaved.some((s) => s.loud) ? c.unsaved : [];
    this.endPart(c);
    if (c.ending && !again.length) {
      c.settle?.();
      return;
    }
    if (/** @type {any} */ (error).fatal || this.failures >= this.limits.failures) {
      this.giveUp(error);
      c.settle?.();
      return;
    }
    console.info("Live connection lost, connecting again:", error.message);
    const fresh = this.next && c === this.current ? this.next : null;
    if (fresh) this.next = null;
    const replacement = fresh || blank();
    c.unsaved = [];
    this.connections.splice(this.connections.indexOf(c) + 1, 0, replacement);
    if (c === this.current) this.current = replacement;
    for (const step of again) this.send(replacement, step);
    // The words heard so far stay on the screen until the new connection has them.
    replacement.interim = c.interim;
    replacement.spare = c.spare && !c.text && !c.sections.length && c.spare.length > c.interim.length ? c.spare : c.interim;
    c.interim = "";
    if (c.ending) {
      replacement.ending = true;
      if (replacement.ready) this.write(replacement, { realtimeInput: { audioStreamEnd: true } });
      void this.settled(replacement).then(() => {
        this.close(replacement);
        c.settle?.();
      });
    }
    if (!fresh) void wait(this.limits.retryMs[Math.min(this.failures, this.limits.retryMs.length) - 1]).then(() => this.open(replacement));
  }

  /** @param {Error} reason */
  giveUp(reason) {
    if (this.gaveUp) return;
    this.gaveUp = true;
    /** @type {Step[]} */
    const steps = [];
    for (const c of [...this.connections]) {
      if (c.unsaved.some((s) => s.loud)) steps.push(...c.unsaved);
      // The unfinished words are written again from the audio, unless there is no way to do that.
      if (/** @type {any} */ (reason).fatal) c.text = joinText(c.text, c.interim);
      c.interim = "";
      c.unsaved = [];
      c.closed = true;
      this.endPart(c);
      try {
        c.ws?.close();
      } catch {}
      c.settle?.();
    }
    try {
      this.next?.ws?.close();
    } catch {}
    if (this.next) this.next.closed = true;
    const tail = toPcm16(Float32Array.from(this.partial));
    this.partial = [];
    const samples = joinSteps([...steps, { data: tail, loud: false }]);
    this.emit();
    if (/** @type {any} */ (reason).fatal) {
      this.failed = true;
      this.options.onProblem?.(reason);
    } else this.options.onFallback?.(samples, reason);
  }

  /** Ends everything at once and forgets the audio (the microphone was refused, for example). */
  abort() {
    this.gaveUp = true;
    this.stopped = true;
    for (const c of this.next ? [...this.connections, this.next] : this.connections) this.close(c);
    this.next = null;
  }

  /** The person stopped speaking: waits for the last words and returns the whole text. @returns {Promise<string>} */
  async finish() {
    if (!this.gaveUp && !this.stopped) {
      while (this.partial.length && this.partial.length < STEP) this.partial.push(0);
      if (this.partial.length) this.step();
    }
    this.stopped = true;
    if (this.next) {
      this.next.closed = true;
      try {
        this.next.ws?.close();
      } catch {}
      this.next = null;
    }
    // The second listening gets all the audio that is left, so the stream only gets a moment for its last words.
    const deadline = Date.now() + (this.options.listen ? this.limits.lastWordsMs : this.limits.finishMs + this.limits.openMs + 1000);
    this.end(this.current);
    // Connections that took over from a lost one are added while waiting.
    while (this.connections.some((c) => !c.closed) && !this.gaveUp && Date.now() < deadline) await wait(20);
    for (const c of this.connections) if (!c.closed) this.close(c);
    this.emit();
    if (this.listening.size) await Promise.race([Promise.all(this.listening), wait(this.limits.listenMs)]);
    this.handedOver = true;
    return this.final;
  }
}
