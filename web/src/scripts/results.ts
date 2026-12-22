import {
  answerIn, count,
  clock, download, makeDocx, makeZip, safeName, speakerTranscript, toSrt, toVtt,
  type Result,
} from "./format";

const MODE_LABELS: Record<string, string> = {
  smart: "Smart clean",
  detailed: "Subtitles + speakers",
  verbatim: "Exact verbatim",
  shayari: "Shayari transcribe",
  live: "Live voice",
  drive: "Drive folder",
};
const AI_LABELS: Record<string, string> = {
  summary: "Summary",
  explain: "Explanation",
  content: "Creator content pack",
};

let current: Result | null = null;
const $ = (id: string): any => document.getElementById(id);

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function speakerClass(name: string | null | undefined, order: Map<string, number>): string {
  if (!name) return "";
  if (!order.has(name)) order.set(name, order.size);
  return `spk spk-${order.get(name)! % 5}`;
}

/** Transcript with a [mm:ss] stamp (and speaker) per line; falls back to plain text when there are no segments. */
function timedText(result: Result): string {
  return speakerTranscript(result.segments) || result.transcript;
}

function renderTranscript(query = ""): void {
  if (!current) return;
  const view = $("transcript-view");
  const text = current.transcript || "(No speech found)";
  if (!query.trim()) {
    view.textContent = text;
    return;
  }
  const pattern = new RegExp(query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  view.innerHTML = escapeHtml(text).replace(pattern, (m) => `<mark>${m}</mark>`);
}

function renderSegments(): void {
  if (!current) return;
  const order = new Map<string, number>();
  const view = $("segments-view");
  view.innerHTML = current.segments.length
    ? current.segments
        .map(
          (s) =>
            `<div class="segment"><time>${clock(s.start)}</time><div>${
              s.speaker ? `<span class="${speakerClass(s.speaker, order)}">${escapeHtml(s.speaker)}</span>` : ""
            }${escapeHtml(s.text)}</div></div>`,
        )
        .join("")
    : `<p class="muted">No subtitle lines.</p>`;
}

async function copyFrom(button: HTMLElement, text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    answerIn(button, "Copied");
  } catch {
    answerIn(button, "Copy failed");
  }
}

function renderAiOutput(): void {
  if (!current) return;
  const box = $("ai-output");
  box.innerHTML = "";
  for (const [key, text] of Object.entries(current.extras)) {
    const label = key.startsWith("translate:") ? `Translation (${key.split(":")[1]})` : AI_LABELS[key] || key;
    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML = `<div class="row" style="justify-content:space-between;margin-bottom:8px"><h3 style="margin:0">${escapeHtml(label)}</h3>
      <div class="row"><button class="btn ghost small" data-copy type="button">Copy</button><button class="btn ghost small" data-save type="button">TXT</button></div></div>
      <div class="transcript"></div>`;
    card.querySelector(".transcript")!.textContent = text;
    card.querySelector("[data-copy]")!.addEventListener("click", (e) => copyFrom(e.currentTarget as HTMLElement, text));
    card.querySelector("[data-save]")!.addEventListener("click", () =>
      download(`${safeName(current!.title)}_${key.replace(":", "_")}.txt`, text, "text/plain;charset=utf-8"),
    );
    box.appendChild(card);
  }
}

export function showResult(result: Result): void {
  current = result;
  $("results").classList.remove("hidden");
  $("result-title").textContent = result.title;
  const chips = [MODE_LABELS[result.mode] || result.mode, result.language];
  if (result.duration) chips.push(clock(result.duration));
  chips.push(count((result.transcript.match(/\S+/g) || []).length, "word"));
  $("result-chips").innerHTML = chips.map((c) => `<span class="chip">${escapeHtml(c)}</span>`).join("");
  const note = $("result-note");
  const message =
    result.meaningState === "loading"
      ? "বাংলা অনুবাদ তৈরি হচ্ছে, কয়েক সেকেন্ডের মধ্যে নিচে যোগ হবে।"
      : result.meaningState === "failed"
        ? "বাংলা অনুবাদ আনা যায়নি। উচ্চারণ ঠিক আছে। অনুবাদের জন্য AI tools থেকে \"Translate full transcript\" ব্যবহার করতে পারেন।"
        : result.estimatedTimes && result.segments.length
          ? "Subtitle times are estimated from the text. Use the \"Subtitles + speakers\" mode for timed subtitles."
          : "";
  note.textContent = message;
  note.classList.toggle("hidden", !message);
  setHistoryId(result.historyId);
  renderTranscript(($("find") as HTMLInputElement).value);
  renderSegments();
  renderAiOutput();
}

/** Re-draw a result that changed later (shayari meaning arrived), if it is the one on screen. */
export function refreshResult(result: Result): void {
  if (current === result) showResult(result);
}

export function setHistoryId(id?: string): void {
  if (!current) return;
  current.historyId = id;
  const link = $("history-link") as HTMLAnchorElement;
  if (id) {
    link.href = `/history/${id}`;
    link.classList.remove("hidden");
  } else link.classList.add("hidden");
}

function selectTab(name: string): void {
  document.querySelectorAll<HTMLButtonElement>("#results [data-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === name)));
  document.querySelectorAll<HTMLElement>("#results [data-panel]").forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== name));
}

async function runAi(task: string, button: HTMLButtonElement): Promise<void> {
  if (!current) return;
  const target = ($("translate-target") as HTMLSelectElement).value;
  const key = task === "translate" ? `translate:${target}` : task;
  const original = button.innerHTML;
  button.style.minWidth = `${button.offsetWidth}px`;
  button.disabled = true;
  button.innerHTML = `<span class="spinner"></span>Working…`;
  try {
    const response = await fetch("/api/ai", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task, target,
        transcript: current.mode === "detailed" ? speakerTranscript(current.segments) || current.transcript : current.transcript,
        hasTimestamps: current.mode === "detailed" && current.segments.length > 0,
      }),
    });
    const payload = (await response.json()) as any;
    if (!response.ok) throw new Error(payload.error || "AI tool failed.");
    current.extras = { ...current.extras, [key]: payload.text };
    renderAiOutput();
    if (current.historyId) {
      fetch(`/api/history/${current.historyId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ extras: { [key]: payload.text } }),
      }).catch(() => {});
    }
  } catch (error) {
    (window as any).toast?.(error instanceof Error ? error.message : String(error), "error");
  } finally {
    button.disabled = false;
    button.innerHTML = original;
    button.style.minWidth = "";
  }
}

function downloadAs(kind: string): void {
  if (!current) return;
  const base = safeName(current.title);
  const timed = speakerTranscript(current.segments);
  if (kind === "txt") download(`${base}.txt`, current.transcript, "text/plain;charset=utf-8");
  if (kind === "srt") download(`${base}.srt`, toSrt(current.segments), "application/x-subrip;charset=utf-8");
  if (kind === "vtt") download(`${base}.vtt`, toVtt(current.segments), "text/vtt;charset=utf-8");
  if (kind === "speakers") download(`${base}_timestamped.txt`, timed, "text/plain;charset=utf-8");
  const extras: [string, string][] = Object.entries(current.extras).map(([k, v]) => [
    k.startsWith("translate:") ? `Translation (${k.split(":")[1]})` : AI_LABELS[k] || k, v,
  ]);
  const docx = () => makeDocx(current!.title, [["Transcript", current!.transcript], ["Timestamped transcript", current!.mode === "detailed" ? timed : ""], ...extras]);
  if (kind === "docx") download(`${base}.docx`, docx(), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  if (kind === "zip") {
    const files: Record<string, string | Uint8Array> = {
      [`${base}.txt`]: current.transcript,
      [`${base}.srt`]: toSrt(current.segments),
      [`${base}.vtt`]: toVtt(current.segments),
      [`${base}_timestamped.txt`]: timed,
      [`${base}.docx`]: docx(),
    };
    for (const [k, v] of Object.entries(current.extras)) files[`${base}_${k.replace(":", "_")}.txt`] = v;
    download(`${base}.zip`, makeZip(files), "application/zip");
  }
}

export function initResults(): void {
  document.querySelectorAll<HTMLButtonElement>("#results [data-tab]").forEach((b) => b.addEventListener("click", () => selectTab(b.dataset.tab!)));
  document.querySelectorAll<HTMLButtonElement>("#results [data-ai]").forEach((b) => b.addEventListener("click", () => runAi(b.dataset.ai!, b)));
  document.querySelectorAll<HTMLButtonElement>("#results [data-dl]").forEach((b) => b.addEventListener("click", () => downloadAs(b.dataset.dl!)));
  $("find").addEventListener("input", (e: Event) => renderTranscript((e.target as HTMLInputElement).value));
  const copyButtons: [HTMLElement, "plain" | "timed"][] = [
    [$("copy-btn"), "plain"],
    [$("copy-timed-btn"), "timed"],
    ...Array.from(document.querySelectorAll<HTMLElement>("#results [data-copy-kind]")).map(
      (b): [HTMLElement, "plain" | "timed"] => [b, b.dataset.copyKind as "plain" | "timed"],
    ),
  ];
  for (const [button, kind] of copyButtons) {
    button.addEventListener("click", () => {
      if (current) void copyFrom(button, kind === "timed" ? timedText(current) : current.transcript);
    });
  }
}
