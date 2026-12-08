// Audio decoding runs off the UI thread and only keeps the downsampled output.
import { decoder, type AudioData } from "@audio/decode-mp4";

self.onmessage = async ({ data }: MessageEvent<{ file?: Blob; stream?: ReadableStream<Uint8Array>; sampleRate: number }>) => {
  try {
    const { file, stream, sampleRate } = data;
    const mp4 = await decoder();
    const reader = (stream || file!.stream()).getReader();
    const parts: Float32Array[] = [];
    let length = 0;
    let phase = 0;
    let sum = 0;
    const maxSamples = sampleRate * 4 * 3600; // 4 hours keeps memory bounded

    function collect({ channelData, sampleRate: inputRate }: AudioData) {
      const frames = channelData[0]?.length;
      if (!frames) return;
      if (inputRate <= 0) throw new Error("Invalid MP4 audio sample rate.");
      const step = sampleRate / inputRate;
      const output = new Float32Array(Math.ceil(frames * step) + 1);
      let count = 0;
      for (let i = 0; i < frames; i++) {
        let mono = 0;
        for (const channel of channelData) mono += channel[i];
        mono /= channelData.length;
        // Average across each output sample's time window, even across input chunks.
        let remaining = step;
        while (phase + remaining >= 1) {
          const needed = 1 - phase;
          output[count++] = sum + mono * needed;
          remaining -= needed;
          sum = 0;
          phase = 0;
        }
        phase += remaining;
        sum += mono * remaining;
      }
      if (count) {
        parts.push(output.slice(0, count));
        length += count;
        if (length > maxSamples) throw new Error("This recording is longer than 4 hours. Split it into shorter files.");
      }
    }

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        collect(await mp4.decode(value));
      }
      collect(await mp4.flush());
    } finally {
      mp4.free();
      await reader.cancel().catch(() => {});
    }

    if (!length) throw new Error("No decodable audio track in the MP4.");
    const samples = new Float32Array(length);
    let offset = 0;
    for (const part of parts) {
      samples.set(part, offset);
      offset += part.length;
    }
    self.postMessage({ samples }, { transfer: [samples.buffer] });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
