/**
 * Call insights tab of the Automation page: the SmartComm connection and the business insights of a team's calls
 * (overview, customers, sales, call backs, agents and every call).
 */
import { icon } from "../lib/icons";
import { barChart, dayLabel, initTooltips, meter, scoreCell } from "./charts";
import { count } from "./format";

type Call = (path: string, method?: string, body?: unknown) => Promise<any>;
interface Team { id: string; name: string; canManage: boolean }

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const sel = (id: string) => document.getElementById(id) as unknown as HTMLSelectElement;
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
const minutes = (m: number) => (m >= 120 ? `${(m / 60).toFixed(m >= 600 ? 0 : 1)} h` : `${num(m)} min`);
const secs = (s: number) => `${Math.floor((s || 0) / 60)}:${String(Math.round(s || 0) % 60).padStart(2, "0")}`;
/** "2026-12-07 10:21:49" as "7 Dec, 10:21". */
const calledAt = (text: string) => {
  const m = String(text || "").match(/^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})/);
  return m ? `${dayLabel(m[1])}, ${m[2]}:${m[3]}` : esc(text);
};
const pct = (v: number | null) => (v === null || v === undefined ? "-" : `${v}%`);
const empty = (iconName: string, title: string, text: string, extra = "") =>
  `<div class="empty"><span class="empty-icon">${icon(iconName, "lg")}</span><h3>${esc(title)}</h3><p>${text}</p>${extra}</div>`;

export const OUTCOME: Record<string, [string, string]> = {
  booked: ["Booked", "good"], interested: ["Interested", "work"], follow_up: ["Follow up", "warn"], not_interested: ["Not interested", "bad"],
  info_only: ["Information only", ""], complaint: ["Complaint", "bad"], other: ["Other", ""],
};
const PURPOSE: Record<string, string> = {
  new_inquiry: "New inquiry", booking: "Booking", follow_up: "Follow up", reschedule_cancel: "Reschedule or cancel", complaint: "Complaint", support: "Support", other: "Other",
};
const REASON: Record<string, string> = {
  price: "Price", location: "Location or distance", timing: "Time or schedule", trust: "Trust or doubt", family: "Must ask family",
  not_needed: "Not needed now", competitor: "Going elsewhere", unclear_info: "Information not clear", other: "Other", none: "None",
};
const SENTIMENT: Record<string, string> = { positive: "Positive", neutral: "Neutral", negative: "Unhappy" };
const PRIORITY: Record<string, [string, string]> = { high: ["Urgent", "bad"], medium: ["Soon", "warn"], low: ["Later", ""] };

const pill = (label: string, tone = "") => `<span class="pill ${tone}">${esc(label)}</span>`;
const outcomePill = (o: string | null) => (o ? pill(...(OUTCOME[o] || [o, ""])) : "");
const phone = (n: string | null) => (n ? `<a href="tel:${esc(n.replace(/[^\d+]/g, ""))}" class="num">${esc(n)}</a>` : `<span class="muted">unknown</span>`);
const historyButton = (n: string | null) => (n ? `<button class="btn ghost small" type="button" data-customer="${esc(n)}">${icon("users")}Customer history</button>` : "");
const transcriptButton = (r: any) => (r.history_id ? `<button class="btn ghost small" type="button" data-tx="${esc(r.id)}">${icon("text")}Show transcript</button>` : "");
const transcriptLink = (id: string | null) => (id ? `<a class="btn ghost small" href="/history/${esc(id)}">${icon("text")}Transcript</a>` : "");

let team: Team;
let call: Call;
let period: { days: number } | { day: string } | { from: string; to: string } = { days: 7 };
let view = "overview";
let cbDone = false;
let listQuery = "";
let listOutcome = "";
let listBefore = 0;
let last: any = null;
let busy = false;

const bdToday = () => new Date(Date.now() + 6 * 3600_000).toISOString().slice(0, 10);
const bdDay = (offset: number) => new Date(Date.now() + 6 * 3600_000 - offset * 86_400_000).toISOString().slice(0, 10);

function query(): string {
  let from: string, to: string;
  if ("from" in period) [from, to] = [period.from, period.to];
  else if ("day" in period) [from, to] = [period.day, period.day];
  else [from, to] = [bdDay(period.days - 1), bdToday()];
  const agent = sel("calls-agent").value;
  const type = sel("calls-type").value;
  return `from=${from}&to=${to}${agent ? `&agent=${encodeURIComponent(agent)}` : ""}${type ? `&type=${type}` : ""}`;
}

// ---------- Connection ----------

function renderSetup(account: any) {
  const box = $("calls-setup");
  $("calls-body").classList.toggle("hidden", !account.connected);
  $("calls-actions").classList.toggle("hidden", !account.connected || !team.canManage);
  if (!account.connected) {
    box.innerHTML = team.canManage
      ? `<section class="card stack">
          <div class="card-title"><span class="icon-box">${icon("phone")}</span><div><h3>Connect SmartComm</h3>
            <p class="muted small-text">Paste the external API key SmartComm gave you. Calls of the last 30 days are fetched right away, then every night after 12:30 AM the day before. Calls shorter than 30 seconds are skipped.</p></div></div>
          <form id="sc-connect" class="stack tight">
            <label>API key<input name="apiKey" type="password" autocomplete="off" required placeholder="SmartComm external API key" /></label>
            <details><summary class="muted small-text">SmartComm address</summary>
              <label style="margin-top:8px">Address<input name="baseUrl" type="url" value="${esc(account.defaultBaseUrl)}" /></label></details>
            <div class="row"><button class="btn" type="submit">${icon("key")}Connect</button></div>
          </form>
        </section>`
      : `<section class="card">${empty("phone", "Call insights are not set up yet", "A manager of this team connects SmartComm here. Then every call is transcribed and analyzed automatically.")}</section>`;
    box.querySelector<HTMLFormElement>("#sc-connect")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const form = e.target as HTMLFormElement;
      const button = form.querySelector("button")!;
      button.disabled = true;
      button.textContent = "Checking the key…";
      try {
        const data = new FormData(form);
        await call("/api/calls", "POST", { action: "connect", apiKey: data.get("apiKey"), baseUrl: data.get("baseUrl") });
        toast("SmartComm connected. The last 30 days are being fetched; insights fill in over the next hours.");
        await loadCalls();
      } catch (error) {
        toast((error as Error).message, "error");
        button.disabled = false;
        button.innerHTML = `${icon("key")}Connect`;
      }
    });
    return;
  }
  const c = account.counts;
  const backlog = c.queued + account.insights.waiting;
  const problems = [
    account.lastError ? `<div class="notice error">${icon("alert")}<span>${esc(account.lastError)}</span></div>` : "",
    !account.enabled ? `<div class="notice warn">${icon("alert")}<span>The nightly sync is paused.</span></div>` : "",
  ].join("");
  const failures = account.failures.length
    ? `<details><summary class="muted small-text">${count(c.failed, "call")} could not be transcribed</summary><ul class="plain-list small-text">${account.failures
        .map((f: any) => `<li><span class="num">#${esc(f.id)}</span> ${calledAt(f.called_at)} · ${esc(f.customer_mobile || "")}: <span class="muted">${esc(f.error || "")}</span></li>`).join("")}</ul></details>`
    : "";
  box.innerHTML = `<section class="card stack">
      <div class="sync-line">
        <span class="pill ${account.lastError ? "bad" : backlog ? "work" : "good"}">${account.lastError ? "Problem" : backlog ? `Working: ${count(backlog, "call")} left` : "Up to date"}</span>
        <span class="muted small-text">SmartComm key ${esc(account.keyHint)} · last fetched ${esc(ago(account.lastListAt))} · next: ${esc(account.nextList)}${account.days.pending ? ` · ${num(account.days.pending)} day(s) still to fetch` : ""}</span>
        ${account.sheetUrl ? `<a class="btn ghost small" href="${esc(account.sheetUrl)}" target="_blank" rel="noopener">${icon("sheet")}Sheet</a>` : ""}
      </div>
      <div class="sync-nums small-text">
        <span><b>${num(c.done)}</b> transcribed</span><span><b>${num(c.queued)}</b> waiting</span>
        <span><b>${num(c.skipped)}</b> skipped (short or not answered)</span><span class="${c.failed ? "bad-text" : ""}"><b>${num(c.failed)}</b> failed</span>
      </div>
      ${problems}${failures}
      ${team.canManage ? `<details class="manage-only"><summary class="muted small-text">Settings</summary>
        <div class="stack tight" style="margin-top:10px">
          <div class="grid-2">
            <label>Skip calls shorter than (seconds)<input id="sc-min" type="number" min="0" max="600" value="${esc(account.minSeconds)}" /></label>
            <label class="switch" style="align-self:end"><span>Nightly sync<small>Fetch and transcribe new calls every night</small></span><input type="checkbox" id="sc-enabled"${account.enabled ? " checked" : ""} /></label>
          </div>
          <div class="row" style="gap:8px;flex-wrap:wrap">
            <button class="btn ghost small" type="button" id="sc-save">Save settings</button>
            <button class="btn ghost small" type="button" id="sc-retry">${icon("refresh")}Retry failed</button>
            <button class="btn ghost small" type="button" id="sc-rekey">${icon("key")}Change API key</button>
            <button class="btn ghost small danger" type="button" id="sc-off">Disconnect</button>
          </div>
        </div></details>` : ""}
    </section>`;
  const act = (id: string, run: () => Promise<string | void>) =>
    box.querySelector<HTMLButtonElement>(`#${id}`)?.addEventListener("click", async (e) => {
      const b = e.currentTarget as HTMLButtonElement;
      b.disabled = true;
      try {
        const text = await run();
        if (text) toast(text);
        await loadCalls();
      } catch (error) {
        toast((error as Error).message, "error");
      } finally {
        b.disabled = false;
      }
    });
  act("sc-save", async () => {
    await call("/api/calls", "POST", { action: "settings", minSeconds: Number($<HTMLInputElement>("sc-min").value), enabled: $<HTMLInputElement>("sc-enabled").checked });
    return "Settings saved.";
  });
  act("sc-retry", async () => `${count((await call("/api/calls", "POST", { action: "retry" })).retried, "call")} will be tried again.`);
  act("sc-rekey", async () => {
    const key = prompt("Paste the new SmartComm API key");
    if (!key) return;
    await call("/api/calls", "POST", { action: "connect", apiKey: key, baseUrl: account.baseUrl });
    return "API key changed.";
  });
  act("sc-off", async () => {
    if (!confirm("Disconnect SmartComm? Calls stop being fetched. Insights and transcripts made so far are kept.")) return;
    await call("/api/calls", "POST", { action: "disconnect" });
    return "SmartComm disconnected.";
  });
}

// ---------- Blocks ----------

/** Horizontal bars: label, count and an optional note, sorted as given. */
function hbars(rows: { label: string; value: number; note?: string }[], emptyText: string): string {
  if (!rows.length) return `<p class="muted small-text">${esc(emptyText)}</p>`;
  const max = Math.max(1, ...rows.map((r) => r.value));
  return `<div class="hbars">${rows.map((r) => `<div class="hbar" data-tip="${esc(`${r.label}: ${r.value}${r.note ? ` · ${r.note}` : ""}`)}">
      <span class="hbar-label">${esc(r.label)}</span>
      <span class="hbar-track"><i style="width:${Math.max(2, (100 * r.value) / max)}%"></i></span>
      <span class="hbar-value num">${num(r.value)}${r.note ? `<small class="muted"> ${esc(r.note)}</small>` : ""}</span></div>`).join("")}</div>`;
}

const card = (title: string, sub: string, body: string, extra = "") =>
  `<section class="card flush"><div class="card-head"><div><h3>${esc(title)}</h3>${sub ? `<p>${sub}</p>` : ""}</div>${extra}</div><div class="card-body">${body}</div></section>`;

/** A short quote from a call: what was said, who and when, with a link to the transcript. */
function quotes(rows: any[], field: string, emptyText: string, badge?: (r: any) => string): string {
  if (!rows.length) return `<p class="muted small-text">${esc(emptyText)}</p>`;
  return `<ul class="quotes">${rows.map((r) => `<li>
      <p>${esc(r[field])}</p>
      <div class="quote-meta small-text muted">${badge ? badge(r) : ""}${phone(r.customer_mobile)} · ${esc(r.agent_email ? agentOf(r.agent_email) : "No agent")} · ${calledAt(r.called_at)}
        ${r.history_id ? ` · <a href="/history/${esc(r.history_id)}">Transcript</a>` : ""}</div></li>`).join("")}</ul>`;
}

const agentOf = (email: string | null) => {
  const local = String(email || "").split("@")[0];
  return local ? local.split(/[._\-+]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") : "No agent";
};

function renderStats(t: any) {
  $("calls-stats").innerHTML = [
    `<div class="stat"><span>Calls transcribed</span><strong>${num(t.transcribed)}</strong><small class="muted">${num(t.incoming)} in · ${num(t.outgoing)} out · ${minutes(t.minutes)}</small></div>`,
    `<div class="stat good"><span>Booked</span><strong>${num(t.booked)}</strong><small class="muted">${pct(t.conversion)} of analyzed calls</small></div>`,
    `<div class="stat"><span>Warm leads</span><strong>${num(t.warm)}</strong><small class="muted">interested or follow up</small></div>`,
    `<div class="stat ${t.callbacks ? "warn" : ""}"><span>To call back</span><strong>${num(t.callbacks)}</strong><small class="muted">${t.urgent ? `${num(t.urgent)} urgent` : "none urgent"}</small></div>`,
    `<div class="stat ${t.pricePct >= 30 ? "warn" : ""}"><span>Price objections</span><strong>${num(t.price)}</strong><small class="muted">${pct(t.pricePct)} of calls</small></div>`,
    `<div class="stat"><span>Agent score</span><strong>${t.agent ?? "-"}${t.agent !== null ? `<span class="unit"> / 100</span>` : ""}</strong><small class="muted">${num(t.analyzed)} calls analyzed${t.waiting ? ` · ${num(t.waiting)} waiting` : ""}</small></div>`,
  ].join("");
  const badge = $("calls-cb-count");
  badge.textContent = t.callbacks ? String(t.callbacks) : "";
  badge.classList.toggle("hidden", !t.callbacks);
}

function renderOverview(d: any) {
  const t = d.totals;
  const bars = d.daily.map((x: any) => ({ day: x.day, value: x.calls, tip: `${dayLabel(x.day)}: ${x.calls} calls, ${x.booked} booked, ${minutes(x.minutes)}` }));
  const outcomes = d.outcomes.map((o: any) => ({ label: (OUTCOME[o.key] || [o.key])[0], value: o.n, note: t.analyzed ? `${Math.round((100 * o.n) / t.analyzed)}%` : "" }));
  const hot = d.hotLeads.length
    ? `<div class="table-wrap"><table class="table"><thead><tr><th>Customer</th><th>Wants</th><th class="r">Chance</th><th>Next step</th><th></th></tr></thead><tbody>${d.hotLeads
        .map((r: any) => `<tr><td>${phone(r.customer_mobile)}${r.customer_name ? `<br><small class="muted">${esc(r.customer_name)}</small>` : ""}</td>
          <td class="wrap-cell">${esc(r.customer_need || r.summary || "")}</td><td class="r">${scoreCell(r.chance)}</td>
          <td class="wrap-cell small-text">${esc(r.next_step || "")}</td><td class="r">${transcriptLink(r.history_id)}</td></tr>`).join("")}</tbody></table></div>`
    : `<p class="muted small-text" style="padding:0 20px 20px">No unbooked customer with a high chance in this period.</p>`;
  document.querySelector<HTMLElement>('[data-cview="overview"]')!.innerHTML = `
    ${t.waiting ? `<div class="notice info">${icon("clock")}<span>${count(t.waiting, "call")} of this period are still being transcribed. The numbers grow as they finish.</span></div>` : ""}
    <div class="grid-chart">
      ${card("Calls per day", "transcribed calls; hover a day for bookings", barChart(bars, "No calls in this period."))}
      ${card("How calls ended", `${num(t.analyzed)} calls analyzed`, hbars(outcomes, "No calls analyzed yet."))}
    </div>
    <div class="grid-2">
      ${card("Most wanted services", "how often customers asked, and how many booked", hbars(d.services.slice(0, 8).map((s: any) => ({ label: s.name, value: s.calls, note: `${s.booked} booked` })), "No services mentioned yet."))}
      ${card("Why customers did not book", "main reason in calls that did not end in a booking", hbars(d.lostReasons.map((r: any) => ({ label: REASON[r.key] || r.key, value: r.n })), "No reasons found yet."))}
    </div>
    <section class="card flush"><div class="card-head"><div><h3>Hot leads</h3><p>Customers who did not book yet but are likely to (60% chance or more).</p></div></div>${hot}</section>`;
}

function renderCustomers(d: any) {
  const t = d.totals;
  const services = d.services.length
    ? `<div class="table-wrap"><table class="table"><thead><tr><th>Service</th><th class="r">Asked in</th><th class="r">Booked</th><th class="r">Conversion</th><th class="r">Avg chance</th><th class="r">Price objections</th></tr></thead><tbody>${d.services
        .map((s: any) => `<tr><td>${esc(s.name)}</td><td class="r num">${num(s.calls)}</td><td class="r num">${num(s.booked)}</td><td class="r num">${pct(s.conversion)}</td><td class="r">${scoreCell(s.chance)}</td><td class="r num ${s.price ? "warn-text" : ""}">${num(s.price)}</td></tr>`).join("")}</tbody></table></div>`
    : `<p class="muted small-text" style="padding:20px">No services mentioned yet.</p>`;
  document.querySelector<HTMLElement>('[data-cview="customers"]')!.innerHTML = `
    <section class="card flush"><div class="card-head"><div><h3>Demand by service</h3><p>Which services customers ask about most, and how well each one sells.</p></div></div>${services}</section>
    <div class="grid-2">
      ${card("Why customers call", "", hbars(d.purposes.map((p: any) => ({ label: PURPOSE[p.key] || p.key, value: p.n })), "No calls analyzed yet."))}
      ${card("Customer mood", "at the end of the call", hbars(d.sentiment.map((s: any) => ({ label: SENTIMENT[s.key] || s.key, value: s.n, note: t.analyzed ? `${Math.round((100 * s.n) / t.analyzed)}%` : "" })), "No calls analyzed yet."))}
    </div>
    <div class="grid-2">
      ${card("What customers want", `latest of ${num(t.customers)} customers`, quotes(d.needs, "customer_need", "Nothing yet.", (r) => outcomePill(r.outcome) + " "))}
      ${card("What holds customers back", "every hesitation, a call can have several", hbars(d.objections.map((o: any) => ({ label: REASON[o.key] || o.key, value: o.n })), "No objections found yet."))}
    </div>`;
}

function renderSales(d: any) {
  const t = d.totals;
  const funnel = [
    { label: "Calls analyzed", value: t.analyzed },
    { label: "Booked", value: t.booked, note: pct(t.conversion) },
    { label: "Interested or follow up", value: t.warm },
    { label: "Not interested", value: t.lost },
    { label: "Unhappy customers", value: t.unhappy },
  ];
  document.querySelector<HTMLElement>('[data-cview="sales"]')!.innerHTML = `
    <div class="stats">
      <div class="stat good"><span>Conversion</span><strong>${pct(t.conversion)}</strong><small class="muted">${num(t.booked)} of ${num(t.analyzed)} calls booked</small></div>
      <div class="stat"><span>Average chance of unbooked calls</span><strong>${t.chance ?? "-"}${t.chance !== null ? `<span class="unit">%</span>` : ""}</strong><small class="muted">how close the rest are to booking</small></div>
      <div class="stat ${t.pricePct >= 30 ? "warn" : ""}"><span>Price objections</span><strong>${pct(t.pricePct)}</strong><small class="muted">${num(t.price)} calls</small></div>
      <div class="stat"><span>Lost customers</span><strong>${num(t.lost)}</strong><small class="muted">said no in the call</small></div>
    </div>
    <div class="grid-2">
      ${card("Sales funnel", "", hbars(funnel, "No calls analyzed yet."))}
      ${card("Reasons for losing customers", "", hbars(d.lostReasons.map((r: any) => ({ label: REASON[r.key] || r.key, value: r.n })), "No reasons found yet."))}
    </div>
    <div class="grid-2">
      ${card("What customers say about the price", "latest price objections", quotes(d.priceQuotes, "price_detail", "No price objections in this period."))}
      ${card("Why customers were lost", "in their words", quotes(d.lostQuotes, "lost_detail", "Nothing yet.", (r) => pill(REASON[r.lost_reason] || r.lost_reason || "", "plain") + " "))}
    </div>
    ${card("Missed opportunities", "what the agent could have done to win the customer", quotes(d.missed, "missed_opportunity", "No missed opportunities found.", (r) => `${scoreCell(r.chance)} `))}`;
}

function renderAgents(d: any) {
  const agents = d.agents;
  const box = document.querySelector<HTMLElement>('[data-cview="agents"]')!;
  if (!agents.length) {
    box.innerHTML = `<section class="card">${empty("users", "No agent calls yet", "Agents appear here once their calls are transcribed.")}</section>`;
    return;
  }
  const selected = sel("calls-agent").value;
  const one = selected ? agents.find((a: any) => (a.email || "none") === selected) : null;
  const detail = one
    ? `<section class="card stack">
        <div class="section-head" style="margin:0"><h3>${esc(one.name)}</h3><span class="muted small-text">${esc(one.email || "")}</span></div>
        <div class="grid-2">
          <div class="stack tight">${meter("Overall", one.scores.overall)}${meter("Greeting", one.scores.greeting)}${meter("Understanding the customer", one.scores.understanding)}${meter("Service knowledge", one.scores.knowledge)}</div>
          <div class="stack tight">${meter("Selling and objections", one.scores.selling)}${meter("Politeness", one.scores.politeness)}${meter("Closing", one.scores.closing)}</div>
        </div>
        ${one.tip ? `<div class="grid-2"><div class="notice ok">${icon("check")}<span><b>Strength:</b> ${esc(one.tip.strength || "")}</span></div><div class="notice warn">${icon("sparkle")}<span><b>To improve:</b> ${esc(one.tip.improve || "")}</span></div></div>` : ""}
      </section>`
    : "";
  const calls = one
    ? `<section class="card flush">
        <div class="card-head"><div><h3>Calls of ${esc(one.name)}</h3><p>Every call this agent had in the period, with what was said. Open a call for its transcript and the customer's history.</p></div></div>
        <div id="ag-list"><p class="muted" style="padding:20px">Loading…</p></div>
        <div class="row" style="padding:12px 16px"><button class="btn ghost small hidden" type="button" id="ag-more">Show more</button></div>
      </section>`
    : "";
  box.innerHTML = `${detail}${calls}
    <section class="card flush">
      <div class="card-head"><div><h3>Agent leaderboard</h3><p>Ranked 50% on how they handle calls (average score) and 50% on results (conversion). Click an agent for their own scores.</p></div></div>
      <div class="table-wrap"><table class="table"><thead><tr><th>#</th><th>Agent</th><th class="r">Calls</th><th class="r">Talk time</th><th class="r">Booked</th><th class="r">Conversion</th>
        <th class="r">Score</th><th class="r">Selling</th><th class="r">Call backs</th><th>Advice</th></tr></thead>
      <tbody>${agents.map((a: any) => `<tr class="clickable${(a.email || "none") === selected ? " selected" : ""}" data-agent="${esc(a.email || "none")}" tabindex="0">
        <td>${a.analyzed ? `<span class="rank-badge${a.rank <= 3 ? ` top top-${a.rank}` : ""}">${a.rank <= 3 ? icon("trophy") : ""}#${a.rank}</span>` : ""}</td>
        <td><b>${esc(a.name)}</b><br><small class="muted">${esc(a.email || "calls without an agent")}</small></td>
        <td class="r num">${num(a.calls)}</td><td class="r num">${minutes(a.minutes)}</td><td class="r num">${num(a.booked)}</td><td class="r num">${pct(a.conversion)}</td>
        <td class="r">${scoreCell(a.scores.overall)}</td><td class="r">${scoreCell(a.scores.selling)}</td>
        <td class="r num ${a.callbacks ? "warn-text" : ""}">${num(a.callbacks)}</td><td class="wrap-cell small-text">${esc(a.tip?.improve || "")}</td></tr>`).join("")}</tbody></table></div>
    </section>`;
  if (one) {
    agentBefore = 0;
    loadAgentCalls(true);
  }
}

let agentBefore = 0;
async function loadAgentCalls(reset: boolean) {
  const list = document.getElementById("ag-list");
  if (!list) return;
  try {
    const data = await call(`/api/calls/list?${query()}${agentBefore ? `&before=${agentBefore}` : ""}`);
    const html = data.items.map(callItem).join("");
    if (reset) list.innerHTML = html || `<div style="padding:8px">${empty("phone", "No calls", "This agent had no calls in this period.")}</div>`;
    else list.insertAdjacentHTML("beforeend", html);
    if (data.items.length) agentBefore = data.items[data.items.length - 1].called_ms;
    document.getElementById("ag-more")?.classList.toggle("hidden", !data.more);
  } catch (error) {
    list.innerHTML = `<p class="notice error" style="margin:16px">${esc((error as Error).message)}</p>`;
  }
}

// ---------- Transcripts and customer history ----------

async function toggleTranscript(id: string, button: HTMLButtonElement) {
  const box = document.querySelector<HTMLElement>(`[data-tx-box="${CSS.escape(id)}"]`);
  if (!box) return;
  if (!box.classList.contains("hidden")) {
    box.classList.add("hidden");
    button.innerHTML = `${icon("text")}Show transcript`;
    return;
  }
  if (!box.dataset.loaded) {
    box.textContent = "Loading…";
    box.classList.remove("hidden");
    try {
      const { transcript } = await call(`/api/calls/list?view=transcript&id=${encodeURIComponent(id)}`);
      box.textContent = transcript || "No words in this transcript.";
      box.dataset.loaded = "1";
    } catch (error) {
      box.textContent = (error as Error).message;
      return;
    }
  }
  box.classList.remove("hidden");
  button.innerHTML = `${icon("text")}Hide transcript`;
}

function customerDialog(): HTMLDialogElement {
  let dialog = document.getElementById("customer-dialog") as HTMLDialogElement | null;
  if (dialog) return dialog;
  document.body.insertAdjacentHTML("beforeend", `<dialog class="modal wide" id="customer-dialog">
      <div class="card-head"><div><h3 id="cu-title">Customer history</h3><p id="cu-sub"></p></div>
        <button class="btn ghost small" type="button" id="cu-close">Close</button></div>
      <div id="cu-list" class="customer-list"></div>
    </dialog>`);
  dialog = document.getElementById("customer-dialog") as HTMLDialogElement;
  dialog.querySelector("#cu-close")!.addEventListener("click", () => dialog!.close());
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog!.close();
    clickInCalls(e);
  });
  return dialog;
}

async function openCustomer(mobile: string) {
  const dialog = customerDialog();
  $("cu-title").textContent = mobile;
  $("cu-sub").textContent = "Loading…";
  $("cu-list").innerHTML = "";
  if (!dialog.open) dialog.showModal();
  try {
    const d = await call(`/api/calls/list?view=customer&mobile=${encodeURIComponent(mobile)}`);
    $("cu-title").innerHTML = `${phone(d.mobile)}${d.name ? ` <span class="muted">· ${esc(d.name)}</span>` : ""}`;
    $("cu-sub").textContent = d.calls
      ? `${count(d.calls, "call")}, ${secs(d.seconds)} talk time, first call ${d.first ? String(d.first).slice(0, 10) : "-"}. Talked with: ${d.agents.join(", ")}.${d.booked ? " Has booked." : ""}`
      : "No transcribed calls with this number yet.";
    // Newest first; each call opens to its insights, transcript and agent.
    $("cu-list").innerHTML = d.items.map((r: any) => callItem(r).replace(historyButton(r.customer_mobile), "")).join("");
  } catch (error) {
    $("cu-sub").textContent = (error as Error).message;
  }
}

function clickInCalls(e: Event) {
  const target = e.target as HTMLElement;
  const tx = target.closest<HTMLButtonElement>("button[data-tx]");
  if (tx) {
    e.preventDefault();
    toggleTranscript(tx.dataset.tx || "", tx);
    return;
  }
  const customer = target.closest<HTMLButtonElement>("button[data-customer]");
  if (customer) {
    e.preventDefault();
    openCustomer(customer.dataset.customer || "");
  }
}

function fillAgents(agents: any[]) {
  const select = sel("calls-agent");
  const current = select.value;
  const known = new Set([...select.options].map((o) => o.value));
  for (const a of agents) {
    const value = a.email || "none";
    if (!known.has(value)) select.insertAdjacentHTML("beforeend", `<option value="${esc(value)}">${esc(a.name)}</option>`);
  }
  select.value = current;
}

// ---------- Call backs and call list ----------

async function loadCallbacks() {
  const box = $("cb-list");
  try {
    const { items } = await call(`/api/calls/list?view=callbacks&${query()}${cbDone ? "&done=1" : ""}`);
    box.innerHTML = items.length
      ? `<table class="table"><thead><tr><th></th><th>Customer</th><th>Priority</th><th>Why call</th><th class="r">Chance</th><th>Agent</th><th>Call</th><th></th></tr></thead><tbody>${items
          .map((r: any) => `<tr>
            <td><input type="checkbox" data-cb="${esc(r.id)}" aria-label="Called back"${r.callback_done ? " checked" : ""} /></td>
            <td>${phone(r.customer_mobile)}${r.customer_name ? `<br><small class="muted">${esc(r.customer_name)}</small>` : ""}${Number(r.customer_calls) > 1 ? `<br><small class="muted">${num(r.customer_calls)} calls</small>` : ""}</td>
            <td>${pill(...(PRIORITY[r.callback_priority] || ["Soon", "warn"]))}</td>
            <td class="wrap-cell"><b>${esc(r.callback_reason || r.next_step || "")}</b><br><small class="muted">${esc(r.customer_need || r.summary || "")}</small></td>
            <td class="r">${scoreCell(r.chance)}</td><td>${esc(agentOf(r.agent_email))}</td>
            <td class="small-text">${calledAt(r.called_at)}<br>${outcomePill(r.outcome)}${r.callback_done ? `<br><small class="muted">done ${esc(when(r.callback_done_at))}</small>` : ""}</td>
            <td class="r">${transcriptLink(r.history_id)}${historyButton(r.customer_mobile)}</td></tr>`).join("")}</tbody></table>`
      : `<div style="padding:8px">${empty("check", cbDone ? "Nothing ticked off yet" : "No one to call back", cbDone ? "Calls you tick as done show up here." : "Customers who need another call show up here after their call is analyzed.")}</div>`;
  } catch (error) {
    box.innerHTML = `<p class="notice error" style="margin:16px">${esc((error as Error).message)}</p>`;
  }
}

function callItem(r: any): string {
  const waiting = r.state === "queued" || r.state === "running";
  const status = r.state === "failed" ? pill("Failed", "bad") : waiting ? pill("Waiting", "work") : r.insight_state === "done" ? outcomePill(r.outcome) : pill("Analyzing", "work");
  const detail = r.insight_state === "done"
    ? `<div class="call-detail small-text">
        ${r.customer_need ? `<p><b>Wants:</b> ${esc(r.customer_need)}</p>` : ""}
        ${r.services?.length ? `<p><b>Services:</b> ${r.services.map((s: string) => `<span class="chip">${esc(s)}</span>`).join(" ")}</p>` : ""}
        ${r.price_objection ? `<p><b>Price:</b> ${esc(r.price_detail || "the customer objected to the price")}</p>` : ""}
        ${r.lost_detail ? `<p><b>Why not booked:</b> ${esc(r.lost_detail)}</p>` : ""}
        ${r.callback ? `<p><b>Call back${r.callback_done ? " (done)" : ""}:</b> ${esc(r.callback_reason || "")}</p>` : ""}
        ${r.next_step ? `<p><b>Next step:</b> ${esc(r.next_step)}</p>` : ""}
        ${r.missed_opportunity ? `<p><b>Missed:</b> ${esc(r.missed_opportunity)}</p>` : ""}
        <p><b>Agent ${r.agent_overall ?? "-"} / 100:</b> ${esc(r.agent_improve || "")}</p>
      </div>`
    : r.error ? `<div class="call-detail small-text muted">${esc(r.error)}</div>` : "";
  return `<details class="call-item">
      <summary>
        <span class="li-icon">${icon("phone")}</span>
        <span class="li-main"><span class="li-title">${phone(r.customer_mobile)} ${r.customer_name ? `<span class="muted">· ${esc(r.customer_name)}</span>` : ""}</span>
          <span class="li-sub">${esc(r.summary || (waiting ? "Will be transcribed soon." : ""))}</span></span>
        <span class="li-meta">${status}${r.chance !== null && r.chance !== undefined && r.outcome !== "booked" ? `<span class="muted small-text">${r.chance}%</span>` : ""}
          <span class="small-text muted">${r.call_type === "outgoing" ? "Out" : "In"} · ${secs(r.duration)} · ${esc(r.agent)} · ${calledAt(r.called_at)}</span></span>
      </summary>
      ${detail}
      <div class="row" style="padding:0 16px 14px;gap:8px;flex-wrap:wrap">${transcriptButton(r)}${transcriptLink(r.history_id)}${historyButton(r.customer_mobile)}</div>
      <pre class="call-transcript hidden" data-tx-box="${esc(r.id)}"></pre>
    </details>`;
}

async function loadList(reset: boolean) {
  const list = $("cl-list");
  if (reset) {
    listBefore = 0;
    list.innerHTML = `<p class="muted" style="padding:20px">Loading…</p>`;
  }
  try {
    const data = await call(`/api/calls/list?${query()}&q=${encodeURIComponent(listQuery)}&outcome=${encodeURIComponent(listOutcome)}${listBefore ? `&before=${listBefore}` : ""}`);
    const html = data.items.map(callItem).join("");
    if (reset) list.innerHTML = html || empty("phone", "No calls", listQuery || listOutcome ? "Nothing matches. Try other words or another outcome." : "No calls in this period.");
    else list.insertAdjacentHTML("beforeend", html);
    if (data.items.length) listBefore = data.items[data.items.length - 1].called_ms;
    $("cl-more").classList.toggle("hidden", !data.more);
  } catch (error) {
    list.innerHTML = `<p class="notice error" style="margin:16px">${esc((error as Error).message)}</p>`;
  }
}

// ---------- Loading ----------

function showView(name: string) {
  view = name;
  document.querySelectorAll<HTMLButtonElement>("#calls-views [data-view]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.view === name)));
  document.querySelectorAll<HTMLElement>("[data-cview]").forEach((p) => p.classList.toggle("hidden", p.dataset.cview !== name));
  if (name === "callbacks") loadCallbacks();
  if (name === "list") loadList(true);
}

function rangeLabel(r: { from: string; to: string; days: number }) {
  return r.days === 1 ? dayLabel(r.from) : `${dayLabel(r.from)} to ${dayLabel(r.to)} (${r.days} days)`;
}

export async function loadCalls(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const data = await call(`/api/calls?${query()}`);
    renderSetup(data.account);
    last = data.insights;
    if (last) {
      $("calls-range-label").textContent = rangeLabel(last.range);
      fillAgents(last.agents);
      renderStats(last.totals);
      renderOverview(last);
      renderCustomers(last);
      renderSales(last);
      renderAgents(last);
      if (view === "callbacks") loadCallbacks();
      if (view === "list") loadList(true);
    }
  } catch (error) {
    $("calls-setup").innerHTML = `<p class="notice error">${esc((error as Error).message)}</p>`;
  } finally {
    busy = false;
  }
}

export function initCalls(t: Team, api: Call): void {
  team = t;
  call = api;
  if (!$("calls-range")) return;
  initTooltips();
  const range = $("calls-range");
  range.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-days]");
    if (!b) return;
    range.querySelectorAll("button[data-days]").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
    const custom = b.dataset.days === "custom";
    $("calls-dates").classList.toggle("hidden", !custom);
    if (custom) {
      const from = $<HTMLInputElement>("calls-from"), to = $<HTMLInputElement>("calls-to");
      if (!to.value) to.value = bdToday();
      if (!from.value) from.value = bdDay(29);
      return;
    }
    period = b.dataset.days === "y" ? { day: bdDay(1) } : { days: Number(b.dataset.days) };
    loadCalls();
  });
  $("calls-apply").addEventListener("click", () => {
    const from = $<HTMLInputElement>("calls-from").value, to = $<HTMLInputElement>("calls-to").value;
    if (!from || !to) return toast("Choose both dates.", "error");
    period = { from, to };
    loadCalls();
  });
  $("calls-agent").addEventListener("change", () => loadCalls());
  $("calls-type").addEventListener("change", () => loadCalls());
  $("calls-views").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-view]");
    if (b) showView(b.dataset.view || "overview");
  });
  // Agents: click a row to see that agent's scores (and filter everything to them).
  const pickAgent = (row: HTMLElement | null) => {
    if (!row) return;
    const select = sel("calls-agent");
    select.value = select.value === row.dataset.agent ? "" : row.dataset.agent || "";
    loadCalls();
  };
  const agents = document.querySelector<HTMLElement>('[data-cview="agents"]')!;
  agents.addEventListener("click", (e) => pickAgent((e.target as HTMLElement).closest<HTMLElement>("[data-agent]")));
  agents.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      const row = (e.target as HTMLElement).closest<HTMLElement>("[data-agent]");
      if (row) {
        e.preventDefault();
        pickAgent(row);
      }
    }
  });
  // Show transcript and Customer history buttons anywhere in the Call insights tab.
  $("calls-body").addEventListener("click", clickInCalls);
  agents.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("#ag-more")) loadAgentCalls(false);
  });
  $("cb-tabs").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-done]");
    if (!b) return;
    cbDone = b.dataset.done === "1";
    $("cb-tabs").querySelectorAll("button").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
    loadCallbacks();
  });
  $("cb-list").addEventListener("change", async (e) => {
    const box = (e.target as HTMLElement).closest<HTMLInputElement>("input[data-cb]");
    if (!box) return;
    try {
      await call("/api/calls/list", "PATCH", { id: Number(box.dataset.cb), done: box.checked });
      toast(box.checked ? "Marked as called back." : "Opened again.");
      box.closest("tr")?.remove();
      if (last) {
        last.totals.callbacks = Math.max(0, last.totals.callbacks + (box.checked ? -1 : 1));
        renderStats(last.totals);
      }
    } catch (error) {
      box.checked = !box.checked;
      toast((error as Error).message, "error");
    }
  });
  let timer = 0;
  const form = $<HTMLFormElement>("cl-search");
  const input = form.querySelector("input")!;
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    listQuery = input.value.trim();
    loadList(true);
  });
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      listQuery = input.value.trim();
      loadList(true);
    }, 350);
  });
  $("cl-outcome").addEventListener("change", (e) => {
    listOutcome = (e.target as HTMLSelectElement).value;
    loadList(true);
  });
  $("cl-more").addEventListener("click", () => loadList(false));
  $("calls-sync").addEventListener("click", async (e) => {
    const b = e.currentTarget as HTMLButtonElement;
    b.disabled = true;
    const label = b.innerHTML;
    b.textContent = "Syncing…";
    try {
      const r = await call("/api/calls", "POST", { action: "sync" });
      toast(`Today so far: ${count(r.today, "recorded call")}, ${num(r.added)} new. ${num(r.result.done)} transcribed now; the rest follow every 5 minutes.`);
      await loadCalls();
    } catch (error) {
      toast((error as Error).message, "error");
    } finally {
      b.disabled = false;
      b.innerHTML = label;
    }
  });
}
