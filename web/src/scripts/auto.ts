/** Automation page: one team's Bridge PCs, Google Drive automation and transcripts. */
import { icon } from "../lib/icons";
import { barChart, dayLabel, initTooltips, meter, scoreCell } from "./charts";
import { initBulkBar } from "./bulk";
import { initCalls, loadCalls } from "./calls";
import { count, scrollMode } from "./format";

interface Boot {
  team: { id: string; name: string; kind: string; canManage: boolean; role: string; isDefault: boolean };
  tab: string;
  modes: [string, string][];
  hasCalls: boolean;
  languages: string[];
  connected: boolean;
  problem: string;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const num = (n: unknown) => Number(n || 0).toLocaleString();
const toast = (message: string, kind?: "error") => (window as any).toast?.(message, kind);
const dateTime = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const when = (ms: number | null) => (ms ? dateTime.format(new Date(ms)) : "");
const ago = (ms: number | null) => {
  if (!ms) return "never";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 90 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : s < 7 * 86400 ? `${Math.round(s / 86400)} d ago` : `on ${new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}`;
};
const stat = (label: string, value: unknown, tone = "") => `<div class="stat ${tone}"><span>${esc(label)}</span><strong>${num(value)}</strong></div>`;
const empty = (iconName: string, title: string, text: string, extra = "") =>
  `<div class="empty"><span class="empty-icon">${icon(iconName, "lg")}</span><h3>${esc(title)}</h3><p>${text}</p>${extra}</div>`;

let boot: Boot;

async function call(path: string, method = "GET", body?: unknown) {
  const sep = path.includes("?") ? "&" : "?";
  const response = await fetch(`${path}${sep}workspace=${encodeURIComponent(boot.team.id)}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data: any = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}

function flash(kind: "ok" | "bad", message: string) {
  const box = $(kind === "ok" ? "flash-ok" : "flash-bad");
  box.querySelector("span")!.textContent = message;
  box.classList.toggle("hidden", !message);
}

// ---------- Tabs ----------

const loaded = new Set<string>();
function showTab(name: string) {
  document.querySelectorAll<HTMLButtonElement>("#auto-tabs [data-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === name)));
  document.querySelectorAll<HTMLElement>("[data-panel]").forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== name));
  const url = new URL(location.href);
  url.searchParams.set("team", boot.team.id);
  url.searchParams.set("tab", name);
  url.searchParams.delete("connected");
  url.searchParams.delete("error");
  history.replaceState(null, "", url);
  if (loaded.has(name)) return;
  loaded.add(name);
  if (name === "bridge") loadBridge();
  if (name === "drive") loadDrive();
  if (name === "transcripts") loadTranscripts(true);
  if (name === "calls") loadCalls();
  if (name === "people") loadPeople();
}

// ---------- Bridge PCs ----------

let openPc = "";
/** The chosen period: a number of days up to today, or a custom from/to. */
let period: { days: number } | { from: string; to: string } = { days: 7 };
let lastTeam: any = null;

const ONLINE_MS = 150_000;
/** Connection trouble is shown as "Offline", never as a red error message. */
const CONNECTION_RE = /no connection|could not reach|enotfound|econn|etimedout|eai_again|fetch failed|network|timed? ?out|offline|und_err/i;
const isOnline = (d: any) => Boolean(d.last_seen_at && Date.now() - d.last_seen_at < ONLINE_MS);
const versionParts = (v: string) => String(v || "0").split(".").map((n) => parseInt(n, 10) || 0);
const olderThan = (a: string, b: string) => {
  const [x, y] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  return false;
};
const minutes = (m: number) => (m >= 120 ? `${(m / 60).toFixed(m >= 600 ? 0 : 1)} h` : `${num(m)} min`);

function pcState(d: any): { online: boolean; html: string } {
  const online = isOnline(d);
  const html = !online ? `<span class="pill bad" title="Last seen ${esc(ago(d.last_seen_at))}">Offline</span>`
    : d.current_file ? `<span class="pill work">Transcribing</span>`
    : d.queue_size ? `<span class="pill warn">${num(d.queue_size)} waiting</span>`
    : `<span class="pill good">Online</span>`;
  return { online, html };
}

/** A real problem worth showing (not a connection problem, and only while the PC is online). */
const problemOf = (d: any) => (isOnline(d) && d.last_error && !CONNECTION_RE.test(d.last_error) ? String(d.last_error) : "");

function rangeQuery(): string {
  if ("from" in period) return `from=${period.from}&to=${period.to}`;
  const to = new Date(Date.now() + 6 * 3600_000);
  const from = new Date(to.getTime() - (period.days - 1) * 86_400_000);
  return `from=${from.toISOString().slice(0, 10)}&to=${to.toISOString().slice(0, 10)}`;
}

function rangeText(r: { from: string; to: string; days: number }) {
  return r.days === 1 ? dayLabel(r.from) : `${dayLabel(r.from)} to ${dayLabel(r.to)} (${r.days} days)`;
}

const rankBadge = (rank: number | null, size: number) =>
  rank ? `<span class="rank-badge${rank <= 3 ? ` top top-${rank}` : ""}" title="Rank ${rank} of ${size}">${rank <= 3 ? icon("trophy") : ""}#${rank}</span>` : "";

function statTiles(t: any, extra = "") {
  return [
    extra,
    `<div class="stat"><span>Files sent</span><strong>${num(t.sent)}</strong><small class="muted">${num(t.audio)} audio · ${num(t.video)} video</small></div>`,
    `<div class="stat good"><span>Transcribed</span><strong>${num(t.done)}</strong><small class="muted">${count(t.words, "word")}</small></div>`,
    `<div class="stat"><span>Audio length</span><strong>${minutes(t.minutes)}</strong><small class="muted">${t.recorded ? `${num(t.recorded)} from the mic recorder` : "total of transcribed files"}</small></div>`,
    `<div class="stat"><span>Speaking score</span><strong>${t.overall ?? "-"}${t.overall !== null ? `<span class="unit"> / 100</span>` : ""}</strong><small class="muted">${t.scored ? `${num(t.scored)} calls scored` : "no calls scored yet"}</small></div>`,
    `<div class="stat ${t.failed ? "bad" : ""}"><span>Failed</span><strong>${num(t.failed)}</strong><small class="muted">no audio or broken file</small></div>`,
  ].join("");
}

function renderSettings(data: any) {
  $("bridge-mode").innerHTML = boot.modes.map(([v, l]) => `<option value="${esc(v)}"${v === data.settings.mode ? " selected" : ""}>${esc(l)}</option>`).join("");
  $("bridge-language").innerHTML = boot.languages.map((n) => `<option${n === data.settings.language ? " selected" : ""}>${esc(n)}</option>`).join("");
  $("pin-state").textContent = data.pinSet ? "set (saving replaces it)" : "not set yet";
  renderJoinCode(data.joinCode);
}

/** A join code with buttons to copy it or its link. */
function codeBlock(view: { shown: string; link: string }) {
  return `<span class="pairing-code">${esc(view.shown)}</span>
    <span class="muted small-text join-link">${esc(view.link)}</span>
    <div class="row">
      <button class="btn ghost small" type="button" data-copy="${esc(view.shown)}">${icon("copy")}Copy code</button>
      <button class="btn ghost small" type="button" data-copy="${esc(view.link)}">${icon("link")}Copy link</button>
    </div>`;
}

function renderJoinCode(view: { shown: string; link: string } | null) {
  $("join-code-box").innerHTML = view
    ? `${codeBlock(view)}<div class="row"><button class="btn ghost small" type="button" id="join-code-new">${icon("refresh")}Make a new code</button><button class="btn ghost small danger" type="button" id="join-code-off">Turn off</button></div>
       <p class="field-hint">Making a new code or turning it off does not remove computers that already joined.</p>`
    : `<p class="muted small-text">No join code yet.</p><div class="row"><button class="btn" type="button" id="join-code-new">Make a join code</button></div>`;
}

function renderTeam(data: any) {
  lastTeam = data;
  const devices: any[] = data.devices || [];
  const t = data.totals;
  $("bridge-range-label").textContent = rangeText(data.range);
  $("bridge-updated").textContent = `Updated ${dateTime.format(new Date())}`;
  $("bridge-stats").innerHTML = devices.length
    ? statTiles(t, `<div class="stat"><span>Computers online</span><strong>${num(data.online)}<span class="unit"> / ${num(data.pcs)}</span></strong><small class="muted">${num(data.pcs - data.online)} offline</small></div>`)
    : "";
  $("bridge-chart").innerHTML = barChart(
    data.daily.map((d: any) => ({ day: d.day, value: d.done, tip: `${dayLabel(d.day)}: ${d.done} transcribed, ${minutes(d.minutes)}${d.failed ? `, ${d.failed} failed` : ""}${d.overall !== null ? `, score ${d.overall}` : ""}` })),
  );
  $("bridge-chart-note").textContent = `${num(t.done)} in total`;
  $("bridge-quality").innerHTML = `<div class="stack">${meter("Fluency", t.fluency)}${meter("Proficiency", t.proficiency)}${meter("Professionalism", t.professionalism)}</div>`;

  const latest = devices.map((d) => d.version).filter(Boolean).reduce((a: string, v: string) => (olderThan(a, v) ? v : a), "0");
  $("bridge-pcs").innerHTML = devices.length
    ? `<table class="table leaderboard"><thead><tr>
        <th class="r">#</th><th>Computer</th><th class="r">Sent</th><th class="r">Transcribed</th><th class="r">Minutes</th>
        <th>Fluency</th><th>Proficiency</th><th>Professional</th><th class="r">Rank score</th></tr></thead><tbody>
      ${devices.map((d) => {
        const state = pcState(d);
        const problem = problemOf(d);
        const sub = !state.online ? `Last seen ${ago(d.last_seen_at)}`
          : d.current_file ? `Now: ${esc(d.current_file)}`
          : problem ? `<span class="warn-text">${esc(problem)}</span>`
          : d.version ? `App v${esc(d.version)}` : "";
        const old = d.version && olderThan(d.version, latest) ? `<span class="chip" title="A newer Bridge version (${esc(latest)}) is available on another PC">update available</span>` : "";
        return `<tr class="clickable${d.id === openPc ? " selected" : ""}" data-open="${esc(d.id)}" tabindex="0" aria-label="Dashboard of ${esc(d.name)}">
          <td class="r">${rankBadge(d.totals.done ? d.rank : null, devices.length) || `<span class="muted">-</span>`}</td>
          <td><div class="lb-name"><strong>${esc(d.name)}</strong>${state.html}${old}</div><div class="muted small-text truncate" style="max-width:320px">${sub}</div></td>
          <td class="r num">${num(d.totals.sent)}</td>
          <td class="r num"><b>${num(d.totals.done)}</b>${d.totals.video ? `<div class="muted small-text">${num(d.totals.video)} video</div>` : ""}</td>
          <td class="r num">${num(d.totals.minutes)}</td>
          <td>${scoreCell(d.totals.fluency)}</td><td>${scoreCell(d.totals.proficiency)}</td><td>${scoreCell(d.totals.professionalism)}</td>
          <td class="r num"><b>${d.totals.done ? d.rankScore : "-"}</b></td></tr>`;
      }).join("")}</tbody></table>`
    : `<div style="padding:8px">${empty("monitor", "No computer yet", boot.team.canManage
        ? "Make a join code below. Then open the Bridge app on each PC, choose Join a team and paste the code."
        : "A manager of this team can connect computers.")}</div>`;
}

function renderPcDetail(data: any) {
  const d = data.device, t = data.totals;
  const state = pcState(d);
  const problem = problemOf(d);
  const box = $("pc-detail");
  box.classList.remove("hidden");
  const notes = [...new Set((data.files as any[]).map((f) => String(f.score_note || "")).filter(Boolean))].slice(0, 3);
  box.innerHTML = `
    <div class="card-head">
      <div class="card-title"><span class="icon-box">${icon("monitor")}</span><div>
        <h3 class="row" style="gap:8px">${esc(d.name)} ${rankBadge(t.done ? data.rank : null, data.teamSize)}</h3>
        <p>${data.rank && t.done ? `Rank ${data.rank} of ${data.teamSize} · ` : ""}${state.online ? "Online" : `Last seen ${ago(d.last_seen_at)}`}${d.version ? ` · app v${esc(d.version)}` : ""} · ${esc(rangeText(data.range))}</p></div></div>
      <div class="row">${state.html}
        ${boot.team.canManage ? `<button class="btn ghost small" type="button" data-rename="${esc(d.id)}" data-name="${esc(d.name)}">${icon("edit")}Rename</button>` : ""}
        ${d.sheet_url ? `<a class="btn ghost small" href="${esc(d.sheet_url)}" target="_blank" rel="noopener">${icon("sheet")}Sheet tab</a>` : ""}
        ${boot.team.canManage ? `<button class="btn danger small" type="button" data-remove="${esc(d.id)}" data-name="${esc(d.name)}">${icon("trash")}Remove</button>` : ""}
        <button class="btn quiet small icon-only" type="button" data-close="1" aria-label="Close">${icon("x")}</button></div>
    </div>
    <div class="card-body stack">
      ${problem ? `<div class="notice warn">${icon("alert")}<span>${esc(problem)}</span></div>` : ""}
      <div class="stats">${statTiles(t)}</div>
      <div class="grid-chart">
        <div class="card flush"><div class="card-head"><h3>Per day</h3><span class="muted small-text">${num(t.done)} transcribed</span></div><div class="card-body">${barChart(
          data.daily.map((x: any) => ({ day: x.day, value: x.done, tip: `${dayLabel(x.day)}: ${x.done} transcribed, ${minutes(x.minutes)}${x.failed ? `, ${x.failed} failed` : ""}${x.overall !== null ? `, score ${x.overall}` : ""}` })),
        )}</div></div>
        <div class="card flush"><div class="card-head"><h3>Speaking quality</h3><span class="muted small-text">${t.scored ? count(t.scored, "call") : ""}</span></div><div class="card-body stack">
          ${meter("Fluency", t.fluency)}${meter("Proficiency", t.proficiency)}${meter("Professionalism", t.professionalism)}
          ${notes.length ? `<div class="advice"><b>Latest advice</b>${notes.map((note) => `<p>${esc(note)}</p>`).join("")}</div>` : ""}
        </div></div>
      </div>
      <div class="card flush"><div class="card-head"><h3>Files</h3><span class="muted small-text">${data.files.length} shown</span></div><div class="table-wrap" style="max-height:420px;overflow:auto"><table class="table">
        <thead><tr><th>File</th><th>Status</th><th class="r">Length</th><th class="r">Words</th><th>Score</th></tr></thead><tbody>
        ${data.files.length ? data.files.map((f: any) => `<tr><td><div class="truncate" style="max-width:340px" title="${esc(f.name)}">${f.history_id && f.status === "done" ? `<a href="/history/${esc(f.history_id)}">${esc(f.name)}</a>` : esc(f.name)}</div>
            <div class="muted small-text">${esc(when(f.created_at))}${f.media_kind === "video" ? " · video" : ""}${f.source === "recorder" ? " · mic recorder" : ""}</div>${f.error ? `<div class="bad-text small-text">${esc(f.error)}</div>` : ""}${f.score_note ? `<div class="small-text" style="color:var(--text-2)">${esc(f.score_note)}</div>` : ""}</td>
          <td><span class="pill ${f.status === "done" ? "good" : "bad"}">${f.status === "done" ? "Done" : "Failed"}</span></td>
          <td class="r num">${f.duration ? minutes(Math.max(1, Math.round(f.duration / 60))) : "-"}</td><td class="r num">${num(f.words)}</td>
          <td>${f.score_overall !== null && f.score_overall !== undefined ? scoreCell(f.score_overall) : `<span class="muted small-text">${f.status !== "done" ? "-" : f.score_state === "skip" ? "too short" : f.score_state === "error" ? "-" : "scoring…"}</span>`}</td></tr>`).join("")
          : `<tr><td colspan="5" class="muted">No file in this period.</td></tr>`}
      </tbody></table></div></div>
    </div>`;
}

async function loadPc() {
  if (!openPc) {
    $("pc-detail").classList.add("hidden");
    return;
  }
  try {
    renderPcDetail(await call(`/api/bridge/stats?id=${encodeURIComponent(openPc)}&${rangeQuery()}`));
  } catch (error) {
    openPc = "";
    $("pc-detail").classList.add("hidden");
    toast((error as Error).message, "error");
  }
}

let settingsLoaded = false;
async function loadBridge() {
  try {
    if (!settingsLoaded && boot.team.canManage) {
      renderSettings(await call("/api/bridge/devices"));
      settingsLoaded = true;
    }
    renderTeam(await call(`/api/bridge/stats?${rangeQuery()}`));
    await loadPc();
  } catch (error) {
    $("bridge-pcs").innerHTML = `<p class="notice error" style="margin:16px">${esc((error as Error).message)}</p>`;
  }
}

function initBridge() {
  initTooltips();
  const range = $("bridge-range");
  range.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-days]");
    if (!b) return;
    range.querySelectorAll("button[data-days]").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
    const custom = b.dataset.days === "custom";
    $("bridge-dates").classList.toggle("hidden", !custom);
    if (custom) {
      const today = new Date(Date.now() + 6 * 3600_000).toISOString().slice(0, 10);
      const from = $<HTMLInputElement>("bridge-from"), to = $<HTMLInputElement>("bridge-to");
      if (!to.value) to.value = today;
      if (!from.value) from.value = new Date(Date.now() + 6 * 3600_000 - 29 * 86_400_000).toISOString().slice(0, 10);
      return;
    }
    period = { days: Number(b.dataset.days) };
    loadBridge();
  });
  $("bridge-apply").addEventListener("click", () => {
    const from = $<HTMLInputElement>("bridge-from").value, to = $<HTMLInputElement>("bridge-to").value;
    if (!from || !to) return toast("Choose both dates.", "error");
    period = { from, to };
    loadBridge();
  });
  const open = async (id: string) => {
    openPc = id === openPc ? "" : id;
    await loadBridge();
    if (openPc) $("pc-detail").scrollIntoView({ behavior: scrollMode(), block: "start" });
  };
  $("bridge-pcs").addEventListener("click", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-open]");
    if (row) open(row.dataset.open || "");
  });
  $("bridge-pcs").addEventListener("keydown", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-open]");
    if (row && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      open(row.dataset.open || "");
    }
  });
  $("pc-detail").addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    if (target.closest("button[data-close]")) {
      openPc = "";
      $("pc-detail").classList.add("hidden");
      if (lastTeam) renderTeam(lastTeam);
      return;
    }
    const rename = target.closest<HTMLElement>("button[data-rename]");
    if (rename) {
      const name = prompt("New name for this computer (the Bridge app shows it within a minute):", rename.dataset.name || "");
      if (!name || name.trim() === rename.dataset.name) return;
      try {
        const result = await call(`/api/bridge/stats?id=${encodeURIComponent(rename.dataset.rename || "")}`, "PATCH", { name });
        toast(`Renamed to ${result.name}.`);
        await loadBridge();
      } catch (error) {
        toast((error as Error).message, "error");
      }
      return;
    }
    const remove = target.closest<HTMLElement>("button[data-remove]");
    if (!remove || !confirm(`Remove ${remove.dataset.name}? It stops sending files until it joins again. Its transcripts stay.`)) return;
    try {
      await call(`/api/bridge/devices?id=${encodeURIComponent(remove.dataset.remove || "")}`, "DELETE");
      openPc = "";
      toast(`${remove.dataset.name} was removed.`);
      await loadBridge();
    } catch (error) {
      toast((error as Error).message, "error");
    }
  });
  document.addEventListener("click", async (e) => {
    const copy = (e.target as HTMLElement).closest<HTMLElement>("[data-copy]");
    if (copy) {
      try {
        await navigator.clipboard.writeText(copy.dataset.copy || "");
        toast("Copied.");
      } catch {
        toast("Could not copy. Select the text and copy it by hand.", "error");
      }
      return;
    }
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>("#join-code-new, #join-code-off");
    if (!button) return;
    const off = button.id === "join-code-off";
    if (off && !confirm("Turn the join code off? New computers cannot join with it any more. Computers that already joined keep working.")) return;
    if (!off && $("join-code-box").querySelector(".pairing-code") && !confirm("Make a new code? The old code stops working at once. Computers that already joined keep working.")) return;
    button.disabled = true;
    try {
      const { joinCode } = await call("/api/bridge/devices", "POST", { action: off ? "join-code-off" : "join-code" });
      renderJoinCode(joinCode);
      toast(off ? "The join code is off." : "New join code ready. Send it or its link to your staff.");
    } catch (error) {
      button.disabled = false;
      toast((error as Error).message, "error");
    }
  });
  $("invite-make").addEventListener("click", async () => {
    const box = $("invite-box");
    try {
      const { invite } = await call("/api/bridge/devices", "POST", { action: "invite" });
      box.className = "notice info stack tight";
      box.innerHTML = `<span>One-time code. It works for one computer until ${esc(when(invite.expiresAt))}.</span>${codeBlock(invite)}`;
    } catch (error) {
      box.className = "notice error";
      box.textContent = (error as Error).message;
    }
  });
  $("bridge-add").addEventListener("click", async () => {
    const input = $<HTMLInputElement>("bridge-name");
    const name = input.value.trim();
    const box = $("pairing");
    try {
      const { code, expiresAt } = await call("/api/bridge/devices", "POST", { name });
      box.className = "notice info";
      box.innerHTML = `<div class="stack tight"><span>Pairing code for <b>${esc(name)}</b>. In the Bridge app open <b>More options, Pairing code</b> and type it within ${Math.round((expiresAt - Date.now()) / 60000)} minutes. It works once.</span><span class="pairing-code">${esc(code.slice(0, 4))}-${esc(code.slice(4))}</span></div>`;
      input.value = "";
    } catch (error) {
      box.className = "notice error";
      box.textContent = (error as Error).message;
    }
  });
  $("bridge-pin-save").addEventListener("click", async () => {
    const input = $<HTMLInputElement>("bridge-pin");
    try {
      await call("/api/bridge/devices", "PATCH", { pin: input.value });
      input.value = "";
      toast("Company code saved. Type it in the Bridge app to join a computer.");
      settingsLoaded = false;
      await loadBridge();
    } catch (error) {
      toast((error as Error).message, "error");
    }
  });
  for (const field of ["mode", "language"] as const) {
    $(`bridge-${field}`).addEventListener("change", async (e) => {
      try {
        await call("/api/bridge/devices", "PATCH", { [field]: (e.target as HTMLSelectElement).value });
        toast("Saved. Computers pick up the change within a minute.");
      } catch (error) {
        toast((error as Error).message, "error");
      }
    });
  }
  // Live status while the page is open and visible.
  setInterval(() => {
    if (!document.hidden && !$("bridge-pcs").closest("[data-panel]")!.classList.contains("hidden")) loadBridge();
  }, 30_000);
}

// ---------- Google Drive ----------

type JobTab = "all" | "progress" | "finished" | "failed";
let allJobs: any[] = [];
let jobTab: JobTab = "all";
let jobPc = "";

const phase = (j: any): Exclude<JobTab, "all"> => (j.status === "queued" || j.status === "running" ? "progress" : Number(j.failed_count || 0) > 0 ? "failed" : "finished");
const inTab = (j: any, t: JobTab) => t === "all" || (t === "failed" ? Number(j.failed_count || 0) > 0 : phase(j) === t);

function renderDrive(data: any) {
  const rows: any[] = data.stats || [];
  const accounts: any[] = data.accounts || [];
  const noAccount = !accounts.length;
  $("drive-empty").classList.toggle("hidden", !noAccount);
  if (noAccount) {
    $("drive-empty").innerHTML = empty("cloud", "No Drive account connected", boot.team.canManage
      ? "Connect the Google account whose Drive holds the recordings. It only gets read-only access."
      : "A manager of this team can connect a Drive account.",
      boot.team.canManage ? `<a class="btn small" href="/auth/drive?team=${encodeURIComponent(boot.team.id)}">${icon("plus")}Connect Drive</a>` : "");
  }
  for (const id of ["drive-stats", "drive-computers-wrap", "drive-jobs-wrap"]) $(id).classList.toggle("hidden", noAccount);
  document.querySelectorAll<HTMLElement>("#drive-run, #drive-retry, #drive-dash").forEach((b) => b.toggleAttribute("disabled", noAccount));

  const sum = (key: string) => rows.reduce((total, row) => total + Number(row[key] || 0), 0);
  $("drive-stats").innerHTML = [
    stat("Computers", rows.length),
    stat("Recordings picked up", sum("picked_up")),
    stat("Transcribed", sum("done"), "good"),
    stat("Waiting", sum("waiting"), sum("waiting") ? "warn" : ""),
    stat("Failed", sum("failed"), sum("failed") ? "bad" : ""),
    stat("Transcribed today", sum("done_today")),
  ].join("");
  $("drive-today").textContent = data.today ? `Today: ${data.today}` : "";
  $("drive-computers").innerHTML = rows.length
    ? rows.map((row) => {
        const total = Number(row.picked_up || 0), ok = Number(row.done || 0), bad = Number(row.failed || 0), left = Number(row.waiting || 0);
        const pct = total ? Math.round((ok / total) * 100) : 0;
        const state = row.scan_error ? `<span class="pill bad">Drive error</span>`
          : row.open_jobs ? `<span class="pill work">Transcribing</span>`
          : left ? `<span class="pill warn">${num(left)} waiting</span>`
          : `<span class="pill good">All done</span>`;
        return `<div class="pc-card">
          <div class="pc-head"><strong title="${esc(row.name)}">${esc(row.name)}</strong>${state}</div>
          <div class="pc-big"><b>${num(ok)}</b><span>of ${num(total)} transcribed</span></div>
          <div class="progress"><div style="width:${pct}%"></div></div>
          <div class="pc-nums"><span><b>${num(left)}</b>waiting</span><span class="${bad ? "bad" : ""}"><b>${num(bad)}</b>failed</span><span><b>${num(row.done_today)}</b>today</span></div>
          <div class="pc-meta">
            ${row.scan_error ? `<span class="bad-text">${esc(row.scan_error)}</span>` : ""}
            ${row.last_scan_at ? `<span>Last scan ${esc(when(row.last_scan_at))}</span>` : ""}
          </div>
        </div>`;
      }).join("")
    : `<div class="card" style="grid-column:1/-1">${empty("monitor", "No computers found yet", "Computers appear after the first scan. Press Scan now, or wait for tonight's run.")}</div>`;
  allJobs = data.jobs || [];
  renderJobs();
  renderAccounts(data);
}

function renderJobs() {
  const scoped = allJobs.filter((j) => !jobPc || j.computer_name === jobPc);
  const tabs: [JobTab, string][] = [["all", "All"], ["progress", "In progress"], ["finished", "Finished"], ["failed", "With failures"]];
  $("job-tabs").innerHTML = tabs
    .map(([key, label]) => `<button type="button" role="tab" data-tab="${key}" aria-selected="${jobTab === key}">${label}<span class="count">${scoped.filter((j) => inTab(j, key)).length}</span></button>`)
    .join("");
  const names = [...new Set(allJobs.map((j) => String(j.computer_name)))].sort((x, y) => x.localeCompare(y));
  $("job-pc").innerHTML = `<option value="">All computers</option>` + names.map((n) => `<option value="${esc(n)}"${n === jobPc ? " selected" : ""}>${esc(n)}</option>`).join("");
  const shown = scoped.filter((j) => inTab(j, jobTab));
  $("job-list").innerHTML = shown.length
    ? shown.map((j) => {
        const total = Number(j.files || 0), ok = Number(j.done_count || 0), bad = Number(j.failed_count || 0);
        const p = phase(j);
        const pill = j.status === "queued" ? `<span class="pill warn">Waiting for a slot</span>`
          : j.status === "running" ? `<span class="pill work">Transcribing</span>`
          : bad ? `<span class="pill bad">${num(bad)} failed</span>`
          : `<span class="pill good">Finished</span>`;
        const pct = total ? Math.round((ok / total) * 100) : 0;
        return `<div class="job ${bad ? "has-bad" : p === "finished" ? "is-done" : "is-run"}">
          <div class="job-top"><div><strong>${esc(j.computer_name)}</strong> <span class="muted small-text">${esc(j.day)}</span></div>${pill}</div>
          <div class="progress"><div style="width:${pct}%"></div></div>
          <div class="job-nums"><span><b>${num(total)}</b> files</span><span><b>${num(ok)}</b> done</span>${bad ? `<span class="bad-text"><b>${num(bad)}</b> failed</span>` : ""}${j.attempts ? `<span>retried ${num(j.attempts)}×</span>` : ""}</div>
          <div class="links">
            ${j.batch_id ? `<a class="btn ghost small" href="/batches/${esc(j.batch_id)}">Details</a>` : ""}
            ${j.sheet_url ? `<a class="btn ghost small" href="${esc(j.sheet_url)}" target="_blank" rel="noopener">${icon("sheet")}Sheet</a>` : ""}
            ${j.notion_url ? `<a class="btn ghost small" href="${esc(j.notion_url)}" target="_blank" rel="noopener">Notion</a>` : ""}
          </div>
        </div>`;
      }).join("")
    : `<p class="muted">No jobs here.</p>`;
}

function renderAccounts(data: any) {
  const accounts: any[] = data.accounts || [];
  const manage = boot.team.canManage;
  const dis = manage ? "" : " disabled";
  const select = (field: string, values: [string, string][], current: string) =>
    `<select data-field="${field}"${dis}>${values.map(([v, l]) => `<option value="${esc(v)}"${v === current ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
  $("drive-accounts").innerHTML = accounts.length
    ? accounts.map((a) => `
      <section class="card flush" data-account="${esc(a.id)}">
        <div class="card-head">
          <div class="card-title"><span class="icon-box">${icon("cloud")}</span><div><h3>${esc(a.email)}</h3><p>${a.enabled ? "Nightly transcription on" : "Paused"}</p></div></div>
          <div class="row">
            ${a.sheetUrl ? `<a class="btn ghost small" href="${esc(a.sheetUrl)}" target="_blank" rel="noopener">${icon("sheet")}Open sheet</a>` : ""}
            ${manage ? `<button class="btn ghost small" type="button" data-act="check">Check folders</button><button class="btn danger small" type="button" data-act="disconnect">Disconnect</button>` : ""}
          </div>
        </div>
        <div class="card-body stack">
          <div class="grid-2">
            <label class="switch"><span>Nightly transcription<small>Scan this Drive every night at 11:50 PM</small></span><input type="checkbox" data-field="enabled"${a.enabled ? " checked" : ""}${dis} /></label>
            ${data.notionAllowed ? `<label class="switch"><span>Also save to Notion<small>Off: Google Sheets only</small></span><input type="checkbox" data-field="notion"${a.notion ? " checked" : ""}${dis} /></label>` : ""}
          </div>
          <div class="grid-2">
            <label>Output style ${select("mode", boot.modes, a.mode)}</label>
            <label>Language ${select("language", boot.languages.map((n) => [n, n]), a.language)}</label>
          </div>
          ${manage ? `
          <div class="input-group">
            <label>Spreadsheet link <span class="hint">${data.teamSheet ? "empty: the team's spreadsheet" : "required for Google Sheets"}</span>
              <input type="text" data-field="spreadsheet" value="${esc(a.spreadsheet)}" placeholder="https://docs.google.com/spreadsheets/d/..." /></label>
            <button class="btn ghost" type="button" data-act="save-sheet">Save</button>
          </div>
          <div class="input-group">
            <label>Extra folders to scan <span class="hint">links or ids, for folders inside other folders or shared with this account</span>
              <input type="text" data-field="extraFolders" value="${esc(a.extraFolders)}" placeholder="https://drive.google.com/drive/folders/..." /></label>
            <button class="btn ghost" type="button" data-act="save-folders">Save</button>
          </div>
          <p class="field-hint">Share the spreadsheet with the service account as Editor.</p>` : ""}
          <p class="small-text muted" data-note></p>
        </div>
      </section>`).join("")
    : "";
}

async function loadDrive(check = "") {
  try {
    const data = await call(check ? `/api/auto?check=1&account=${encodeURIComponent(check)}` : "/api/auto");
    renderDrive(data);
    if (check) {
      const note = document.querySelector<HTMLElement>(`[data-account="${CSS.escape(check)}"] [data-note]`);
      if (note) {
        note.textContent = data.driveError
          ? `Drive error: ${data.driveError}`
          : data.computers?.length
            ? `Found ${data.computers.length} folders: ${data.computers.map((c: any) => c.name).join(", ")}`
            : "No folders were found. If the folder is inside another folder, paste its link under Extra folders.";
      }
    }
  } catch (error) {
    $("drive-empty").classList.remove("hidden");
    $("drive-empty").innerHTML = `<p class="notice error">${esc((error as Error).message)}</p>`;
  }
}

function initDrive() {
  $("job-tabs").addEventListener("click", (e) => {
    const key = (e.target as HTMLElement).closest<HTMLElement>("button")?.dataset.tab as JobTab | undefined;
    if (key) {
      jobTab = key;
      renderJobs();
    }
  });
  $("job-pc").addEventListener("change", (e) => {
    jobPc = (e.target as HTMLSelectElement).value;
    renderJobs();
  });
  $("drive-accounts").addEventListener("click", async (e) => {
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-act]");
    const card = (e.target as HTMLElement).closest<HTMLElement>("[data-account]");
    if (!button || !card) return;
    const id = card.dataset.account || "";
    const note = card.querySelector<HTMLElement>("[data-note]")!;
    const value = (field: string) => (card.querySelector(`input[data-field="${field}"]`) as HTMLInputElement).value;
    button.disabled = true;
    try {
      switch (button.dataset.act) {
        case "check":
          note.textContent = "Checking Drive…";
          await loadDrive(id);
          break;
        case "save-sheet":
          await call("/api/auto", "PATCH", { account: id, spreadsheet: value("spreadsheet") });
          toast("Spreadsheet saved.");
          await loadDrive();
          break;
        case "save-folders":
          await call("/api/auto", "PATCH", { account: id, extraFolders: value("extraFolders") });
          toast("Folders saved. They are scanned the next time the scan runs.");
          await loadDrive();
          break;
        case "disconnect":
          if (!confirm("Disconnect this Drive account? Finished transcripts stay, waiting files are dropped.")) break;
          await call(`/api/auto?account=${encodeURIComponent(id)}`, "DELETE");
          toast("Drive account disconnected.");
          await loadDrive();
          break;
      }
    } catch (error) {
      note.textContent = (error as Error).message;
      note.classList.add("bad-text");
    } finally {
      button.disabled = false;
    }
  });
  $("drive-accounts").addEventListener("change", async (e) => {
    const input = e.target as HTMLInputElement | HTMLSelectElement;
    const card = input.closest<HTMLElement>("[data-account]");
    const field = input.dataset.field;
    if (!card || !field || !["enabled", "notion", "mode", "language"].includes(field)) return;
    const value = input instanceof HTMLInputElement && input.type === "checkbox" ? input.checked : input.value;
    try {
      await call("/api/auto", "PATCH", { account: card.dataset.account, [field]: value });
      toast("Saved.");
    } catch (error) {
      toast((error as Error).message, "error");
      loadDrive();
    }
  });
  const action = (id: string, busy: string, run: () => Promise<string>) =>
    $(id).addEventListener("click", async () => {
      const button = $<HTMLButtonElement>(id);
      const label = button.innerHTML;
      button.disabled = true;
      button.innerHTML = `<span class="spinner"></span>${busy}`;
      try {
        flash("ok", await run());
      } catch (error) {
        flash("bad", (error as Error).message);
      } finally {
        button.disabled = false;
        button.innerHTML = label;
      }
    });
  action("drive-run", "Scanning…", async () => {
    const result = await call("/api/auto", "POST");
    await loadDrive();
    return result.computers.map((c: any) => `${c.name}: ${c.newFiles < 0 ? `could not read (${c.error || "error"})` : `${c.newFiles} new of ${c.totalFiles}`}`).join(" · ") || "No computers found.";
  });
  action("drive-retry", "Restarting…", async () => {
    const result = await call("/api/auto?retry=1", "POST");
    await loadDrive();
    return result.jobs
      ? `${count(result.started, "job")} restarted now. The other ${Math.max(0, result.jobs - result.started)} follow automatically as slots free up. Broken files are skipped.`
      : "No job has failed files or rows missing from the sheet.";
  });
  action("drive-dash", "Updating…", async () => {
    const result = await call("/api/auto?dashboard=1", "POST");
    window.open(result.url, "_blank", "noopener");
    return "Sheet dashboard updated.";
  });
}

// ---------- Transcripts ----------

const SOURCE_ICON: Record<string, string> = { drive: "cloud", bridge: "monitor", smartcomm: "phone" };
let txQuery = "";
let txSource = "";
let txBefore = "";
/** Counts the searches, so a slow old answer never replaces a newer one. */
let txRun = 0;
let txBulk: { refresh: () => void } | null = null;

async function loadTranscripts(reset: boolean) {
  const list = $("tx-list");
  const more = $<HTMLButtonElement>("tx-more");
  const run = reset ? ++txRun : txRun;
  more.disabled = true;
  if (reset) {
    txBefore = "";
    list.innerHTML = `<p class="muted" style="padding:20px">Loading…</p>`;
  }
  try {
    const data = await call(`/api/auto/transcripts?q=${encodeURIComponent(txQuery)}&source=${txSource}${txBefore ? `&before=${encodeURIComponent(txBefore)}` : ""}`);
    if (run !== txRun) return;
    const items: any[] = data.items || [];
    const html = items.map((t) => `<div class="pick-row"><label class="pick"><input type="checkbox" data-pick value="${esc(t.id)}" data-name="${esc(t.title)}" /><span class="sr-only">Select ${esc(t.title)}</span></label><a class="list-item" href="/history/${esc(t.id)}">
        <span class="li-icon">${icon(SOURCE_ICON[t.source_type] || "file")}</span>
        <span class="li-main"><span class="li-title">${esc(t.title)}</span><span class="li-sub">${esc(t.source_ref || "")}</span></span>
        <span class="li-meta"><span class="chip">${t.source_type === "bridge" ? "Bridge PC" : t.source_type === "drive" ? "Drive" : t.source_type === "smartcomm" ? "Call" : esc(t.source_type)}</span><span>${esc(when(t.created_at))}</span></span>
      </a></div>`).join("");
    const filtered = txQuery || txSource;
    if (reset) list.innerHTML = html || empty("text", filtered ? "Nothing matches" : "No team transcripts yet", filtered ? "Try other words." : "Transcripts from this team's PCs and Drive accounts show up here.");
    else list.insertAdjacentHTML("beforeend", html);
    txBefore = data.next || "";
    more.classList.toggle("hidden", !data.next);
  } catch (error) {
    if (run !== txRun) return;
    if (!reset) toast((error as Error).message, "error");
    else list.innerHTML = `<p class="notice error" style="margin:16px">${esc((error as Error).message)}</p>`;
  }
  more.disabled = false;
  txBulk?.refresh();
}

// ---------- People ----------

async function loadPeople() {
  const list = $("people-list");
  try {
    const { members, me } = await call("/api/auto/members");
    list.innerHTML = members.map((m: any) => `
      <div class="member">
        <span class="avatar">${m.picture ? `<img src="${esc(m.picture)}" alt="" referrerpolicy="no-referrer" />` : esc((m.name || m.email)[0])}</span>
        <span class="m-main"><strong>${esc(m.name || m.email)}${m.email === me ? " (you)" : ""}</strong><span>${esc(m.email)} · ${m.lastLoginAt ? `last signed in ${esc(when(m.lastLoginAt))}` : "has not signed in yet"}</span></span>
        <span class="badge ${m.role === "manager" ? "accent" : ""}">${m.role === "manager" ? "Manager" : "Viewer"}</span>
        ${m.role === "viewer" ? `<button class="btn quiet small icon-only" type="button" data-remove="${esc(m.email)}" aria-label="Remove ${esc(m.email)}">${icon("x")}</button>` : ""}
      </div>`).join("") || empty("users", "Nobody here yet", "Add the people who should see this team's dashboards and transcripts.");
  } catch (error) {
    list.innerHTML = `<p class="notice error" style="margin:16px">${esc((error as Error).message)}</p>`;
  }
}

function initPeople() {
  $("people-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    try {
      const { added } = await call("/api/auto/members", "POST", Object.fromEntries(new FormData(form)));
      form.reset();
      toast(added ? `${added} ${added === 1 ? "person" : "people"} added. They sign in with that Google account.` : "They were already in this team.");
      await loadPeople();
    } catch (error) {
      toast((error as Error).message, "error");
    }
  });
  $("people-list").addEventListener("click", async (event) => {
    const email = (event.target as HTMLElement).closest<HTMLElement>("[data-remove]")?.dataset.remove;
    if (!email || !confirm(`Remove ${email} from ${boot.team.name}?`)) return;
    try {
      await call(`/api/auto/members?email=${encodeURIComponent(email)}`, "DELETE");
      toast(`${email} was removed.`);
      await loadPeople();
    } catch (error) {
      toast((error as Error).message, "error");
    }
  });
}

function initTranscripts() {
  txBulk = initBulkBar($("tx-list"), $("tx-bulk"), { zipName: () => `${boot.team.name} transcripts` });
  const pick = $("tx-search").querySelector("select")!;
  pick.addEventListener("change", () => {
    txSource = pick.value;
    loadTranscripts(true);
  });
  let timer = 0;
  const form = $<HTMLFormElement>("tx-search");
  const input = form.querySelector("input")!;
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    txQuery = input.value.trim();
    loadTranscripts(true);
  });
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      txQuery = input.value.trim();
      loadTranscripts(true);
    }, 350);
  });
  $("tx-more").addEventListener("click", () => loadTranscripts(false));
}

// ---------- Start ----------

export function initAuto(): void {
  const raw = document.getElementById("auto-boot")?.textContent;
  if (!raw || raw === "null") return;
  boot = JSON.parse(raw);
  if (!boot.team.canManage) document.querySelectorAll<HTMLElement>(".manage-only").forEach((el) => el.classList.add("hidden"));
  if (boot.connected) flash("ok", "Google Drive connected. Press Scan now to look for recordings.");
  if (boot.problem) flash("bad", boot.problem);
  $("team-select")?.addEventListener("change", (e) => {
    location.href = `/auto?team=${encodeURIComponent((e.target as HTMLSelectElement).value)}`;
  });
  document.querySelectorAll<HTMLButtonElement>("#auto-tabs [data-tab]").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab || "")));
  initBridge();
  initDrive();
  initTranscripts();
  initPeople();
  initCalls(boot.team, call);
  showTab(boot.tab);
}
