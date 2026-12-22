/** Builds a small MP4 in memory: AAC sound pieces with picture bytes between them, and the index at the end. */
const u32 = (...values) => values.flatMap((n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const ascii = (text) => [...text].map((c) => c.charCodeAt(0));
const box = (type, ...content) => {
  const body = content.flat(Infinity);
  return [...u32(body.length + 8), ...ascii(type), ...body];
};

const RATE = 44100;
const PER_CHUNK = 10;

export function makeMp4({ samples = 100, delta = 1024, sound = true, fragmented = false, format = "mp4a" } = {}) {
  const ftyp = box("ftyp", ascii("isom"), u32(0), ascii("isom"));
  const pieces = Array.from({ length: samples }, (_, i) => Array.from({ length: 20 + (i % 5) }, (_, k) => (i * 7 + k) & 255));
  const media = [];
  const chunks = [];
  for (let i = 0; i < samples; i += PER_CHUNK) {
    media.push(...Array(50).fill(0xee)); // picture
    chunks.push(ftyp.length + 8 + media.length);
    media.push(...pieces.slice(i, i + PER_CHUNK).flat());
  }
  // AAC LC, 44.1 kHz, 1 channel.
  const settings = [0x03, 25, 0, 1, 0, 0x04, 17, 0x40, 0x15, 0, 0, 0, ...u32(0, 0), 0x05, 2, 0x12, 0x08, 0x06, 1, 2];
  const entry = box(format, Array(28).fill(0), box("esds", u32(0), settings));
  const count = fragmented ? 0 : samples;
  const table = box("stbl",
    box("stsd", u32(0, 1), entry),
    box("stts", u32(0, count ? 1 : 0), count ? u32(count, delta) : []),
    box("stsc", u32(0, count ? 1 : 0), count ? u32(1, PER_CHUNK, 1) : []),
    box("stsz", u32(0, 0, count), count ? pieces.map((p) => u32(p.length)) : []),
    box("stco", u32(0, count ? chunks.length : 0), count ? u32(...chunks) : []));
  const trak = box("trak", box("mdia",
    box("mdhd", u32(0, 0, 0, RATE, samples * delta, 0)),
    box("hdlr", u32(0, 0), ascii(sound ? "soun" : "vide"), u32(0, 0, 0)),
    box("minf", table)));
  const moov = box("moov", trak, fragmented ? box("mvex") : []);
  return { bytes: Uint8Array.from([...ftyp, ...box("mdat", media), ...moov]), pieces, duration: (samples * delta) / RATE };
}

/** The .aac file that should come out: every sound piece after its own 7 byte ADTS header. */
export function expectedAac(pieces) {
  return Uint8Array.from(pieces.flatMap((piece) => {
    const size = piece.length + 7;
    return [0xff, 0xf1, 0x50, 0x40 | (size >> 11), (size >> 3) & 255, ((size & 7) << 5) | 0x1f, 0xfc, ...piece];
  }));
}

/** Answers like a file server; `ranges: false` always sends the whole file. */
export function serveFile(bytes, headers, { ranges = true } = {}) {
  const range = ranges && new Headers(headers).get("range")?.match(/bytes=(\d+)-(\d+)?/);
  if (!range) return new Response(bytes, { headers: { "content-length": String(bytes.length), "content-type": "video/mp4" } });
  const start = Number(range[1]);
  const end = Math.min(range[2] ? Number(range[2]) + 1 : bytes.length, bytes.length);
  return new Response(bytes.slice(start, end), { status: 206, headers: { "content-range": `bytes ${start}-${end - 1}/${bytes.length}`, "content-type": "video/mp4" } });
}
