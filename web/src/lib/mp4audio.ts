/**
 * Reads only the sound of an MP4, M4A or MOV file, without ffmpeg and without a container.
 *
 * The file's index (the "moov" box) says where every small piece of sound is. For one part of about
 * 5 minutes the bytes are streamed, the picture is skipped, and the AAC sound is wrapped in ADTS
 * headers, which makes it a normal .aac file that Gemini can read. Nothing is decoded or converted.
 */
import { MAX_PART_BYTES, TARGET_PART_SECONDS, UnsupportedAudioError, type AudioInfo, type PartPlan } from "./audiosplit";

/** Bytes [start, end) of the file. */
export type ReadBytes = (start: number, end: number) => Promise<Uint8Array>;
/** Streams the file from `start` to `end`; `skip` bytes come first when the server ignored the range. */
export type OpenBytes = (start: number, end: number) => Promise<{ body: ReadableStream<Uint8Array>; skip: number }>;

const MAX_INDEX_BYTES = 48 * 1024 * 1024;

export interface Mp4Track {
  duration: number;
  /** Length of one sound sample entry in seconds is not constant in theory, so times are kept as runs. */
  runs: { firstSample: number; firstTime: number; delta: number }[];
  timescale: number;
  offsets: Float64Array;
  sizes: Uint32Array;
  /** ADTS header settings, or null for MP3 sound (its frames need no header). */
  adts: { profile: number; rateIndex: number; channels: number } | null;
}

export function isMp4(head: Uint8Array): boolean {
  return head.length >= 12 && tag(head, 4) === "ftyp";
}

function tag(b: Uint8Array, at: number): string {
  return String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

interface Box {
  type: string;
  body: Uint8Array;
}

/** The boxes directly inside these bytes. */
function boxes(data: Uint8Array): Box[] {
  const v = view(data);
  const list: Box[] = [];
  let at = 0;
  while (at + 8 <= data.length) {
    let size = v.getUint32(at);
    let header = 8;
    if (size === 1 && at + 16 <= data.length) {
      size = Number(v.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) size = data.length - at;
    if (size < header || at + size > data.length) break;
    list.push({ type: tag(data, at + 4), body: data.subarray(at + header, at + size) });
    at += size;
  }
  return list;
}

function find(data: Uint8Array, ...path: string[]): Uint8Array | null {
  let current: Uint8Array | undefined = data;
  for (const type of path) {
    current = boxes(current!).find((box) => box.type === type)?.body;
    if (!current) return null;
  }
  return current!;
}

/** Finds the index box. It is often at the very end of the file, so the big boxes before it are jumped over. */
async function locateIndex(head: Uint8Array, total: number, read: ReadBytes): Promise<{ start: number; end: number }> {
  let at = 0;
  for (let n = 0; n < 200 && at + 8 <= total; n++) {
    const bytes = at + 16 <= head.length ? head.subarray(at, at + 16) : await read(at, Math.min(at + 16, total));
    if (bytes.length < 8) break;
    const type = tag(bytes, 4);
    let size = view(bytes).getUint32(0);
    if (size === 1 && bytes.length >= 16) size = Number(view(bytes).getBigUint64(8));
    else if (size === 0) size = total - at;
    if (size < 8) break;
    if (type === "moov") return { start: at, end: Math.min(at + size, total) };
    at += size;
  }
  throw new UnsupportedAudioError("This MP4 file is damaged or not finished (its index is missing).");
}

function descriptorLength(b: Uint8Array, at: number): { length: number; next: number } {
  let length = 0;
  for (let i = 0; i < 4; i++) {
    const byte = b[at++];
    length = (length << 7) | (byte & 0x7f);
    if (!(byte & 0x80)) break;
  }
  return { length, next: at };
}

/** Reads the codec settings from the "esds" box. */
function codecSettings(entry: Uint8Array): Mp4Track["adts"] {
  const format = tag(entry, 4);
  if (format === ".mp3") return null;
  const unsupported = () => new UnsupportedAudioError(`The sound in this file uses a format that is not supported here (${format.trim()}). Convert it to MP3 or M4A (AAC) first.`);
  if (format !== "mp4a") throw unsupported();
  let at = -1;
  for (let i = 36; i + 8 < entry.length; i++) if (tag(entry, i) === "esds") { at = i + 8; break; }
  if (at < 0 || entry[at] !== 0x03) throw unsupported();
  at = descriptorLength(entry, at + 1).next + 2;
  const flags = entry[at++];
  if (flags & 0x80) at += 2;
  if (flags & 0x40) at += 1 + entry[at];
  if (flags & 0x20) at += 2;
  if (entry[at] !== 0x04) throw unsupported();
  at = descriptorLength(entry, at + 1).next;
  const objectType = entry[at];
  if (objectType === 0x69 || objectType === 0x6b) return null; // MP3 inside MP4
  if (objectType !== 0x40 && !(objectType >= 0x66 && objectType <= 0x68)) throw unsupported();
  at += 13;
  if (entry[at] !== 0x05) throw unsupported();
  at = descriptorLength(entry, at + 1).next;
  // AudioSpecificConfig, read bit by bit.
  let bit = at * 8;
  const bits = (count: number) => {
    let value = 0;
    for (let i = 0; i < count; i++, bit++) value = (value << 1) | (((entry[bit >> 3] ?? 0) >> (7 - (bit & 7))) & 1);
    return value;
  };
  const kind = () => { const type = bits(5); return type === 31 ? 32 + bits(6) : type; };
  let profile = kind();
  const rateIndex = bits(4);
  if (rateIndex === 15) throw unsupported();
  const channels = bits(4);
  // HE-AAC: the plain AAC inside it is described after the extension's sample rate.
  if (profile === 5 || profile === 29) {
    if (bits(4) === 15) bits(24);
    profile = kind();
  }
  if (profile < 1 || profile > 4 || rateIndex > 12) throw unsupported();
  return { profile, rateIndex, channels: channels >= 1 && channels <= 7 ? channels : 2 };
}

/** Turns the index box into the position, size and time of every piece of sound. */
export function parseIndex(moov: Uint8Array): Mp4Track {
  const tracks = boxes(moov).filter((box) => box.type === "trak");
  const sound = tracks.map((t) => find(t.body, "mdia")).find((mdia) => {
    const handler = mdia && find(mdia, "hdlr");
    return handler && tag(handler, 8) === "soun";
  });
  if (!sound) throw new UnsupportedAudioError("This video has no sound in it.");
  const mdhd = find(sound, "mdhd");
  const table = find(sound, "minf", "stbl");
  const part = (type: string) => (table ? find(table, type) : null);
  const [stsd, stts, stsc, stsz] = ["stsd", "stts", "stsc", "stsz"].map(part);
  const chunks32 = part("stco");
  const chunks64 = part("co64");
  if (!mdhd || !stsd || !stts || !stsc || !stsz || !(chunks32 || chunks64)) throw new UnsupportedAudioError("This MP4 file is damaged.");
  const timescale = view(mdhd).getUint32(mdhd[0] === 1 ? 20 : 12);
  const adts = codecSettings(stsd.subarray(8));

  const sizeView = view(stsz);
  const fixed = sizeView.getUint32(4);
  const count = sizeView.getUint32(8);
  if (!count || !timescale) {
    if (find(moov, "mvex")) throw new UnsupportedAudioError("This MP4 file is a streaming (fragmented) file, which is not supported here. Save it as a normal MP4, M4A or MP3 first.");
    throw new UnsupportedAudioError("This file has no sound in it.");
  }
  if (!fixed && stsz.length < 12 + count * 4) throw new UnsupportedAudioError("This MP4 file is damaged.");
  const sizes = new Uint32Array(count);
  for (let i = 0; i < count; i++) sizes[i] = fixed || sizeView.getUint32(12 + i * 4);

  // Which samples are in which chunk of the file.
  const chunkView = view((chunks64 || chunks32)!);
  const chunkCount = chunkView.getUint32(4);
  const mapView = view(stsc);
  const mapCount = mapView.getUint32(4);
  const offsets = new Float64Array(count);
  let sample = 0;
  for (let m = 0; m < mapCount && sample < count; m++) {
    const first = mapView.getUint32(8 + m * 12) - 1;
    const perChunk = mapView.getUint32(12 + m * 12);
    const last = m + 1 < mapCount ? mapView.getUint32(8 + (m + 1) * 12) - 1 : chunkCount;
    for (let chunk = first; chunk < last && sample < count; chunk++) {
      let at = chunks64 ? Number(chunkView.getBigUint64(8 + chunk * 8)) : chunkView.getUint32(8 + chunk * 4);
      for (let k = 0; k < perChunk && sample < count; k++, sample++) {
        offsets[sample] = at;
        at += sizes[sample];
      }
    }
  }
  if (sample < count) throw new UnsupportedAudioError("This MP4 file is damaged.");

  const timeView = view(stts);
  const runs: Mp4Track["runs"] = [];
  let firstSample = 0;
  let firstTime = 0;
  for (let i = 0, n = timeView.getUint32(4); i < n && firstSample < count; i++) {
    const length = timeView.getUint32(8 + i * 8);
    const delta = timeView.getUint32(12 + i * 8);
    runs.push({ firstSample, firstTime, delta });
    firstSample += length;
    firstTime += length * delta;
  }
  const duration = firstTime / timescale;
  if (!(duration > 0)) throw new UnsupportedAudioError("This file has no sound in it.");
  return { duration, runs, timescale, offsets, sizes, adts };
}

/** When a sample starts, in seconds. */
function timeOf(track: Mp4Track, sample: number): number {
  if (sample >= track.sizes.length) return track.duration;
  let low = 0;
  let high = track.runs.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (track.runs[middle].firstSample <= sample) low = middle;
    else high = middle - 1;
  }
  const run = track.runs[low];
  return (run.firstTime + (sample - run.firstSample) * run.delta) / track.timescale;
}

export async function probeMp4(head: Uint8Array, total: number, read: ReadBytes): Promise<{ audio: AudioInfo; parts: PartPlan[] }> {
  const index = await locateIndex(head, total, read);
  const track = await loadTrack(index, read);
  let bytes = 0;
  for (const size of track.sizes) bytes += size + 7;
  const audio: AudioInfo = {
    kind: "mp4", dataStart: 0, dataEnd: track.sizes.length, duration: track.duration, bytesPerSec: bytes / track.duration, mp4: index,
  };
  return { audio, parts: planMp4(track) };
}

/** Parts of about 5 minutes. For MP4, `start` and `end` count sound samples, not bytes. */
export function planMp4(track: Mp4Track, targetSeconds = TARGET_PART_SECONDS, maxBytes = MAX_PART_BYTES): PartPlan[] {
  const parts: PartPlan[] = [];
  const count = track.sizes.length;
  let start = 0;
  let startTime = 0;
  let bytes = 0;
  for (let i = 0; i < count; i++) {
    bytes += track.sizes[i] + 7;
    const end = i + 1;
    const time = timeOf(track, end);
    const long = time - startTime >= targetSeconds || bytes >= maxBytes;
    if (end < count && (!long || track.duration - time < 1)) continue;
    parts.push({ index: parts.length, offset: startTime, duration: time - startTime, start, end });
    start = end;
    startTime = time;
    bytes = 0;
  }
  return parts;
}

async function loadTrack(index: { start: number; end: number }, read: ReadBytes): Promise<Mp4Track> {
  const size = index.end - index.start;
  if (size > MAX_INDEX_BYTES) throw new UnsupportedAudioError("This MP4 file is too long. Split it into shorter files.");
  const bytes = await read(index.start, index.end);
  if (bytes.length < size) throw new Error("The file's index could not be read completely.");
  return parseIndex(find(bytes, "moov")!);
}

/** Reads the sound of one part. The picture between the sound pieces is streamed past, never kept in memory. */
export async function readMp4Part(track: Mp4Track, plan: Pick<PartPlan, "start" | "end">, open: OpenBytes): Promise<{ data: Uint8Array; mimeType: string }> {
  const { offsets, sizes, adts } = track;
  let length = 0;
  let from = Infinity;
  let to = 0;
  for (let i = plan.start; i < plan.end; i++) {
    if (i > plan.start && offsets[i] < offsets[i - 1] + sizes[i - 1]) throw new UnsupportedAudioError("This MP4 file has an unusual layout that is not supported here. Convert it to MP3 or M4A first.");
    from = Math.min(from, offsets[i]);
    to = Math.max(to, offsets[i] + sizes[i]);
    length += sizes[i] + (adts ? 7 : 0);
  }
  const out = new Uint8Array(length);
  let write = 0;
  let sample = plan.start;
  let taken = 0; // bytes of the current sample already copied
  const header = () => {
    if (!adts) return;
    const size = sizes[sample] + 7;
    out.set([
      0xff, 0xf1,
      ((adts.profile - 1) << 6) | (adts.rateIndex << 2) | (adts.channels >> 2),
      ((adts.channels & 3) << 6) | (size >> 11),
      (size >> 3) & 0xff,
      ((size & 7) << 5) | 0x1f,
      0xfc,
    ], write);
    write += 7;
  };

  const { body, skip } = await open(from, to);
  const reader = body.getReader();
  let position = from - skip;
  try {
    while (sample < plan.end) {
      const { done, value } = await reader.read();
      if (done) throw new Error("The connection closed before the whole part was read.");
      const chunkEnd = position + value.length;
      while (sample < plan.end) {
        const at = offsets[sample] + taken;
        if (at >= chunkEnd && sizes[sample] > taken) break;
        if (!taken) header();
        const take = Math.min(sizes[sample] - taken, chunkEnd - at);
        if (take > 0) {
          out.set(value.subarray(at - position, at - position + take), write);
          write += take;
          taken += take;
        }
        if (taken < sizes[sample]) break;
        sample++;
        taken = 0;
      }
      position = chunkEnd;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { data: out, mimeType: adts ? "audio/aac" : "audio/mpeg" };
}

/** The last few parsed indexes, so the parts of one file do not read the index again and again. */
const tracks = new Map<string, Promise<Mp4Track>>();

export function cachedTrack(key: string, index: { start: number; end: number }, read: ReadBytes): Promise<Mp4Track> {
  let entry = tracks.get(key);
  if (!entry) {
    entry = loadTrack(index, read);
    entry.catch(() => tracks.delete(key));
    tracks.set(key, entry);
    if (tracks.size > 2) tracks.delete(tracks.keys().next().value!);
  }
  return entry;
}
