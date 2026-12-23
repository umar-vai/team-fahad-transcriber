import {
  answerIn, count,
  clock, download, makeDocx, makeZip, safeName, speakerTranscript, toSrt, toVtt,
  estimateSegments, type Result, type Segment,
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
let editing: "text" | "subs" | null = null;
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
  // Escape the parts around each match, so a search for "amp" never lands inside "&amp;".
  let html = "";
  let from = 0;
  for (const match of text.matchAll(pattern)) {
    html += `${escapeHtml(text.slice(from, match.index))}<mark>${escapeHtml(match[0])}</mark>`;
    from = match.index + match[0].length;
  }
  view.innerHTML = html + escapeHtml(text.slice(from));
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
            }<span data-line${editing === "subs" ? ' contenteditable="plaintext-only" role="textbox" aria-label="Subtitle line"' : ""}>${escapeHtml(s.text)}</span></div></div>`,
        )
        .join("")
    : `<p class="muted">No subtitle lines.</p>`;
}

// ---------- Editing ----------

const canEdit = () => Boolean(current && current.canEdit !== false && current.transcript.trim() && current.meaningState !== "loading");

function setEditing(mode: typeof editing): void {
  editing = mode;
  $("transcript-view").classList.toggle("hidden", mode === "text");
  $("find-box").classList.toggle("hidden", mode === "text");
  $("edit-text-box").classList.toggle("hidden", mode !== "text");
  $("edit-text").classList.toggle("hidden", mode !== null || !canEdit());
  $("edit-subs").classList.toggle("hidden", mode !== null || !canEdit() || !current?.segments.length || current.estimatedTimes);
  $("edit-subs-box").classList.toggle("hidden", mode !== "subs");
  if (!current) return;
  if (mode === "text") {
    const box = $("edit-text-input") as HTMLTextAreaElement;
    box.value = current.transcript;
    box.focus({ preventScroll: true });
    box.setSelectionRange(0, 0);
    box.scrollTop = 0;
  }
  renderSegments();
  if (mode === "subs") {
    const speakers = [...new Set(current.segments.map((s) => s.speaker).filter(Boolean))] as string[];
    $("edit-speakers").innerHTML = speakers
      .map((name) => `<label>${escapeHtml(name)}<input type="text" maxlength="80" data-speaker="${escapeHtml(name)}" value="${escapeHtml(name)}" /></label>`)
      .join("");
  }
}

/** Store a change in History and on screen. A result that is not saved yet only changes on screen. */
async function applyEdit(button: HTMLButtonElement, change: { transcript: string; segments?: Segment[] }): Promise<void> {
  if (!current) return;
  const result = current;
  button.disabled = true;
  try {
    if (result.historyId) {
      const response = await fetch(`/api/history/${result.historyId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(change),
      });
      const payload = (await response.json().catch(() => ({}))) as any;
      if (!response.ok) throw new Error(payload.error || "Could not save your changes.");
    }
    Object.assign(result, change);
    editing = null;
    if (current === result) showResult(result);
    (window as any).toast?.("Changes saved");
  } catch (error) {
    // The text stays in the box, so nothing typed is lost.
    (window as any).toast?.(error instanceof Error && error.message !== "Failed to fetch" ? error.message : "Could not save. Check your internet connection and press Save again.", "error");
  } finally {
    button.disabled = false;
  }
}

function saveText(button: HTMLButtonElement): void {
  if (!current) return;
  const transcript = ($("edit-text-input") as HTMLTextAreaElement).value.trim();
  if (!transcript) return (window as any).toast?.("The transcript cannot be empty. Use Delete to remove it.", "error");
  if (transcript === current.transcript) return setEditing(null);
  // Times that were only estimated from the text follow the new text. Real subtitle times stay as they are.
  const estimate = current.estimatedTimes && current.segments.length && current.duration;
  void applyEdit(button, { transcript, ...(estimate ? { segments: estimateSegments(transcript, current.duration!) } : {}) });
}

function saveSubtitles(button: HTMLButtonElement): void {
  if (!current) return;
  const names = new Map(Array.from(document.querySelectorAll<HTMLInputElement>("#edit-speakers [data-speaker]")).map((i) => [i.dataset.speaker!, i.value.trim() || i.dataset.speaker!]));
  let transcript = current.transcript;
  let cursor = 0;
  const segments: Segment[] = [];
  const lines = document.querySelectorAll<HTMLElement>("#segments-view [data-line]");
  current.segments.forEach((segment, i) => {
    const text = (lines[i]?.textContent ?? segment.text).replace(/\s+/g, " ").trim();
    // Carry the correction over to the plain transcript, where the same words stand.
    const at = transcript.indexOf(segment.text, cursor);
    if (at >= 0) {
      if (text !== segment.text) transcript = transcript.slice(0, at) + text + transcript.slice(at + segment.text.length);
      cursor = at + text.length;
    }
    if (text) segments.push({ ...segment, text, speaker: segment.speaker ? names.get(segment.speaker) || segment.speaker : segment.speaker });
  });
  if (!segments.length) return (window as any).toast?.("At least one line must stay.", "error");
  void applyEdit(button, { transcript: transcript.trim() || segments.map((s) => s.text).join("\n"), segments });
}

async function saveAgain(button: HTMLButtonElement): Promise<void> {
  const result = current;
  if (!result?.save) return;
  button.disabled = true;
  await result.save();
  button.disabled = false;
  if (!result.saveError) (window as any).toast?.("Saved in History");
  if (current === result) showResult(result);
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
  if (editing && current && current !== result && !confirm("Leave without saving your changes to the open transcript?")) return;
  current = result;
  editing = null;
  $("save-problem").classList.toggle("hidden", !result.saveError);
  $("save-problem-text").textContent = result.saveError ? `This transcript is not saved in History yet. ${result.saveError}` : "";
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
  setEditing(null);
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

function selectTab(name: string, focus = false): void {
  document.querySelectorAll<HTMLButtonElement>("#results [data-tab]").forEach((b) => {
    const on = b.dataset.tab === name;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
    if (on && focus) b.focus();
  });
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
  // Arrow keys move between the tabs, as in every other tab list.
  document.querySelector("#results [role=tablist]")?.addEventListener("keydown", (event) => {
    const key = (event as KeyboardEvent).key;
    if (key !== "ArrowRight" && key !== "ArrowLeft") return;
    const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("#results [data-tab]"));
    const at = tabs.findIndex((t) => t.getAttribute("aria-selected") === "true");
    selectTab(tabs[(at + (key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length].dataset.tab!, true);
  });
  $("edit-text").addEventListener("click", () => setEditing("text"));
  $("edit-subs").addEventListener("click", () => setEditing("subs"));
  document.querySelectorAll("#results [data-edit-cancel]").forEach((b) => b.addEventListener("click", () => setEditing(null)));
  $("edit-text-save").addEventListener("click", (e: Event) => saveText(e.currentTarget as HTMLButtonElement));
  $("edit-subs-save").addEventListener("click", (e: Event) => saveSubtitles(e.currentTarget as HTMLButtonElement));
  $("save-again").addEventListener("click", (e: Event) => void saveAgain(e.currentTarget as HTMLButtonElement));
  window.addEventListener("beforeunload", (event) => {
    if (editing || current?.saveError) event.preventDefault();
  });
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
