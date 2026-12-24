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
const LOUD = 0.02;
/** This many quiet steps in a row are the end of a phrase. */
const PHRASE_GAP = 6;

/**
 * @typedef {{ url: string, setup: Record<string, any>, smart: boolean }} LiveSession
 * What the server gives for one connection.
 *
 * @typedef {{
 *   ws: WebSocket | null, session: LiveSession | null, ready: boolean, closed: boolean, ending: boolean,
 *   queue: Step[], unsaved: Step[], sent: number, text: string, interim: string, heard: boolean, leaveBy: number,
 *   settle: (() => void) | null, idle: any, attempt: number,
 *   raw: string, breaks: number[], sentenceEnd: boolean,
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

/**
 * A new part starts a paragraph when the part before it ended with a full sentence.
 * @param {string[]} parts
 * @param {boolean[]} ended For each part: the speaker had finished the sentence, although the text shows no full stop.
 */
export function joinParts(parts, ended = []) {
  let text = "";
  let done = false;
  parts.forEach((part, i) => {
    const next = part.trim();
    if (!next) return;
    text = !text ? next : done || SENTENCE_END.test(text) ? `${text}\n\n${next}` : joinText(text, next);
    done = Boolean(ended[i]);
  });
  return text;
}

const digits = (/** @type {string} */ n) => Number(n.replace(/[০-৯]/g, (d) => String("০১২৩৪৫৬৭৮৯".indexOf(d))));

/** Puts "1. first 2. second 3. third" on separate lines. Only for numbers that count up from 1. @param {string} text */
export function breakLists(text) {
  const items = [...text.matchAll(/(^|\s)([0-9০-৯]{1,2})[.)]\s+(?=\S)/g)].map((m) => ({ at: m.index + m[1].length, n: digits(m[2]) }));
  /** @type {number[]} */
  const cuts = [];
  for (let i = 0; i < items.length; i++) {
    if (items[i].n !== 1) continue;
    const run = [items[i]];
    for (let j = i + 1; j < items.length && items[j].n !== 1; j++) if (items[j].n === run.length + 1) run.push(items[j]);
    if (run.length > 1) cuts.push(...run.map((item) => item.at));
  }
  let out = "";
  let from = 0;
  for (const at of cuts) {
    const before = text.slice(from, at);
    out += at > 0 && !/\n\s*$/.test(before) ? `${before.trimEnd()}\n` : before;
    from = at;
  }
  return out + text.slice(from);
}

/**
 * Gemini's smart text after several pauses can run a list and the sentence after it together on one line.
 * @param {string} raw @param {number[]} breaks Places where the speaker paused after a finished sentence.
 */
export function layout(raw, breaks) {
  const text = [0, ...breaks].map((at, i) => raw.slice(at, breaks[i] ?? raw.length));
  let out = "";
  for (const part of text) {
    const soFar = breakLists(out);
    const afterItem = LIST_LINE.test(lastLine(soFar)) && !LIST_LINE.test(`${part.trimStart()} `) && !/^\s*\n/.test(part) && part.trim();
    out = afterItem ? `${soFar.trimEnd()}\n\n${part.trimStart()}` : out + part;
  }
  return breakLists(out).trim();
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
    raw: "", breaks: [], sentenceEnd: false,
  };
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
 *   pause. Smart text is sent back whole after every pause, so those connections are changed sooner to stay fast.
 * - When a connection drops, the audio that has no final text yet is sent again on a new one.
 * - When streaming does not work at all, `onFallback` gets the audio that is not written yet, once.
 */
export class LiveTranscriber {
  /**
   * @param {{
   *   getSession: (attempt: number) => Promise<LiveSession>,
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
    smartSoft: 120, smartHard: 300, plainSoft: 420, plainHard: 540,
    /** Letters of smart text after which a new connection is better. */
    smartChars: 1500,
    /** Steps (50 ms) of quiet that count as a pause. */
    pauseSteps: 12,
    /** Failed connections in a row before streaming is given up. */
    failures: 6,
    /** Longest wait for the last words after stopping. */
    finishMs: 5000,
    openMs: 6000,
    /** Longest wait for a first word after stopping, when the sound may not have been speech. */
    silentMs: 2500,
    /** Waits before the next try, by the number of failures so far. */
    retryMs: [0, 0, 500, 1500, 3000],
  };

  /** Final text of everything said so far. */
  get final() {
    return joinParts(this.connections.map((c) => c.text), this.connections.map((c) => c.sentenceEnd));
  }

  get interim() {
    return this.connections.map((c) => c.interim).filter(Boolean).join(" ");
  }

  /** Everything written so far, the unfinished words included. */
  get text() {
    return joinParts(this.connections.map((c) => joinText(c.text, c.interim)), this.connections.map((c) => c.sentenceEnd && !c.interim));
  }

  emit() {
    this.options.onText?.({ final: this.final, interim: this.interim });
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
    const loud = peak >= LOUD;
    this.quiet = loud ? 0 : this.quiet + 1;
    this.maybeSwitch();
    this.send(this.current, { data: toPcm16(samples), loud });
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
    const smart = Boolean(c.session?.smart);
    const soon = seconds >= (smart ? l.smartSoft : l.plainSoft) || (smart && c.text.length >= l.smartChars) || c.leaveBy > 0;
    if (!soon) return;
    if (!this.next && Date.now() >= this.nextAfter) this.next = this.connect();
    const must = seconds >= (smart ? l.smartHard : l.plainHard) || (c.leaveBy > 0 && Date.now() >= c.leaveBy);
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
    if (c.interim) {
      c.text = joinText(c.text, c.interim);
      c.interim = "";
      this.emit();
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
      let changed = false;
      if (content.interimInputTranscription) {
        const words = String(content.interimInputTranscription.text || "").trim();
        // Only the new words: some answers repeat the finished text first.
        c.interim = c.raw && words.startsWith(c.raw) ? words.slice(c.raw.length).trim() : words;
        changed = true;
      }
      if (content.inputTranscription) {
        const words = String(content.inputTranscription.text || "");
        // Smart text is the whole text of this connection again, corrected and formatted. Exact text is only the new part.
        if (c.session?.smart) {
          const raw = words.trim();
          // A place stays known only while the text before it is unchanged.
          if (c.sentenceEnd && c.raw) c.breaks.push(c.raw.length);
          c.breaks = c.breaks.filter((at) => at < raw.length && raw.slice(0, at) === c.raw.slice(0, at));
          c.raw = raw;
          c.text = layout(raw, c.breaks);
          // The words as spoken end with a full stop also where the list item does not.
          c.sentenceEnd = /[.!?।]$/.test(c.interim);
        } else {
          c.text = joinText(c.text, words);
          c.raw = c.text;
        }
        c.interim = "";
        c.unsaved = openPhrase(c.unsaved);
        // After stopping this is most likely the last text; the short wait in settled() covers one more.
        c.heard = !c.ending && c.unsaved.some((s) => s.loud);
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
    const samples = new Int16Array(steps.reduce((n, s) => n + s.data.length, 0) + tail.length);
    let at = 0;
    for (const s of steps) {
      samples.set(s.data, at);
      at += s.data.length;
    }
    samples.set(tail, at);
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
    const deadline = Date.now() + this.limits.finishMs + this.limits.openMs + 1000;
    this.end(this.current);
    // Connections that took over from a lost one are added while waiting.
    while (this.connections.some((c) => !c.closed) && !this.gaveUp && Date.now() < deadline) await wait(20);
    for (const c of this.connections) if (!c.closed) this.close(c);
    this.emit();
    return this.final;
  }
}
