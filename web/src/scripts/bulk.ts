/** Tick several transcripts in a list, then download or delete them together (History and team transcripts). */
import { count, download, makeDocx, makeZip, safeName, speakerTranscript, toSrt, toVtt } from "./format";

const PARALLEL = 4;

/** The files of one saved transcript, as they go into a ZIP. */
export function transcriptFiles(row: any, base: string): Record<string, string | Uint8Array> {
  const segments = JSON.parse(row.segments_json || "[]");
  const timed = row.mode === "detailed" && segments.length > 0;
  const text = timed ? speakerTranscript(segments) : row.transcript;
  return {
    [`${base}.txt`]: text,
    ...(timed ? { [`${base}.srt`]: toSrt(segments), [`${base}.vtt`]: toVtt(segments) } : {}),
    [`${base}.docx`]: makeDocx(row.title || base, [["Transcript", text]]),
  };
}

/** Loads these transcripts and downloads one ZIP. Returns the names that could not be loaded, so none is missing silently. */
export async function zipTranscripts(items: { id: string; name: string }[], zipName: string, progress: (done: number) => void): Promise<string[]> {
  const rows: any[] = new Array(items.length);
  let next = 0;
  let done = 0;
  const load = async (id: string) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await fetch(`/api/history/${encodeURIComponent(id)}`).catch(() => null);
      if (response?.ok) return response.json();
      if (response && response.status < 500 && response.status !== 429) return null;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
    return null;
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
    while (next < items.length) {
      const at = next++;
      rows[at] = await load(items[at].id).catch(() => null);
      progress(++done);
    }
  }));
  const files: Record<string, string | Uint8Array> = {};
  const used = new Set<string>();
  const missing: string[] = [];
  rows.forEach((row, i) => {
    if (!row) return missing.push(items[i].name);
    const wanted = safeName(items[i].name);
    let base = wanted;
    for (let n = 2; used.has(base); n++) base = `${wanted}_${n}`;
    used.add(base);
    Object.assign(files, transcriptFiles(row, base));
  });
  if (missing.length) files["NOT INCLUDED.txt"] = `These transcripts could not be downloaded. Please try them again:\n\n${missing.join("\n")}`;
  if (missing.length < items.length) download(`${safeName(zipName)}.zip`, makeZip(files), "application/zip");
  return missing;
}

/**
 * The bar above a list. Rows are ".pick-row" with a checkbox [data-pick] (its value is the transcript id) and a
 * [data-name]. The list may be redrawn at any time: call refresh() afterwards.
 */
export function initBulkBar(list: HTMLElement, bar: HTMLElement, options: { zipName: () => string; remove?: (ids: string[]) => Promise<void> }): { refresh: () => void } {
  const toast = (message: string, kind?: "error") => (window as any).toast?.(message, kind);
  const all = bar.querySelector<HTMLInputElement>("[data-all]")!;
  const text = bar.querySelector<HTMLElement>("[data-count]")!;
  const zip = bar.querySelector<HTMLButtonElement>("[data-zip]")!;
  const remove = bar.querySelector<HTMLButtonElement>("[data-delete]");
  const boxes = () => Array.from(list.querySelectorAll<HTMLInputElement>("input[data-pick]"));
  const refresh = () => {
    const every = boxes();
    const picked = every.filter((b) => b.checked).length;
    bar.classList.toggle("hidden", !every.length);
    all.checked = picked > 0 && picked === every.length;
    all.indeterminate = picked > 0 && picked < every.length;
    text.textContent = picked ? `${count(picked, "transcript")} selected` : "Select all on this page";
    zip.disabled = !picked;
    if (remove) remove.disabled = !picked;
  };
  list.addEventListener("change", refresh);
  all.addEventListener("change", () => {
    for (const box of boxes()) box.checked = all.checked;
    refresh();
  });
  zip.addEventListener("click", async () => {
    const items = boxes().filter((b) => b.checked).map((b) => ({ id: b.value, name: b.dataset.name || "transcript" }));
    const label = zip.innerHTML;
    zip.disabled = true;
    const missing = await zipTranscripts(items, options.zipName(), (done) => (zip.textContent = `Preparing ${done} of ${items.length}…`));
    zip.innerHTML = label;
    if (missing.length) toast(`${count(missing.length, "transcript")} could not be downloaded. Please try again.`, "error");
    refresh();
  });
  remove?.addEventListener("click", async () => {
    const ids = boxes().filter((b) => b.checked).map((b) => b.value);
    if (!confirm(`Delete ${count(ids.length, "transcript")}? This cannot be undone.`)) return;
    remove.disabled = true;
    try {
      await options.remove!(ids);
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error");
    }
    refresh();
  });
  refresh();
  return { refresh };
}
