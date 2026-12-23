/** Admin Pricing page: edit plans and choose which plan each person is on. */
import { icon } from "../lib/icons";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const toast = (message: string, kind?: "error") => (window as any).toast?.(message, kind);
const date = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });

let data: any = null;
let filter = "";

async function call(path: string, method = "GET", body?: unknown) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result: any = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Something went wrong.");
  return result;
}

function price(amount: number | null, currency: string): string {
  if (amount === null || amount === undefined) return "Custom";
  const symbol = data.currencies[currency]?.symbol ?? `${currency} `;
  return `${symbol}${Number(amount).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

const minutes = (m: number | null) => (m === null || m === undefined ? "Unlimited" : `${Number(m).toLocaleString()} min`);
const defaultPlan = () => data.plans.find((p: any) => p.is_default) || null;
const isAdminEmail = (email: string) => (data.admins || []).includes(email);
const SOON = 7 * 86_400_000;
/** This person's own plan ends within a week (or ended in the last week). */
const endsSoon = (a: any) => Boolean(a?.expires_at) && Math.abs(a.expires_at - Date.now()) < SOON;
const isoDay = (at: number) => new Date(at + 6 * 3600_000).toISOString().slice(0, 10);
const planById = (id: string) => data.plans.find((p: any) => p.id === id) || null;

/** Everyone on the people table: signed-in users plus assigned emails that never signed in. */
function people() {
  const byEmail = new Map<string, any>();
  for (const u of data.users) byEmail.set(u.email, { ...u, assignment: null });
  for (const a of data.assignments) {
    const row = byEmail.get(a.email) || { email: a.email, name: a.name, picture: a.picture, lastLoginAt: a.last_login_at, minutes: 0 };
    byEmail.set(a.email, { ...row, assignment: a });
  }
  return [...byEmail.values()];
}

function currentPlan(person: any) {
  const a = person.assignment;
  if (a && (!a.expires_at || a.expires_at > Date.now())) return planById(a.plan_id);
  return defaultPlan();
}

function render() {
  const all = people();
  const paid = all.filter((p) => { if (isAdminEmail(p.email)) return false; const plan = currentPlan(p); return plan && (plan.price_monthly ?? 1) > 0; }).length;
  $("plan-stats").innerHTML = [
    ["Plans", data.plans.length],
    ["On the home page", data.plans.filter((p: any) => p.is_public).length],
    ["People", all.length],
    ["On a paid plan", paid],
    ["Ending this week", all.filter((p) => endsSoon(p.assignment)).length],
  ].map(([label, value]) => `<div class="stat"><span>${label}</span><strong>${Number(value).toLocaleString()}</strong></div>`).join("");

  const limits = $<HTMLInputElement>("limits-switch");
  limits.checked = data.limits;
  limits.disabled = false;
  const over = all.filter((p) => { const quota = currentPlan(p)?.minutes_month ?? null; return !isAdminEmail(p.email) && quota !== null && (p.minutes || 0) >= quota; }).length;
  const overText = `${over} ${over === 1 ? "person has" : "people have"} used all of this month's minutes`;
  $("limits-note").textContent = data.limits
    ? `On: when the minutes are used up, new recordings do not start until next month or a bigger plan. ${overText}. Teams and admins have no limit.`
    : `Off: people see their usage, but nobody is stopped. ${overText} and would be stopped if you switch this on.`;

  $("requests-card").classList.toggle("hidden", !data.requests.length);
  $("request-list").innerHTML = data.requests.map((r: any) => {
    const plan = planById(r.plan_id);
    const cost = plan ? (r.period === "year" && plan.price_yearly ? `${price(plan.price_yearly, plan.currency)} a year` : plan.price_monthly === null ? "price to agree" : `${price(plan.price_monthly, plan.currency)} a month`) : "this plan was deleted";
    return `
    <div class="request">
      <span class="avatar">${r.picture ? `<img src="${esc(r.picture)}" alt="" referrerpolicy="no-referrer" />` : esc((r.name || r.email)[0])}</span>
      <span class="m-main">
        <strong>${esc(r.name || r.email)} asked for ${esc(plan?.name || r.plan_id)}</strong>
        <span class="muted">${esc(cost)} · ${esc(date.format(new Date(r.created_at)))}</span>
        <span><a href="mailto:${esc(r.email)}">${esc(r.email)}</a>${r.phone ? ` · <a href="tel:${esc(r.phone.replace(/[^+\d]/g, ""))}">${esc(r.phone)}</a>` : ""}</span>
        ${r.message ? `<span>"${esc(r.message)}"</span>` : ""}
      </span>
      <span class="row" style="gap:6px">
        <button class="btn quiet small" type="button" data-decline="${esc(r.id)}">Decline</button>
        <button class="btn small" type="button" data-approve="${esc(r.id)}"${plan ? "" : " disabled"}>${icon("check")}Accept</button>
      </span>
    </div>`;
  }).join("");

  $("plan-list").innerHTML = data.plans.map((p: any) => {
    const count = all.filter((person) => currentPlan(person)?.id === p.id).length;
    const features = String(p.features || "").split("\n").filter(Boolean);
    return `
    <article class="plan-admin${p.highlighted ? " featured" : ""}">
      <div class="row between" style="align-items:flex-start">
        <div><h3>${esc(p.name)}</h3><p class="muted small-text">${esc(p.tagline || "")}</p></div>
        <div class="chips">
          ${p.is_default ? '<span class="badge accent">Default</span>' : ""}
          ${p.highlighted ? '<span class="badge info">Most popular</span>' : ""}
          ${p.is_public ? "" : '<span class="badge warn">Hidden</span>'}
        </div>
      </div>
      <div class="plan-admin-price"><strong>${esc(price(p.price_monthly, p.currency))}</strong>${p.price_monthly === null ? "" : "<span>/month</span>"}</div>
      <p class="small-text muted">${p.minutes_month === null ? "Unlimited minutes" : `${esc(minutes(p.minutes_month))} a month`}${p.price_yearly ? ` · ${esc(price(p.price_yearly, p.currency))} a year` : ""}</p>
      <ul class="plan-admin-features">${features.slice(0, 4).map((f) => `<li>${icon("check", "sm")}${esc(f)}</li>`).join("")}${features.length > 4 ? `<li class="muted">+${features.length - 4} more</li>` : ""}</ul>
      <div class="plan-admin-foot">
        <span class="small-text muted">${count} ${count === 1 ? "person" : "people"}</span>
        <div class="row" style="gap:6px;justify-content:flex-end">
          ${p.is_default ? "" : `<button class="btn quiet small" type="button" data-default="${esc(p.id)}" title="Everyone without their own plan gets this plan">Make default</button>`}
          <button class="btn ghost small" type="button" data-edit="${esc(p.id)}">${icon("settings")}Edit</button>
          ${p.is_default ? "" : `<button class="btn danger small icon-only" type="button" data-delete="${esc(p.id)}" aria-label="Delete ${esc(p.name)}">${icon("trash")}</button>`}
        </div>
      </div>
    </article>`;
  }).join("") || '<p class="muted">No plans yet. Press "New plan".</p>';

  const options = (selected: string | null) =>
    data.plans.map((p: any) => `<option value="${esc(p.id)}"${p.id === selected ? " selected" : ""}>${esc(p.name)}${p.is_default ? " (default)" : ""}</option>`).join("");
  $("assign-plan").innerHTML = options(data.plans.find((p: any) => !p.is_default)?.id || null);

  const q = filter.toLowerCase();
  const rows = all.filter((p) => !q || p.email.includes(q) || String(p.name || "").toLowerCase().includes(q));
  const body = ($("people-table") as HTMLTableElement).tBodies[0];
  body.innerHTML = rows.map((person) => {
    const admin = isAdminEmail(person.email);
    const plan = currentPlan(person);
    const a = person.assignment;
    const expired = a?.expires_at && a.expires_at <= Date.now();
    const quota = admin ? null : plan?.minutes_month ?? null;
    const used = person.minutes || 0;
    const pct = quota ? Math.min(100, Math.round((used / quota) * 100)) : 0;
    return `
    <tr>
      <td>
        <div class="row" style="gap:10px;flex-wrap:nowrap">
          <span class="avatar">${person.picture ? `<img src="${esc(person.picture)}" alt="" referrerpolicy="no-referrer" />` : esc((person.name || person.email)[0])}</span>
          <span style="display:grid;min-width:0"><strong class="truncate">${esc(person.name || person.email)}</strong><span class="muted small-text truncate">${esc(person.email)}${person.lastLoginAt ? "" : " · not signed in yet"}</span>${a?.note ? `<span class="muted small-text truncate">${esc(a.note)}</span>` : ""}</span>
        </div>
      </td>
      <td>${admin ? '<span class="badge accent">Admin</span> <span class="muted small-text">no limits</span>' : `
        <select data-person="${esc(person.email)}" aria-label="Plan of ${esc(person.email)}" style="min-width:150px">
          ${a ? "" : `<option value="" selected>${esc(defaultPlan()?.name || "Default")} (default)</option>`}
          ${options(a && !expired ? a.plan_id : null)}
        </select>
        ${expired ? '<div class="small-text" style="color:var(--warn)">Plan ended, back on default</div>' : ""}`}
      </td>
      <td style="min-width:150px">
        <div class="small-text num">${used.toLocaleString()} / ${esc(minutes(quota))}</div>
        ${quota ? `<div class="progress" style="height:5px;margin-top:4px"><div style="width:${pct}%;${pct >= 100 ? "background:var(--bad)" : ""}"></div></div>` : ""}
      </td>
      <td class="small-text">${a?.expires_at ? `${esc(date.format(new Date(a.expires_at)))}${endsSoon(a) && !expired ? ' <span class="badge warn">Soon</span>' : ""}` : '<span class="muted">Never</span>'}</td>
      <td class="r">${a ? `<button class="btn quiet small" type="button" data-unassign="${esc(person.email)}" title="Back to the default plan">Reset</button>` : ""}</td>
    </tr>`;
  }).join("") || '<tr><td colspan="5" class="muted">Nobody matches.</td></tr>';
}

async function load() {
  data = await call("/api/admin/plans");
  render();
}

function openPlan(plan: any | null) {
  const dialog = $("plan-dialog") as HTMLDialogElement;
  const form = $("plan-form") as HTMLFormElement;
  $("plan-dialog-title").textContent = plan ? `Edit ${plan.name}` : "New plan";
  $("plan-currency").innerHTML = Object.entries(data.currencies).map(([code, c]: [string, any]) => `<option value="${code}">${esc(c.label)}</option>`).join("");
  const values: Record<string, any> = plan || { currency: data.plans[0]?.currency || "BDT", is_public: 1, highlighted: 0, sort: "" };
  for (const el of Array.from(form.elements) as HTMLInputElement[]) {
    if (!el.name) continue;
    if (el.type === "checkbox") el.checked = Boolean(values[el.name]);
    else el.value = values[el.name] === null || values[el.name] === undefined ? "" : String(values[el.name]);
  }
  dialog.showModal();
}

async function savePlan(form: HTMLFormElement) {
  const body: Record<string, any> = {};
  for (const el of Array.from(form.elements) as HTMLInputElement[]) {
    if (!el.name) continue;
    body[el.name] = el.type === "checkbox" ? el.checked : el.value;
  }
  if (body.id) await call("/api/admin/plans", "PATCH", body);
  else {
    delete body.id;
    if (body.sort === "") delete body.sort;
    await call("/api/admin/plans", "POST", body);
  }
  toast("Plan saved");
  await load();
}

export function initPricingAdmin() {
  load().catch((error) => ($("plan-list").innerHTML = `<p class="notice error">${esc(error.message)}</p>`));

  $("new-plan").addEventListener("click", () => openPlan(null));
  const dialog = $("plan-dialog") as HTMLDialogElement;
  const form = $("plan-form") as HTMLFormElement;
  form.addEventListener("submit", async (event) => {
    if ((event.submitter as HTMLButtonElement | null)?.value !== "save") return;
    event.preventDefault();
    try {
      await savePlan(form);
      dialog.close();
    } catch (error) {
      toast((error as Error).message, "error");
    }
  });

  $("plan-list").addEventListener("click", async (event) => {
    const target = (event.target as HTMLElement).closest("button");
    if (!target) return;
    try {
      if (target.dataset.edit) openPlan(planById(target.dataset.edit));
      if (target.dataset.default) {
        const plan = planById(target.dataset.default);
        if (!confirm(`Make ${plan.name} the default plan? Everyone without their own plan will be on it.`)) return;
        await call("/api/admin/plans", "PATCH", { id: plan.id, default: true });
        toast(`${plan.name} is now the default plan`);
        await load();
      }
      if (target.dataset.delete) {
        const plan = planById(target.dataset.delete);
        if (!confirm(`Delete the ${plan.name} plan? People on it go back to the default plan.`)) return;
        await call(`/api/admin/plans?id=${encodeURIComponent(plan.id)}`, "DELETE");
        toast("Plan deleted");
        await load();
      }
    } catch (error) {
      toast((error as Error).message, "error");
    }
  });

  $("assign-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const formEl = event.target as HTMLFormElement;
    const values = Object.fromEntries(new FormData(formEl));
    try {
      const result = await call("/api/admin/plan-users", "POST", values);
      toast(`Plan given to ${result.added} ${result.added === 1 ? "person" : "people"}`);
      formEl.reset();
      await load();
    } catch (error) {
      toast((error as Error).message, "error");
    }
  });

  $("people-table").addEventListener("change", async (event) => {
    const select = event.target as HTMLSelectElement;
    const email = select.dataset.person;
    if (!email) return;
    try {
      if (select.value) await call("/api/admin/plan-users", "POST", { email, plan: select.value, keep: true });
      else await call(`/api/admin/plan-users?email=${encodeURIComponent(email)}`, "DELETE");
      toast("Plan changed");
      await load();
    } catch (error) {
      toast((error as Error).message, "error");
      render();
    }
  });

  $("people-table").addEventListener("click", async (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-unassign]");
    if (!button || !confirm(`Take ${button.dataset.unassign} off this plan? The person goes back to the default plan, and the end date and note are removed.`)) return;
    try {
      await call(`/api/admin/plan-users?email=${encodeURIComponent(button.dataset.unassign!)}`, "DELETE");
      toast("Back on the default plan");
      await load();
    } catch (error) {
      toast((error as Error).message, "error");
    }
  });

  $("limits-switch").addEventListener("change", async (event) => {
    const box = event.target as HTMLInputElement;
    const on = box.checked;
    if (on && !confirm("Stop people when their plan's minutes are used up? This starts right away.")) return render();
    box.disabled = true;
    try {
      await call("/api/admin/settings", "PATCH", { limits: on });
      toast(on ? "Plan limits are on" : "Plan limits are off");
      await load();
    } catch (error) {
      toast((error as Error).message, "error");
      render();
    }
  });

  const approveDialog = $<HTMLDialogElement>("approve-dialog");
  const approveForm = $<HTMLFormElement>("approve-form");
  $("request-list").addEventListener("click", async (event) => {
    const button = (event.target as HTMLElement).closest("button");
    const id = button?.dataset.approve || button?.dataset.decline;
    const request = data.requests.find((r: any) => r.id === id);
    if (!request) return;
    if (button!.dataset.approve) {
      const plan = planById(request.plan_id);
      approveForm.reset();
      approveForm.dataset.id = id;
      // Paid until the same day next month or next year.
      const end = new Date(isoDay(Date.now()));
      const day = end.getUTCDate();
      end.setUTCMonth(end.getUTCMonth() + (request.period === "year" ? 12 : 1));
      if (end.getUTCDate() !== day) end.setUTCDate(0);
      const input = approveForm.querySelector<HTMLInputElement>("[name=expiresAt]")!;
      input.min = isoDay(Date.now());
      input.value = end.toISOString().slice(0, 10);
      $("approve-title").textContent = `Turn on ${plan.name}`;
      $("approve-text").textContent = `For ${request.name || request.email}, paid ${request.period === "year" ? "for a year" : "for a month"}.`;
      return approveDialog.showModal();
    }
    if (!confirm(`Decline the request of ${request.email}?`)) return;
    try {
      await call("/api/admin/requests", "POST", { id, action: "decline" });
      toast("Request declined");
      await load();
    } catch (error) {
      toast((error as Error).message, "error");
      await load();
    }
  });
  approveForm.addEventListener("submit", async (event) => {
    if ((event.submitter as HTMLButtonElement | null)?.value !== "save") return;
    event.preventDefault();
    try {
      await call("/api/admin/requests", "POST", { id: approveForm.dataset.id, action: "approve", ...Object.fromEntries(new FormData(approveForm)) });
      approveDialog.close();
      toast("The plan is on");
      await load();
    } catch (error) {
      toast((error as Error).message, "error");
    }
  });

  $("people-search").addEventListener("input", (event) => {
    filter = (event.target as HTMLInputElement).value.trim();
    render();
  });
}
