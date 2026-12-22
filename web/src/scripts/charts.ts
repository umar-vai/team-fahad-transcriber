/**
 * Small, dependency-free charts for the dashboards: a daily bar chart (one series, one hue) and 0-100 score meters.
 * Hover shows a tooltip; every chart also has its numbers in a table nearby, so nothing relies on color alone.
 */
const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const short = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
export const dayLabel = (day: string) => short.format(new Date(`${day}T00:00:00Z`));

export interface Bar {
  day: string;
  value: number;
  tip: string;
}

/** A nice round top for the y axis. */
function niceMax(v: number): number {
  if (v <= 5) return 5;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v)!;
}

export function barChart(bars: Bar[], empty = "No files in this period."): string {
  if (!bars.some((b) => b.value > 0)) return `<div class="chart-empty">${esc(empty)}</div>`;
  const max = niceMax(Math.max(...bars.map((b) => b.value)));
  const every = Math.ceil(bars.length / 8);
  return `<div class="bars" style="--n:${bars.length}">
    <div class="bars-grid"><span>${max.toLocaleString()}</span><span>${(max / 2).toLocaleString()}</span><span>0</span></div>
    <div class="bars-plot">${bars
      .map((b, i) => `<div class="bar-col" data-tip="${esc(b.tip)}" tabindex="0" aria-label="${esc(b.tip)}">
          <div class="bar" style="height:${b.value ? Math.max(2, (b.value / max) * 100) : 0}%"></div>
          <span class="bar-x">${i % every === 0 || i === bars.length - 1 ? esc(dayLabel(b.day)) : ""}</span></div>`)
      .join("")}</div></div>`;
}

const band = (v: number) => (v >= 85 ? "Excellent" : v >= 70 ? "Good" : v >= 50 ? "Needs practice" : "Poor");

/** A 0-100 score as a labelled meter. */
export function meter(label: string, value: number | null): string {
  if (value === null || value === undefined) return `<div class="meter"><div class="meter-top"><span>${esc(label)}</span><span class="muted">No score yet</span></div><div class="meter-track"></div></div>`;
  return `<div class="meter" data-tip="${esc(`${label}: ${value} of 100 (${band(value)})`)}"><div class="meter-top"><span>${esc(label)}</span><strong>${value}<small> / 100 · ${band(value)}</small></strong></div>
    <div class="meter-track"><div class="meter-fill" style="width:${value}%"></div></div></div>`;
}

/** A compact score for tables: number plus a short bar. */
export function scoreCell(value: number | null): string {
  if (value === null || value === undefined) return `<span class="muted">-</span>`;
  return `<span class="score-cell" title="${value} of 100 (${band(value)})"><b>${value}</b><i style="--w:${value}%"></i></span>`;
}

let tip: HTMLDivElement | null = null;
/** One floating tooltip for every [data-tip] element on the page. */
export function initTooltips(): void {
  if (tip) return;
  tip = document.createElement("div");
  tip.className = "chart-tip";
  tip.setAttribute("role", "tooltip");
  document.body.appendChild(tip);
  let hidAt = 0;
  const show = (el: HTMLElement) => {
    // The first tooltip fades in; the next ones, right after it, are simply there.
    if (!tip!.classList.contains("on")) tip!.classList.toggle("instant", Date.now() - hidAt < 300);
    else tip!.classList.add("instant");
    tip!.textContent = el.dataset.tip || "";
    tip!.classList.add("on");
    const r = el.getBoundingClientRect();
    const w = tip!.offsetWidth;
    tip!.style.left = `${Math.min(window.innerWidth - w - 8, Math.max(8, r.left + r.width / 2 - w / 2))}px`;
    tip!.style.top = `${Math.max(8, r.top - tip!.offsetHeight - 8)}px`;
  };
  const hide = () => {
    if (!tip!.classList.contains("on")) return;
    hidAt = Date.now();
    tip!.classList.add("instant");
    tip!.classList.remove("on");
  };
  document.addEventListener("mouseover", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-tip]");
    el ? show(el) : hide();
  });
  document.addEventListener("focusin", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-tip]");
    el ? show(el) : hide();
  });
  document.addEventListener("scroll", hide, true);
}
