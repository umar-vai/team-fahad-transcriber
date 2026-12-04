/** Streams microphone audio to the Python live speech server (live-stt/) and reports text as it arrives. */

export interface LiveSttHandlers {
  onPartial: (text: string) => void;
  onFinal: (text: string, start: number, end: number) => void;
}

export class LiveStt {
  private socket?: WebSocket;
  private finished?: () => void;

  constructor(private handlers: LiveSttHandlers) {}

  /** Returns null when the server is not set up, so the caller can fall back to Gemini. */
  static async available(): Promise<{ url: string; token: string } | null> {
    try {
      const response = await fetch("/api/live/token", { cache: "no-store" });
      if (!response.ok) return null;
      const data: any = await response.json();
      return data.enabled ? { url: data.url, token: data.token } : null;
    } catch {
      return null;
    }
  }

  connect(info: { url: string; token: string }): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`${info.url}${info.url.includes("?") ? "&" : "?"}token=${encodeURIComponent(info.token)}`);
      socket.binaryType = "arraybuffer";
      this.socket = socket;
      socket.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        const message = JSON.parse(event.data);
        if (message.type === "ready") resolve();
        else if (message.type === "partial") this.handlers.onPartial(message.text || "");
        else if (message.type === "final") this.handlers.onFinal(message.text || "", message.start || 0, message.end || 0);
        else if (message.type === "done") this.finished?.();
      };
      socket.onerror = () => reject(new Error("Could not reach the live speech server."));
      socket.onclose = () => {
        reject(new Error("The live speech server closed the connection."));
        this.finished?.();
      };
    });
  }

  /** Send 16 kHz mono samples (-1..1) as 16-bit PCM. */
  send(samples: Float32Array): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const pcm = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) pcm[i] = Math.max(-1, Math.min(1, samples[i])) * 32767;
    this.socket.send(pcm.buffer);
  }

  /** Ask for the last sentence and wait (up to 15 s) until the server confirms. */
  async stop(): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 15000);
      this.finished = () => {
        clearTimeout(timer);
        resolve();
      };
      socket.send("stop");
    });
    socket.close();
  }
}
