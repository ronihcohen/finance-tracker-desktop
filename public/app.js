import { enrollVaultUnlock, getAssertion, passkeysSupported, register, signIn } from '/webauthn-client.js';
import { spendVsMax } from '/spend-max.js';
// Finance tracker UI: hash-routed pages over the JSON API. No build step.
const $ = (s, el = document) => el.querySelector(s);
let main = $('#main');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt0 = new Intl.NumberFormat('en-IL', { style: 'currency', currency: 'ILS', maximumFractionDigits: 0 });
const fmt2 = new Intl.NumberFormat('en-IL', { style: 'currency', currency: 'ILS', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (n, exact = false) => (n == null ? '—' : (exact ? fmt2 : fmt0).format(n));
const signed = (n) => `<span class="num ${n < 0 ? 'neg' : 'pos'}">${money(n, true)}</span>`;
const monthName = (m) => new Date(`${m}-01T12:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const thisMonth = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit' }).format(new Date());
const monthOption = (m) => `${monthName(m)}${m > thisMonth() ? ' · upcoming charge' : ''}`;
const shortMonth = (m) => new Date(`${m}-01T12:00:00`).toLocaleDateString('en-GB', { month: 'short' });
const dateFmt = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '');
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const monthsLabel = (n) => (n == null ? 'never at this payment' : n < 12 ? `${n} mo` : `${Math.floor(n / 12)}y ${n % 12}m`);

// A thin bar across the top while a request is out, shown only if it takes more than 150 ms (no
// flicker on quick ones). `quiet: true` for work with its own progress (sync polling, the odds).
const loading = { n: 0, timer: null };
function loadingStep(d) {
  loading.n = Math.max(0, loading.n + d);
  const bar = document.getElementById('loader');
  if (!bar) return;
  clearTimeout(loading.timer);
  if (loading.n > 0) loading.timer = setTimeout(() => { bar.hidden = false; }, bar.hidden ? 150 : 0);
  else bar.hidden = true;
}

async function api(path, opts = {}) {
  const { quiet, ...rest } = opts;
  if (!quiet) loadingStep(1);
  let res;
  try {
    res = await fetch(`/api${path}`, {
      ...rest,
      headers: rest.body ? { 'Content-Type': 'application/json' } : undefined,
      body: rest.body ? JSON.stringify(rest.body) : undefined,
    });
  } finally { if (!quiet) loadingStep(-1); }
  if (res.status === 401) { location.href = '/login.html'; throw new Error('login required'); }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 3200);
}

// ---------- date picker ----------
// Day / month / year dropdowns: month names (no dd/mm vs mm/dd guessing), a birthdate is three
// taps instead of paging a calendar back 40 years, and on phones each one is the native wheel.
// The value lives in a hidden input (id/name as given) that fires 'change' like a normal input.
// Options: month (no day: the 1st, or the month's last day with end), from/to (years), empty
// (a label for "no date", e.g. 'Now'), quick ([{ label, value }] chips), rel (show "in 2 yrs").
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n) => String(n).padStart(2, '0');
const daysIn = (y, m) => new Date(Date.UTC(Number(y), Number(m), 0)).getUTCDate();
const isoOf = (dt) => `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
const todayIso = () => isoOf(new Date());
/** A date n years (and m months) from today, e.g. for quick chips. */
const fromToday = (years = 0, months = 0, days = 0) => { const dt = new Date(); dt.setFullYear(dt.getFullYear() + years, dt.getMonth() + months, dt.getDate() + days); return isoOf(dt); };
function relText(iso) {
  if (!iso) return '';
  const now = new Date();
  const dt = new Date(`${iso}T12:00:00`);
  if (isoOf(dt) === isoOf(now)) return 'today';
  let m = (dt.getFullYear() - now.getFullYear()) * 12 + dt.getMonth() - now.getMonth();
  if (m === 0) return dt > now ? 'later this month' : 'earlier this month';
  const past = m < 0;
  m = Math.abs(m);
  const y = Math.floor(m / 12);
  const parts = [y ? `${y} yr${y === 1 ? '' : 's'}` : '', m % 12 ? `${m % 12} mo` : ''].filter(Boolean).join(' ');
  return past ? `${parts} ago` : `in ${parts}`;
}
function datePick({ id = '', name = '', value = '', month = false, end = false, from, to, empty = '', quick = [], rel = true, required = false, label = 'Date' } = {}) {
  const now = new Date().getFullYear();
  const [y, m, d] = value ? value.split('-').map(Number) : [];
  from ??= Math.min(now - 10, y ?? now);
  to ??= Math.max(now + 10, y ?? now);
  const years = [];
  // Past dates (a birthdate) list the latest first; future ones the nearest first.
  if (to <= now) for (let i = to; i >= from; i--) years.push(i); else for (let i = from; i <= to; i++) years.push(i);
  const blank = (txt) => (!value || empty ? `<option value="">${txt}</option>` : '');
  const optsHtml = (opts, cur) => opts.map(([v, l]) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${l}</option>`).join('');
  const sel = (part, opts, cur, txt) => `<select data-part="${part}" aria-label="${esc(label)}: ${txt.toLowerCase()}">${blank(txt)}${optsHtml(opts, cur)}</select>`;
  // Years in decades (1980s, 1990s…) so a far one is easy to find, and ±10 to jump a decade.
  const decades = [...new Set(years.map((v) => Math.floor(v / 10) * 10))];
  const yearSel = `<select data-part="y" aria-label="${esc(label)}: year">${blank('Year')}${decades.length > 1
    ? decades.map((dd) => `<optgroup label="${dd}s">${optsHtml(years.filter((v) => Math.floor(v / 10) * 10 === dd).map((v) => [v, v]), y)}</optgroup>`).join('')
    : optsHtml(years.map((v) => [v, v]), y)}</select>`;
  const jump = to - from > 12;
  const days = Array.from({ length: 31 }, (_, i) => [i + 1, i + 1]);
  const chips = [...(empty ? [{ label: empty, value: '' }] : []), ...quick]
    .map((q) => `<button type="button" class="dpick-chip ${q.value === value ? 'on' : ''}" data-dval="${esc(q.value)}">${esc(q.label)}</button>`).join('');
  return `<span class="dpick" data-month="${month ? 1 : ''}" data-end="${end ? 1 : ''}" ${required ? 'data-required="1"' : ''} data-rel="${rel ? 1 : ''}">`
    + `<span class="dpick-sel">${month ? '' : sel('d', days, d, 'Day')}${sel('m', MONTHS.map((n, i) => [i + 1, n]), m, 'Month')}${jump ? '<button type="button" class="dpick-jump" data-jump="-10" title="10 years earlier" aria-label="10 years earlier">−10</button>' : ''}${yearSel}${jump ? '<button type="button" class="dpick-jump" data-jump="10" title="10 years later" aria-label="10 years later">+10</button>' : ''}</span>`
    + `<input type="hidden" ${id ? `id="${id}"` : ''} ${name ? `name="${name}"` : ''} value="${esc(value)}">`
    + `${rel ? `<span class="dpick-rel muted small">${value ? relText(value) : ''}</span>` : ''}`
    + `${chips ? `<span class="dpick-chips">${chips}</span>` : ''}</span>`;
}
function setPick(w, v) {
  const hid = w.querySelector('input[type=hidden]');
  const [y, m, d] = v ? v.split('-') : ['', '', ''];
  const part = (p) => w.querySelector(`[data-part=${p}]`);
  for (const [p, val] of [['y', y], ['m', m ? String(Number(m)) : ''], ['d', d ? String(Number(d)) : '']]) {
    const el = part(p);
    if (!el) continue;
    if (val && ![...el.options].some((o) => o.value === val)) el.append(new Option(val, val)); // a year outside the list
    if (!val && ![...el.options].some((o) => o.value === '')) el.add(new Option('—', ''), 0);
    el.value = val;
  }
  w.querySelectorAll('.dpick-chip').forEach((c) => c.classList.toggle('on', c.dataset.dval === v));
  const r = w.querySelector('.dpick-rel');
  if (r) r.textContent = v ? relText(v) : '';
  if (hid.value === v) return;
  hid.value = v;
  hid.dispatchEvent(new Event('change', { bubbles: true }));
}
document.addEventListener('change', (e) => {
  const s = e.target.closest?.('.dpick select');
  if (!s) return;
  e.stopPropagation(); // the page listens to the hidden input instead
  const w = s.closest('.dpick');
  const g = (p) => w.querySelector(`[data-part=${p}]`)?.value ?? '';
  const y = g('y');
  const m = g('m');
  if (y && m) {
    const last = daysIn(y, m);
    const d = w.dataset.month ? (w.dataset.end ? last : 1) : Math.min(Number(g('d') || 1), last);
    setPick(w, `${y}-${pad2(m)}-${pad2(d)}`);
  } else if (!y && !m && !g('d')) setPick(w, '');
  // part-way (a month but no year yet): wait for the rest
}, true);
document.addEventListener('click', (e) => {
  const j = e.target.closest('.dpick-jump');
  if (j) {
    e.preventDefault();
    const w = j.closest('.dpick');
    const ys = w.querySelector('[data-part=y]');
    const years = [...ys.options].map((o) => Number(o.value)).filter(Boolean);
    const cur = Number(ys.value) || (Number(j.dataset.jump) > 0 ? Math.min(...years) : Math.max(...years));
    const next = Math.max(Math.min(...years), Math.min(Math.max(...years), cur + Number(j.dataset.jump)));
    ys.value = String(next);
    ys.dispatchEvent(new Event('change', { bubbles: true })); // fills in the date once month (and day) are set
    return;
  }
  const c = e.target.closest('.dpick-chip');
  if (!c) return;
  e.preventDefault();
  setPick(c.closest('.dpick'), c.dataset.dval);
});

// ---------- number fields ----------
// Typed amounts read easily: "1234567" shows as "1,234,567" while you type. These are text fields with
// a numeric keyboard (a number field can't show commas); numOf() reads the plain number back.
const numOf = (v) => String(v ?? '').replace(/[^\d.\-]/g, '');
function fmtNum(v) {
  const raw = numOf(v);
  if (raw === '' || raw === '-') return raw;
  const neg = raw.startsWith('-');
  const [int, ...dec] = raw.replace(/-/g, '').split('.');
  const grouped = (int.replace(/^0+(?=\d)/, '') || (dec.length ? '0' : '')).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${grouped}${dec.length ? `.${dec.join('')}` : ''}`;
}
document.addEventListener('input', (e) => {
  const el = e.target;
  if (!el.matches?.('input[data-num]')) return;
  // Re-group, keeping the cursor after the same number of digits as before.
  const digitsBefore = numOf(el.value.slice(0, el.selectionStart ?? el.value.length)).length;
  el.value = fmtNum(el.value);
  let pos = 0;
  for (let seen = 0; pos < el.value.length && seen < digitsBefore; pos++) if (/[\d.\-]/.test(el.value[pos])) seen++;
  el.setSelectionRange?.(pos, pos);
});

const isOtherMoney = (a) => a.kind === 'other' && a.id !== 'manual:apartment' && !String(a.id).startsWith('manual:property-');

/** Small form dialog. fields: [{name, label, type, value, options, required, step}]. Resolves to values or null. */
function ask(title, fields, { submit = 'Save', danger = null, note = '' } = {}) {
  const dlg = $('#dialog');
  const form = $('#dialog-form');
  form.innerHTML = `<h2>${esc(title)}</h2>${note ? `<p class="muted small" style="margin:-6px 0 0">${note}</p>` : ''}
    <div class="form-grid">${fields.map((f) => {
      const attrs = `name="${f.name}" ${f.required ? 'required' : ''} ${f.step ? `step="${f.step}"` : ''} ${f.min != null ? `min="${f.min}"` : ''} ${f.placeholder ? `placeholder="${esc(f.placeholder)}"` : ''}`;
      const full = f.full ? 'style="grid-column:1/-1"' : '';
      if (f.type === 'select') return `<label ${full}>${esc(f.label)}<select ${attrs}>${f.options.map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(f.value ?? '') ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select></label>`;
      if (f.type === 'date') return `<label class="date-field" ${full}>${esc(f.label)}${datePick({ name: f.name, value: f.value ?? '', required: f.required, label: f.label, ...f.pick })}</label>`;
      if (f.type === 'checkbox') return `<label class="check" ${full}><input type="checkbox" ${attrs} ${f.value ? 'checked' : ''}>${esc(f.label)}</label>`;
      if (f.type === 'number') return `<label class="num-field" ${full}>${esc(f.label)}<input type="text" inputmode="decimal" autocomplete="off" data-num ${attrs} value="${esc(fmtNum(f.value ?? ''))}" dir="ltr"></label>`;
      return `<label ${full}>${esc(f.label)}<input type="${f.type ?? 'text'}" ${attrs} value="${esc(f.value ?? '')}" dir="auto"></label>`;
    }).join('')}</div>
    <div class="actions">${danger ? `<button value="danger" class="ghost bad" formnovalidate style="margin-inline-end:auto">${esc(danger)}</button>` : ''}
      <button value="cancel" formnovalidate>Cancel</button><button value="ok" class="primary">${esc(submit)}</button></div>`;
  // Required dates live in hidden inputs, which the browser doesn't check.
  form.onsubmit = (e) => {
    if (e.submitter?.value !== 'ok') return;
    const miss = [...form.querySelectorAll('.dpick[data-required] input[type=hidden]')].find((i) => !i.value);
    if (miss) { e.preventDefault(); miss.closest('.dpick').querySelector('select').focus(); toast('Pick a date first'); return; }
    const bad = [...form.querySelectorAll('input[data-num]')].find((i) => numOf(i.value) !== '' && !Number.isFinite(Number(numOf(i.value))));
    if (bad) { e.preventDefault(); bad.focus(); toast('That isn’t a number'); }
  };
  dlg.showModal();
  // On phones, focusing would pop the keyboard over half the sheet.
  if (matchMedia('(pointer: fine)').matches) form.querySelector('input:not([type=checkbox]),select')?.focus();
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      if (dlg.returnValue === 'danger') return resolve({ __danger: true });
      if (dlg.returnValue !== 'ok') return resolve(null);
      const out = {};
      for (const f of fields) {
        const el = form.elements[f.name];
        out[f.name] = f.type === 'checkbox' ? el.checked : f.type === 'number' ? numOf(el.value) : el.value;
      }
      resolve(out);
    }, { once: true });
  });
}

const confirmBox = (title, note, submit = 'Delete') => ask(title, [], { submit, note }).then((r) => r !== null);

// ---------- charts ----------
const charts = new Map();
function chart(id, config) {
  charts.get(id)?.destroy();
  const el = document.getElementById(id);
  if (!el || !window.Chart) return;
  Chart.defaults.color = css('--muted');
  Chart.defaults.borderColor = css('--line');
  Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
  const c = new Chart(el, { ...config, options: { responsive: true, maintainAspectRatio: false, ...config.options } });
  charts.set(id, c);
}
const moneyTicks = { callback: (v) => (Math.abs(v) >= 1000 ? `₪${Math.round(v / 1000)}k` : `₪${v}`) };
const tip = { callbacks: { label: (c) => `${c.dataset.label}: ${money(c.parsed.y ?? c.parsed.x ?? c.parsed)}` } };

// ---------- state ----------
const state = { month: null, months: [], categories: [], accounts: [] };
// The desktop app (Electron) signs in by itself and keeps the logins' key in the OS keychain:
// no passkeys, no sign-out, nothing to unlock.
const authConfig = fetch('/auth/config').then((r) => r.json()).catch(() => ({}));
let DESKTOP = false;
async function loadRefs() {
  [state.categories, state.accounts] = await Promise.all([api('/categories'), api('/accounts')]);
}
const catOptions = (sel) => ['expense', 'income', 'transfer'].map((k) =>
  `<optgroup label="${k[0].toUpperCase() + k.slice(1)}">${state.categories.filter((c) => c.kind === k).map((c) => `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`).join('');

function monthPicker() {
  const opts = [...new Set([state.month, ...state.months])].sort().reverse();
  return `<select id="month-pick" aria-label="Month">${opts.map((m) => `<option value="${m}" ${m === state.month ? 'selected' : ''}>${monthOption(m)}</option>`).join('')}</select>`;
}
function bindMonthPicker(rerender) {
  $('#month-pick')?.addEventListener('change', (e) => { state.month = e.target.value; rerender(); });
}

// Net worth as a waterfall: each account climbs, each debt steps down, totals are full bars.
function netWorthWaterfall(nw) {
  const steps = [];
  let run = 0;
  const add = (label, amount, extra = {}) => { steps.push({ label, from: run, to: run + amount, amount, ...extra }); run += amount; };
  const total = (label, extra = {}) => steps.push({ label, from: 0, to: run, amount: run, total: true, ...extra });
  const icon = { bank: '🏦', investment: '📈', savings: '🐷', other: '🏠', card: '💳' };
  const taxed = new Map((nw.tax?.items ?? []).map((i) => [i.accountId, i]));
  const hasTax = taxed.size > 0;
  if (hasTax) steps.push({ section: 'Before tax', hint: 'worth today' });
  for (const a of nw.accounts.filter((a) => a.balance > 0).sort((x, y) => y.balance - x.balance)) add(a.name, a.balance, { icon: icon[a.kind] ?? '•', href: '#/accounts', pill: taxed.get(a.id)?.tax ? 'taxed when sold' : '' });
  const cards = nw.accounts.filter((a) => a.balance < 0);
  if (cards.length) add(cards.length > 1 ? 'Card charges not yet billed' : cards[0].name, cards.reduce((s, a) => s + a.balance, 0),
    { icon: '💳', note: cards.map((a) => a.name.replace(/^Cal /, '')).join(' · '), href: '#/accounts' });
  for (const d of nw.debts) add(d.name, -d.balance, { icon: '🏦', note: 'debt', href: '#/debt' });
  total(hasTax ? 'Net worth before tax' : 'Net worth', { main: true, kind: 'pre' });
  if (hasTax) {
    steps.push({ section: 'Tax if sold today', hint: 'rough estimate' });
    for (const i of nw.tax.items) add(`Tax on ${i.name}`, -i.tax, { icon: '🧾', note: `${i.how}${i.estimated ? ' · rough' : ''}`, href: '#/savings' });
    total('Net worth after tax', { main: true, kind: 'post' });
  }
  // Pension stands apart: not in the totals above, shown for scale.
  if (nw.pension) steps.push({ label: 'Pension, not counted', from: 0, to: nw.pension, amount: nw.pension, icon: '🔒', dim: true, side: true,
    note: `locked until retirement · with it ${money(nw.withPension)}` });
  const max = Math.max(...steps.filter((x) => !x.section).map((x) => Math.max(x.from, x.to)), 1);
  const pct = (v) => `${(Math.max(0, v) / max) * 100}%`;
  return `<div class="wf">${steps.map((x) => {
    if (x.section) return `<div class="wf-section"><b>${esc(x.section)}</b><span class="muted">${esc(x.hint)}</span></div>`;
    const lo = Math.min(x.from, x.to);
    const cls = x.total ? 'total' : x.amount < 0 ? 'down' : 'up';
    const Tag = x.href ? 'a' : 'div';
    return `<${Tag} class="wf-row ${cls}${x.kind ? ` ${x.kind}` : ''}${x.main ? ' main' : ''}${x.dim ? ' dim' : ''}${x.side ? ' side' : ''}"${x.href ? ` href="${x.href}"` : ''}>
      <div class="wf-label"><span class="wf-name" dir="auto">${x.icon ? `<i>${x.icon}</i>` : ''}${esc(x.label)}</span>
        <span class="num wf-amt">${x.total || x.side ? '' : x.amount < 0 ? '−' : '+'}${money(Math.abs(x.amount))}</span></div>
      ${x.note || x.pill ? `<div class="wf-note muted" dir="auto">${x.pill ? `<span class="pill warn">${x.pill}</span> ` : ''}${esc(x.note ?? '')}</div>` : ''}
      <div class="wf-track"><span style="left:${pct(lo)};width:${pct(Math.abs(x.to - x.from))}"></span></div></${Tag}>`;
  }).join('')}</div>`;
}

const MIX_COLOR = { stocks: '#0ea5e9', bonds: '#8b5cf6', cash: '#10b981' };
/** Stocks vs bonds vs cash in one bar, and the cash goal (months of spending). */
function mixCard(m) {
  if (!m?.total) return '';
  const g = m.goal;
  const bar = m.groups.filter((x) => x.value > 0).map((x) => `<span style="width:${(x.value / m.total) * 100}%;background:${MIX_COLOR[x.key]}" title="${x.label}: ${money(x.value)} (${x.pct}%)"></span>`).join('');
  const legend = m.groups.map((x) => `<details class="mix-g"><summary><span class="dot" style="background:${MIX_COLOR[x.key]}"></span><b>${x.label}</b>
      <span class="num mix-v">${money(x.value)}</span><span class="num mix-p">${x.pct}%</span></summary>
      <div class="mix-items">${x.items.map((it) => `<div><span>${esc(it.name)}${it.where && it.where !== it.name ? ` <i>${esc(it.where)}</i>` : ''}${it.part ? ` <i>(${Math.round(it.part * 100)}% of it)</i>` : ''}</span><b class="num">${money(it.value)}</b></div>`).join('') || '<span class="muted">none</span>'}</div></details>`).join('');
  const tracks = m.tracks.map((t) => `<label class="mix-track"><span>${esc(t.name)}: invested in</span>
      <select data-track="${esc(t.id)}">${m.trackOptions.map((o) => `<option value="${o.value}" ${o.value === t.track ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>
      ${t.chosen ? '' : '<span class="mix-warn">not set yet: counted as stocks</span>'}</label>`).join('');
  const short = g.gap > 0;
  return `<div class="card span-12 mix">
    <div class="card-head"><h2>Stocks vs cash</h2><span class="muted small">${money(m.total)} you can use, before tax · pension and property apart</span></div>
    <div class="mix-bar" role="img" aria-label="${m.groups.map((x) => `${x.label} ${x.pct}%`).join(', ')}">${bar}</div>
    <div class="mix-legend">${legend}</div>
    ${tracks ? `<div class="mix-tracks">${tracks}</div>` : ''}
    <div class="mix-goal ${short ? 'short' : 'ok'}">
      <div class="mix-goal-h"><b>Cash goal: ${g.months} months of spending</b>
        <span class="muted small">${g.months} × ${money(g.monthly)}/mo (${g.basis === 'retire' ? `the most you can spend, from <a href="#/retire">Retire</a> · ${dayLabel(g.basisAt)}` : `what you spend now, a ${g.spendMonths}-month average · open <a href="#/retire">Retire</a> to use its max`}) = ${money(g.target)}</span>
        <label class="mix-months">months <input type="text" inputmode="numeric" data-num id="mix-months" value="${g.months}" aria-label="Months of spending to keep in cash"></label></div>
      <div class="bar big"><span style="width:${g.pct}%"></span></div>
      <div class="mix-goal-s">${short
        ? `<span>${money(g.cash)} in cash and bonds — <b>${money(g.gap)} short</b>, about ${Math.round(g.gap / Math.max(1, g.monthly) * 10) / 10} months. Move that much from stocks to cash, a money-market fund or bonds to reach it.</span>`
        : `<span><b>✓ Reached:</b> ${money(g.cash)} in cash and bonds covers ${Math.round(g.cash / Math.max(1, g.monthly) * 10) / 10} months.</span>`}</div>
    </div></div>`;
}

/** A stock holding's value and tax, worked out step by step (Savings). */
function calcHtml(c) {
  const cur = c.currency === 'USD' ? '$' : `${c.currency} `;
  const px = (v) => `${cur}${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  const sh = Number(c.shares).toLocaleString('en-US');
  const rate = Number(c.fx).toFixed(4).replace(/0+$/, '');
  const row = (label, how, val, cls = '') => `<div class="calc-row ${cls}"><span>${label}${how ? `<i>${how}</i>` : ''}</span><b class="num">${val}</b></div>`;
  const rows = [row('Value', `${sh} shares × ${px(c.price)} × ₪${rate}`, money(c.value), 'calc-total')];
  if (c.mode === 'rsu102') {
    if (c.lots?.length) {
      // Each grant at its own price and its grant date's dollar rate.
      const today = new Date().toISOString().slice(0, 10);
      const allRates = c.lots.every((l) => l.fxDate);
      rows.push(row('Grant value', `${c.lots.length} grants, each × its grant price × the dollar rate on its date${allRates ? '' : ' (today’s rate where unknown)'}`, money(c.grant)));
      rows.push(`<div class="calc-lots table-wrap"><table><thead><tr><th>Granted</th><th class="right">Shares</th><th class="right">Grant price</th><th class="right">$ rate</th><th class="right">Value</th></tr></thead><tbody>${c.lots.map((l) => `
        <tr><td>${dayLabel(l.date)}${l.lockedUntil && l.lockedUntil > today ? `<div class="calc-lock">trustee lock to ${monthYear(l.lockedUntil)}</div>` : ''}</td><td class="right num">${Number(l.shares).toLocaleString('en-US')}</td>
        <td class="right num">${px(l.price)}</td><td class="right num">${l.fxDate ? `₪${Number(l.fx).toFixed(3)}` : '<span class="muted">today’s</span>'}</td><td class="right num">${money(l.value)}</td></tr>`).join('')}</tbody></table></div>`);
    } else rows.push(row('Grant value', `${sh} × ${px(c.grantPrice)} grant price × ₪${rate}`, money(c.grant)));
    rows.push(row('Rise since the grant', 'value − grant value', money(c.gain)));
    rows.push(row(`Tax on the grant value, ${c.incomeRate}%`, 'taxed as salary (section 102)', `−${money(c.incomeTax)}`, 'neg'));
    rows.push(row(`Tax on the rise, ${c.capitalRate}%`, 'capital gain', `−${money(c.capitalTax)}`, 'neg'));
  } else {
    rows.push(row('Cost', `${sh} × ${px(c.costPrice)} × ₪${rate}`, money(c.cost)));
    rows.push(row(`Tax on the gain, ${c.capitalRate}%`, `${money(c.gain)} gain`, `−${money(c.capitalTax)}`, 'neg'));
  }
  const tax = (c.incomeTax ?? 0) + (c.capitalTax ?? 0);
  rows.push(row('After tax, if sold today', '', `≈ ${money(c.value - tax)}`, 'calc-total pos'));
  return `<details class="calc"><summary>How it’s calculated</summary><div class="calc-rows">${rows.join('')}</div>
    <p class="muted small">${c.lots?.some((l) => l.lockedUntil && l.lockedUntil > new Date().toISOString().slice(0, 10)) ? '<b>Locked grants:</b> sold before the trustee’s 24 months end, the whole grant is taxed as salary. ' : ''}Shares: what you can sell now (vested), from the trustee. Price and dollar rate: today’s${c.priceAt ? ` (${dayLabel(c.priceAt.slice(0, 10))})` : ''}.${c.mode === 'rsu102' ? ` ${c.incomeRate}% is your marginal rate while you work; sold gradually after you stop, much of the grant value falls in lower brackets (see Retire).${c.lots?.length ? '' : ' The grant value is at today’s rate; the trustee’s report has the exact split.'}` : ''}</p></details>`;
}

// ---------- pages ----------
const pages = {};

pages.overview = async () => {
  const d = await api(`/overview?avg=${avgMonths()}${state.month ? `&month=${state.month}` : ''}`);
  state.month = d.month;
  state.months = d.months;
  const s = d.summary;
  const nw = d.netWorth;
  const debtTotal = nw.debts.reduce((a, b) => a + b.balance, 0);
  const noData = !d.months.length;
  const typ = d.averages?.months ? d.averages.expenses : null;
  // How net worth moved over the history shown (the chart below).
  const hist = d.netWorthHistory ?? [];
  const nwDelta = hist.length > 1 ? hist.at(-1).value - hist[0].value : 0;
  const nwChange = hist.length > 1 && Math.abs(nwDelta) >= 1 ? `<span class="${nwDelta >= 0 ? 'pos' : 'neg'}">${nwDelta >= 0 ? '▲' : '▼'} ${money(Math.abs(nwDelta))}</span> <span class="muted">since ${new Date(`${hist[0].date}T12:00:00`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' })}</span>` : '';
  main.innerHTML = `
    <div class="head"><h1>${monthName(d.month)}</h1><div class="tools">${monthPicker()}</div></div>
    ${d.month > thisMonth() ? `<p class="muted small" style="margin:-10px 0 14px">Upcoming: card purchases so far that will be charged on ${new Date(`${d.month}-15T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}. More will be added until the cycle closes.</p>` : ''}
    ${d.vault?.exists && !d.vault.unlocked ? `<a href="#/accounts" class="card" style="display:block;margin-bottom:16px;border-color:var(--warn);color:inherit">🔒 <b>Bank logins are locked</b> <span class="muted">· ${d.missedSyncs ? `auto-sync paused since ${when(d.missedSyncs.since)}; unlock them on Accounts and it catches up` : 'unlock them on Accounts so syncing can run'}</span></a>` : ''}
    ${noData ? `<div class="card" style="margin-bottom:16px"><h2>No transactions yet</h2><p class="muted">Enter your FIBI and Cal logins on <a href="#/accounts">Accounts</a> (they’re stored encrypted), then press Sync now.</p></div>` : ''}
    <div class="ov">
      <div class="ov-kpis">
        <a class="card kpi kpi-link" href="#/transactions?month=${d.month}&kind=income" aria-label="Show income transactions"><div class="label">Income</div><div class="value pos num">${money(s.income)}</div><div class="sub">${s.incomeBy.map((c) => esc(c.name)).join(' · ') || '—'}</div></a>
        <a class="card kpi kpi-link" href="#/transactions?month=${d.month}&kind=expense" aria-label="Show expense transactions"><div class="label">Expenses</div><div class="value neg num">${money(s.expenses)}</div>
          <div class="sub">${typ && s.expenses ? `<span class="${s.expenses > typ * 1.05 ? 'neg' : s.expenses < typ * 0.95 ? 'pos' : ''}">${Math.abs(Math.round((s.expenses / typ - 1) * 100))}% ${s.expenses >= typ ? 'above' : 'below'}</span> your typical ${money(typ)}` : `${s.spending.length} categories`}</div></a>
        <div class="card kpi"><div class="label">Left over</div><div class="value num ${s.net < 0 ? 'neg' : ''}">${money(s.net)}</div><div class="sub">${s.movedToSavings ? `<a class="sub-link" href="#/transactions?month=${d.month}&category=${state.categories.find((c) => c.name === 'Savings & investments')?.id ?? ''}">${money(s.movedToSavings)} moved to savings ›</a>` : 'income − expenses'}</div></div>
        <a class="card kpi kpi-link" href="#/savings" aria-label="Open savings"><div class="label">Savings rate</div><div class="value num">${s.savingsRate == null ? '—' : s.savingsRate + '%'}</div><div class="sub">of income kept</div></a>
      </div>
      <div class="ov-cols">
        <div class="ov-main">
          <div class="card ov-flow"><div class="card-head"><h2>Cash flow</h2><span class="muted small">last 12 months · tap a month to open it</span></div><div class="chart ov-chart"><canvas id="c-flow"></canvas></div></div>
          <div class="card ov-spend"><div class="card-head"><h2>Spending in ${monthName(d.month).split(' ')[0]}</h2><a href="#/transactions?month=${d.month}&kind=expense" class="small">all transactions</a></div>
            ${s.spending.length ? `<div class="ov-cats">${s.spending.map((c, i) => `
              <a class="row${i >= 8 ? ' more' : ''}" href="#/transactions?month=${d.month}&category=${c.id}"${i >= 8 ? ' hidden' : ''}><span class="dot" style="background:${c.color}"></span>
                <div class="grow"><div class="name">${esc(c.name)} <span class="muted small">· ${c.n}</span></div>
                <div class="bar"><span style="width:${Math.max(1, (c.spent / s.spending[0].spent) * 100)}%;background:${c.color}"></span></div></div>
                <span class="num">${money(c.spent)}</span></a>`).join('')}</div>
              ${s.spending.length > 8 ? `<button class="ghost small" id="cat-more">Show all ${s.spending.length} categories</button>` : ''}` : '<div class="empty">No spending this month</div>'}</div>
          ${typicalMonth(d.averages)}
          ${d.recurring.length ? `<div class="card ov-rec"><div class="card-head"><h2>Recurring charges</h2><span class="muted small">${(() => {
              const est = d.recurring.filter((r) => r.estimate).reduce((a, r) => a + r.monthly, 0);
              const all = d.recurring.reduce((a, r) => a + r.monthly, 0);
              return est ? `<b class="num">${money(all)}/mo</b> · ${money(all - est)} bills + ${money(est)} food &amp; pets` : `${money(all)}/mo in all`;
            })()}</span></div>
            <div class="rows recurring ov-rec-rows">${d.recurring.map((r, i) => `<a class="row${i >= 8 ? ' more' : ''}${r.estimate ? ' est' : ''}" href="${r.estimate ? `#/transactions?month=&category=${state.categories.find((c) => c.name === r.category)?.id ?? ''}` : `#/transactions?month=&q=${encodeURIComponent(r.description)}`}"${i >= 8 ? ' hidden' : ''}>
              <div class="grow"><div class="name" dir="auto">${esc(r.description)}</div>
              <div class="muted small">${r.estimate ? `average of the last 6 months · ${r.n} purchases` : `${esc(r.category ?? '')} · ${r.every === 1 ? 'monthly' : `every ${r.every} months`}${r.varies ? ' · varies' : ''}`}</div></div>
              <span class="num right">${r.varies ? '~' : ''}${money(r.amount)}${r.every > 1 ? `<div class="muted small">${money(r.monthly)}/mo</div>` : ''}</span></a>`).join('')}</div>
            ${d.recurring.length > 8 ? `<button class="ghost small" id="rec-more">Show all ${d.recurring.length}</button>` : ''}</div>` : ''}
        </div>
        <div class="ov-side">
          <div class="card ov-nw"><div class="card-head"><h2>Net worth</h2><a href="#/accounts" class="small">accounts</a></div>
            ${nw.tax?.items.length ? `<div class="nw-pair">
              <div class="kpi"><div class="label">Before tax</div><div class="value num">${money(nw.netWorth)}</div></div>
              <div class="kpi post"><div class="label">After tax</div><div class="value num">≈ ${money(nw.afterTax)}</div></div></div>`
              : `<div class="kpi"><div class="value num">${money(nw.netWorth)}</div></div>`}
            ${nwChange ? `<div class="small ov-nw-change">${nwChange}</div>` : ''}
            <div class="chart ov-nw-chart"><canvas id="c-nw"></canvas></div>
            <details class="nw-how" ${(() => { try { return localStorage.getItem('ft.nwHow') === '1' ? 'open' : ''; } catch { return ''; } })()}>
              <summary><span class="nw-toggle">How it adds up</span>${nw.pension ? `<span class="muted small"> · pension of ${money(nw.pension)} apart</span>` : ''}</summary>
              ${netWorthWaterfall(nw)}</details></div>
          ${nw.debts.length ? `<div class="card ov-debt"><div class="card-head"><h2>Debt</h2><a href="#/debt" class="small">plan</a></div>
            <div class="kpi"><div class="value num neg">${money(debtTotal)}</div><div class="sub">${nw.debts.length} open debt${nw.debts.length === 1 ? '' : 's'}</div></div>
            ${nw.debts.length > 1 ? `<div class="rows" style="margin-top:6px">${nw.debts.slice(0, 4).map((x) => `<div class="row"><div class="grow name">${esc(x.name)}</div><span class="num">${money(x.balance)}</span></div>`).join('')}</div>` : `<div class="muted small">${esc(nw.debts[0].name)}</div>`}</div>` : ''}
          ${s.budgets.length ? `<div class="card ov-budgets"><div class="card-head"><h2>Budgets</h2><a href="#/budgets" class="small">edit</a></div><div class="rows">${s.budgets.map(budgetRow).join('')}</div></div>` : ''}
          ${d.goals.count > 0 ? `<div class="card ov-goals"><div class="card-head"><h2>Savings goals</h2><a href="#/savings" class="small">open</a></div>
            <div class="kpi"><div class="value num">${money(d.goals.saved)}</div><div class="sub">of ${money(d.goals.target)} across ${d.goals.count} goal${d.goals.count === 1 ? '' : 's'}</div></div>
            <div class="bar big" style="margin-top:12px"><span style="width:${d.goals.target ? Math.min(100, (d.goals.saved / d.goals.target) * 100) : 0}%"></span></div></div>` : ''}
        </div>
      </div>
    </div>
    <p class="muted small" style="margin-top:16px">${d.lastSync.length ? 'Last sync: ' + d.lastSync.map((r) => `${esc(r.company)} ${r.at ? new Date(r.at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '—'}`).join(' · ') : 'Never synced'}</p>`;
  bindMonthPicker(render);
  $('.nw-how')?.addEventListener('toggle', (e) => { try { localStorage.setItem('ft.nwHow', e.currentTarget.open ? '1' : '0'); } catch { /* private mode */ } });
  $("#rec-more")?.addEventListener("click", (e) => { document.querySelectorAll(".recurring .more").forEach((el) => { el.hidden = false; }); e.currentTarget.remove(); });
  $('#cat-more')?.addEventListener('click', (e) => { document.querySelectorAll('.ov-cats .more').forEach((el) => { el.hidden = false; }); e.currentTarget.remove(); });
  main.querySelectorAll('[data-avg]').forEach((b) => b.addEventListener('click', () => {
    try { localStorage.setItem('ft.avgMonths', b.dataset.avg); } catch { /* private mode */ }
    render();
  }));

  const firstData = d.cashflow.findIndex((m) => m.income || m.expenses);
  const flow = firstData > 0 ? d.cashflow.slice(firstData) : d.cashflow;
  chart('c-flow', {
    data: {
      labels: flow.map((m) => shortMonth(m.month)),
      datasets: [
        { type: 'bar', label: 'Income', data: flow.map((m) => m.income), backgroundColor: css('--income'), borderRadius: 4, order: 2 },
        { type: 'bar', label: 'Expenses', data: flow.map((m) => m.expenses), backgroundColor: css('--expense'), borderRadius: 4, order: 2 },
        { type: 'line', label: 'Left over', data: flow.map((m) => m.net), borderColor: css('--ink'), backgroundColor: css('--ink'), tension: 0.3, pointRadius: 2, order: 1 },
      ],
    },
    options: { plugins: { tooltip: tip, legend: { position: 'top', align: 'end', labels: { boxWidth: 10, boxHeight: 10 } } }, scales: { y: { grace: '4%', ticks: moneyTicks, grid: { color: css('--line') } }, x: { grid: { display: false } } },
      onClick: (e, els) => { if (els[0]) { state.month = flow[els[0].index].month; render(); } } },
  });
  chart('c-nw', {
    type: 'line',
    data: { labels: d.netWorthHistory.map((p) => dateFmt(p.date)), datasets: [{ label: 'Net worth', data: d.netWorthHistory.map((p) => p.value), borderColor: css('--accent'), backgroundColor: css('--accent-soft'), fill: true, tension: 0.3, pointRadius: 0 }] },
    options: { plugins: { legend: { display: false }, tooltip: tip }, scales: { x: { display: false },
      y: { ticks: { maxTicksLimit: 4, callback: (v) => (Math.abs(v) >= 1e6 ? `₪${+(v / 1e6).toFixed(2)}M` : `₪${Math.round(v / 1000)}k`) }, grid: { color: css('--line') } } } },
  });
};

// The last 12 complete months, without transfers (savings, investments, home purchase, moves
// between accounts): what a normal month costs.
// How many recent complete months the typical month averages (remembered on this device).
function avgMonths() { try { return Number(localStorage.getItem('ft.avgMonths')) || 3; } catch { return 3; } }

function typicalMonth(a) {
  if (!a || !a.months) return '';
  const n = avgMonths();
  const picker = `<div class="tabs small" role="group" aria-label="Average over">${[3, 6, 12].map((k) => `<button data-avg="${k}" class="${k === n ? 'on' : ''}">${k} mo</button>`).join('')}</div>`;
  const span = a.months === 1 ? monthName(a.from) : `${shortMonth(a.from)} ${a.from.slice(0, 4)} – ${shortMonth(a.to)} ${a.to.slice(0, 4)}`;
  const top = a.byCategory.slice(0, 6);
  const max = top[0]?.monthly ?? 1;
  return `<div class="card typical ov-typical"><div class="card-head"><h2>Your typical month</h2><div class="typical-when"><span class="muted small">average of ${a.months} complete month${a.months === 1 ? '' : 's'} · ${span}</span>${picker}</div></div>
    <div class="typical-grid">
      <div class="kpi"><div class="label">Spending</div><div class="value num neg">${money(a.expenses)}</div><div class="sub">median ${money(a.medianExpenses)}</div></div>
      <div class="kpi"><div class="label">Income</div><div class="value num pos">${money(a.income)}</div><div class="sub">per month</div></div>
      <div class="kpi"><div class="label">Kept</div><div class="value num ${a.net < 0 ? 'neg' : ''}">${money(a.net)}</div><div class="sub">${a.savingsRate == null ? '' : `${a.savingsRate}% of income`}</div></div>
      <div class="typical-cats">${top.map((c) => `<a class="row" href="#/transactions?category=${c.id}"><span class="dot" style="background:${c.color}"></span><div class="grow"><div class="name small">${esc(c.name)}</div>
        <div class="bar"><span style="width:${Math.max(2, (c.monthly / max) * 100)}%;background:${c.color}"></span></div></div><span class="num small">${money(c.monthly)}</span></a>`).join('')}</div>
    </div>
    <p class="muted small" style="margin:10px 0 0">Not counted as spending: savings &amp; investments, home purchase, card bills already itemized, and moves between your accounts.
      <a href="#/transactions?kind=transfer">See them</a> · a one-off still in “Other expenses”? Set it to <i>Home purchase</i> (or another transfer category) in Transactions.</p></div>`;
}

function budgetRow(b) {
  return `<div class="row"><span class="dot" style="background:${b.color}"></span><div class="grow">
    <div class="split" style="gap:6px"><span class="name">${esc(b.name)}</span><span class="num small ${b.status === 'over' ? 'bad' : 'muted'}" style="text-align:end;flex:0 0 auto">${money(b.spent)} / ${money(b.monthly_limit)}</span></div>
    <div class="bar status-${b.status}" title="${b.pct}% used, ${b.pace}% of the month gone"><span style="width:${Math.min(100, b.pct)}%"></span>${b.pace < 100 && b.pace > 0 ? `<i class="pace" style="left:${b.pace}%"></i>` : ''}</div>
    <div class="muted small">${b.remaining >= 0 ? `${money(b.remaining)} left` : `<span class="bad">${money(-b.remaining)} over</span>`}${b.status === 'ahead' ? ' · spending ahead of pace' : ''}</div></div></div>`;
}

pages.transactions = async (params) => {
  const q = { month: params.get('month') ?? state.month ?? '', category: params.get('category') ?? '', account: params.get('account') ?? '', kind: params.get('kind') ?? '', q: params.get('q') ?? '', sort: params.get('sort') ?? '' };
  if (!state.months.length) state.months = (await api('/overview')).months;
  const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v)).toString();
  const d = await api(`/transactions?${qs}&limit=500`);
  const months = [...new Set(state.months)].sort().reverse();
  main.innerHTML = `
    <div class="head"><h1>Transactions</h1><div class="tools"><a href="/api/export.csv${q.month ? `?month=${q.month}` : ''}"><button>Export CSV</button></a><button id="add-cash">Add cash expense</button></div></div>
    <div class="card" style="margin-bottom:14px"><form id="filters" class="form-grid">
      <label>Search<input name="q" value="${esc(q.q)}" placeholder="merchant, memo…" dir="auto"></label>
      <label>Month<select name="month"><option value="">All</option>${months.map((m) => `<option value="${m}" ${m === q.month ? 'selected' : ''}>${monthOption(m)}</option>`).join('')}</select></label>
      <label>Category<select name="category"><option value="">All</option><option value="none" ${q.category === 'none' ? 'selected' : ''}>Uncategorized</option>${catOptions(Number(q.category))}</select></label>
      <label>Type<select name="kind"><option value="">All</option>${['expense', 'income', 'transfer'].map((k) => `<option ${k === q.kind ? 'selected' : ''}>${k}</option>`).join('')}</select></label>
      <label>Account<select name="account"><option value="">All</option>${state.accounts.filter((a) => !a.hidden).map((a) => `<option value="${esc(a.id)}" ${a.id === q.account ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></label>
    </form></div>
    <div class="card"><div class="card-head"><h2>${d.count} transaction${d.count === 1 ? '' : 's'}</h2><span class="small tx-net">${q.kind === 'transfer' ? `total ${signed(d.total)}`
      : `${d.income && d.spent ? `${signed(d.income)} − ${money(-d.spent, true)} = <b>net ${signed(d.total)}</b>`
        : d.income ? `<b>income ${signed(d.income)}</b>` : `<b>spent ${money(-d.spent, true)}</b>`}${d.transfers ? `<span class="muted"> · ${money(Math.abs(d.transfers), true)} in transfers not counted</span>` : ''}`}</span></div>
    <div class="table-wrap"><table class="t-tx"><thead><tr>${[['date', 'Date', ''], ['description', 'Description', ''], ['account', 'Account', 'hide-sm'], ['category', 'Category', ''], ['amount', 'Amount', 'right']]
      .map(([k, label, cls]) => {
        const cur = (q.sort || '-date').replace(/^-/, '') === k;
        const desc = (q.sort || '-date').startsWith('-');
        return `<th class="${cls}" aria-sort="${cur ? (desc ? 'descending' : 'ascending') : 'none'}"><button type="button" class="sort${cur ? ' on' : ''}" data-sort="${k}">${label}<i>${cur ? (desc ? '↓' : '↑') : '↕'}</i></button></th>`;
      }).join('')}<th></th></tr></thead><tbody>
    ${d.rows.map((t) => `<tr class="${t.status}" data-id="${esc(t.id)}">
      <td class="num muted">${dateFmt(t.date)}</td>
      <td class="desc"><div class="d" dir="auto" title="${esc(t.description)}">${esc(t.description)}</div>
        <div class="muted small">${[t.status === 'pending' ? '<span class="pill warn">pending</span>' : '',
          t.processed_date && t.month !== t.date.slice(0, 7) ? `charged ${dateFmt(t.processed_date)}` : '', t.installment_total ? `payment ${t.installment_number}/${t.installment_total}` : '',
          t.original_currency && t.original_currency !== t.currency && t.original_amount ? `${Math.abs(t.original_amount)} ${esc(t.original_currency)}` : '', t.memo ? `<span dir="auto">${esc(t.memo)}</span>` : '', t.note ? `📝 <span dir="auto">${esc(t.note)}</span>` : ''].filter(Boolean).join(' · ')}</div></td>
      <td class="muted small hide-sm">${esc(t.account_name)}</td>
      <td><select data-act="cat" aria-label="Category">${t.category_source === 'default' ? '<option value="" selected>— uncategorized —</option>' : ''}${catOptions(t.category_id)}</select></td>
      <td class="right">${signed(t.amount)}</td>
      <td class="right"><button class="ghost" data-act="more" title="Rule / note">⋯</button></td></tr>`).join('') || '<tr><td colspan="6" class="empty">Nothing matches</td></tr>'}
    </tbody></table></div>${d.count > d.rows.length ? `<p class="muted small">Showing the first ${d.rows.length}. Narrow the filters to see the rest.</p>` : ''}</div>`;

  const form = $('#filters');
  const apply = (sort = q.sort) => {
    const f = new URLSearchParams(new FormData(form));
    if (sort) f.set('sort', sort);
    for (const [k, v] of [...f]) if (!v && k !== 'month') f.delete(k); // an empty month means "All", not this month
    location.hash = `#/transactions?${f}`;
  };
  // Click a header to sort by it; again to flip. New columns start biggest/latest first for
  // amounts and dates, A→Z for text.
  main.querySelector('thead').addEventListener('click', (e) => {
    const k = e.target.closest('[data-sort]')?.dataset.sort;
    if (!k) return;
    const cur = q.sort || '-date';
    const next = cur.replace(/^-/, '') === k ? (cur.startsWith('-') ? k : `-${k}`) : (['date'].includes(k) ? `-${k}` : k);
    apply(next === '-date' ? '' : next);
  });
  form.addEventListener('change', () => apply());
  form.addEventListener('submit', (e) => { e.preventDefault(); apply(); });
  form.elements.q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); apply(); } });

  main.querySelector('tbody').addEventListener('change', async (e) => {
    if (e.target.dataset.act !== 'cat') return;
    const tr = e.target.closest('tr');
    const t = d.rows.find((r) => r.id === tr.dataset.id);
    await api(`/transactions/${encodeURIComponent(t.id)}`, { method: 'PATCH', body: { category_id: Number(e.target.value) } });
    const cat = state.categories.find((c) => c.id === Number(e.target.value));
    toast(`Set to ${cat.name}`);
    const others = d.rows.filter((r) => r.id !== t.id && r.description === t.description && r.category_id !== cat.id).length;
    if (others || t.category_source !== 'manual') offerRule(t, cat);
  });
  main.querySelector('tbody').addEventListener('click', async (e) => {
    if (e.target.dataset.act !== 'more') return;
    const t = d.rows.find((r) => r.id === e.target.closest('tr').dataset.id);
    const r = await ask(t.description, [
      { name: 'note', label: 'Note', value: t.note ?? '', full: true },
      { name: 'rule', label: 'Also make a rule: description contains…', value: '', placeholder: t.description, full: true },
      { name: 'category_id', label: 'Rule category', type: 'select', value: t.category_id, options: state.categories.map((c) => ({ value: c.id, label: `${c.name} (${c.kind})` })), full: true },
    ], { danger: t.id.startsWith('manual:') ? 'Delete' : null });
    if (!r) return;
    if (r.__danger) { await api(`/transactions/${encodeURIComponent(t.id)}`, { method: 'DELETE' }); return render(); }
    if ((r.note ?? '') !== (t.note ?? '')) await api(`/transactions/${encodeURIComponent(t.id)}`, { method: 'PATCH', body: { note: r.note } });
    if (r.rule.trim()) {
      const res = await api('/rules', { method: 'POST', body: { pattern: r.rule.trim(), category_id: Number(r.category_id) } });
      toast(`Rule saved · ${res.recategorized} transaction${res.recategorized === 1 ? '' : 's'} updated`);
    }
    render();
  });
  $('#add-cash').addEventListener('click', addCash);
};

async function offerRule(t, cat) {
  const r = await ask(`Always file this as ${cat.name}?`, [
    { name: 'pattern', label: 'When the description contains', value: t.description, required: true, full: true },
  ], { submit: 'Create rule', note: 'Applies to past and future transactions (ones you set by hand stay as they are). Shorten it to the merchant name so it matches every branch.' });
  if (!r) return render();
  const res = await api('/rules', { method: 'POST', body: { pattern: r.pattern.trim(), category_id: cat.id } });
  toast(`Rule saved · ${res.recategorized} transaction${res.recategorized === 1 ? '' : 's'} updated`);
  render();
}

async function addCash() {
  let acc = state.accounts.find((a) => a.company === 'manual' && a.kind === 'other' && a.name === 'Cash');
  const r = await ask('Add cash transaction', [
    { name: 'description', label: 'Description', required: true, full: true },
    { name: 'amount', label: 'Amount (₪, spent)', type: 'number', step: '0.01', required: true },
    { name: 'date', label: 'Date', type: 'date', value: todayIso(), required: true, full: true, pick: { from: new Date().getFullYear() - 5, to: new Date().getFullYear() + 1, quick: [{ label: 'Today', value: todayIso() }, { label: 'Yesterday', value: fromToday(0, 0, -1) }] } },
    { name: 'category_id', label: 'Category', type: 'select', options: state.categories.filter((c) => c.kind === 'expense').map((c) => ({ value: c.id, label: c.name })), full: true },
  ], { submit: 'Add' });
  if (!r) return;
  if (!acc) acc = await api('/accounts', { method: 'POST', body: { name: 'Cash', kind: 'other', balance: 0 } });
  await api(`/accounts/${encodeURIComponent(acc.id)}`, { method: 'PATCH', body: { in_net_worth: false } });
  await api('/transactions', { method: 'POST', body: { account_id: acc.id, description: r.description, amount: -Math.abs(Number(r.amount)), date: r.date, category_id: Number(r.category_id) } });
  await loadRefs();
  toast('Added');
  render();
}

pages.budgets = async () => {
  const month = state.month;
  const d = await api(`/budgets${month ? `?month=${month}` : ''}`);
  state.month = d.month;
  const by = new Map(d.budgets.map((b) => [b.category_id, b]));
  const expense = state.categories.filter((c) => c.kind === 'expense');
  const total = d.budgets.reduce((s, b) => s + b.monthly_limit, 0);
  const spent = d.budgets.reduce((s, b) => s + b.spent, 0);
  main.innerHTML = `
    <div class="head"><h1>Budgets</h1><div class="tools">${monthPicker()}<button id="suggest">Fill from 3-month average</button></div></div>
    <div class="grid">
      <div class="card kpi span-4"><div class="label">Budgeted</div><div class="value num">${money(total)}</div><div class="sub">per month, ${d.budgets.length} categories</div></div>
      <div class="card kpi span-4"><div class="label">Spent in budgeted categories</div><div class="value num">${money(spent)}</div><div class="sub">${monthName(d.month)}</div></div>
      <div class="card kpi span-4"><div class="label">Left</div><div class="value num ${total - spent < 0 ? 'neg' : ''}">${money(total - spent)}</div><div class="sub">${d.budgets.filter((b) => b.status === 'over').length} over budget</div></div>
      <div class="card span-12"><div class="card-head"><h2>Monthly limits</h2><span class="muted small">The thin mark on each bar is how much of the month has gone by.</span></div>
      <div class="table-wrap"><table class="t-budget"><thead><tr><th>Category</th><th class="right">3-mo avg</th><th style="width:140px">Limit</th><th style="min-width:200px">${monthName(d.month)}</th></tr></thead><tbody>
      ${expense.map((c) => { const b = by.get(c.id); return `<tr data-id="${c.id}">
        <td><span class="dot" style="background:${c.color};display:inline-block;margin-inline-end:8px"></span>${esc(c.name)}</td>
        <td class="right num muted" data-label="3-month avg">${d.avg3[c.id] ? money(d.avg3[c.id]) : '—'}</td>
        <td><input type="text" data-num autocomplete="off" value="${esc(fmtNum(b?.monthly_limit ?? ''))}" placeholder="no limit" style="width:120px" data-act="limit" inputmode="decimal" aria-label="Monthly limit for ${esc(c.name)}"></td>
        <td>${b ? `<div class="bar status-${b.status}"><span style="width:${Math.min(100, b.pct)}%"></span>${b.pace > 0 && b.pace < 100 ? `<i class="pace" style="left:${b.pace}%"></i>` : ''}</div>
          <div class="small muted num">${money(b.spent)} · ${b.pct}%${b.remaining < 0 ? ` · <span class="bad">${money(-b.remaining)} over</span>` : ''}</div>` : '<span class="muted small">—</span>'}</td></tr>`; }).join('')}
      </tbody></table></div></div></div>`;
  bindMonthPicker(render);
  main.querySelector('tbody').addEventListener('change', async (e) => {
    if (e.target.dataset.act !== 'limit') return;
    const id = e.target.closest('tr').dataset.id;
    const v = numOf(e.target.value.trim());
    if (v === '' || Number(v) === 0) await api(`/budgets/${id}`, { method: 'DELETE' });
    else await api(`/budgets/${id}`, { method: 'PUT', body: { monthly_limit: Number(v) } });
    toast('Budget saved');
    render();
  });
  $('#suggest').addEventListener('click', async () => {
    const missing = expense.filter((c) => !by.has(c.id) && d.avg3[c.id] > 0);
    if (!missing.length) return toast('Every category with spending already has a budget');
    if (!(await confirmBox(`Add ${missing.length} budgets?`, `Each limit is the category's average over the last 3 months, rounded up to ₪50. Existing limits stay as they are.`, 'Add'))) return;
    for (const c of missing) await api(`/budgets/${c.id}`, { method: 'PUT', body: { monthly_limit: Math.ceil(d.avg3[c.id] / 50) * 50 } });
    render();
  });
};

const SAVE_COLORS = ['#0ea5e9', '#f59e0b', '#10b981', '#8b5cf6', '#ef4444', '#14b8a6', '#64748b'];
const SAVE_ICON = { rsu: '📉', capital: '📈', free: '🛡️', pension: '🔒' };
const savePrefs = () => { try { return JSON.parse(localStorage.getItem('ft.savings') || '{}'); } catch { return {}; } };
const saveSavePrefs = (p) => { try { localStorage.setItem('ft.savings', JSON.stringify(p)); } catch { /* private mode */ } };
// Thin a series to at most n points (keeps the last one) so long ranges stay light on a phone.
const thin = (pts, n = 120) => (pts.length <= n ? pts : pts.filter((_, i) => i % Math.ceil(pts.length / n) === 0 || i === pts.length - 1));
const dayLabel = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: '2-digit' });

pages.savings = async () => {
  const pr = { range: '1y', pension: false, ...savePrefs() };
  const [mix, h, goals, ov, portfolios, holdings] = await Promise.all([api('/mix'), api(`/savings?range=${pr.range}`), api('/goals'), api(`/overview${state.month ? `?month=${state.month}` : ''}`), api('/portfolios'), api('/holdings')]);
  const flow = ov.cashflow;
  const av = ov.averages;
  const thisMonth = flow.at(-1);
  const done = av?.months ? flow.filter((m) => m.month >= av.from && m.month <= av.to) : [];
  const rate = (m) => (m.income > 0 ? Math.round((m.net / m.income) * 1000) / 10 : null);
  const avgRate = av?.savingsRate ?? null;
  const accs = h.accounts.map((a, i) => ({ ...a, color: SAVE_COLORS[i % SAVE_COLORS.length] }));
  const counted = accs.filter((a) => pr.pension || !a.pension);
  const pensionAcc = accs.filter((a) => a.pension);
  const before = counted.reduce((t, a) => t + a.value, 0);
  const after = counted.reduce((t, a) => t + a.afterTax, 0);
  const tot = h.total.map((p) => ({ date: p.date, value: pr.pension ? p.withPension : p.value }));
  const totChange = tot.length > 1 ? before - tot[0].value : null;
  const estAcc = accs.find((a) => a.points.some((p) => p.est));
  const chg = (abs, pct, since) => `<span class="chg ${abs < 0 ? 'neg' : 'pos'}">${abs < 0 ? '▼' : '▲'} ${money(Math.abs(abs))}${pct != null ? ` (${Math.abs(pct)}%)` : ''}</span> <span class="muted">since ${dayLabel(since)}</span>`;
  const rangeTabs = `<div class="tabs small" role="group" aria-label="Period">${[['3m', '3M'], ['1y', '1Y'], ['all', 'All']].map(([v, l]) => `<button data-range="${v}" class="${v === pr.range ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const portfolioOf = (a) => portfolios.find((p) => p.accountId === a.id || `${p.company}:portfolio` === a.id);
  main.innerHTML = `
    <div class="head"><h1>Savings</h1><div class="tools"><button id="add-goal">New goal</button></div></div>
    <div class="grid">
      ${mixCard(mix)}
      <div class="card span-12 save-hero">
        <div class="card-head"><h2>Savings &amp; investments</h2>${rangeTabs}</div>
        <div class="nw-pair">
          <div class="kpi"><div class="label">Before tax</div><div class="value num">${money(before)}</div></div>
          <div class="kpi post"><div class="label">After tax</div><div class="value num">≈ ${money(after)}</div></div>
        </div>
        <div class="small save-hero-sub">${totChange != null && tot.length > 1 ? chg(totChange, tot[0].value ? Math.round((totChange / tot[0].value) * 1000) / 10 : null, tot[0].date) : ''}
          ${pensionAcc.length ? `<label class="check small"><input type="checkbox" id="with-pension" ${pr.pension ? 'checked' : ''}> Include pension (${money(pensionAcc.reduce((t, a) => t + a.value, 0))}, locked until 60)</label>` : ''}</div>
        <div class="chart"><canvas id="c-save"></canvas></div>
        <p class="muted small">${estAcc ? `${esc(estAcc.name)} before ${dayLabel(estAcc.estimatedUntil)} is today's shares at each day's price. ` : ''}The others are read on each sync; before their first reading they're held at it. Dashed = not a reading.</p>
      </div>

      <div class="card span-12 highs"><div class="card-head"><h2>Highs vs today</h2><span class="muted small">highest value each has had, against today</span></div>
        ${(() => {
          const tp = pr.pension ? h.peakWithPension : h.peak;
          const row = (name, color, today, pk, few) => `<div class="hi-row">
            <div class="hi-name"><span class="dot" style="background:${color}"></span><b>${name}</b></div>
            <div class="hi-bar" title="${pk.at ? 'at its high' : `${pk.pct}% of its high`}"><span style="width:${Math.min(100, pk.pct)}%;background:${color}"></span>${pk.at ? '' : `<i style="left:100%"></i>`}</div>
            <div class="hi-nums small">${few ? '<span class="muted">one reading so far</span>'
              : pk.at ? '<span class="pos">▲ at its high today</span>'
              : `<span class="neg">▼ ${money(pk.drop)} (${Math.round((100 - pk.pct) * 10) / 10}%)</span> <span class="muted">below its high of ${money(pk.value)} on ${dayLabel(pk.date)}${pk.est ? ' (est.)' : ''}</span>`}</div>
            <div class="hi-today num">${money(today)}</div></div>`;
          return `<div class="hi-rows">${row(pr.pension ? 'All, with pension' : 'All savings', 'var(--ink)', before, tp, false)}
            ${counted.map((a) => row(esc(a.name), a.color, a.value, a.peak, a.points.length <= 1)).join('')}</div>`;
        })()}
      </div>

      ${accs.map((a) => `<div class="card span-6 save-acc${a.pension && !pr.pension ? ' dim' : ''}" data-id="${esc(a.id)}">
        <div class="card-head"><h2><span class="dot" style="background:${a.color}"></span>${SAVE_ICON[a.kind] ?? '•'} ${esc(a.name)}</h2><span class="pill">${esc(a.tag)}</span></div>
        <div class="save-acc-row">
          <div><div class="value num">${money(a.value)}</div>
            <div class="sub small">${a.tax ? `≈ ${money(a.afterTax)} after tax <span class="muted">(−${money(a.tax)}${a.rough ? ', rough' : ''})</span>` : `<span class="muted">${a.pension ? 'paid monthly from 60' : a.kind === 'capital' ? 'no gain to tax right now' : 'no tax to pay'}</span>`}</div></div>
          <div class="small right">${a.change ? chg(a.change.abs, a.change.pct, a.change.since) : `<span class="muted">first reading ${dayLabel(a.updated)}</span>`}</div>
        </div>
        ${a.points.length > 1 ? `<div class="chart spark"><canvas id="c-acc-${esc(a.id.replace(/[^\w-]/g, '_'))}"></canvas></div>` : '<p class="muted small save-wait">The chart fills in with each sync.</p>'}
        ${a.points.some((p) => p.est) ? `<p class="muted small" style="margin:4px 0 0">Dashed: estimate from today's holdings at past prices, from ${dayLabel(a.points[0].date)}${a.partialEstimate ? '; holdings without a public price held at today\'s value' : ''}.</p>` : ''}
        ${a.calc ? calcHtml(a.calc) : ''}
        ${portfolioOf(a) ? `<details class="save-more"><summary>${(portfolioOf(a).holdings ?? []).length} holdings</summary>${portfolioCard(portfolioOf(a), ov.netWorth.tax.items)}</details>` : ''}
      </div>`).join('')}

      <details class="card span-12 save-stocks" ${holdings.length ? '' : 'open'}><summary><b>Stocks you hold directly</b> <span class="muted small">RSUs, another broker · add, edit, grant prices</span></summary>${holdingsCard(holdings, ov.netWorth.tax.items)}</details>

      <div class="card span-12"><div class="card-head"><h2>Savings rate by month</h2><span class="muted small">${avgRate == null ? '' : `average <b>${avgRate}%</b> over ${av.months} months`}</span></div><div class="chart short"><canvas id="c-rate"></canvas></div></div>

      ${goals.map((g) => `<div class="card goal span-4" data-id="${g.id}">
        <div class="card-head"><h2><span class="dot" style="background:${g.color};display:inline-block;margin-inline-end:8px"></span>${esc(g.name)}</h2><button class="ghost" data-act="edit">Edit</button></div>
        <div class="value num">${money(g.progress)} <span class="muted small">/ ${money(g.target)}</span></div>
        <div class="bar big" style="margin:10px 0"><span style="width:${g.pct}%;background:${g.color}"></span></div>
        <div class="muted small">${g.pct}%${g.target_date ? ` · by ${new Date(g.target_date).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' })}` : ''}${g.monthlyNeeded ? ` · <b>${money(g.monthlyNeeded)}/mo</b> to make it` : ''}${g.account_id ? ` · tracks ${esc(g.account_name)}` : ''}</div>
        ${g.account_id ? '' : `<div class="split" style="margin-top:12px"><button data-act="add">+ Add money</button><button data-act="take" class="ghost">Withdraw</button></div>`}
      </div>`).join('')}
    </div>`;

  // Total: one stacked band per account.
  const dates = thin(tot).map((p) => p.date);
  const valueAt = (a, d) => { let v = a.points[0].value; for (const p of a.points) { if (p.date > d) break; v = p.value; } return v; };
  chart('c-save', {
    type: 'line',
    data: { labels: dates.map(dayLabel), datasets: counted.map((a) => ({ label: a.name, data: dates.map((d) => valueAt(a, d)), borderColor: a.color, backgroundColor: `${a.color}55`, fill: true, stack: 's', pointRadius: 0, borderWidth: 1.5, tension: 0.2,
      // Dashed where it's not a reading: an estimate, or before the first reading (held at that value).
      segment: { borderDash: (c) => { const d = dates[c.p1DataIndex]; const firstReal = a.points.find((p) => !p.est)?.date; return d < (firstReal ?? '') || a.points.find((p) => p.date === d)?.est ? [4, 3] : undefined; } } })) },
    options: { interaction: { mode: 'index', intersect: false }, plugins: { legend: { position: 'bottom', labels: { boxWidth: 10 } }, tooltip: { ...tip, callbacks: { ...tip.callbacks, footer: (items) => `Total ${money(items.reduce((t, i) => t + i.parsed.y, 0))}` } } },
      scales: { y: { stacked: true, beginAtZero: true, ticks: { callback: (v) => (v >= 1e6 ? `₪${(v / 1e6).toFixed(1)}M` : `₪${Math.round(v / 1000)}k`) } }, x: { ticks: { maxTicksLimit: 6, maxRotation: 0 } } } },
  });
  // Each account: its own line.
  for (const a of accs.filter((x) => x.points.length > 1)) {
    const pts = thin(a.points, 90);
    chart(`c-acc-${a.id.replace(/[^\w-]/g, '_')}`, {
      type: 'line',
      data: { labels: pts.map((p) => dayLabel(p.date)), datasets: [{ label: a.name, data: pts.map((p) => p.value), borderColor: a.color, backgroundColor: `${a.color}22`, fill: true, borderWidth: 2, tension: 0.2,
        // a dot on the highest point shown
        pointRadius: pts.map((p) => (p.value === Math.max(...pts.map((q) => q.value)) && !a.peak?.at ? 4 : 0)), pointBackgroundColor: a.color,
        segment: { borderDash: (c) => (pts[c.p1DataIndex]?.est ? [4, 3] : undefined) } },
        ...(a.peak && !a.peak.at ? [{ label: `High ${money(a.peak.value)}`, data: pts.map(() => a.peak.value), borderColor: css('--muted'), borderDash: [2, 4], borderWidth: 1, pointRadius: 0, fill: false }] : [])] },
      options: { interaction: { mode: 'index', intersect: false }, plugins: { legend: { display: false }, tooltip: { ...tip, callbacks: { ...tip.callbacks, afterLabel: (c) => (pts[c.dataIndex]?.est ? 'estimate: today’s shares' : '') } } },
        scales: { y: { ticks: { maxTicksLimit: 4, callback: (v) => (v >= 1e6 ? `₪${(v / 1e6).toFixed(2)}M` : `₪${Math.round(v / 1000)}k`) } }, x: { ticks: { maxTicksLimit: 4, maxRotation: 0 } } } },
    });
  }
  chart('c-rate', {
    type: 'bar',
    // Bars are capped at ±100% so one extreme month can't flatten the rest; tooltips show the real rate.
    data: { labels: done.map((m) => shortMonth(m.month)), datasets: [{ label: 'Savings rate', data: done.map((m) => { const r = rate(m); return r == null ? null : Math.max(-100, Math.min(100, r)); }),
      backgroundColor: done.map((m) => (m.net < 0 ? css('--expense') : css('--accent'))), borderRadius: 4 }] },
    options: { plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => { const m = done[c.dataIndex]; return [`${rate(m)}% kept`, `${money(m.income)} in · ${money(m.expenses)} out`]; } } } },
      scales: { y: { suggestedMin: 0, max: 100, ticks: { callback: (v) => `${v}%` } }, x: { grid: { display: false } } } },
  });

  // Stocks vs cash: the goal's months and a keren hishtalmut's track, kept on the server.
  main.querySelector('#mix-months')?.addEventListener('change', async (e) => { const n = Number(numOf(e.target.value)); if (n >= 1) { await api(`/mix?goalMonths=${n}`); render(); } });
  main.querySelectorAll('[data-track]').forEach((sel) => sel.addEventListener('change', async () => { await api(`/mix?trackId=${encodeURIComponent(sel.dataset.track)}&track=${sel.value}`); render(); }));
  $('#add-goal').addEventListener('click', () => editGoal());
  main.querySelectorAll('[data-range]').forEach((b) => b.addEventListener('click', () => { pr.range = b.dataset.range; saveSavePrefs(pr); render(); }));
  $('#with-pension')?.addEventListener('change', (e) => { pr.pension = e.target.checked; saveSavePrefs(pr); render(); });
  bindHoldings(holdings);
  main.addEventListener('click', async (e) => {
    const act = e.target.dataset.act;
    const card = e.target.closest('.goal');
    if (!act || !card) return;
    const g = goals.find((x) => x.id === Number(card.dataset.id));
    if (act === 'edit') return editGoal(g);
    const r = await ask(act === 'add' ? `Add to ${g.name}` : `Withdraw from ${g.name}`, [{ name: 'amount', label: 'Amount (₪)', type: 'number', step: '0.01', min: 0, required: true }], { submit: act === 'add' ? 'Add' : 'Withdraw' });
    if (!r) return;
    await api(`/goals/${g.id}/contribute`, { method: 'POST', body: { amount: (act === 'add' ? 1 : -1) * Math.abs(Number(r.amount)) } });
    render();
  });
};

// Stocks held outside the synced banks (RSUs, another broker), valued from live prices.
// Before-tax value and what selling would leave, from the net worth's tax estimate.
function afterTaxKpis(value, items) {
  const tax = items.reduce((s, i) => s + i.tax, 0);
  const rough = items.some((i) => i.estimated);
  return `<div class="kpi"><div class="label">Value before tax</div><div class="value num">${money(value)}</div><div class="sub">counted in net worth</div></div>
    <div class="kpi"><div class="label">After tax${rough ? ' (rough)' : ''}</div><div class="value num">${money(value - tax)}</div>
      <div class="sub">−${money(tax)} if sold today${items.length === 1 ? ` · ${esc(items[0].how)}` : ''}</div></div>`;
}

function holdingsCard(hs, taxItems = []) {
  const total = hs.reduce((s, h) => s + (h.value_ils ?? 0), 0);
  const when = hs.map((h) => h.price_at).filter(Boolean).sort().at(-1);
  const rows = hs.map((h) => `<tr data-sym="${esc(h.symbol)}"><td><b>${esc(h.label)}</b><div class="muted small">${esc(h.symbol)} · ${h.tax_mode === 'rsu102' ? `RSU 102${h.cost_basis == null ? ', no grant price' : `, grant ${h.currency === 'USD' ? '$' : ''}${Number(h.cost_basis).toFixed(2)}`}` : h.tax_mode === 'none' ? 'no tax' : 'capital gains'}${h.error ? ` · <span class="bad">${esc(h.error)}</span>` : ''}</div></td>
      <td class="right num" data-label="Shares">${h.shares.toLocaleString('en-US')}</td>
      <td class="right num" data-label="Price">${h.price == null ? '—' : `${h.price.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${esc(h.currency)}`}</td>
      <td class="right num" data-label="Value ($)">${h.price == null || h.currency !== 'USD' ? '—' : `$${Math.round(h.shares * h.price).toLocaleString('en-US')}`}</td>
      <td class="right num" data-label="Value (₪)"><b>${money(h.value_ils)}</b></td>
      <td class="right"><button class="ghost" data-act="hold-edit">Edit</button></td></tr>`).join('');
  return `<div class="card span-12" id="holdings"><div class="card-head"><h2>📊 Other stocks</h2>
      <div class="tools" style="display:flex;gap:6px;flex-wrap:wrap"><button id="hold-add">Add stock</button>${hs.length ? '<button class="ghost" id="hold-refresh">Refresh prices</button>' : ''}</div></div>
    <p class="muted small" style="margin:-6px 0 8px">Shares you hold outside the synced banks (RSUs, another broker), valued from live prices in ₪ every 4 hours${when ? ` · last ${new Date(when).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}` : ''}.</p>
    ${hs.length ? `<div class="split" style="margin-bottom:8px">${afterTaxKpis(total, taxItems.filter((i) => i.key?.startsWith('stock:')))}</div>
    <div class="table-wrap"><table class="t-hold t-other"><thead><tr><th>Stock</th><th class="right">Shares</th><th class="right">Price</th><th class="right">Value ($)</th><th class="right">Value (₪)</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
    : '<div class="empty">None yet</div>'}</div>`;
}

function bindHoldings(hs) {
  const edit = async (h = null) => {
    const r = await ask(h ? `Edit ${h.symbol}` : 'Add a stock', [
      { name: 'symbol', label: 'Symbol (as on Yahoo Finance, e.g. AAPL, VOO, TEVA.TA)', value: h?.symbol ?? '', required: true, full: true },
      { name: 'shares', label: 'Shares', type: 'number', step: 'any', min: 0, value: h?.shares ?? '', required: true },
      { name: 'label', label: 'Name', value: h?.label ?? '', placeholder: 'ACME (RSUs)' },
      { name: 'taxMode', label: 'Tax when sold (for the after-tax net worth)', type: 'select', value: h?.tax_mode ?? 'capital', full: true, options: [
        { value: 'rsu102', label: 'RSUs, section 102: grant value as salary, rise as capital gain' },
        { value: 'capital', label: 'Shares you bought: 25% of the gain' },
        { value: 'none', label: 'No tax' }] },
      { name: 'costBasis', label: 'Price at grant / cost per share (same currency as the price)', type: 'number', step: 'any', min: 0, value: h?.cost_basis ?? '' },
      { name: 'incomeRate', label: 'Your marginal income tax % (RSUs)', type: 'number', step: '1', min: 0, value: h?.income_rate ?? 47 },
    ], { danger: h ? 'Remove' : null, submit: h ? 'Save' : 'Add', note: 'The price is looked up right away. Leave the grant price empty if unknown: the estimate then treats the whole value as salary (on the safe side).' });
    if (!r) return;
    try {
      if (r.__danger) await api(`/holdings/${encodeURIComponent(h.symbol)}`, { method: 'DELETE' });
      else {
        if (h && r.symbol.trim().toUpperCase() !== h.symbol) await api(`/holdings/${encodeURIComponent(h.symbol)}`, { method: 'DELETE' });
        const saved = await api(`/holdings/${encodeURIComponent(r.symbol.trim())}`, { method: 'PUT', body: { shares: Number(r.shares), label: r.label, taxMode: r.taxMode, costBasis: r.costBasis, incomeRate: r.incomeRate } });
        toast(saved.error ? `Saved, but ${saved.error}` : `${saved.symbol}: ${money(saved.value_ils)}`);
      }
    } catch (e) { return toast(e.message); }
    await loadRefs();
    render();
  };
  $('#hold-add')?.addEventListener('click', () => edit());
  $('#hold-refresh')?.addEventListener('click', async (e) => { e.target.disabled = true; await api('/holdings/refresh', { method: 'POST' }); render(); });
  $('#holdings')?.addEventListener('click', (e) => {
    if (e.target.dataset.act !== 'hold-edit') return;
    edit(hs.find((h) => h.symbol === e.target.closest('tr').dataset.sym));
  });
}

function portfolioCard(p, taxItems = []) {
  const sign = (n) => (n == null ? '' : `<span class="num ${n < 0 ? 'neg' : 'pos'}">${n < 0 ? '' : '+'}${money(n)}</span>`);
  return `<div class="card span-12 portfolio"><div class="card-head"><h2>📈 ${esc({ beinleumi: 'FIBI securities', ibkr: 'IBKR' }[p.company] ?? `${p.company} securities`)}</h2>
      <span class="muted small">as of ${esc(p.asOf ?? new Date(p.readAt).toLocaleString('en-GB'))} · updated on every ${p.company === 'ibkr' ? 'IBKR' : 'FIBI'} sync${p.base && p.base !== 'ILS' ? ` · in ${esc(p.base)} at ₪${Number(p.fx).toFixed(3)}` : ''}</span></div>
    <div class="split" style="margin-bottom:10px">
      ${afterTaxKpis(p.total, taxItems.filter((i) => i.key === p.key))}
      <div class="kpi"><div class="label">Gain over cost</div><div class="value">${sign(p.gain)}</div><div class="sub">${p.gainPct == null ? '' : `${p.gainPct}%`}</div></div>
      <div class="kpi"><div class="label">Cash for trading</div><div class="value num muted">${money(p.cash)}</div><div class="sub">part of the checking balance</div></div>
    </div>
    <div class="table-wrap"><table class="t-hold"><thead><tr><th>Security</th><th class="right">Quantity</th><th class="right">Last price</th><th class="right">Gain</th><th class="right">Value</th></tr></thead><tbody>
    ${(p.holdings ?? []).map((h) => `<tr><td><b dir="auto">${esc(h.name)}</b><div class="muted small" dir="auto">${esc(h.symbol ?? '')}</div></td>
      <td class="right num" data-label="Quantity">${h.quantity == null ? '—' : h.quantity.toLocaleString('en-US')}</td><td class="right num" data-label="Last price">${esc(h.lastPrice ?? '—')}</td>
      <td class="right" data-label="Gain">${sign(h.gain)}${h.gainPct == null ? '' : ` <span class="muted small">${h.gainPct > 0 ? '+' : ''}${h.gainPct}%</span>`}</td>
      <td class="right num" data-label="Value"><b>${money(h.value)}</b></td></tr>`).join('')}
    </tbody></table></div></div>`;
}

async function editGoal(g = null) {
  const accts = state.accounts.filter((a) => !a.hidden && a.kind !== 'card');
  const r = await ask(g ? 'Edit goal' : 'New savings goal', [
    { name: 'name', label: 'Name', value: g?.name, required: true, full: true },
    { name: 'target', label: 'Target (₪)', type: 'number', step: '100', min: 0, value: g?.target, required: true },
    { name: 'target_date', label: 'Target date (optional)', type: 'date', value: g?.target_date ?? '', full: true, pick: { month: true, end: true, empty: 'No date', from: new Date().getFullYear(), to: new Date().getFullYear() + 30, quick: [1, 3, 5].map((n) => ({ label: `in ${n} yr${n > 1 ? 's' : ''}`, value: fromToday(n) })) } },
    { name: 'account_id', label: 'Track an account balance instead of manual deposits', type: 'select', value: g?.account_id ?? '', full: true, options: [{ value: '', label: 'No, I’ll add money by hand' }, ...accts.map((a) => ({ value: a.id, label: a.name }))] },
    { name: 'saved', label: 'Already saved (₪)', type: 'number', step: '0.01', min: 0, value: g?.saved ?? 0 },
    { name: 'color', label: 'Color', type: 'color', value: g?.color ?? '#2a9d8f' },
  ], { danger: g ? 'Delete goal' : null, submit: g ? 'Save' : 'Create' });
  if (!r) return;
  if (r.__danger) { await api(`/goals/${g.id}`, { method: 'DELETE' }); return render(); }
  const body = { ...r, target: Number(r.target), saved: Number(r.saved || 0), account_id: r.account_id || null, target_date: r.target_date || null };
  await api(g ? `/goals/${g.id}` : '/goals', { method: g ? 'PATCH' : 'POST', body });
  render();
}

pages.debt = async (params) => {
  const extra = Number(params.get('extra') ?? state.extra ?? 500);
  state.extra = extra;
  const d = await api(`/debts?extra=${extra}`);
  const total = d.debts.reduce((s, x) => s + x.balance, 0);
  const minTotal = d.debts.reduce((s, x) => s + x.min_payment, 0);
  const strat = state.strategy ?? 'avalanche';
  const plan = d.plans[strat];
  const base = d.plans.minimum;
  const saved = base.totalInterest != null && plan.totalInterest != null ? base.totalInterest - plan.totalInterest : null;
  // The planner is about interest: with none (an interest-free debt, e.g. instalments to a builder),
  // paying it faster saves nothing, so it isn't shown. Comparing methods needs two debts or more.
  const open = d.debts.filter((x) => x.balance > 0);
  const charged = open.filter((x) => x.apr > 0);
  const showPlanner = charged.length > 0;
  const compare = open.length > 1;
  main.innerHTML = `
    <div class="head"><h1>Debt</h1><div class="tools"><button class="primary" id="add-debt">Add debt</button></div></div>
    <div class="grid">
      <div class="card kpi span-4"><div class="label">Total owed</div><div class="value num neg">${money(total)}</div><div class="sub">${d.debts.length} debt${d.debts.length === 1 ? '' : 's'}</div></div>
      <div class="card kpi span-4"><div class="label">Minimum payments</div>${minTotal > 0
        ? `<div class="value num">${money(minTotal)}<span class="muted small">/mo</span></div><div class="sub">${base.months ? `debt-free in ${monthsLabel(base.months)} paying only these` : 'not enough to ever clear it'}</div>`
        : '<div class="value">None</div><div class="sub">no fixed monthly payment: you pay when it’s due</div>'}</div>
      <div class="card kpi span-4"><div class="label">Interest still to pay</div>${!charged.length
        ? `<div class="value num pos">${money(0)}</div><div class="sub">interest-free${open.length === 1 ? '' : ': none of them charge interest'}</div>`
        : base.totalInterest != null ? `<div class="value num">${money(base.totalInterest)}</div><div class="sub">at minimum payments</div>`
        : `<div class="value num">${money(Math.round(charged.reduce((t, x) => t + (x.balance * x.apr) / 1200, 0)))}<span class="muted small">/mo</span></div><div class="sub">accruing now</div>`}</div>
      <div class="card span-12"><div class="card-head"><h2>Your debts</h2><span class="muted small">Balances drop automatically when a bank transaction matches a debt’s pattern.</span></div>
      <div class="table-wrap"><table class="t-debt"><thead><tr><th>Name</th><th class="right">Balance</th><th class="right">Rate</th><th class="right">Monthly</th><th class="right">Payoff at this payment</th><th class="right">Interest left</th><th>Paid off</th><th></th></tr></thead><tbody>
      ${d.debts.map((x) => `<tr data-id="${x.id}"><td><b>${esc(x.name)}</b><div class="muted small">${esc(x.kind)}${x.match_pattern ? ` · matches “<span dir="auto">${esc(x.match_pattern)}</span>”` : ''}</div>
        ${x.paid.n ? `<details class="payments small"><summary>${x.paid.n} payment${x.paid.n === 1 ? '' : 's'} · ${money(x.paid.total)} paid</summary>
          ${x.payments.map((pm) => `<div class="pay-row">${new Date(`${pm.date}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })} · <b class="num">${money(pm.amount)}</b> <span class="muted">· ${pm.transaction_id ? 'bank' : 'by hand'}</span></div>`).join('')}
          ${x.paid.n > x.payments.length ? `<div class="muted">…and ${x.paid.n - x.payments.length} earlier</div>` : ''}</details>` : '<div class="muted small">No payments recorded yet</div>'}</td>
        <td class="right num" data-label="Balance">${money(x.balance)}</td><td class="right num" data-label="Rate">${x.apr}%</td><td class="right num" data-label="Monthly">${x.min_payment > 0 ? money(x.min_payment) : '<span class="muted">none fixed</span>'}</td>
        <td class="right num" data-label="Payoff">${x.min_payment > 0 || x.payoff.months ? monthsLabel(x.payoff.months) : '<span class="muted">as you pay it</span>'}</td><td class="right num" data-label="Interest left">${x.apr > 0 ? money(x.payoff.interest) : `<span class="pos">${money(0)}</span>`}</td>
        <td class="paid" data-label="Paid off">${x.original_amount ? `<div class="bar"><span style="width:${Math.max(0, Math.min(100, (1 - x.balance / x.original_amount) * 100))}%;background:var(--good)"></span></div><div class="muted small">${Math.round((1 - x.balance / x.original_amount) * 100)}% of ${money(x.original_amount)}</div>` : '<span class="muted small">—</span>'}</td>
        <td class="right" style="white-space:nowrap"><button class="ghost" data-act="pay">Payment</button><button class="ghost" data-act="edit">Edit</button></td></tr>`).join('') || '<tr><td colspan="8" class="empty">No debts tracked. Add a mortgage, loan or overdraft to plan its payoff.</td></tr>'}
      </tbody></table></div></div>
      ${showPlanner ? `<div class="card span-12"><div class="card-head"><h2>Payoff planner</h2>
        ${compare ? `<div class="tabs">${['avalanche', 'snowball'].map((s) => `<button data-strat="${s}" class="${s === strat ? 'on' : ''}">${s === 'avalanche' ? 'Avalanche (highest rate first)' : 'Snowball (smallest first)'}</button>`).join('')}</div>` : ''}</div>
        <div class="split" style="align-items:end">
          <label style="flex:2 1 260px">Extra each month on top of minimums: <b class="num" id="extra-val">${money(extra)}</b><input type="range" id="extra" min="0" max="${Math.max(5000, Math.ceil(minTotal / 500) * 500)}" step="100" value="${extra}"></label>
          <div class="kpi"><div class="label">Debt-free in</div><div class="value num">${monthsLabel(plan.months)}</div><div class="sub">${plan.months ? new Date(new Date().getFullYear(), new Date().getMonth() + plan.months, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }) : ''}</div></div>
          <div class="kpi"><div class="label">Interest saved</div><div class="value num pos">${money(saved)}</div><div class="sub">${base.months && plan.months ? `and ${monthsLabel(base.months - plan.months)} sooner` : plan.months ? 'vs. never at the minimums' : 'add more to see'}</div></div>
        </div>
        <div class="rows" style="margin-top:12px">${plan.debts.filter((x) => x.paidOffMonth).sort((a, b) => a.paidOffMonth - b.paidOffMonth).map((x, i) => `<div class="row"><span class="pill">${i + 1}</span><div class="grow name">${esc(x.name)}</div><span class="muted small">paid off in ${monthsLabel(x.paidOffMonth)}</span></div>`).join('')}</div>
        <p class="muted small">Paying ${money(plan.monthlyPayment)} a month in total. When one debt is gone, its payment rolls into the next one. ${compare && d.plans[strat === 'avalanche' ? 'snowball' : 'avalanche'].totalInterest != null ? `Comparing with the other method: ${strat === 'avalanche' ? 'snowball' : 'avalanche'} pays ${money(d.plans[strat === 'avalanche' ? 'snowball' : 'avalanche'].totalInterest)} in interest.` : ''}</p></div>` : ''}
    </div>`;
  $('#add-debt').addEventListener('click', () => editDebt());
  const slider = $('#extra');
  slider?.addEventListener('input', () => ($('#extra-val').textContent = money(Number(slider.value))));
  slider?.addEventListener('change', () => { state.extra = Number(slider.value); location.hash = `#/debt?extra=${slider.value}`; });
  main.querySelectorAll('[data-strat]').forEach((b) => b.addEventListener('click', () => { state.strategy = b.dataset.strat; render(); }));
  main.querySelector('tbody').addEventListener('click', async (e) => {
    const act = e.target.dataset.act;
    if (!act) return;
    const x = d.debts.find((y) => y.id === Number(e.target.closest('tr').dataset.id));
    if (act === 'edit') return editDebt(x);
    const interest = Math.round((x.balance * x.apr) / 1200);
    const r = await ask(`Payment on ${x.name}`, [
      { name: 'amount', label: 'Amount paid (₪)', type: 'number', step: '0.01', min: 0, value: x.min_payment, required: true },
      { name: 'principal', label: 'Of which principal (₪)', type: 'number', step: '0.01', min: 0, value: Math.max(0, x.min_payment - interest) },
      { name: 'date', label: 'Date', type: 'date', value: todayIso(), full: true, pick: { from: new Date().getFullYear() - 30, to: new Date().getFullYear(), quick: [{ label: 'Today', value: todayIso() }] } },
    ], { note: `About ${money(interest)} of this month’s payment is interest at ${x.apr}%. Only the principal lowers the balance.`, submit: 'Log payment' });
    if (!r) return;
    await api(`/debts/${x.id}/payments`, { method: 'POST', body: { amount: Number(r.amount), principal: Number(r.principal || r.amount), date: r.date } });
    render();
  });
};

async function editDebt(x = null) {
  const r = await ask(x ? `Edit ${x.name}` : 'Add debt', [
    { name: 'name', label: 'Name', value: x?.name, required: true, full: true },
    { name: 'kind', label: 'Type', type: 'select', value: x?.kind ?? 'loan', options: ['mortgage', 'loan', 'car', 'card', 'overdraft', 'student', 'other'].map((k) => ({ value: k, label: k })) },
    { name: 'balance', label: 'Current balance (₪)', type: 'number', step: '0.01', min: 0, value: x?.balance, required: true },
    { name: 'apr', label: 'Interest rate (% a year)', type: 'number', step: '0.01', min: 0, value: x?.apr ?? 0 },
    { name: 'min_payment', label: 'Monthly payment (₪)', type: 'number', step: '0.01', min: 0, value: x?.min_payment ?? 0 },
    { name: 'original_amount', label: 'Original amount (optional)', type: 'number', step: '0.01', min: 0, value: x?.original_amount ?? '' },
    { name: 'match_pattern', label: 'Bank description that marks a payment (optional), e.g. “הלוואה 774412”', value: x?.match_pattern ?? '', full: true },
  ], { danger: x ? 'Delete debt' : null, submit: x ? 'Save' : 'Add' });
  if (!r) return;
  if (r.__danger) { await api(`/debts/${x.id}`, { method: 'DELETE' }); return render(); }
  const body = { ...r, balance: Number(r.balance), apr: Number(r.apr || 0), min_payment: Number(r.min_payment || 0), original_amount: r.original_amount === '' ? null : Number(r.original_amount) };
  await api(x ? `/debts/${x.id}` : '/debts', { method: x ? 'PATCH' : 'POST', body });
  render();
}

/**
 * Place labels under a bar so none overlap: each goes on the first row where it clears everything
 * already there (the end labels included), by its measured width. Rows are added as needed.
 */
function layoutBarLabels(box) {
  if (!box) return;
  const GAP = 8;
  const W = box.clientWidth;
  const ROW = Math.ceil(Math.max(14, ...[...box.children].map((e) => e.offsetHeight))) + 2; // a label's real height, plus air
  const rows = [[]]; // per row: [left, right] spans taken, in px
  const place = (el, left, right) => {
    let r = 0;
    while (rows[r]?.some(([l, rt]) => left < rt + GAP && right > l - GAP)) r++;
    (rows[r] ??= []).push([left, right]);
    el.style.top = `${r * ROW}px`;
  };
  const ends = [...box.querySelectorAll('.end-l, .end-r')];
  for (const el of ends) { el.style.top = '0px'; rows[0].push(el.classList.contains('end-l') ? [0, el.offsetWidth] : [W - el.offsetWidth, W]); }
  for (const el of box.querySelectorAll('.lbl')) {
    const w = el.offsetWidth;
    const center = (parseFloat(el.style.left) / 100) * W;
    const left = Math.min(Math.max(0, center - w / 2), W - w); // kept inside the box
    el.style.transform = 'none';
    el.style.left = `${left}px`;
    el.dataset.pct ??= String(center / W * 100);
    place(el, left, left + w);
  }
  box.style.height = `${rows.length * ROW + 2}px`;
}
addEventListener('resize', () => {
  clearTimeout(layoutBarLabels.t);
  layoutBarLabels.t = setTimeout(() => document.querySelectorAll('.rt-life-labels').forEach((box) => {
    box.querySelectorAll('.lbl').forEach((el) => { el.style.left = `${el.dataset.pct}%`; });
    layoutBarLabels(box);
  }), 120);
});

/** "Every 10 yrs", "Monthly", "Yearly" for a recurring item. */
const everyText = (it) => (it.every === 'month' ? 'Monthly' : it.every === 'year' ? 'Yearly' : `Every ${it.every} yrs`);
const itemNet = (it) => (it.dir === 'out' ? -it.amount : it.amount * (1 - (it.tax ?? 0) / 100));
/** The plan's money in & out: each line with its switch, amount, and what it does to the most you can spend. */
function itemsHtml(d) {
  const items = d.plan.items ?? [];
  if (!items.length) return '<span class="muted small">Severance, a bonus, an allowance, an inheritance — or a new car every few years, insurance…</span>';
  const when = (it) => {
    if (it.kind === 'once') return `Once · ${monthYear(it.date)}`;
    const a = it.from ? monthYear(it.from) : 'now';
    const b = it.until ? monthYear(it.until) : 'no end';
    return `${everyText(it)} · ${a} → ${b}`;
  };
  const row = (it) => {
    const net = itemNet(it);
    const unit = it.kind === 'recurring' && it.every === 'month' ? '/mo' : '';
    const imp = d.impact?.[it.id];
    const impTxt = imp == null ? '' : Math.abs(imp) < 25 ? '<span class="rt-impact">no change to the max</span>'
      : `<span class="rt-impact ${imp > 0 ? 'up' : 'down'}">${it.off ? 'if on: ' : ''}max ${imp > 0 ? '+' : '−'}${kShort(Math.abs(imp))}/mo</span>`;
    return `<div class="rt-it ${it.off ? 'off' : ''}" data-id="${esc(it.id)}">
      <button type="button" class="rt-tog-sw" data-item-tog="${esc(it.id)}" role="switch" aria-checked="${!it.off}" aria-label="Count ${esc(it.name)}" title="${it.off ? 'Left out: tap to count it' : 'Counted: tap to leave it out'}"><i></i></button>
      <button type="button" class="rt-it-main" data-act="item-edit" data-id="${esc(it.id)}">
        <span class="rt-it-l"><bdi class="rt-it-name">${esc(it.name)}</bdi><span class="muted small">${esc(when(it))}${it.tax ? ` · ${kShort(it.amount)} gross, ${it.tax}% tax` : ''}</span></span>
        <span class="rt-it-r"><b class="num ${net >= 0 ? 'pos' : 'neg'}">${net >= 0 ? '+' : '−'}${kShort(Math.abs(net))}${unit}</b>${impTxt}</span>
      </button></div>`;
  };
  const group = (dir, title) => {
    const list = items.filter((it) => it.dir === dir);
    return list.length ? `<div class="rt-it-group"><div class="rt-it-gh">${title}</div>${list.map(row).join('')}</div>` : '';
  };
  return group('in', 'Coming in') + group('out', 'Going out');
}


/** The investment gemel on the Retire page: on/off with its effect on the max, and what it does when. */
function gemelHtml(d) {
  const g = d.sell?.gemel;
  if (!g) return '';
  const st = g.settings;
  const imp = g.impact;
  const impTxt = imp == null ? '' : Math.abs(imp) < 25 ? '<span class="rt-impact">no change to the max</span>'
    : `<span class="rt-impact ${imp > 0 ? 'up' : 'down'}">${st.on ? '' : 'if on: '}max ${imp > 0 ? '+' : '−'}${kShort(Math.abs(imp))}/mo</span>`;
  const run = (id) => g.runs.find((r) => r.id === id);
  const who = st.who === 'both' && g.spouseOk ? 'you + spouse' : 'you';
  const lines = g.accounts.map((a) => {
    const r = run(a.id);
    return `<div class="rt-gm-line"><span class="muted small">${g.accounts.length > 1 ? `${esc(a.name.replace(/ investment gemel$/i, ''))}: ` : ''}${r && r.deposited < a.total - 1000 ? `${kShort(r.deposited)} in of ${kShort(a.total)}: spending comes first` : `${kShort(a.total)} in by ${a.payYear - 1}`}</span><span><b class="pos num">${r ? `${kShort(r.annuity)}/mo` : '—'}</b> <span class="muted small">tax-free from ${a.payYear} (age ${a.payAge})</span></span></div>`;
  }).join('');
  return `<div class="rt-it ${st.on ? '' : 'off'}">
      <button type="button" class="rt-tog-sw" data-act="gemel-tog" role="switch" aria-checked="${!!st.on}" aria-label="Plan with an investment gemel"><i></i></button>
      <button type="button" class="rt-it-main" data-act="gemel-edit">
        <span class="rt-it-l"><span class="rt-it-name">${st.part < 100 ? `Annuity: ${st.part}% at ${st.age}, the rest at ${st.age2}` : `Annuity at ${st.age}`}</span>
          <span class="muted small">${st.start > 0 ? `${kShort(st.start)} in it${st.swap ? ` (swapped${g.asideTax != null ? `, ${g.asideTax < 500 ? 'about no tax' : `${kShort(g.asideTax)} tax`}` : ''})` : ''} · ` : ''}${kShort(st.perYear)}/yr · ${who}${st.thisYear ? ' · +2026 now' : ''}</span></span>
        <span class="rt-it-r">${impTxt}</span>
      </button></div>
    ${st.on ? `<div class="rt-gm">${lines}</div>` : ''}
    <span class="rt-note small">Deposits by 31 Dec 2026 follow today’s rules. A proposed reform (not law yet) would cap the tax-free part at ₪200k a person from 2027.</span>`;
}

/** The cushion on the Retire page: years of spending kept in bonds and cash, what it takes now, and what it does. */
function cushionHtml(d) {
  const c = d.sell?.cushion;
  if (!c) return '';
  const yrs = (y) => `${Number.isInteger(y) ? y : y.toFixed(1)} year${y === 1 ? '' : 's'}`;
  const imp = (v, off) => (Math.abs(v) < 25 ? 'no change to the max' : `${off ? 'if on: ' : ''}max ${v > 0 ? '+' : '−'}${kShort(Math.abs(v))}/mo`);
  const what = c.due >= 1000 ? `the first ${yrs(c.years)}’ spending less what comes in (${kShort(c.target - c.due)}) and the instalments due then (${kShort(c.due)})` : `the first ${yrs(c.years)}’ spending, less what comes in`;
  const status = !c.on ? '' : c.bought >= 1000
    ? `Needs <b>${kShort(c.target)}</b>: ${what}. ${kShort(c.safe)} is in cash and bonds now: <b>move ${kShort(c.bought)} from stocks</b> into bonds or a money-market fund (sold first in the plan, with its tax).`
    : `Needs ${kShort(c.target)}: ${what}. <b>✓ Covered</b> by the ${kShort(c.safe)} in cash and bonds.`;
  return `<button type="button" class="switch rt-switch" data-act="cushion-tog" role="switch" aria-checked="${!!c.on}"><i></i><span>Keep ${yrs(c.years)} of spending in bonds &amp; cash</span></button>
    ${c.on ? seg('cushionYears', [1, 2, 3].map((v) => ({ v, label: yrs(v) })), c.years, 'seg-mini') : ''}
    ${status ? `<div class="rt-note small">${status}</div>` : ''}
    <div class="rt-cu-imp small">
      <div><span>${d.plan.stress ? 'In the stress test' : 'Steady returns'}</span><b class="${c.impact >= 25 ? 'pos' : c.impact <= -25 ? 'neg' : ''}">${imp(c.impact, !c.on)}</b></div>
    </div>
    <div class="rt-cu-imp small" id="rt-cu-odds"></div>
    <span class="rt-note small">In a year stocks are down, spending comes from the cushion, so nothing is sold low; in an up year it’s topped back up from stocks. It earns about ${pctText(c.ret)} above inflation against ${pctText(d.plan.ret)} for stocks: with steady returns that’s all it does. Its worth is in bad markets: the odds above.</span>`;
}

// ---------- retire (method: github.com/ronihcohen/RetireWhere) ----------
// Layout: the controls sit in a panel beside the results (above them on phones) and every change
// re-plans in place — only the results redraw, so nothing jumps and a slider can be dragged
// while the verdict, the chart and the tables follow it.
const retirePrefs = () => { try { return JSON.parse(localStorage.getItem('ft.retire') || '{}'); } catch { return {}; } };
const saveRetirePrefs = (p) => { try { localStorage.setItem('ft.retire', JSON.stringify(p)); } catch { /* private mode */ } };

// When you reach `age`, from the birthdate: "in 12 years (Nov 2038)".
function whenAge(birth, age) {
  const [y, m, dd] = birth.split('-').map(Number);
  const at = new Date(Date.UTC(y + age, m - 1, dd, 12));
  const years = (at - Date.now()) / (365.25 * 86_400_000);
  const label = at.toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  const n = Math.max(0, Math.round(years));
  return { years: n, label, text: years < 1 ? `within a year (${label})` : `in ${n} year${n === 1 ? '' : 's'} (${label})` };
}

const POT_COLOR = { cash: '#64748b', capital: '#0ea5e9', rsu: '#f59e0b', index: '#8b5cf6', free: '#10b981', cushion: '#94a3b8' };
const GROUP_COLORS = ['#64748b', '#0ea5e9', '#ef4444', '#f59e0b', '#8b5cf6', '#10b981', '#14b8a6'];
const yearsSpan = (a, b) => (a === b ? `${a}` : `${a}–${b}`);
// Choices left on "auto" (null) take whichever option lets you spend the most.
const PENSION_AGES = [60, 62, 64, 67];
const APT_MODES = ['rent', 'live', 'sell'];
const bestKey = (opts, keys) => (opts ? keys.filter((k) => opts[k]).reduce((x, y) => (opts[y].max > opts[x].max ? y : x)) : null);
// The server tries every pension age × apartment plan together (one changes which of the other wins).
const bestChoices = (d) => (d.options?.best ? { pensionAge: d.options.best.pensionAge, apt: d.options.best.apt }
  : { pensionAge: bestKey(d.options?.pensionAge, PENSION_AGES), apt: bestKey(d.options?.apt, APT_MODES) });
const aptModeOf = (pr, auto = {}) => pr.apt ?? auto.apt ?? 'rent';
/** A length in years (may be fractional) as "6 yrs 11 mo". */
const spanText = (yrs) => { const m = Math.round(yrs * 12); const y = Math.floor(m / 12); return [y ? `${y} yr${y === 1 ? '' : 's'}` : '', m % 12 ? `${m % 12} mo` : ''].filter(Boolean).join(' ') || '0 mo'; };
const monthYear = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' });
const dayMonthYear = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const kShort = (n) => (Math.abs(n) >= 1e6 ? `₪${(n / 1e6).toFixed(2)}M` : Math.abs(n) >= 1000 ? `₪${(n / 1000).toFixed(1)}k` : `₪${Math.round(n)}`);
const pctText = (r) => `${Math.round(r * 1000) / 10}%`;
const seg = (key, items, cur, cls = '') => `<div class="seg ${cls}" role="group">${items.map((it) => `<button type="button" data-k="${key}" data-v="${it.v}"${it.title ? ` title="${esc(it.title)}"` : ''} aria-pressed="${String(it.v) === String(cur)}">
  <b>${it.label}</b>${[].concat(it.sub || []).filter(Boolean).map((l) => `<span>${l}</span>`).join('')}</button>`).join('')}</div>`;

/** What moved since the last plan, as small up/down chips ("Lasts 3 yrs longer", "Max +₪740/mo"). */
function retireDeltas(prev, d) {
  if (!prev?.sell || !d?.sell) return [];
  const a = prev.sell;
  const b = d.sell;
  const out = [];
  // First, what was changed, so the rest reads as its effect (they compare with before the change).
  const what = [];
  if (Math.round(prev.monthly) !== Math.round(d.monthly)) what.push(`Spending ${kShort(prev.monthly)} → ${kShort(d.monthly)}`);
  if (prev.plan.pensionAge !== d.plan.pensionAge) what.push(`Pension from ${prev.plan.pensionAge} → ${d.plan.pensionAge}`);
  if ((prev.plan.apt?.mode ?? null) !== (d.plan.apt?.mode ?? null)) what.push('Apartment plan changed');
  if (prev.plan.until !== d.plan.until) what.push(`Last to ${prev.plan.until} → ${d.plan.until}`);
  if (prev.plan.ret !== d.plan.ret) what.push(`Returns ${pctText(prev.plan.ret)} → ${pctText(d.plan.ret)}`);
  if (Boolean(prev.plan.stress) !== Boolean(d.plan.stress)) what.push(d.plan.stress ? 'Stress test on' : 'Stress test off');
  if ((prev.chosen?.name ?? '') !== (d.chosen?.name ?? '')) what.push(`Living in ${d.chosen?.name ?? ''}`);
  if (Boolean(prev.sell.cushion?.on) !== Boolean(d.sell.cushion?.on)) what.push(d.sell.cushion?.on ? 'Cushion on' : 'Cushion off');
  else if (d.sell.cushion?.on && prev.sell.cushion?.years !== d.sell.cushion?.years) what.push(`Cushion ${prev.sell.cushion?.years} → ${d.sell.cushion?.years} yrs`);
  if (Boolean(prev.sell.gemel?.settings?.on) !== Boolean(d.sell.gemel?.settings?.on)) what.push(d.sell.gemel?.settings?.on ? 'Gemel on' : 'Gemel off');
  if (JSON.stringify((prev.plan.items ?? []).map((x) => [x.id, x.off, x.amount])) !== JSON.stringify((d.plan.items ?? []).map((x) => [x.id, x.off, x.amount]))) what.push('Money in & out changed');
  if (what.length) out.push({ what: true, text: what.slice(0, 2).join(' · ') });
  // Spending more leaves less and sells more (and the other way round): a trade-off you chose, not
  // better or worse, so its effects on what's left and the tax are shown in grey.
  const tradeOff = what.length === 1 && what[0].startsWith('Spending');
  if (a.runsOut !== b.runsOut) {
    if (b.runsOut == null) out.push({ up: true, text: `Now lasts past ${d.plan.until}` });
    else if (a.runsOut == null) out.push({ up: false, text: `Now runs out at ${b.runsOut}` });
    else out.push({ up: b.runsOut > a.runsOut, text: `Lasts ${Math.abs(b.runsOut - a.runsOut)} yr${Math.abs(b.runsOut - a.runsOut) === 1 ? '' : 's'} ${b.runsOut > a.runsOut ? 'longer' : 'less'}` });
  }
  const dm = b.maxSpend - a.maxSpend;
  if (Math.abs(dm) >= 50) out.push({ up: dm > 0, text: `Max ${dm > 0 ? '+' : '−'}${kShort(Math.abs(dm))}/mo` });
  if (a.runsOut == null && b.runsOut == null && prev.plan.until === d.plan.until) {
    const dl = b.left - a.left;
    if (Math.abs(dl) >= 5000) out.push({ up: dl > 0, flat: tradeOff, text: `${dl > 0 ? '+' : '−'}${kShort(Math.abs(dl))} left at ${d.plan.until}` });
  }
  const dt = b.tax - a.tax;
  if (Math.abs(dt) >= 5000) out.push({ up: dt < 0, flat: tradeOff, text: `Tax ${dt > 0 ? '+' : '−'}${kShort(Math.abs(dt))}` });
  return out.length > (out[0]?.what ? 1 : 0) ? out : [];
}
const deltaHtml = (ds) => ds.map((x) => (x.what ? `<span class="delta what" title="What you changed; the others are its effect">${esc(x.text)}:</span>`
  : `<span class="delta ${x.flat ? 'flat' : x.up ? 'up' : 'down'}">${x.flat ? '' : x.up ? '▲ ' : '▼ '}${esc(x.text)}</span>`)).join('');

// Dashed lines on the savings chart for the moments that change the picture.
const markerPlugin = {
  id: 'rtMarkers',
  afterDatasetsDraw(c, _args, opts) {
    const items = opts?.items ?? [];
    if (!items.length) return;
    const { ctx, chartArea: { top, bottom, left, right }, scales: { x } } = c;
    ctx.save();
    ctx.font = `600 11px ${getComputedStyle(document.body).fontFamily}`;
    items.forEach((m, k) => {
      const px = x.getPixelForValue(m.i);
      if (px < left || px > right) return;
      ctx.strokeStyle = m.color;
      ctx.globalAlpha = 0.8;
      ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(px, top); ctx.lineTo(px, bottom); ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      ctx.fillStyle = m.color;
      const w = ctx.measureText(m.label).width;
      const tx = px + 4 + w > right ? px - 4 - w : px + 4;
      ctx.fillText(m.label, tx, top + 12 + (k % 3) * 14);
    });
    ctx.restore();
  },
};

/** The "What to sell" tab: how fast to sell the RSUs, in what order, and the plan as steps. */
function sellTab(d, pr) {
  const sl = d.sell;
  const rsuName = (sl.pots.find((p) => p.kind === 'rsu')?.name ?? 'RSUs').replace(/ \(RSUs\)$/, '');
  const potOf = (id) => sl.pots.find((p) => p.id === id) ?? { name: id, kind: 'capital' };
  const rsu = sl.pots.find((p) => p.kind === 'rsu');
  const aptPay = sl.payments.filter((p) => p.date);
  const pb = d.chosen.basics;
  const yearAt = (t) => sl.startYear + t;
  const items = [];
  if (aptPay.length) {
    const total = aptPay.reduce((s, p) => s + p.amount, 0);
    items.push({ y: Number(aptPay[0].date.slice(0, 4)), kind: 'pay', title: `Pay the apartment: ${money(total)} in ${aptPay.length} instalments`,
      sub: aptPay.map((p) => `${monthYear(p.date)} ${kShort(p.amount)}`).join(' · ') });
  }
  // Taxable holdings: one step per account, naming each holding in the order they're sold.
  const capGroups = new Map();
  for (const st of sl.steps.filter((x) => potOf(x.id).kind === 'capital')) {
    const pot = potOf(st.id);
    const key = pot.where ?? pot.name;
    const g = capGroups.get(key) ?? { where: key, from: st.from, to: st.to, fromAge: st.fromAge, toAge: st.toAge, gross: 0, tax: 0, parts: [] };
    g.from = Math.min(g.from, st.from); g.to = Math.max(g.to, st.to); g.fromAge = Math.min(g.fromAge, st.fromAge); g.toAge = Math.max(g.toAge, st.toAge);
    g.gross += st.gross; g.tax += st.tax;
    g.parts.push({ name: pot.short ?? pot.name, full: pot.name, gross: st.gross, from: st.from, to: st.to, loss: (pot.gainPct ?? 0) < 0 });
    capGroups.set(key, g);
  }
  for (const g of capGroups.values()) {
    items.push({ y: g.from, when: `${yearsSpan(g.from, g.to)} · age ${yearsSpan(g.fromAge, g.toAge)}`, kind: 'capital',
      html: `Sell from ${esc(g.where)}`,
      chips: g.parts.map((x) => `<span class="src src-capital" title="${esc(x.full)}"><bdi>${esc(x.name)}</bdi> ${kShort(x.gross)}<i>${yearsSpan(x.from, x.to)}</i></span>`).join(''),
      sub: `${g.parts.some((x) => x.loss) ? 'Below cost: no tax on those, and the loss offsets gains. ' : ''}${g.tax >= 1000 ? `${money(g.tax)} tax in all (25% of the gain only)` : 'About no tax'}` });
  }
  for (const st of sl.steps.filter((x) => potOf(x.id).kind !== 'capital')) {
    const pot = potOf(st.id);
    const t = {
      cash: { title: `Use the cash in ${pot.where ?? pot.name.replace(/^Cash \((.*)\)$/, '$1')}`, sub: money(st.gross) },
      rsu: { title: `Sell ${pot.name} gradually, ~${kShort(st.perYear)} a year`,
        sub: `${Math.round(st.rate * 100)}% tax on average (${money(st.tax)}): each year's salary part stays in the low brackets. Sold while working it's ~47%. Money not needed yet goes into an index fund.` },
      index: { title: `Draw on the index fund, ~${kShort(st.perYear)} a year`, sub: `bought with ${rsuName} money; 25% tax on its gain, ${money(st.tax)} in all` },
      free: { title: `${pot.name} last, ~${kShort(st.perYear)} a year`, sub: 'tax-free, so it grows untouched the longest' },
      cushion: { title: `Draw on the cushion: ${kShort(st.gross)} in all`, sub: sl.years.some((y) => y.down)
        ? 'all of it first in a year stocks are down, so they aren’t sold low; topped back up from stocks after'
        : 'only what it holds beyond the coming years’ needs (they shrink as the pension and other income start); in a year stocks are down, all of it first' },
    }[pot.kind] ?? { title: pot.name, sub: money(st.gross) };
    items.push({ y: st.from, when: `${yearsSpan(st.from, st.to)} · age ${yearsSpan(st.fromAge, st.toAge)}`, kind: pot.kind, ...t });
  }
  const cu = sl.cushion;
  if (cu?.on) items.push({ y: sl.startYear - 0.5, kind: 'cushion', when: `now, before ${sl.startYear}`,
    title: cu.bought >= 1000 ? `Set up the cushion: move ${kShort(cu.bought)} from stocks into bonds or a money-market fund` : `The cushion is in place: ${kShort(cu.safe)} in cash and bonds`,
    sub: `${kShort(cu.target)} covers the first ${cu.years} years’ spending, less what comes in${cu.due >= 1000 ? `, and ${kShort(cu.due)} of instalments due then` : ''}. Kept at that level from stocks in up years; spent in down years.` });
  const born = Number(d.plan.birth.slice(0, 4));
  const ap = d.plan.apt;
  const keysY = ap ? Number(ap.keysDate.slice(0, 4)) : yearAt(Math.floor(pb.homeStart));
  const sellY = ap?.sellFrom ? Number(ap.sellFrom.slice(0, 4)) : yearAt(pb.lumpAt ?? 0);
  if (pb.homeIncome && pb.homeStart < pb.years) items.push({ y: keysY, kind: 'home', when: `from ${ap ? monthYear(ap.keysDate) : keysY} · age ${keysY - born}`,
    title: pb.homeMode === 'live' ? `Move into the apartment: ${kShort(pb.homeIncome)}/mo less to pay` : `Rent out the apartment: +${kShort(pb.homeIncome)}/mo kept`,
    sub: `${pb.setup ? `${kShort(pb.setup)} once to set it up; ` : ''}${pb.homeMode === 'live' ? `rent saved minus ${kShort(pb.upkeep)}/mo upkeep` : `after 10% tax, a month a year empty and ${kShort(pb.upkeep)}/mo upkeep`}` });
  if (pb.lumpAt != null) items.push({ y: sellY, kind: 'home', when: `${ap?.sellFrom ? monthYear(ap.sellFrom) : sellY} · age ${sellY - born}`, title: `Sell the apartment: +${kShort(pb.lump)}`, sub: `sold for ${kShort(pb.salePrice)}, less 2.5% agent and lawyer; into the index fund` });
  if (pb.homeMode === 'swap') items.push({ y: sellY, kind: 'home', when: `${ap?.sellFrom ? monthYear(ap.sellFrom) : sellY} · age ${sellY - born}`,
    title: `Buy your next home: −${kShort(pb.buyPrice + pb.buyCosts + pb.buyTax)}`, sub: `${kShort(pb.buyPrice)} + ${kShort(pb.buyCosts)} moving + ${kShort(pb.buyTax)} purchase tax; then no rent: +${kShort(pb.ownIncome)}/mo after upkeep` });
  // The spouse's pension (worked out by the plan) and every item switched on.
  for (const x of (pb.incomes ?? []).filter((y) => y.auto)) {
    const yr = sl.startYear + Math.ceil(x.start);
    items.push({ y: yr, kind: 'income', when: `from ${yr}`, html: `<bdi>${esc(x.name)}</bdi> starts: +${kShort(x.monthly)}/mo` });
  }
  for (const it of (d.plan.items ?? []).filter((x) => !x.off)) {
    const net = itemNet(it);
    const sign = net >= 0 ? '+' : '−';
    const kind = net >= 0 ? 'income' : 'pay';
    if (it.kind === 'once') { items.push({ y: Number(it.date.slice(0, 4)), kind, when: monthYear(it.date), html: `<bdi>${esc(it.name)}</bdi>: ${sign}${kShort(Math.abs(net))}`, sub: it.tax ? `${kShort(it.amount)} gross, ~${it.tax}% tax` : '' }); continue; }
    const y0 = it.from ? Number(it.from.slice(0, 4)) : sl.startYear;
    const span = `${it.from ? monthYear(it.from) : 'now'} → ${it.until ? monthYear(it.until) : 'no end'}`;
    items.push({ y: y0, kind, when: span, html: `<bdi>${esc(it.name)}</bdi>: ${sign}${kShort(Math.abs(net))}${it.every === 'month' ? '/mo' : ''}`, sub: it.every === 'month' ? '' : everyText(it) });
  }
  if (pb.pensionStart < pb.years) items.push({ y: born + d.plan.pensionAge, kind: 'income', when: `from ${born + d.plan.pensionAge} · age ${d.plan.pensionAge}`, title: `Pension starts: ${kShort(pb.annuity)}/mo` });
  if (pb.bl && pb.blStart < pb.years) items.push({ y: born + 67, kind: 'income', when: `from ${born + 67} · age 67`, title: `Bituach Leumi: ${kShort(pb.bl)}/mo` });
  items.sort((a, b) => a.y - b.y);

  const opt = (o) => ({ v: o.id, label: { need: 'As needed', 31: 'Slow', 35: 'Faster', all: 'All at once' }[o.id],
    sub: `${o.id === 'all' ? 'first year' : o.id === 'need' ? 'in its turn' : `to the ${o.id}% bracket`} · tax ${kShort(o.tax)}${o.id === sl.best ? ' · best' : ''}` });
  const worst = sl.options.find((o) => o.id === 'all');
  const saved = worst ? worst.tax - sl.tax : 0;
  const oo = sl.orderOptions ?? {};
  const sub = (m) => (oo[m] ? `tax ${kShort(oo[m].tax)} · ${oo[m].runsOut ? `out at ${oo[m].runsOut}` : 'lasts'}` : '');
  const caps = (sl.order ?? []).map((id) => sl.pots.find((x) => x.id === id)).filter(Boolean);
  const tag = { bond: 'bonds', fund: 'index fund', stock: 'stock' };
  const kindTag = { cash: 'cash', index: `bought with ${rsuName} money`, rsu: 'RSUs · salary part taxed in brackets', free: 'tax-free' };
  return `
    <p class="rt-lede">Spending starts in January ${sl.startYear}, the first tax year without salary.${saved > 1000 ? ` <b>Selling this way saves about ${money(saved)} in tax</b> compared with selling everything at once.` : ''}</p>
    <div class="rt-choice">
      ${caps.length ? `<div><div class="rt-sec-h">Sell order</div>${seg('sellMode', [
        { v: 'tax', label: 'Least tax', sub: sub('tax') },
        { v: 'bonds', label: 'Bonds first', sub: sub('bonds') },
        { v: 'keepIbkr', label: 'IBKR last', sub: sub('keepIbkr') },
        { v: 'custom', label: 'My order', sub: sub('custom') }], sl.sellMode, 'seg-row')}</div>` : ''}
      ${rsu ? `<div><div class="rt-sec-h">${esc(rsuName)} pace</div>${seg('rsu', sl.options.map(opt), sl.pick, 'seg-row')}</div>` : ''}
    </div>
    ${caps.length ? `<details class="sell-order" ${sl.sellMode === 'custom' ? 'open' : ''}><summary>The order, first to last <span class="muted">· ${caps.length} holdings · drag-free: use ↑ ↓</span></summary>
      <ol class="order-list">${caps.map((x, i) => `<li data-id="${esc(x.id)}"><span class="step-n">${i + 1}</span>
        <div class="grow"><b><bdi>${esc(x.short ?? x.name)}</bdi></b> <span class="muted small">${[x.where, x.kind === 'capital' ? tag[x.asset] : kindTag[x.kind]].filter(Boolean).map(esc).join(' · ')}</span>
          <div class="small">${x.kind === 'index' ? `<span class="muted">fills up as ${esc(rsuName)} is sold ahead of need</span>` : `<span class="num">${money(x.value)}</span>`}${x.kind === 'capital' ? ` · <span class="${(x.gainPct ?? 0) < 0 ? 'neg' : 'pos'}">${(x.gainPct ?? 0) < 0 ? '' : '+'}${x.gainPct ?? 0}%</span> <span class="muted">vs cost</span>` : ''}</div></div>
        <button type="button" class="ghost" data-move="-1" aria-label="Sell ${esc(x.short ?? x.name)} earlier" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button type="button" class="ghost" data-move="1" aria-label="Sell ${esc(x.short ?? x.name)} later" ${i === caps.length - 1 ? 'disabled' : ''}>↓</button></li>`).join('')}</ol>
      <p class="muted small">Moving one switches to “My order”. ${sl.pick === 'need' ? `${esc(rsuName)} is sold only when its turn comes.` : `With a fixed ${esc(rsuName)} pace, that much is sold first each year; the order decides the rest.`}</p></details>` : ''}
    <ol class="rt-steps">${items.map((it) => `<li class="k-${it.kind}"><span class="rt-step-dot"></span><div>
      <div class="muted small">${esc(it.when ?? String(it.y))}</div><b>${it.html ?? esc(it.title)}</b>${it.chips ? `<div>${it.chips}</div>` : ''}${it.sub ? `<div class="muted small">${esc(it.sub)}</div>` : ''}</div></li>`).join('')}</ol>`;
}

pages.retire = async () => {
  const pr = { avg: 12, monthly: '', pensionAge: null, apt: null, until: 95, ret: 0.03, bl: true, place: 'IL', filter: 'all', q: '', tab: 'years', oddsTarget: 0.9, ...retirePrefs() };
  // An RSU pace saved before your own order could place the RSUs would override that order: drop it once.
  if (!pr.rsuV) { pr.rsu = ''; pr.rsuV = 2; }
  // Pension age and the apartment used to have fixed defaults; now they're on auto (best) until you pick one.
  if ((pr.pensionV ?? 0) < 2) { pr.pensionAge = null; pr.apt = null; delete pr.home; pr.pensionV = 2; }
  delete pr.age; // was a per-browser age; the birthdate now lives on the server
  const save = () => saveRetirePrefs(pr);
  save();
  const root = main;
  // The best choices, as of the last plan (kept, so a visit starts with them and plans once).
  let auto = { pensionAge: 67, apt: 'rent', ...(pr.lastAuto ?? {}) };
  const qsOf = (extra = {}) => new URLSearchParams({ avg: pr.avg, monthly: pr.spend === 'custom' ? pr.monthly || '' : '', apt: aptModeOf(pr, auto), rsu: pr.rsu ?? '', stress: pr.stress ? 1 : '', pensionAge: pr.pensionAge ?? auto.pensionAge, until: pr.until, ret: pr.ret, bl: pr.bl ? 1 : 0, place: pr.place, ...extra });
  const birthPick = (v = '', name = 'birth') => datePick({ name, value: v, required: true, rel: false, label: 'Birthdate', from: new Date().getFullYear() - 100, to: new Date().getFullYear() - 16 });
  root.innerHTML = '<p class="muted pad">Planning…</p>';
  // Plan, and if an auto choice isn't the best one for these numbers, plan again with the best.
  const fetchPlan = async (extra = {}) => {
    let nd = await api(`/retire?${qsOf(extra)}`);
    // One best choice can move the other (a later pension changes which apartment plan wins), so
    // re-plan until the auto choices are the best for the plan they produce. Settles in a round or two.
    for (let round = 0; round < 3 && !nd.needBirth; round++) {
      const best = bestChoices(nd);
      const off = (pr.pensionAge == null && best.pensionAge != null && best.pensionAge !== auto.pensionAge)
        || (pr.apt == null && best.apt != null && best.apt !== auto.apt);
      auto = { pensionAge: best.pensionAge ?? auto.pensionAge, apt: best.apt ?? auto.apt };
      if (!off) break;
      nd = await api(`/retire?${qsOf()}`);
    }
    if (JSON.stringify(pr.lastAuto) !== JSON.stringify(auto)) { pr.lastAuto = auto; save(); }
    return nd;
  };
  let d = await fetchPlan();
  if (d.needBirth) {
    root.innerHTML = `<div class="head"><h1>Retire now?</h1></div>
      <div class="card"><p>Enter your birthdate to plan retiring today: savings carry you until the pension starts, then the pension pays monthly.</p>
      <form id="age-form" class="form-grid"><label class="date-field">Birthdate${birthPick()}</label><button class="primary">Show my plan</button></form>
      <p class="muted small">Saved in the app, used on all your devices.</p></div>`;
    $('#age-form').addEventListener('submit', async (e) => { e.preventDefault(); const v = new FormData(e.currentTarget).get('birth'); if (!v) return toast('Pick your birthdate'); await api(`/retire?birth=${v}`); render(); });
    return;
  }

  let prev = null;
  let deltas = [];
  let seq = 0;
  let dragging = false;
  let showAllYears = false;
  const openYears = new Set(); // years whose sales are all listed (tapped "+N more")
  let countryLimit = 40;
  root.innerHTML = `<div class="rt">
    <div class="rt-mini" id="rt-mini" hidden></div>
    <div class="head"><h1>Retire now?</h1><span class="muted small" id="rt-sub"></span></div>
    <div class="rt-grid" id="rt-grid">
      <section class="card rt-hero" id="rt-hero" aria-live="polite"></section>
      <aside class="card rt-panel" id="rt-panel" aria-label="Your plan"></aside>
      <section class="card rt-chart"><div class="card-head"><h2>Savings over time</h2><span class="muted small">end of each year · today's shekels · before tax</span></div>
        <div class="chart rt-chart-box"><canvas id="c-left"></canvas></div></section>
      <section class="card rt-tabs" id="rt-tabs"></section>
    </div></div>`;
  const $r = (sel) => root.querySelector(sel);

  // ----- the plan, from the server -----
  // The badges ("▲ Lasts 3 yrs longer") compare with the plan from before the change began. A drag
  // or a run of key presses is one change: its in-between plans (passing ₪5k on the way) don't count.
  let changeBase = null;
  let timer = null; // a queued in-between update (while dragging)
  const update = async (extra = {}, { panel = true, interim = false } = {}) => {
    if (!interim) clearTimeout(timer); // the final update: drop a queued in-between one, or it would start a new "change"
    if (!changeBase) changeBase = d;
    const my = ++seq;
    $r('#rt-grid')?.classList.add('busy');
    let nd = null;
    try { nd = await fetchPlan(extra); } catch (e) { toast(e.message); }
    if (my !== seq) return; // a newer change is on its way
    $r('#rt-grid')?.classList.remove('busy');
    if (!nd || nd.needBirth) return;
    deltas = retireDeltas(changeBase ?? d, nd);
    if (!interim) changeBase = null; // the change is done: the next one starts from here
    prev = d;
    d = nd;
    drawResults();
    if (panel && !dragging) drawPanel();
    else showSpendGap(Number($r('#rt-spend')?.value ?? spendOf()));
    if (!interim) loadOdds();
  };
  const updateSoon = () => { clearTimeout(timer); timer = setTimeout(() => update({}, { panel: false, interim: true }), 160); };

  // ----- the odds: the plan in many simulated markets, fetched after it's on screen (a few seconds) -----
  let odds = null;
  let oddsBusy = false;
  let oddsSeq = 0;
  const loadOdds = async () => {
    const my = ++oddsSeq;
    oddsBusy = true;
    showOdds();
    let o = null;
    try { o = (await api(`/retire?${qsOf({ odds: 1 })}`, { quiet: true })).odds; } catch { /* keep the last */ }
    if (my !== oddsSeq) return;
    oddsBusy = false;
    if (o) odds = o;
    showOdds();
  };
  // At Israeli prices, like the slider: each path's max, turned back from the country's prices.
  // `which`: true or 'other' = the cushion the other way round; 'spread' = single stocks swinging like the index.
  const oddsMaxes = (which = false) => { const r = priceRatio() || 1; return (odds ? (which === 'spread' ? odds.spread ?? [] : which ? odds.other : odds.maxes) : []).map((m) => m / r); };
  const chanceOf = (spend, other = false) => { const m = oddsMaxes(other); return m.length ? m.filter((x) => x >= spend).length / m.length : null; };
  const safeSpend = (p = pr.oddsTarget, which = false) => { const m = oddsMaxes(which); return m.length ? Math.floor(m[Math.min(m.length - 1, Math.floor((1 - p) * m.length + 1e-9))] / 50) * 50 : null; };
  const pctOf = (x) => `${Math.round(x * 100)}%`;
  const chanceCls = (c) => (c >= pr.oddsTarget ? 'pos' : c >= 0.6 ? 'warn' : 'neg');
  /**
   * What matters most for the odds, biggest first: instalments due soon kept out of stocks (a bill,
   * not an investment), then what spreading single stocks and the cushion each add to the safe spend.
   */
  function drawMatters(fresh) {
    const box = $r('#rt-matters');
    if (!box) return;
    if (!fresh) { box.hidden = true; return; }
    const sl = d.sell;
    const T = pr.oddsTarget;
    const base = safeSpend(T);
    const items = [];
    // Instalments due within the cushion's years (two if it's off).
    const yrs = sl.cushion?.on ? sl.cushion.years : 2;
    const soon = (sl.payments ?? []).filter((p) => p.t < Math.ceil(yrs));
    const due = soon.reduce((t, p) => t + p.amount, 0);
    const safe = sl.pots.filter((p) => p.safe).reduce((t, p) => t + p.value, 0);
    if (due >= 1000) {
      const last = soon.map((p) => p.date).filter(Boolean).sort().at(-1);
      items.push({ rank: Infinity, cls: safe >= due ? 'ok' : 'must',
        title: `Keep the ${kShort(due)} of instalments due${last ? ` by ${monthYear(last)}` : ' soon'} out of stocks`,
        sub: `A bill that soon isn’t an investment: a fall before then would mean selling low to pay it. ${kShort(safe)} is in cash and bonds now${safe >= due ? ': ✓ enough.' : `: ${kShort(due - safe)} short.`}` });
    }
    // Single stocks: the same markets as if they swung like the index.
    if (odds.spread?.length && odds.singles?.length) {
      const gain = safeSpend(T, 'spread') - base;
      const top = [...odds.singles].sort((a, b) => b.value - a.value);
      const names = top.slice(0, 3).map((x) => x.name).join(', ') + (top.length > 3 ? '…' : '');
      const value = top.reduce((t, x) => t + x.value, 0);
      if (gain >= 100) items.push({ rank: gain, title: `Spread ${esc(names)} (${kShort(value)}): +${kShort(gain)}/mo safe spend`,
        sub: `A single stock swings far more than an index: in bad markets it’s what sinks the plan. Measured as if it swung like an index fund, before the tax of selling it${top.some((x) => /rsu/i.test(x.name)) ? '; RSUs sold gradually are taxed in the low brackets (What to sell)' : ''}.` });
    }
    // The cushion: what it adds in bad markets, what it costs in a typical one.
    if (sl.cushion && odds.other?.length) {
      const on = odds.cushionOn;
      const bad = on ? base - safeSpend(T, true) : safeSpend(T, true) - base;
      const typical = on ? safeSpend(0.5) - safeSpend(0.5, true) : safeSpend(0.5, true) - safeSpend(0.5);
      const what = `${sl.cushion.years}-year cushion`;
      if (bad >= 50) items.push({ rank: bad, title: `${on ? 'Keep' : 'Turn on'} the ${what}: +${kShort(bad)}/mo safe spend`,
        sub: `Insurance: it pays in bad markets${typical < -50 ? ` and costs about ${kShort(-typical)}/mo in a typical one` : ''}. A small lever next to the others; its other worth (not selling in a panic) isn’t in the numbers.` });
      else items.push({ rank: 0, title: `The ${what} hardly changes the safe spend here (${bad >= 0 ? '+' : '−'}${kShort(Math.abs(bad))}/mo)`,
        sub: `What’s already in cash and bonds does the job${typical < -50 ? `; in a typical market it costs about ${kShort(-typical)}/mo` : ''}.` });
    }
    items.sort((a, b) => b.rank - a.rank);
    box.hidden = !items.length;
    box.innerHTML = `<div class="rt-matters-h"><b>What matters most</b><span class="muted small">for spending that lasts in ${pctOf(T)} of markets: ${money(base)}/mo now</span></div>
      <ol>${items.map((it) => `<li class="${it.cls ?? ''}"><b>${it.title}</b><span class="muted small">${esc(it.sub)}</span></li>`).join('')}</ol>`;
  }
  /** Everything that shows the odds, from the spend shown (live while dragging). */
  function showOdds(spend = spendOf()) {
    const fresh = odds && odds.until === d.plan.until && odds.place === (pr.place ?? 'IL');
    const c = fresh ? chanceOf(spend) : null;
    const kpi = $r('#rt-odds-kpi');
    if (kpi) {
      kpi.classList.toggle('busy', oddsBusy);
      kpi.innerHTML = `<span>Chance it lasts to ${d.plan.until}${oddsBusy ? '<i class="spin" aria-label="Working out the odds"></i>' : ''}</span>${c == null ? `<b class="num muted">…</b><em>${oddsBusy ? 'simulating 200 markets…' : ''}</em>`
        : `<b class="num ${chanceCls(c)}">${pctOf(c)}</b><em>at your ${kShort(spend)}/mo · ${odds.n} simulated markets</em>`}`;
    }
    // The steady figure is the middle case, not a safe one: how often it lasts says so.
    const st = $r('#rt-steady-kpi > em');
    if (st) {
      const cs = fresh && !d.plan.stress ? chanceOf(maxAtHome()) : null;
      st.textContent = d.plan.stress ? 'the 2000s replayed, then the usual return' : `the middle market, not a safe one: lasts in ${cs == null ? 'about half' : pctOf(cs)} of them`;
      st.parentElement.title = d.plan.stress ? '' : `About half of the simulated markets average ${pctText(d.plan.ret)} a year or more over the plan, so spending what lasts with exactly ${pctText(d.plan.ret)} every year lasts in about half of them at best. Bad years early, while you sell, pull that lower; a single stock (the RSUs) lower still. See How it works.`;
    }
    const line = $r('#rt-safeline');
    if (line) {
      const safe = fresh ? safeSpend() : null;
      line.classList.toggle('busy', oddsBusy);
      line.innerHTML = safe == null ? `<span class="muted">Lasts in ${pctOf(pr.oddsTarget)} of markets: ${oddsBusy ? '<i class="spin"></i> working out…' : '—'}</span>`
        : `<span>Lasts in ${pctOf(pr.oddsTarget)} of markets: <b class="num">${money(safe)}/mo</b> · <span class="${chanceCls(c)}">your spend: ${pctOf(c)}</span></span>
          ${Math.abs(safe - spend) < 50 ? '<span class="rt-atmax">✓ at it</span>' : `<button type="button" class="rt-usemax" data-act="spend-safe">Set to ${money(safe)}/mo</button>`}`;
    }
    drawMatters(fresh);
    const cu = $r('#rt-cu-odds');
    if (cu) {
      const on = odds?.cushionOn;
      const w = fresh ? { c: chanceOf(spend, !on), s: safeSpend(pr.oddsTarget, !on) } : null; // with the cushion
      const wo = fresh ? { c: chanceOf(spend, on), s: safeSpend(pr.oddsTarget, on) } : null; // without
      cu.innerHTML = !w ? `<div><span>Chance at your spend</span><b class="muted">${oddsBusy ? 'working out…' : '—'}</b></div>`
        : `<div><span>Chance at your spend</span><b>${pctOf(w.c)} with · ${pctOf(wo.c)} without</b></div>
          <div><span>Lasts in ${pctOf(pr.oddsTarget)} of markets</span><b>${kShort(w.s)} with · ${kShort(wo.s)} without</b></div>`;
    }
  }

  // ----- controls -----
  const spendOf = () => (pr.spend === 'custom' && pr.monthly ? Number(pr.monthly) : d.typical);
  // The slider is in Israeli prices; abroad the plan spends the same life at that country's prices.
  // So the most you can spend there is turned back into Israeli prices to sit on the same scale.
  const priceRatio = () => (pr.place === 'IL' ? 1 : d.rows.find((r) => r.id === pr.place)?.ratio || 1);
  const maxAtHome = () => Math.round(d.sell.maxSpend / (priceRatio() || 1));
  function drawPanel() {
    const o = d.options;
    const A = d.plan.apt;
    const pb = d.chosen.basics;
    const mode = aptModeOf(pr, auto);
    const best = bestChoices(d);
    const autoNote = (k, label) => (pr[k] == null ? '<span class="rt-auto">auto · best</span>' : best[k] != null && best[k] !== pr[k] ? `<button type="button" class="linkish" data-act="auto" data-for="${k}">Use best${label ? ` (${label(best[k])})` : ''}</button>` : '');
    const spend = Math.round(spendOf());
    const maxOk = maxAtHome();
    const abroad = pr.place !== 'IL';
    // The scale stays sensible even when somewhere cheap makes the max huge (the mark then sits at the end).
    const spendMax = Math.max(50_000, Math.ceil((Math.max(d.typical, Math.min(maxOk, d.typical * 2.5)) * 1.6) / 5000) * 5000);
    // Where the most you can spend sits on the slider (the thumb is ~16px wide, so its centre runs 8px in from each end).
    const maxPct = Math.max(0, Math.min(1, (maxOk - 5000) / (spendMax - 5000)));
    const room = maxOk - spend;
    const maxHint = (x) => (x ? `max ${kShort(x.max)}` : '');
    const places = ['IL', ...d.rows.map((r) => r.id).sort((x, y) => (d.rows.find((r) => r.id === x)?.name ?? '').localeCompare(d.rows.find((r) => r.id === y)?.name ?? ''))];
    const placeName = (id) => (id === 'IL' ? 'Israel' : d.rows.find((r) => r.id === id)?.name ?? id);
    const aptLine = !A ? '' : mode === 'live'
      ? `No rent to pay from ${monthYear(A.keysDate)}: ${kShort(pb.homeIncome)}/mo after upkeep`
      : mode === 'sell'
        ? `Rented out from ${monthYear(A.keysDate)}, sold ${monthYear(A.sellFrom)} for ${kShort(A.salePrice)}`
        : mode === 'swap'
          ? `Rented out from ${monthYear(A.keysDate)}; ${monthYear(A.sellFrom)}: sold for ${kShort(A.salePrice)}, a ${kShort(pb.buyPrice)} home bought (+${kShort(pb.buyCosts)} moving, ${kShort(pb.buyTax)} purchase tax) — no rent from then`
        : `Rent ${kShort(A.rent)} from ${monthYear(A.keysDate)}, linked to the מדד → ${kShort(pb.homeIncome)}/mo kept`;
    // Why an age is best: the one that lets you spend the most every month and still last.
    const pensionTip = (v) => {
      const x = o.pensionAge[v]; const top = o.pensionAge[best.pensionAge];
      const lines = [`From ${v}: a pension of ${money(x.annuity)}/mo; you could spend up to ${money(x.max)}/mo and last to ${d.plan.until}.`];
      if (v === best.pensionAge) lines.push(`Best: the highest max of the four. ${PENSION_AGES.filter((a) => a !== v).map((a) => `${a}: ${money(o.pensionAge[a].max)}`).join(' · ')}.`,
        v < 67 ? 'Starting earlier gives a smaller pension but pays it for more years, and spares your savings meanwhile.' : 'Waiting gives a bigger pension; your savings carry you until then.');
      else if (top) lines.push(`${money(top.max - x.max)}/mo less to spend than from ${best.pensionAge} (best).`);
      return lines.join('\n');
    };
    const focused = document.activeElement?.id;
    $r('#rt-panel').innerHTML = `
      <div class="rt-sec">
        <div class="rt-sec-h">Spending</div>
        <div class="rt-big"><span>₪</span><input id="rt-spend-n" type="text" inputmode="numeric" autocomplete="off" value="${spend.toLocaleString('en-US')}" style="width:${spend.toLocaleString('en-US').length + 0.6}ch" aria-label="Monthly spending, ₪"><span class="rt-unit">/mo</span></div>
        <div class="rt-range ${room < 0 ? 'over' : ''}" style="--max:${maxPct}">
          <input id="rt-spend" type="range" min="5000" max="${spendMax}" step="250" value="${Math.min(spendMax, spend)}" aria-label="Monthly spending">
          <i class="rt-max-mark" title="Most you can spend to last to ${d.plan.until}: ${money(maxOk)}/mo"></i></div>
        <div class="rt-ticks muted small"><span>₪5k</span>
          <button type="button" class="linkish" data-act="spend-now" ${pr.spend === 'custom' ? '' : 'disabled'}>${pr.spend === 'custom' ? `Reset to now (${kShort(d.typical)})` : 'What you spend now'}</button><span>${kShort(spendMax)}</span></div>
        <div class="rt-maxline ${spendVsMax(spend, maxOk).state === 'over' ? 'over' : 'ok'}" id="rt-maxline">
          <span>Steady returns, max to ${d.plan.until}: <b class="num" id="rt-maxval"></b><span class="rt-sub" id="rt-maxabroad"></span> · <span id="rt-room"></span></span>
          <span id="rt-maxact" class="rt-maxact"></span></div>
        <div class="rt-maxline rt-safeline" id="rt-safeline"></div>
        <div class="rt-row muted small">Safe = lasts in ${seg('oddsTarget', [0.8, 0.9, 0.95].map((v) => ({ v, label: pctOf(v) })), pr.oddsTarget, 'seg-mini')}</div>
        <div class="rt-row muted small">“Now” averages the last ${seg('avg', [3, 6, 12].map((v) => ({ v, label: `${v} mo` })), pr.spend === 'custom' ? null : pr.avg, 'seg-mini')}</div>
      </div>
      <div class="rt-sec">
        <div class="rt-sec-h"><label for="rt-place">Living in</label>${pr.place !== 'IL' ? '<button type="button" class="linkish" data-act="place-il">↩ Back to Israel</button>' : ''}</div>
        <select id="rt-place">${places.map((id) => `<option value="${esc(id)}" ${id === pr.place ? 'selected' : ''}>${esc(placeName(id))}</option>`).join('')}</select>
        ${pr.place !== 'IL' ? `<span class="muted small">Prices there are ${Math.round((d.rows.find((r) => r.id === pr.place)?.ratio ?? 1) * 100)}% of Israel's: ${money(d.chosen.targetMonthly)}/mo buys the same life</span>` : ''}
      </div>
      <div class="rt-sec">
        <div class="rt-sec-h">Investments grow <b class="rt-hval"><span id="rt-ret-v">${pctText(d.plan.ret)}</span><small> a year</small></b></div>
        <input id="rt-ret" type="range" min="0.01" max="0.06" step="0.005" value="${d.plan.ret}" aria-label="Yearly return above inflation">
        <div class="rt-ticks muted small"><span>1% careful</span><span>3% middle</span><span>6% hopeful</span></div>
        <span class="muted small">Above inflation, before the 25% tax on gains.</span>
      </div>
      <div class="rt-sec">
        <div class="rt-sec-h">Money must last to</div>
        ${seg('until', [90, 95, 100].map((v) => ({ v, label: v, sub: maxHint(o.until[v]) })), d.plan.until, 'seg-row')}
      </div>
      <div class="rt-sec">
        <div class="rt-sec-h">Pension from age ${autoNote('pensionAge', (v) => v)}</div>
        ${seg('pensionAge', PENSION_AGES.map((v) => ({ v, label: `${v}${v === best.pensionAge ? '<em class="seg-best">best</em>' : ''}`, sub: [kShort(o.pensionAge[v].annuity), kShort(o.pensionAge[v].max)], title: pensionTip(v) })), d.plan.pensionAge, 'seg-row seg-2')}
        <div class="seg-key small">pension /mo · ≤ most you can spend /mo (best = highest)</div>
        ${d.plan.spouse ? `<div class="rt-note small">Spouse’s pension: <b>${kShort(pb.spouseAnnuity)}/mo</b> from ${pb.spouseStart > 0 ? d.sell.startYear + Math.ceil(pb.spouseStart) : 'the start'} (at their ${d.plan.pensionAge}) · ${kShort(d.plan.spouse.pension)} in the fund</div>` : ''}
        <button type="button" class="switch rt-switch" data-k="bl" data-v="${pr.bl ? 0 : 1}" role="switch" aria-checked="${pr.bl && d.blAbroad !== 'none'}" ${d.blAbroad === 'none' ? 'disabled' : ''}><i></i><span>Bituach Leumi old-age, ₪1.8k/mo from 67</span></button>
        ${d.blAbroad === 'none' ? `<span class="rt-note small">Not paid in ${esc(d.chosen.name)}: it has no social-security treaty with Israel, and leaving before retirement age, the allowance stops after 3 months abroad.</span>`
          : d.blAbroad === 'treaty' && pr.bl ? `<span class="rt-note small">Paid in ${esc(d.chosen.name)} under its social-security treaty with Israel.</span>` : ''}
      </div>
      ${d.property && A ? `<div class="rt-sec">
        <div class="rt-sec-h">New apartment ${autoNote('apt', null)}<button type="button" class="linkish" data-act="apt-edit">Edit details</button></div>
        ${(() => {
          // One row per choice: what it means, and its max in large type.
          const kept = Math.round(A.rent * 0.825 - A.upkeep); // rent kept: 10% tax, a month a year empty, upkeep
          const choices = [
            { v: 'rent', label: 'Rent it out', desc: `A tenant pays ${kShort(A.rent)} → ${kShort(kept)}/mo kept` },
            { v: 'live', label: 'Live in it', desc: `No rent from ${monthYear(A.keysDate)} · ${kShort(d.rent - A.upkeep)}/mo saved` },
            { v: 'sell', label: 'Sell it', desc: `Rented out, sold ${monthYear(A.sellFrom)} for ${kShort(A.salePrice)}` },
            { v: 'swap', label: 'Sell & buy', desc: `Sold ${monthYear(A.sellFrom)}, a ${kShort(A.buyPrice)} home bought · no rent after` },
          ];
          return `<div class="rt-opts" role="radiogroup" aria-label="New apartment">${choices.map((c) => `<button type="button" class="rt-opt" data-k="apt" data-v="${c.v}" role="radio" aria-checked="${c.v === mode}" aria-pressed="${c.v === mode}">
            <span class="rt-opt-l"><b>${c.label}</b><span>${esc(c.desc)}</span></span>
            <span class="rt-opt-r">${o.apt?.[c.v] ? `<b class="num">${kShort(o.apt[c.v].max)}</b><span>max /mo</span>` : ''}${c.v === best.apt ? '<em>best</em>' : ''}</span></button>`).join('')}</div>`;
        })()}
        ${mode === 'swap' ? `<div class="rt-breakdown">
          <div><span>${monthYear(A.sellFrom)}: sell for ${kShort(A.salePrice)}, less 2.5%</span><b class="num pos">+${kShort(A.salePrice * 0.975)}</b></div>
          <div><span>Buy the next home</span><b class="num neg">−${kShort(pb.buyPrice)}</b></div>
          <div><span>Moving and buying costs</span><b class="num neg">−${kShort(pb.buyCosts)}</b></div>
          <div><span>Purchase tax (מס רכישה)</span><b class="num neg">−${kShort(pb.buyTax)}</b></div>
          <div class="sum"><span>From your savings</span><b class="num ${A.salePrice * 0.975 - pb.buyPrice - pb.buyCosts - pb.buyTax >= 0 ? 'pos' : 'neg'}">${A.salePrice * 0.975 - pb.buyPrice - pb.buyCosts - pb.buyTax >= 0 ? '+' : '−'}${kShort(Math.abs(A.salePrice * 0.975 - pb.buyPrice - pb.buyCosts - pb.buyTax))}</b></div>
          <div><span>Then no rent to pay, less upkeep</span><b class="num pos">+${kShort(pb.ownIncome)}/mo</b></div>
        </div>` : `<span class="rt-note small">${esc(aptLine)}</span>`}
      </div>` : ''}
      <div class="rt-sec rt-items">
        <div class="rt-sec-h">Money in &amp; out <button type="button" class="linkish" data-act="item-add">+ Add</button></div>
        ${itemsHtml(d)}
      </div>
      ${d.sell?.gemel?.shown ? `<div class="rt-sec rt-items">
        <div class="rt-sec-h">Investment gemel <span class="muted small" dir="rtl">קופת גמל להשקעה</span><button type="button" class="linkish" data-act="gemel-edit">Details</button></div>
        ${gemelHtml(d)}
      </div>` : ''}
      ${d.sell?.cushion ? `<div class="rt-sec rt-cushion">
        <div class="rt-sec-h">Cushion for a bad year</div>
        ${cushionHtml(d)}
      </div>` : ''}
      <div class="rt-sec">
        <div class="rt-sec-h">Stress test</div>
        <button type="button" class="switch rt-switch" data-k="stress" data-v="${pr.stress ? 0 : 1}" role="switch" aria-checked="${!!pr.stress}"><i></i><span>A start like 2000: the S&amp;P 500’s 2000–2009 replayed (−42% by 2002, −37% in 2008; bonds and cash spared), and no money in more than 3 years away</span></button>
      </div>
      <div class="rt-sec">
        <div class="rt-sec-h">You</div>
        <button type="button" class="rt-item" data-act="birth-edit"><span>Born ${dayMonthYear(d.plan.birth)}</span><b>${d.plan.age} today</b></button>
        ${d.plan.spouse ? `<button type="button" class="rt-item" data-act="spouse-edit"><span>Spouse ${d.plan.spouse.birth ? `born ${dayMonthYear(d.plan.spouse.birth)}` : '<span class="muted small">birthdate not set: assumed your age</span>'}</span><b>${d.plan.spouse.birth ? `${d.plan.spouse.age} today` : 'Set'}</b></button>` : ''}
      </div>`;
    showSpendGap(spend);
    if (focused) $r(`#${focused}`)?.focus({ preventScroll: true });
  }
  // The gap to the max and its button, from the spend shown: on drawing, and live while dragging.
  function showSpendGap(spend) {
    showOdds(spend);
    const v = spendVsMax(spend, maxAtHome());
    const line = $r('#rt-maxline');
    if (!line) return;
    // The max itself comes from the latest plan too, so the number and the button always agree.
    $r('#rt-maxval').textContent = `${money(maxAtHome())}/mo`;
    $r('#rt-maxabroad').textContent = pr.place !== 'IL' ? ` at Israeli prices = ${kShort(d.sell.maxSpend)}/mo in ${d.chosen.name}` : '';
    line.className = `rt-maxline ${v.state === 'over' ? 'over' : 'ok'}`;
    $r('#rt-room').textContent = v.state === 'over' ? `${kShort(v.gap)} over` : v.state === 'at' ? 'right at it' : `${kShort(v.gap)} to spare`;
    $r('#rt-maxact').innerHTML = v.state === 'at' ? '<span class="rt-atmax">✓ at the max</span>'
      : `<button type="button" class="rt-usemax" data-act="spend-max">Set to ${money(v.target)}/mo</button>`;
    $r('#rt-spend')?.parentElement.classList.toggle('over', v.state === 'over');
  }

  // ----- results -----
  function drawResults() {
    const sl = d.sell;
    const lasts = sl.runsOut == null;
    const spend = d.chosen.targetMonthly;
    const pb = d.chosen.basics;
    const pAge = d.plan.age + pb.pensionStart;
    const until = d.plan.until;
    const savings = sl.pots.reduce((t, x) => t + x.value, 0);
    const where = pr.place !== 'IL' ? ` in ${d.chosen.name}` : '';
    const wa = lasts ? null : whenAge(d.plan.birth, sl.runsOut);
    $r('#rt-sub').textContent = `Retiring now, at ${d.plan.age} · spending from January ${sl.startYear}`;
    // How far the money reaches on the way from today to `until`.
    const span = until - d.plan.age;
    const at = (age) => Math.max(0, Math.min(100, ((age - d.plan.age) / span) * 100));
    const reach = lasts ? 100 : at(sl.runsOut);
    const marks = [[pAge, 'pension'], ...(pb.bl ? [[67, 'Bituach Leumi']] : [])].filter(([a]) => a > d.plan.age && a < until);
    // Labels under the bar: one per age (merged). Rows are worked out once they're on screen,
    // from their real widths (layoutBarLabels), so no two ever overlap.
    const labelAt = new Map();
    for (const [a, l] of marks) labelAt.set(a, [...(labelAt.get(a) ?? []), l]);
    if (!lasts) labelAt.set(sl.runsOut, [...(labelAt.get(sl.runsOut) ?? []), 'out']);
    const barLabels = [...labelAt.entries()].sort((x, y) => x[0] - y[0]).map(([a, ls]) => {
      const pos = at(a);
      return `<span class="lbl${ls.includes('out') ? ' neg' : ''}" style="left:${pos}%">${a} ${esc(ls.join(' · '))}</span>`;
    }).join('');
    $r('#rt-hero').className = `card rt-hero ${lasts ? 'is-ok' : 'is-bad'}`;
    $r('#rt-hero').innerHTML = `
      ${d.plan.stress ? '<div class="rt-abroad rt-stress">Stress test: a start like 2000 (the S&amp;P’s 2000–2009 replayed), no money coming later <button type="button" class="rt-back" data-k-root="stress">Turn off</button></div>' : ''}
      ${pr.place !== 'IL' ? `<div class="rt-abroad">Planning for <b>${esc(d.chosen.name)}</b> <button type="button" class="rt-back" data-act="place-il">↩ Back to Israel</button></div>` : ''}
      <div class="rt-verdict-row">
        <div>
          <div class="rt-verdict">${lasts ? `Your savings last past ${until}` : `Savings run out at ${sl.runsOut}`}</div>
          <div class="rt-verdict-sub">${lasts
            ? `Spending ${money(spend)}/mo${esc(where)}, with ${kShort(sl.left)} left at ${until}.`
            : `That's ${esc(wa.text)}, spending ${money(spend)}/mo${esc(where)}. To last to ${until}, spend at most ${money(sl.maxSpend)}/mo.`}</div>
        </div>
        <div class="rt-deltas">${deltaHtml(deltas)}</div>
      </div>
      <div class="rt-life" role="img" aria-label="${lasts ? `Lasts from ${d.plan.age} to ${until}` : `Lasts from ${d.plan.age} to ${sl.runsOut}, short until ${until}`}">
        <div class="rt-life-bar"><span style="width:${reach}%"></span>${marks.map(([a, l]) => `<i style="left:${at(a)}%" title="${esc(l)} at ${a}"></i>`).join('')}</div>
        <div class="rt-life-labels small"><span class="end-l">${d.plan.age} today</span>${barLabels}<span class="end-r">${until}</span></div>
      </div>
      <div class="rt-kpis">
        <div class="rt-kpi rt-odds" id="rt-odds-kpi"></div>
        <div class="rt-kpi" id="rt-steady-kpi"><span>${d.plan.stress ? 'Most you can spend in the stress test' : `If every year gave exactly ${pctText(d.plan.ret)}`}${where ? esc(where) : ''}</span><b class="num">${money(sl.maxSpend)}<small>/mo</small></b><em></em></div>
        <div class="rt-kpi"><span>Savings today</span><b class="num">${kShort(savings)}</b><em>before tax · pension apart</em></div>
        <div class="rt-kpi"><span>Pension from ${pAge}</span><b class="num">${money(pb.annuity)}<small>/mo</small></b><em>${kShort(d.pension)} in the fund today</em></div>
        <div class="rt-kpi"><span>Tax on what you sell</span><b class="num">${kShort(sl.tax)}</b><em>over ${sl.years.length} years</em></div>
      </div>
      <div class="rt-matters" id="rt-matters" hidden></div>`;
    layoutBarLabels($r('.rt-life-labels'));
    showOdds();
    $r('#rt-mini').innerHTML = `<span class="dot" style="background:var(--${lasts ? 'good' : 'bad'})"></span>
      <b>${lasts ? `Lasts past ${until}` : `Runs out at ${sl.runsOut}`}</b>${d.plan.stress ? '<span class="rt-ev bad">stress test</span>' : ''}
      <span class="muted">${pr.place !== 'IL' ? `in ${esc(d.chosen.name)} · ` : ''}spend ${kShort(spend)} · max ${kShort(sl.maxSpend)}/mo</span>${pr.place !== 'IL' ? '<button type="button" class="rt-back" data-act="place-il">↩ Israel</button>' : ''}${deltaHtml(deltas)}`;
    drawChart();
    drawTabs();
  }

  function drawChart() {
    const sl = d.sell;
    const potRec = (id) => sl.pots.find((x) => x.id === id);
    const potName = (id) => potRec(id)?.name ?? id;
    const groupOf = (id) => potRec(id)?.where ?? potName(id);
    const groups = [...new Set(sl.pots.map((x) => x.id).filter((id) => sl.years.some((yy) => (yy.pots[id] ?? 0) > 0)).map(groupOf))];
    const datasets = groups.map((g, gi) => {
      const ids = sl.pots.filter((x) => groupOf(x.id) === g).map((x) => x.id);
      const kind = potRec(ids[0])?.kind;
      const color = ids.length === 1 && POT_COLOR[kind] && !potRec(ids[0])?.where ? POT_COLOR[kind] : GROUP_COLORS[gi % GROUP_COLORS.length];
      return { label: g, data: sl.years.map((yy) => ids.reduce((t, id) => t + (yy.pots[id] ?? 0), 0)), borderColor: color, backgroundColor: `${color}55`, fill: true, stack: 's', pointRadius: 0, borderWidth: 1.5, tension: 0.25 };
    });
    const idx = (age) => sl.years.findIndex((yy) => yy.age === age);
    const pb = d.chosen.basics;
    const ap = d.plan.apt;
    const yIdx = (year) => sl.years.findIndex((yy) => yy.year === year);
    const items = [
      { i: idx(d.plan.age + pb.pensionStart), label: 'Pension', color: css('--accent') },
      ...(pb.bl ? [{ i: idx(67), label: 'Bituach Leumi', color: css('--accent') }] : []),
      ...(pb.lumpAt != null && ap?.sellFrom ? [{ i: yIdx(Number(ap.sellFrom.slice(0, 4))), label: 'Apartment sold', color: '#8b5cf6' }] : []),
      ...(d.plan.items ?? []).filter((it) => !it.off && it.kind === 'once' && it.dir === 'in' && it.amount >= 250_000).map((it) => ({ i: yIdx(Number(it.date.slice(0, 4))), label: it.name, color: css('--good') })),
      ...(sl.runsOut != null ? [{ i: idx(sl.runsOut), label: `Runs out at ${sl.runsOut}`, color: css('--bad') }] : []),
    ].filter((m) => m.i >= 0).reduce((acc, m) => {
      const same = acc.find((x) => x.i === m.i);
      if (same) { same.label += ` · ${m.label}`; if (m.color === css('--bad')) same.color = m.color; } else acc.push({ ...m });
      return acc;
    }, []);
    const labels = sl.years.map((yy) => `${yy.year}`);
    const existing = charts.get('c-left');
    // Same accounts as before: move the lines instead of redrawing, so a change is easy to follow.
    if (existing && existing.canvas.isConnected && existing.data.datasets.map((x) => x.label).join('|') === groups.join('|')) {
      existing.data.labels = labels;
      existing.data.datasets.forEach((ds, i) => { ds.data = datasets[i].data; });
      existing.options.plugins.rtMarkers.items = items;
      existing.update();
      return;
    }
    chart('c-left', {
      type: 'line',
      data: { labels, datasets },
      plugins: [markerPlugin],
      options: { interaction: { mode: 'index', intersect: false },
        plugins: { rtMarkers: { items }, legend: { position: 'bottom', labels: { boxWidth: 10, boxHeight: 10 } },
          tooltip: { ...tip, callbacks: { ...tip.callbacks, title: (it) => `${it[0].label} · age ${sl.years[it[0].dataIndex]?.age ?? ''}`, footer: (it) => `Left ${money(it.reduce((t, x) => t + x.parsed.y, 0))}` } } },
        scales: { y: { stacked: true, beginAtZero: true, ticks: { callback: (v) => (v >= 1e6 ? `₪${+(v / 1e6).toFixed(1)}M` : v >= 1000 ? `₪${Math.round(v / 1000)}k` : `₪${v}`) } },
          x: { ticks: { maxTicksLimit: matchMedia('(max-width: 720px)').matches ? 5 : 9, maxRotation: 0, autoSkipPadding: 14 }, grid: { display: false } } } },
    });
  }

  // ----- tabs -----
  const TABS = [['years', 'Year by year'], ['sell', 'What to sell'], ['places', 'Countries'], ['how', 'How it works']];
  // The plan is in today's shekels; "future ₪" shows each year at prices the מדד will have raised by then.
  const CPI = 0.02; // the Bank of Israel's target is 1–3% a year
  function yearsTab() {
    const sl = d.sell;
    const thisYear = new Date().getFullYear();
    const fx = (yy) => (pr.nominal ? (1 + CPI) ** (yy.year - thisYear) : 1);
    const potRec = (id) => sl.pots.find((x) => x.id === id);
    const potKind = (id) => potRec(id)?.kind ?? 'capital';
    const potName = (id) => potRec(id)?.name ?? id;
    const shortName = (id) => potRec(id)?.short ?? potName(id).replace(/^Cash \((.*)\)$/, 'Cash').replace(/^Index fund.*$/, 'Index fund').replace(/^(Meitav|Phoenix) /, '').replace(/ \(RSUs\)$/, '');
    let hidden = 0;
    // An event tag: its words, and the amount kept together on one line ("Replacing the car" / "−₪120.0k").
    const evTag = (n) => {
      const m = /^(.*?)(?:\s*[·:]\s*|\s+)([+−-]?₪[\d.,]+[kM]?(?:\/mo)?)$/.exec(n.t);
      return `<span class="rt-ev ${n.c}"><bdi class="rt-ev-t">${esc(m ? m[1] : n.t)}</bdi>${m ? `<span class="rt-ev-a">${esc(m[2])}</span>` : ''}</span>`;
    };
    const rows = sl.years.map((yy, i) => {
      const prevY = sl.years[i - 1];
      const news = [];
      // Income tags say what changes: "X starts Sep · ₪6.0k/mo", "X ends Aug"; the first year lists what's already coming in.
      const nextY = sl.years[i + 1];
      const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const has = (row, name) => row?.parts.some((q2) => q2.name === name);
      for (const p2 of yy.parts.filter((x) => x.monthly > 0)) {
        const amt = `${kShort(p2.monthly)}/mo`;
        const partial = p2.months && p2.months < 12;
        if (!has(prevY, p2.name)) {
          const startsMidYear = partial && (has(nextY, p2.name) || i === sl.years.length - 1);
          news.push({ t: i === 0 && !startsMidYear ? `${p2.name} · ${amt}` : `${p2.name} starts${startsMidYear ? ` ${MON[12 - p2.months]}` : ''} · ${amt}`, c: 'in' });
        }
        if (nextY && !has(nextY, p2.name) && has(prevY, p2.name)) news.push({ t: `${p2.name} ends${MON[(p2.months ?? 12) - 1] ? ` ${MON[(p2.months ?? 12) - 1]}` : ''}`, c: '' });
      }
      if (yy.down) news.push({ t: yy.sales.some((x) => potRec(x.id)?.safe || x.id === 'cushion') ? 'Stocks down: spent from the cushion' : 'Stocks down', c: 'out' });
      if (yy.toCushion >= 1000) news.push({ t: i === 0 ? `Cushion set up: ${kShort(yy.toCushion)} into bonds & cash` : `Cushion topped up +${kShort(yy.toCushion)}`, c: '' });
      if (yy.paid) news.push({ t: `Apartment instalments ${kShort(yy.paid)}`, c: 'out' });
      for (const l of yy.lumps ?? []) {
        if (l.what === 'sale') news.push({ t: `Apartment sold +${kShort(l.amount)}`, c: 'in' });
        else if (l.what === 'buy') news.push({ t: `New home bought −${kShort(-l.amount)}`, c: 'out' });
        else if (l.what === 'setup') news.push({ t: `Setting up the apartment ${kShort(-l.amount)}`, c: 'out' });
        else if (l.what === 'car') news.push({ t: `New car ${kShort(-l.amount)}`, c: 'out' });
        else news.push(l.amount >= 0 ? { t: `${l.name ?? 'Money'} +${kShort(l.amount)}`, c: 'in' } : { t: `${l.name ?? 'Cost'} −${kShort(-l.amount)}`, c: 'out' });
      }
      const firstShort = yy.short && !prevY?.short;
      if (firstShort) news.unshift({ t: 'Savings run out', c: 'bad' });
      const take = yy.spend + yy.paid - yy.income - yy.lump + (yy.pensionTax ?? 0); // the pension comes in before its tax
      const sales = yy.sales.filter((x) => x.gross >= 1).sort((a, b) => b.gross - a.gross);
      const fold = !showAllYears && !news.length && (i >= 10 || (yy.short && !firstShort));
      if (fold) { hidden++; return ''; }
      const open = openYears.has(yy.year);
      const shown = open ? sales : sales.slice(0, 3);
      const f = fx(yy);
      const k = (v) => kShort(v * f);
      const m = (v) => money(v * f);
      return `<tr class="${news.length ? 'ev' : ''}${yy.short ? ' short' : ''}">
        <td><b>${yy.year}</b> <span class="muted small">age ${yy.age}</span>${news.length ? `<div class="rt-evs">${news.map(evTag).join('')}</div>` : ''}</td>
        <td class="right num" data-label="Spend">${k(yy.spend + yy.paid)}</td>
        <td class="right num ${yy.income + Math.max(0, yy.lump) < 0 ? 'neg' : 'pos'}" data-label="Comes in" title="${esc(yy.parts.map((x) => `${x.name} ${m(x.monthly)}/mo${x.months ? ` × ${x.months} months` : ''}`).join('\n'))}">${(() => { const v = yy.income + Math.max(0, yy.lump); return Math.abs(v) < 0.5 ? '—' : v > 0 ? `+${k(v)}` : `−${k(-v)}`; })()}</td>
        <td class="right num" data-label="From savings"><b>${take > 0 ? k(take) : '—'}</b></td>
        <td data-label="Sold">${shown.map((x) => `<span class="src src-${potKind(x.id)}" title="${esc(potName(x.id))}${potRec(x.id)?.where ? ` (${esc(potRec(x.id).where)})` : ''}: sell ${m(x.gross)}, tax ${m(x.tax)}"><bdi>${esc(shortName(x.id))}</bdi> ${k(x.gross)}</span>`).join('')}${sales.length > 3 ? `<button type="button" class="src src-more" data-act="sales-more" data-year="${yy.year}" aria-expanded="${open}" title="${open ? 'Show fewer' : esc(sales.slice(3).map((x) => `${shortName(x.id)} ${k(x.gross)}`).join(', '))}">${open ? 'less' : `+${sales.length - 3} more`}</button>` : ''}${!sales.length ? `<span class="muted small">${take > 0 ? '' : 'income covers it'}</span>` : ''}${yy.short ? `<span class="src src-short">short ${k(yy.short)}</span>` : ''}</td>
        <td class="right num" data-label="Left">${yy.left >= 1 ? k(yy.left) : '—'}</td></tr>`;
    }).join('');
    return `<div class="rt-row rt-yby-head">${seg('nominal', [{ v: 0, label: 'Today’s ₪' }, { v: 1, label: 'Future ₪ (with the מדד)' }], pr.nominal ? 1 : 0, 'seg-mini')}
        <span class="muted small">${pr.nominal ? `Each year at that year’s prices, the מדד rising ${CPI * 100}% a year: rent, spending, the pension and Bituach Leumi all go up with it.` : 'Everything at today’s prices. Rent, the pension and Bituach Leumi rise with the מדד, so in today’s shekels they stay the same.'}</span></div>
      <div class="table-wrap"><table class="t-yby">
      <thead><tr><th>Year</th><th class="right">Spend</th><th class="right">Comes in</th><th class="right">From savings</th><th>Sold</th><th class="right">Left</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
      ${hidden ? `<button type="button" class="ghost small rt-more" data-act="years-all">Show all ${sl.years.length} years (${hidden} quiet ones hidden)</button>` : ''}
      <p class="muted small">₪ a year${pr.nominal ? ', at each year’s prices' : ' in today’s shekels'}. Spend includes apartment instalments; comes in includes the sale. Hover a number or a source for details.</p>`;
  }
  function placesRows() {
    const q = pr.q.trim().toLowerCase();
    const list = d.rows.filter((r) => r.ratio >= 0.1) // a few World Bank rows are clearly broken (Liberia at 0%)
      .filter((r) => (!q || r.name.toLowerCase().includes(q)) && (pr.filter === 'all' || (pr.filter === 'ok' ? r.funded >= 1 : r.region === pr.filter.slice(2))));
    const fundedCls = (f) => (f >= 1 ? 'pos' : f >= 0.75 ? 'warn' : 'neg');
    const pct = (x) => (x >= 10 ? '1000%+' : `${Math.round(x * 100)}%`);
    return { total: list.length, html: list.slice(0, countryLimit).map((r) => `<tr data-place="${esc(r.id)}" class="${r.id === pr.place ? 'sel' : ''}">
      <td><div class="d">${esc(r.name)}</div><div class="muted small">${esc(r.region ?? '')}</div></td>
      <td class="right num hide-sm">${Math.round(r.ratio * 100)}%</td>
      <td class="right num">${money(r.targetMonthly)}<span class="muted small">/mo</span></td>
      <td class="right"><span class="num ${fundedCls(r.funded)}">${pct(r.funded)}</span><div class="bar"><span style="width:${Math.min(100, r.funded * 100)}%"></span></div></td></tr>`).join('')
      || '<tr><td colspan="4" class="empty">Nothing matches</td></tr>' };
  }
  function placesTab() {
    const regions = [...new Set(d.rows.map((r) => r.region).filter(Boolean))].sort();
    const r = placesRows();
    return `<p class="rt-lede">The same life, priced in each country, against your savings. <b>${d.affordable}</b> of ${d.rows.length} last to ${d.plan.until}. Pick one to plan it.</p>
      <div class="rt-row"><input id="retire-q" type="search" placeholder="Search a country…" value="${esc(pr.q)}" aria-label="Search countries">
        <select id="retire-filter" aria-label="Show"><option value="all">All countries</option><option value="ok" ${pr.filter === 'ok' ? 'selected' : ''}>Lasts to ${d.plan.until}</option>
        ${regions.map((g) => `<option value="r:${esc(g)}" ${pr.filter === `r:${g}` ? 'selected' : ''}>${esc(g)}</option>`).join('')}</select></div>
      <div class="table-wrap"><table class="t-retire"><thead><tr><th>Country</th><th class="right hide-sm">Prices vs Israel</th><th class="right">Same life costs</th><th class="right">Funded</th></tr></thead>
      <tbody id="retire-rows">${r.html}</tbody></table></div>
      <button type="button" class="ghost small rt-more" data-act="places-more" ${r.total > countryLimit ? '' : 'hidden'}>Show all ${r.total}</button>
      <p class="muted small">Prices: WhereNext, and World Bank 2020 price levels where it has none · ${dateFmt(d.dataAt.slice(0, 10))}${d.stale ? ' (offline copy)' : ''}.</p>`;
  }
  function howTab() {
    const sl = d.sell;
    const rsu = sl.pots.find((p) => p.kind === 'rsu');
    return `<ul class="rt-how">
      <li><b>Savings</b> are everything you could sell: cash, investments, RSUs, the keren hishtalmut. Each year you spend, minus what comes in, is sold from them in the order on “What to sell”, paying the tax due on each sale.</li>
      <li><b>Pension isn't savings.</b> An Israeli pension fund can't be cashed out early; from ${d.plan.pensionAge} it pays a monthly annuity (balance ÷ conversion factor, ~10% tax), so it counts as income from then.</li>
      <li><b>Today's shekels.</b> Rent (yours and a tenant's), the pension and Bituach Leumi are linked to the מדד, so they keep their value: in today's shekels they stay put (the year table can show them at future prices too). Everything grows ${pctText(d.plan.ret)} a year above inflation; capital gains tax is 25% of the real gain. Rent is taxed on the 10% track with a month a year empty.</li>
      <li><b>What a spending average misses</b> is added: a new car every ${d.chosen.basics.car?.every ?? 10} years (${kShort(d.chosen.basics.car?.price ?? 0)}), health and long-term-care insurance (${kShort(d.chosen.basics.insurance ?? 0)}/mo), and the 25% tax on dividends and interest each year (about 0.4% a year off taxable investments). Cash only keeps up with inflation.</li>
      <li><b>Chance it lasts</b>: the plan run in ${odds?.n ?? 200} simulated markets, each 50-odd years of its own. Stocks swing about 17% a year around the ${pctText(d.plan.ret)} you set (with crashes as often as history has had them), bonds and the cushion about 5% around 1%, and a single stock (the RSUs, a share) another 25% of its own. Each market has its most you could spend; the chance at your spend is the share of markets where that’s enough. Aim for 90% or more: if it falls short, spend a little less then, as you’d do anyway.</li>
      <li><b>Why the steady figure is only a coin flip.</b> ${pctText(d.plan.ret)} a year is the middle market: about half of them do better over 50 years, half worse. Spending what lasts with exactly ${pctText(d.plan.ret)} every year therefore lasts in about half of the markets at best. Bad years early, while you sell, pull it lower, and a single stock (the RSUs) lower still: one company’s typical path is well below the index’s, even when the index does its ${pctText(d.plan.ret)}.</li>
      <li><b>Stress test</b> (a switch on the left): one bad start that happened: the S&amp;P 500’s real returns of 2000–2009 (−12%, −13%, −24%, then back, then −37% in 2008), then the usual return; bonds and cash spared; money that hasn’t arrived yet left out. If the plan still lasts, it’s robust.</li>
      <li><b>The cushion</b>: a few years of spending (less what comes in), and any instalments due in those years, kept in cash, bonds or a money-market fund; what’s already there counts. In a year stocks are down it pays for living, so stocks aren’t sold low; in an up year it’s topped back up from stocks, and what it holds beyond the coming years’ needs is spent first. It earns about ${pctText(sl.cushion?.ret ?? 0.01)} above inflation, so in steady markets it costs a little; its point is the bad years.</li>
      <li><b>Living abroad</b>: Bituach Leumi’s old-age allowance is paid only in the 20 countries with a social-security treaty with Israel (old age included: Austria, Argentina, Belgium, Bulgaria, Czechia, Denmark, Finland, France, Germany, Italy, the Netherlands, Norway, Poland, Romania, Russia, Slovakia, Sweden, Switzerland, the UK, Uruguay); leaving before retirement age, elsewhere it stops after 3 months. Abroad you also stop paying Israeli Bituach Leumi and health tax.</li>
      <li><b>Not working</b> you pay Bituach Leumi and health insurance yourself: at least ₪266/mo, ~12% of rent and a pension before 67, then health only.</li>
      <li><b>RSUs:</b> only vested shares can be sold; section 102 needs 24 months with the trustee. ${rsu && !rsu.grantKnown ? 'No grant price yet, so all of the value is treated as salary (on the safe side).' : 'The grant value is taxed as salary, the rise since at 25%.'} Income tax at the 2025 brackets with 2.25 credit points.</li>
      <li><b>“Most you can spend”</b> is the highest monthly spend that still lasts to ${d.plan.until}, selling the same way. The “max” under each choice on the left is the same, with only that choice changed.</li>
      <li><b>Smooth returns.</b> The plan assumes the same return every year (the chance and the stress test are where bad years come in); a crash in the first years, while selling a lot, hurts more than the average shows. Leave room.</li>
      <li>Countries: the same spending scaled by price levels. Idea from <a href="https://github.com/ronihcohen/RetireWhere" target="_blank" rel="noopener">RetireWhere</a>. A rough guide to talk over with an advisor, not financial or tax advice.</li></ul>`;
  }
  function drawTabs() {
    const tab = TABS.some(([id]) => id === pr.tab) ? pr.tab : 'years';
    const body = { years: yearsTab, sell: () => sellTab(d, pr), places: placesTab, how: howTab }[tab]();
    $r('#rt-tabs').innerHTML = `<div class="rt-tabbar" role="tablist">${TABS.map(([id, label]) => `<button type="button" role="tab" data-tab="${id}" aria-selected="${id === tab}" class="${id === tab ? 'on' : ''}">${label}</button>`).join('')}</div>
      <div class="rt-tabbody" role="tabpanel">${body}</div>`;
  }

  drawPanel();
  drawResults();
  loadOdds();

  // ----- the panel's controls -----
  const panel = $r('#rt-panel');
  const setSpend = (v) => { pr.spend = 'custom'; pr.monthly = Math.max(0, Math.round(Number(v) || 0)); if (!pr.monthly) { pr.spend = 'typical'; pr.monthly = ''; } save(); };
  panel.addEventListener('input', (e) => {
    if (e.target.id === 'rt-spend') {
      showSpendGap(Number(e.target.value));
    }
    if (e.target.id === 'rt-spend') { setSpend(e.target.value); const n = $r('#rt-spend-n'); n.value = Number(e.target.value).toLocaleString('en-US'); n.style.width = `${n.value.length + 0.6}ch`; updateSoon(); }
    if (e.target.id === 'rt-spend-n') e.target.style.width = `${Math.max(3, e.target.value.length) + 0.6}ch`;
    if (e.target.id === 'rt-ret') {
      pr.ret = Number(e.target.value); save();
      $r('#rt-ret-v').textContent = pctText(pr.ret);
      updateSoon();
    }
  });
  panel.addEventListener('pointerdown', (e) => { if (e.target.type === 'range') dragging = true; });
  window.addEventListener('pointerup', () => { if (dragging && root.isConnected) { dragging = false; update(); } }, { passive: true });
  panel.addEventListener('change', (e) => {
    const id = e.target.id;
    if (id === 'rt-spend-n') { setSpend(e.target.value.replace(/[^\d.]/g, '')); update(); }
    if (id === 'rt-spend' || id === 'rt-ret') { if (!dragging) update(); } // keyboard; a drag ends on pointerup
    if (id === 'rt-place') { pr.place = e.target.value; save(); update(); }
  });
  panel.addEventListener('keydown', (e) => { if (e.target.id === 'rt-spend-n' && e.key === 'Enter') e.target.blur(); });
  panel.addEventListener('click', async (e) => {
    const tog = e.target.closest('[data-item-tog]');
    if (tog) {
      const items = (d.plan.items ?? []).map((it) => (it.id === tog.dataset.itemTog ? { ...it, off: !it.off } : it));
      return update({ items: JSON.stringify(items) });
    }
    const b = e.target.closest('button[data-k]');
    if (b) {
      const { k, v } = b.dataset;
      if (k === 'bl') pr.bl = v === '1';
      else if (k === 'stress') pr.stress = v === '1';
      else if (k === 'cushionYears') return update({ cushionYears: v }); // kept on the server, shared with the cash goal on Savings
      else if (k === 'oddsTarget') { pr.oddsTarget = Number(v); save(); drawPanel(); return showOdds(); } // no new plan needed
      else if (k === 'apt') pr.apt = v;
      else if (k === 'avg') { pr.avg = Number(v); pr.spend = 'typical'; pr.monthly = ''; } // picking a period means "spend what I spend now"
      else pr[k] = Number(v);
      save();
      return update();
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'auto') { pr[e.target.closest('[data-for]').dataset.for] = null; save(); return update(); }
    if (act === 'spend-max') { setSpend(spendVsMax(0, maxAtHome()).target); return update(); }
    if (act === 'spend-safe') { const v = safeSpend(); if (v) { setSpend(v); return update(); } return; }
    if (act === 'cushion-tog') return update({ cushion: d.sell.cushion.on ? 0 : 1 });
    if (act === 'gemel-tog') { const st = d.sell.gemel.settings; return update({ gemel: JSON.stringify({ ...st, on: !st.on }) }); }
    if (act === 'gemel-edit') {
      const st = d.sell.gemel.settings;
      const r = await ask('Investment gemel (קופת גמל להשקעה)', [
        { name: 'on', label: 'Plan with it', type: 'checkbox', value: st.on, full: true },
        { name: 'who', label: 'Who deposits', type: 'select', value: st.who, full: true, options: [{ value: 'me', label: 'Just me' }, ...(d.sell.gemel.spouseOk ? [{ value: 'both', label: 'Me and my spouse (a ceiling each)' }] : [])] },
        { name: 'perYear', label: 'Each year, ₪ (ceiling 2026: 83,641)', type: 'number', min: 0, step: 1000, value: st.perYear },
        { name: 'years', label: 'For how many years (empty: until it pays out)', type: 'number', min: 1, step: 1, value: st.years ?? '' },
        { name: 'thisYear', label: 'Also deposit 2026’s ceiling now, by 31 Dec', type: 'checkbox', value: st.thisYear, full: true },
        { name: 'start', label: 'Already in a gemel of yours, ₪ (0 if none)', type: 'number', min: 0, step: 1000, value: st.start || '' },
        { name: 'swap', label: 'It isn’t in the app yet: set the same amount of my investments aside instead (e.g. for a child), sold where the gain is smallest, losses first', type: 'checkbox', value: st.swap, full: true },
        { name: 'keep', label: 'Keep it for the annuity: sell your RSUs before it if money runs short (off: cash it first, paying 25% of its gain, and keep the RSUs)', type: 'checkbox', value: st.keep !== false, full: true },
        { name: 'age', label: 'Annuity from age (60 or later)', type: 'number', min: 60, step: 1, value: st.age },
        { name: 'part', label: 'Share moved to the annuity then, % (the rest stays liquid)', type: 'number', min: 0, step: 5, value: st.part ?? 100 },
        { name: 'age2', label: 'The rest to the annuity at age', type: 'number', min: 60, step: 1, value: st.age2 ?? 67 },
        { name: 'factor2', label: 'Annuity factor then: you', type: 'number', min: 100, step: 1, value: st.factor2 ?? 185 },
        { name: 'factor2Spouse', label: 'Annuity factor then: spouse', type: 'number', min: 100, step: 1, value: st.factor2Spouse ?? 195 },
        { name: 'fee', label: 'Total yearly cost, % (Mor S&P 500: 0.46)', type: 'number', min: 0, step: 0.05, value: st.fee },
        { name: 'factor', label: 'Annuity factor: you', type: 'number', min: 100, step: 1, value: st.factor },
        { name: 'factorSpouse', label: 'Annuity factor: spouse', type: 'number', min: 100, step: 1, value: st.factorSpouse },
      ], { submit: 'Save', note: 'Money in up to the yearly ceiling (₪83,641 in 2026, rising with the מדד; per person), invested with no tax on dividends or switching. From 60, taken as a monthly annuity, the gains are tax-free; taken as a lump sum, 25% of the real gain. The annuity is the balance ÷ the factor the paying fund offers at that age (about 200–230 at 60; ask the fund). Buying it uses up the balance: nothing of it is left to heirs beyond any guaranteed period.' });
      if (!r) return;
      return update({ gemel: JSON.stringify(r) });
    }
    if (act === 'spend-now') { pr.spend = 'typical'; pr.monthly = ''; save(); return update(); }
    if (act === 'birth-edit') {
      const r = await ask('Your birthdate', [{ name: 'birth', label: 'Birthdate', type: 'date', value: d.plan.birth, required: true, full: true, pick: { rel: false, from: new Date().getFullYear() - 100, to: new Date().getFullYear() - 16 } }],
        { note: 'Saved in the app, used on all your devices.' });
      if (r?.birth) update({ birth: r.birth });
    }
    if (act === 'spouse-edit') {
      const r = await ask('Your spouse’s birthdate', [{ name: 'birth', label: 'Birthdate', type: 'date', value: d.plan.spouse?.birth ?? '', required: true, full: true, pick: { rel: false, from: new Date().getFullYear() - 100, to: new Date().getFullYear() - 18 } }],
        { note: 'Their pension starts paying when they reach the pension age.' });
      if (r?.birth) update({ spouseBirth: r.birth });
    }
    if (act === 'apt-edit') {
      const A = d.plan.apt;
      const year = new Date().getFullYear();
      const r = await ask('The new apartment', [
        { name: 'keys', label: 'Keys (handover in the contract)', type: 'date', value: A.keysDate, required: true, full: true, pick: { month: true, end: true, from: year - 1, to: year + 10 } },
        { name: 'rent', label: 'Rent it would get, ₪/mo', type: 'number', min: 0, step: 100, value: A.rent || '' },
        { name: 'upkeep', label: 'Upkeep, ₪/mo', type: 'number', min: 0, step: 50, value: A.upkeep },
        { name: 'setup', label: 'Setting it up, ₪ once (ACs, wardrobes…)', type: 'number', min: 0, step: 1000, value: A.setup, full: true },
        { name: 'price', label: 'Sale price, today’s ₪', type: 'number', min: 0, step: 50000, value: A.salePrice },
        { name: 'buy', label: 'Sell & buy: the next home costs, ₪', type: 'number', min: 0, step: 50000, value: A.buyPrice },
        { name: 'buyCosts', label: 'Sell & buy: moving and buying costs, ₪', type: 'number', min: 0, step: 10000, value: A.buyCosts },
        { name: 'lottery', label: 'Lottery date', type: 'date', value: A.lotteryDate ?? '', full: true, pick: { from: year - 15, to: year } },
      ], { note: `Bought for ${kShort(d.property)}; the ${kShort(d.debt)} still owed comes from savings. A reduced-price flat can be sold 7 years after the lottery or 5 after completion, whichever is first — now ${dayMonthYear(A.sellFrom)}. 2.5% of a sale goes to the agent and lawyer.` });
      if (!r) return;
      update({ keysDate: r.keys, aptRent: r.rent || 0, aptUpkeep: r.upkeep || 0, aptSetup: r.setup || 0, aptPrice: r.price || 0, aptBuy: r.buy || 0, aptBuyCosts: r.buyCosts || 0, ...(r.lottery ? { lotteryDate: r.lottery } : {}) });
    }
    if (act === 'item-add' || act === 'item-edit') {
      const items = (d.plan.items ?? []).map((it) => ({ ...it }));
      const i = act === 'item-edit' ? items.findIndex((it) => it.id === e.target.closest('[data-id]').dataset.id) : -1;
      const x = items[i] ?? { dir: 'in', kind: 'once', every: 'month', tax: 0 };
      const year = new Date().getFullYear();
      const everyVal = x.every === 'month' || x.every === 'year' ? x.every : 'years';
      const asked = ask(i >= 0 ? 'Edit' : 'Add money in or out', [
        { name: 'dir', label: 'Money', type: 'select', value: x.dir, options: [{ value: 'in', label: 'Coming in' }, { value: 'out', label: 'Going out' }] },
        { name: 'kind', label: 'How often', type: 'select', value: x.kind, options: [{ value: 'once', label: 'One time' }, { value: 'recurring', label: 'Recurring' }] },
        { name: 'name', label: 'Name', required: true, full: true, value: x.name ?? '', placeholder: 'e.g. severance, inheritance, a new car' },
        { name: 'amount', label: '₪ each time', type: 'number', min: 0, required: true, value: x.amount ?? '' },
        { name: 'tax', label: 'Tax on it, %', type: 'number', min: 0, value: x.tax ?? 0 },
        { name: 'every', label: 'Every', type: 'select', value: everyVal, options: [{ value: 'month', label: 'Month' }, { value: 'year', label: 'Year' }, { value: 'years', label: 'Few years' }] },
        { name: 'years', label: 'Every how many years', type: 'number', min: 2, value: typeof x.every === 'number' ? x.every : 10 },
        { name: 'date', label: 'When', type: 'date', full: true, value: x.date ?? '', pick: { month: true, from: year, to: year + 60, quick: [1, 5, 10, 20, 30].map((n) => ({ label: `in ${n} yr${n > 1 ? 's' : ''}`, value: fromToday(n) })) } },
        { name: 'from', label: 'From', type: 'date', full: true, value: x.from ?? '', pick: { month: true, empty: 'Now', from: year - 1, to: year + 60 } },
        { name: 'until', label: 'Until', type: 'date', full: true, value: x.until ?? '', pick: { month: true, end: true, empty: 'No end', from: year, to: year + 70, quick: [1, 3, 5, 7, 10].map((n) => ({ label: `${n} yr${n > 1 ? 's' : ''}`, value: fromToday(n) })) } }],
        { submit: i >= 0 ? 'Save' : 'Add', danger: i >= 0 ? 'Remove' : null,
          note: 'Amounts in today’s shekels. Severance is tax-free up to ₪13,750 per year at the job; a bonus or an ex gratia payment is taxed as income; an inheritance isn’t taxed.' });
      // Only the fields that fit: a date for one time, a schedule for recurring, tax only on money coming in.
      const form = $('#dialog-form');
      const show = () => {
        const once = form.elements.kind.value === 'once';
        const lab = (n) => form.querySelector(`[name=${n}]`).closest('label');
        lab('date').hidden = !once;
        for (const n of ['every', 'from', 'until']) lab(n).hidden = once;
        lab('years').hidden = once || form.elements.every.value !== 'years';
        lab('tax').hidden = form.elements.dir.value === 'out';
        form.querySelector('[name=amount]').closest('label').firstChild.textContent = once ? '₪' : form.elements.every.value === 'month' ? '₪ a month' : '₪ each time';
      };
      for (const n of ['kind', 'dir', 'every']) form.elements[n].addEventListener('change', show);
      show();
      const r = await asked;
      if (!r) return;
      if (r.__danger) items.splice(i, 1);
      else {
        if (!(Number(r.amount) > 0)) return toast('Enter an amount');
        if (r.kind === 'once' && !r.date) return toast('Pick when it comes');
        if (r.kind === 'recurring' && r.from && r.until && r.from >= r.until) return toast('The start has to be before the end');
        const item = { id: x.id, name: r.name, dir: r.dir, kind: r.kind, amount: Number(r.amount), ...(r.dir === 'in' ? { tax: Number(r.tax) || 0 } : {}),
          ...(r.kind === 'once' ? { date: r.date } : { every: r.every === 'years' ? Math.max(2, Number(r.years) || 10) : r.every, from: r.from || null, until: r.until || null }),
          ...(x.off ? { off: true } : {}) };
        if (i >= 0) items[i] = item; else items.push(item);
      }
      update({ items: JSON.stringify(items) });
    }
  });

  // ----- the tabs -----
  const tabs = $r('#rt-tabs');
  tabs.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-tab]');
    if (t) { pr.tab = t.dataset.tab; save(); return drawTabs(); }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'years-all') { showAllYears = true; return drawTabs(); }
    if (act === 'sales-more') {
      const y = Number(e.target.closest('[data-year]').dataset.year);
      if (openYears.has(y)) openYears.delete(y); else openYears.add(y);
      return drawTabs();
    }
    const nb = e.target.closest('button[data-k=nominal]');
    if (nb) { pr.nominal = nb.dataset.v === '1'; save(); return drawTabs(); }
    if (act === 'places-more') { countryLimit = Infinity; return drawTabs(); }
    const row = e.target.closest('tr[data-place]');
    if (row) { pr.place = row.dataset.place; save(); window.scrollTo({ top: 0, behavior: 'smooth' }); return update(); }
    const b = e.target.closest('button[data-k]');
    if (b?.dataset.k === 'rsu') { pr.rsu = b.dataset.v; save(); return update(); }
    if (b?.dataset.k === 'sellMode') {
      if (b.dataset.v === 'custom') { pr.rsu = ''; save(); }
      return update({ sellMode: b.dataset.v, ...(b.dataset.v === 'custom' ? { sellIds: JSON.stringify(d.sell.order) } : {}) });
    }
    const mv = e.target.closest('button[data-move]');
    if (mv) {
      const ids = [...d.sell.order];
      const i = ids.indexOf(mv.closest('li').dataset.id);
      const j = i + Number(mv.dataset.move);
      if (i < 0 || j < 0 || j >= ids.length) return;
      [ids[i], ids[j]] = [ids[j], ids[i]];
      pr.rsu = ''; save(); // your order now decides when the RSUs are sold
      update({ sellMode: 'custom', sellIds: JSON.stringify(ids) });
    }
  });
  tabs.addEventListener('input', (e) => {
    if (e.target.id !== 'retire-q') return;
    pr.q = e.target.value; save();
    const r = placesRows();
    $r('#retire-rows').innerHTML = r.html;
    $r('[data-act=places-more]').hidden = r.total <= countryLimit;
  });
  tabs.addEventListener('change', (e) => { if (e.target.id === 'retire-filter') { pr.filter = e.target.value; save(); drawTabs(); } });

  // Back home from any country, wherever the button is (panel, summary, top bar).
  root.addEventListener('click', (e) => {
    if (e.target.closest('[data-k-root=stress]')) { pr.stress = false; save(); return update(); }
    if (!e.target.closest('[data-act=place-il]')) return;
    pr.place = 'IL'; save(); update();
  });

  // The verdict stays in sight: a slim bar at the top once the summary scrolls away.
  const mini = $r('#rt-mini');
  new IntersectionObserver(([en]) => { mini.hidden = en.isIntersecting; }, { threshold: 0 }).observe($r('#rt-hero'));
};

pages.accounts = async () => {
  const [sync, rules, pk] = await Promise.all([api('/sync'), api('/rules'), api('/passkeys')]);
  await loadRefs();
  const synced = state.accounts.filter((a) => a.company !== 'manual');
  const manual = state.accounts.filter((a) => a.company === 'manual');
  const userRules = rules.filter((r) => r.priority > 10);
  const kindLabel = { bank: 'Bank', card: 'Credit card', savings: 'Savings', investment: 'Investment', other: 'Other' };
  main.innerHTML = `
    <div class="head"><h1>Accounts &amp; sync</h1><div class="tools"><button class="primary" id="sync-now" ${sync.inProgress ? 'disabled' : ''}>${sync.inProgress ? 'Syncing…' : 'Sync all'}</button></div></div>
    <div class="grid">
      ${connectionsCard(sync)}
      <div class="card span-12" id="retire-extras"><div class="card-head"><h2>Retire page</h2><span class="muted small">Extra options, hidden until you switch them on</span></div>
        <div class="switch-row"><button type="button" class="switch" role="switch" data-extra="gemel" aria-checked="false" aria-label="Show the investment gemel option"><i></i></button>
          <span>Investment gemel <bdi class="muted small" dir="rtl">קופת גמל להשקעה</bdi><span class="muted small"> · deposits to the ceiling and a tax-free annuity from 60. While hidden, it isn’t counted in the plan.</span></span></div></div>
      <h2 class="section-h span-12">Security</h2>
      ${DESKTOP ? vaultCard(sync, pk) : `${passkeyCard(pk, sync).replace('class="card span-12" id="passkeys"', 'class="card span-6" id="passkeys"')}
      ${vaultCard(sync, pk).replace(/class="card span-12"/, 'class="card span-6"')}`}
      <h2 class="section-h span-12">Accounts</h2>

      <div class="card span-12"><div class="card-head"><h2>Synced accounts</h2><span class="muted small">untick “In net worth” or “Show” to leave one out</span></div>
      <div class="table-wrap"><table class="t-acct"><thead><tr><th>Name</th><th>Type</th><th class="right">Balance</th><th class="right hide-sm">Transactions</th><th>In net worth</th><th>Show</th><th></th></tr></thead><tbody>
      ${synced.map((a) => `<tr data-id="${esc(a.id)}" class="${a.balance == null && !a.n ? 'acct-empty' : ''}"><td><b>${esc(a.name)}</b><div class="muted small">${esc({ beinleumi: 'FIBI', visaCal: 'Cal', meitav: 'Meitav', phoenix: 'Phoenix', ibkr: 'IBKR', stocks: 'Stock' }[a.company] ?? a.company)} · ${esc(a.account_number)}${a.balance == null && !a.n ? ' · nothing synced yet' : ''}</div></td><td class="small">${kindLabel[a.kind]}</td>
        <td class="right num">${a.balance == null ? '<span class="muted">—</span>' : money(a.balance, true)}<div class="muted small">${a.balance_date ? dateFmt(a.balance_date) : ''}</div></td><td class="right num hide-sm">${a.n ? a.n.toLocaleString('en-US') : '<span class="muted">—</span>'}</td>
        <td data-label="In net worth"><input type="checkbox" data-act="nw" ${a.in_net_worth ? 'checked' : ''} aria-label="Count in net worth"></td><td data-label="Show"><input type="checkbox" data-act="show" ${a.hidden ? '' : 'checked'} aria-label="Show"></td>
        <td class="right"><button class="ghost" data-act="rename">Rename</button></td></tr>`).join('') || '<tr><td colspan="7" class="empty">Accounts show up here after the first sync.</td></tr>'}
      </tbody></table></div></div>

      <div class="card span-12"><div class="card-head"><h2>Manual accounts</h2><button id="add-acct">Add account</button></div>
        <p class="muted small" style="margin-top:-6px">Pension, keren hishtalmut, a pikadon, brokerage, cash… anything the scrapers don’t reach. Update the balance now and then to keep net worth current.</p>
        <div class="rows">${manual.map((a) => `<div class="row" data-id="${esc(a.id)}"><div class="grow"><div class="name"><b>${esc(a.name)}</b> <span class="muted small">${a.pension ? 'Pension fund' : /hishtalmut/.test(a.id) ? 'Keren hishtalmut' : a.id === 'manual:apartment' || a.id.startsWith('manual:property-') ? 'Property' : a.kind === 'other' ? 'Other money' : kindLabel[a.kind]}${a.owner === 'spouse' ? ' · spouse’s' : ''}${a.in_net_worth ? '' : ' · not in net worth'}</span></div><div class="muted small">updated ${dateFmt(a.balance_date)}</div></div>
          <span class="num">${money(a.balance, true)}</span><button class="ghost" data-act="balance">Update</button></div>`).join('') || '<div class="empty">None yet</div>'}</div></div>

      <div class="card span-6"><div class="card-head"><h2>Categories</h2><button id="add-cat">Add</button></div>
        <div class="rows cats">${state.categories.map((c, ci) => `<div class="row${ci >= 8 ? ' cat-more' : ''}" data-cat="${c.id}" ${ci >= 8 ? 'hidden' : ''}><span class="dot" style="background:${c.color}"></span><div class="grow name">${esc(c.name)} <span class="muted small">${c.kind} · ${c.n}</span></div><button class="ghost" data-act="cat-edit">Edit</button></div>`).join('')}</div>
        ${state.categories.length > 8 ? `<button class="ghost small" id="cats-more">Show all ${state.categories.length}</button>` : ''}</div>
      <div class="card span-6"><div class="card-head"><h2>Your rules</h2><button id="add-rule">Add</button></div>
        <p class="muted small" style="margin-top:-6px">${rules.length - userRules.length} built-in rules cover common Israeli merchants; yours take priority. Wrap a pattern in /slashes/ for a regex.</p>
        <div class="rows">${userRules.map((r) => `<div class="row"><div class="grow name"><code dir="auto">${esc(r.pattern)}</code> → ${esc(r.category)}${r.field === 'scraper_category' ? ' <span class="muted small">(card sector)</span>' : ''}</div><button class="ghost" data-rule="${r.id}">Remove</button></div>`).join('') || '<div class="empty">Change a transaction’s category to create one</div>'}</div>
        <details style="margin-top:10px"><summary class="muted small">Built-in rules</summary><div class="small muted" dir="auto" style="margin-top:8px;line-height:1.9">${[...new Set(rules.filter((r) => r.priority <= 10).map((r) => r.category))].map((cat) => `<b>${esc(cat)}</b>: ${rules.filter((r) => r.priority <= 10 && r.category === cat).map((r) => esc(r.pattern.trim())).join(', ')}`).join('<br>')}</div></details></div>
    </div>`;

  bindVault(sync, pk);
  if (!DESKTOP) bindPasskeys(pk, sync);
  $('#cats-more')?.addEventListener('click', (e) => { main.querySelectorAll('.cat-more').forEach((r) => { r.hidden = false; }); e.currentTarget.remove(); });
  $('#sync-now').addEventListener('click', () => startSync());
  bindConnections(sync);
  bindRetireExtras();

  main.addEventListener('change', async (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const body = e.target.dataset.act === 'nw' ? { in_net_worth: e.target.checked } : e.target.dataset.act === 'show' ? { hidden: !e.target.checked } : null;
    if (!body) return;
    await api(`/accounts/${encodeURIComponent(tr.dataset.id)}`, { method: 'PATCH', body });
    toast('Saved');
    await loadRefs();
  });
  main.addEventListener('click', async (e) => {
    const act = e.target.dataset.act;
    if (act === 'rename') {
      const a = state.accounts.find((x) => x.id === e.target.closest('tr').dataset.id);
      const r = await ask('Account', [{ name: 'name', label: 'Name', value: a.name, required: true, full: true },
        { name: 'kind', label: 'Type', type: 'select', value: a.kind, options: Object.entries(kindLabel).map(([value, label]) => ({ value, label })), full: true }]);
      if (r) { await api(`/accounts/${encodeURIComponent(a.id)}`, { method: 'PATCH', body: r }); render(); }
    } else if (act === 'balance') {
      const a = state.accounts.find((x) => x.id === e.target.closest('.row').dataset.id);
      const r = await ask(a.name, [{ name: 'balance', label: isOtherMoney(a) ? 'Amount (₪)' : 'Balance today (₪)', type: 'number', step: '0.01', value: a.balance, required: true, full: true },
        { name: 'in_net_worth', label: 'Count in net worth', type: 'checkbox', value: a.in_net_worth }],
        { danger: 'Delete account', note: isOtherMoney(a) ? 'Money you’ll only have later (an inheritance) goes on the Retire page, under Money in & out.' : '' });
      if (!r) return;
      if (r.__danger) { if (await confirmBox(`Delete ${a.name}?`, 'Its balance history and any manual transactions on it go too.')) await api(`/accounts/${encodeURIComponent(a.id)}`, { method: 'DELETE' }); }
      else await api(`/accounts/${encodeURIComponent(a.id)}`, { method: 'PATCH', body: { balance: Number(r.balance), in_net_worth: r.in_net_worth } });
      render();
    } else if (act === 'cat-edit') {
      const c = state.categories.find((x) => x.id === Number(e.target.closest('.row').dataset.cat));
      const r = await ask('Category', [{ name: 'name', label: 'Name', value: c.name, required: true, full: true },
        { name: 'kind', label: 'Counts as', type: 'select', value: c.kind, options: [{ value: 'expense', label: 'Expense' }, { value: 'income', label: 'Income' }, { value: 'transfer', label: 'Transfer (ignored in totals)' }] },
        { name: 'color', label: 'Color', type: 'color', value: c.color }], { danger: 'Delete' });
      if (!r) return;
      if (r.__danger) { if (await confirmBox(`Delete ${c.name}?`, 'Its transactions get re-categorized by the rules, and its rules and budget are removed.')) await api(`/categories/${c.id}`, { method: 'DELETE' }); }
      else await api(`/categories/${c.id}`, { method: 'PATCH', body: r });
      render();
    } else if (e.target.dataset.rule) {
      const res = await api(`/rules/${e.target.dataset.rule}`, { method: 'DELETE' });
      toast(`Rule removed · ${res.recategorized} updated`);
      render();
    }
  });
  $('#add-acct').addEventListener('click', async () => {
    // The name can be left empty: it's made from the type and whose it is ("Spouse’s pension").
    const typeName = { pension: 'pension', hishtalmut: 'keren hishtalmut', savings: 'savings', investment: 'investments', bank: 'bank account', property: 'property', other: 'money' };
    const autoName = (kind, owner) => {
      const base = owner === 'spouse' ? `Spouse’s ${typeName[kind]}` : typeName[kind].charAt(0).toUpperCase() + typeName[kind].slice(1);
      const taken = new Set(state.accounts.map((a) => a.name));
      let name = base;
      for (let n = 2; taken.has(name); n++) name = `${base} ${n}`;
      return name;
    };
    const asked = ask('Add manual account', [
      { name: 'kind', label: 'Type', type: 'select', value: 'pension', options: [
        { value: 'pension', label: 'Pension fund (locked until retirement)' }, { value: 'hishtalmut', label: 'Keren hishtalmut (tax-free)' },
        ...['savings', 'investment', 'bank'].map((k) => ({ value: k, label: kindLabel[k] })),
        { value: 'property', label: 'Property (home, land)' }, { value: 'other', label: 'Other money (an inheritance, cash…)' }] },
      { name: 'owner', label: 'Whose', type: 'select', value: 'me', options: [{ value: 'me', label: 'Mine' }, { value: 'spouse', label: 'My spouse’s' }] },
      { name: 'balance', label: 'Balance (₪)', type: 'number', step: '0.01', required: true, full: true },
      { name: 'name', label: 'Name (optional)', full: true, placeholder: autoName('pension', 'me') }],
      { submit: 'Add', note: 'The balance from the fund’s latest report. A pension stays apart from net worth and pays monthly from retirement; a keren hishtalmut counts as tax-free savings.' });
    // Show the name it will get as the type and owner change.
    const form = $('#dialog-form');
    const showName = () => { form.elements.name.placeholder = autoName(form.elements.kind.value, form.elements.owner.value); };
    showName();
    form.elements.kind.addEventListener('change', showName);
    form.elements.owner.addEventListener('change', showName);
    const r = await asked;
    if (r) {
      const name = r.name.trim() || autoName(r.kind, r.owner);
      await api('/accounts', { method: 'POST', body: { ...r, name, balance: Number(r.balance) } });
      toast(`Added “${name}”`);
      await loadRefs();
      render();
    }
  });
  $('#add-cat').addEventListener('click', async () => {
    const r = await ask('New category', [{ name: 'name', label: 'Name', required: true, full: true },
      { name: 'kind', label: 'Counts as', type: 'select', value: 'expense', options: [{ value: 'expense', label: 'Expense' }, { value: 'income', label: 'Income' }, { value: 'transfer', label: 'Transfer (ignored in totals)' }] },
      { name: 'color', label: 'Color', type: 'color', value: '#5e60ce' }], { submit: 'Add' });
    if (r) { try { await api('/categories', { method: 'POST', body: r }); } catch (err) { return toast(err.message); } render(); }
  });
  $('#add-rule').addEventListener('click', async () => {
    const r = await ask('New rule', [{ name: 'pattern', label: 'Description contains', required: true, full: true },
      { name: 'category_id', label: 'Category', type: 'select', options: state.categories.map((c) => ({ value: c.id, label: `${c.name} (${c.kind})` })), full: true },
      { name: 'field', label: 'Match on', type: 'select', value: 'description', options: [{ value: 'description', label: 'Description' }, { value: 'scraper_category', label: 'Card sector (Cal)' }] }], { submit: 'Add' });
    if (!r) return;
    const res = await api('/rules', { method: 'POST', body: { ...r, category_id: Number(r.category_id) } });
    toast(`Rule saved · ${res.recategorized} updated`);
    render();
  });
};

// ---------- encrypted logins ----------
function vaultCard(sync, pk) {
  const v = sync.vault;
  if (!v.enabled) return '';
  if (DESKTOP) return `<div class="card span-12"><div class="card-head"><h2>🔒 Bank logins</h2></div>
    <p class="muted small" style="margin:0">Stored only on this computer, encrypted (AES-256-GCM). The key is kept in your system’s keychain, so opening the app unlocks them and nothing is sent anywhere but your bank.
    ${(() => { const have = sync.companies.filter((c) => c.fields?.some((f) => v.keys?.includes(f.key))).map((c) => c.name); return have.length ? `Saved for ${have.map(esc).join(', ')}; change one from its card’s ⋯ menu.` : 'No logins saved yet: add your bank or card under Connections above.'; })()}</p></div>`;
  const supported = passkeysSupported();
  const pkUnlock = supported && pk.passkeys.some((p) => p.unlocksVault);
  const envOnly = sync.companies.flatMap((c) => c.fields).filter((f) => f.inEnv && !v.keys?.includes(f.key));
  const envNote = envOnly.length ? `<br><b>${envOnly.length} login value(s) are still in <code>.env</code></b>: setup moves them in, then delete them from .env.` : '';
  if (!v.exists) {
    const canPk = supported && pk.passkeys.length > 0;
    return `<div class="card span-12"><div class="card-head"><h2>🔒 Bank logins</h2>
      <div class="tools" style="display:flex;gap:6px;flex-wrap:wrap">${canPk ? '<button class="primary" id="vault-setup-pk">Encrypt with passkey</button>' : ''}<button class="${canPk ? 'ghost' : supported ? 'ghost' : 'primary'}" id="vault-setup">Use a passphrase instead</button></div></div>
      <p class="muted small" style="margin:0">Your FIBI and Cal logins are stored encrypted (AES-256-GCM) in <code>data/vault.json</code>, and only your passkey can decrypt them.
      After a restart, signing in with the passkey unlocks them. ${canPk ? '' : supported ? '<b>Add a passkey first (below)</b>, then encrypt with it.' : ''}${envNote}</p></div>`;
  }
  if (!v.unlocked) return `<div class="card span-12" style="border-color:var(--warn)"><div class="card-head"><h2>🔒 Bank logins are locked</h2>${pkUnlock ? '<button class="primary" id="vault-pk">Unlock with passkey</button>' : ''}</div>
    ${v.hasPassphrase ? `<form id="vault-unlock" class="split" style="align-items:end"><label style="flex:3 1 220px">${pkUnlock ? 'Or the backup passphrase' : 'Passphrase'}<input type="password" name="passphrase" autocomplete="current-password" required></label><button class="${pkUnlock ? '' : 'primary'}" style="flex:0 0 auto">Unlock</button></form>` : ''}
    ${!pkUnlock && !v.hasPassphrase ? `<p class="bad small">None of this browser’s passkeys can unlock the logins. Open the app on the device that has one${supported ? '' : ' (passkeys need HTTPS)'}, or reset them below and enter them again.</p><button class="ghost bad" id="vault-reset">Reset bank logins</button>` : ''}
    <p class="muted small" style="margin:8px 0 0">${v.lockedBy === 'manual' ? `You locked them${v.lockedAt ? ` at ${when(v.lockedAt)}` : ''}.` : `The app restarted${v.lockedAt ? ` at ${when(v.lockedAt)}` : ''}, which locks them.`} Syncs, including the automatic ones, wait until you unlock them, then run what was missed.</p></div>`;
  return `<div class="card span-12"><div class="card-head"><h2>🔓 Bank logins</h2><div class="tools" style="display:flex;gap:6px;flex-wrap:wrap"><button id="vault-lock" class="ghost">Lock now</button><button id="vault-more" class="ghost">More…</button></div></div>
    <p class="muted small" style="margin:0">Encrypted on disk, unlocked in memory until the app restarts. Unlocks with: ${[v.passkeys ? `${v.passkeys} passkey${v.passkeys === 1 ? '' : 's'}` : '', v.hasPassphrase ? 'backup passphrase' : ''].filter(Boolean).join(' or ') || '—'}.
    ${(() => { const have = sync.companies.filter((c) => c.fields.some((f) => v.keys.includes(f.key))).map((c) => c.name); return have.length ? `Saved for ${have.map(esc).join(', ')}; change one from its card’s ⋯ menu.` : 'No logins saved yet: add them on each connection below.'; })()}
    ${envOnly.length ? `<br><b class="bad">Still in .env (plain text):</b> ${envOnly.map((f) => `<code>${esc(f.key)}</code>`).join(' ')}. Delete them from .env and restart.` : ''}</p></div>`;
}

const FIELD_LABEL = { username: 'username', password: 'password', id: 'ID number (ת.ז.)', last4: 'last 4 digits of a Cal card', phone: 'mobile number (as registered)', card6Digits: 'first 6 card digits', num: 'branch / account code', token: 'Flex Web Service token', queryId: 'Flex query ID' };

function loginFields(sync, stored = []) {
  return sync.companies.flatMap((c) => c.fields.map((f) => ({
    name: f.key, label: `${c.name}: ${FIELD_LABEL[f.field] ?? f.field}${stored.includes(f.key) ? ' (saved, leave empty to keep)' : ''}`,
    type: /password|token/i.test(f.field) ? 'password' : /^(id|last4|card6Digits|phone)$/.test(f.field) ? 'tel' : 'text', full: true,
  })));
}

// One login field, as typed: a short label, the keyboard to show, a hint and a check.
const FIELD_SPEC = {
  username: { label: 'Username', auto: 'username' },
  userCode: { label: 'User code', auto: 'username' },
  email: { label: 'Email', auto: 'username' },
  nationalID: { label: 'ID number', hint: 'Israeli ID, 9 digits', digits: [5, 9] },
  password: { label: 'Password', secret: true, auto: 'current-password' },
  id: { label: 'ID number', hint: 'Israeli ID, 9 digits', digits: [5, 9] },
  last4: { label: 'Card ends in', hint: 'last 4 digits of any of your cards', digits: [4, 4] },
  card6Digits: { label: 'Card starts with', hint: 'first 6 digits', digits: [6, 6] },
  phone: { label: 'Mobile number', hint: 'as registered with them', tel: true },
  num: { label: 'Branch / account code' },
  token: { label: 'Flex Web Service token', secret: true },
  queryId: { label: 'Flex query ID', digits: [1, 12] },
};

/** The login of one connection, edited in its own card (not a dialog over the whole page). */
function loginPanel(c, sync) {
  const stored = sync.vault.keys ?? [];
  const fresh = !c.fields.some((f) => stored.includes(f.key));
  return `<form class="login-panel" data-login="${esc(c.company)}" autocomplete="off">
    <div class="login-panel-h"><b>${fresh ? 'Add login' : 'Login'}</b><span class="muted small">🔒 ${DESKTOP ? 'Encrypted, kept only on this computer' : 'Encrypted, unlocked only by your passkey'}</span></div>
    ${c.fields.map((f) => {
      const sp = FIELD_SPEC[f.field] ?? { label: f.field };
      const saved = stored.includes(f.key);
      const kind = sp.secret ? 'password' : sp.digits || sp.tel ? 'tel' : 'text';
      return `<label class="login-f"><span class="login-l">${esc(sp.label)}${saved ? '<i class="login-saved">✓ saved</i>' : ''}</span>
        <span class="login-in"><input name="${esc(f.key)}" type="${kind}" dir="ltr" ${sp.digits || sp.tel ? 'inputmode="numeric"' : ''} ${sp.digits ? `maxlength="${sp.digits[1]}"` : ''}
          autocomplete="${sp.auto ? `section-${esc(c.company)} ${sp.auto}` : 'off'}" ${saved ? 'placeholder="••••••  keep as is"' : `placeholder="${esc(sp.hint ?? '')}" required`} data-field="${esc(f.field)}">
          ${sp.secret ? '<button type="button" class="login-eye" data-eye aria-label="Show">Show</button>' : ''}</span>
        ${saved && sp.hint ? `<span class="muted small">${esc(sp.hint)}</span>` : ''}</label>`;
    }).join('')}
    <div class="login-err bad small" hidden></div>
    <div class="login-actions"><button type="button" class="ghost" data-login-cancel>Cancel</button>
      <button type="submit" name="then" value="save">Save</button><button type="submit" name="then" value="sync" class="primary">Save &amp; sync</button></div>
  </form>`;
}

let editingLogin = null; // the connection whose login panel is open

/** Check and save a login panel; returns false (with the reason shown) if a value can't be right. */
async function saveLoginPanel(form) {
  const logins = {};
  for (const inp of form.querySelectorAll('input[name]')) {
    const v = inp.value.trim();
    if (!v) continue;
    const sp = FIELD_SPEC[inp.dataset.field] ?? {};
    const digits = v.replace(/[\s-]/g, '');
    if (sp.digits && (!/^\d+$/.test(digits) || digits.length < sp.digits[0] || digits.length > sp.digits[1])) {
      const err = form.querySelector('.login-err');
      err.textContent = `${sp.label}: ${sp.digits[0] === sp.digits[1] ? `${sp.digits[0]} digits` : `${sp.digits[0]}–${sp.digits[1]} digits`}`;
      err.hidden = false; inp.focus(); return false;
    }
    logins[inp.name] = sp.digits ? digits : v;
  }
  if (Object.keys(logins).length) await api('/vault/logins', { method: 'PUT', body: { logins } });
  return true;
}

const cancelled = (e) => e?.name === 'NotAllowedError' || e?.name === 'AbortError';

async function resetVault() {
  const r = await ask('Reset bank logins?', [{ name: 'confirm', label: 'Type RESET to delete the encrypted logins', required: true, full: true }],
    { submit: 'Delete logins', note: 'Your transactions, budgets and everything else stay. You’ll enter the FIBI and Cal logins again.' });
  if (!r) return;
  try { await api('/vault/reset', { method: 'POST', body: { confirm: r.confirm.trim().toUpperCase() } }); toast('Bank logins deleted'); } catch (e) { toast(e.message); }
  render();
}

function bindVault(sync, pk) {
  $('#vault-setup-pk')?.addEventListener('click', async () => {
    const r = await ask('Encrypt bank logins', loginFields(sync), { submit: 'Encrypt with passkey', note: 'Then confirm with Face ID / Touch ID. The logins are encrypted with a key only your passkey can produce.' });
    if (!r) return;
    try {
      const opts = await fetch('/auth/login/options', { method: 'POST' }).then((x) => x.json());
      const a = await getAssertion(opts);
      await api('/vault/setup-passkey', { method: 'POST', body: { ...a, logins: r } });
      toast('Logins encrypted with your passkey');
    } catch (e) { toast(cancelled(e) ? 'Cancelled' : e.message); }
    render();
  });
  $('#vault-setup')?.addEventListener('click', async () => {
    const r = await ask('Encrypt with a passphrase', [
      { name: 'passphrase', label: 'New passphrase (10+ characters)', type: 'password', required: true, full: true },
      { name: 'confirm', label: 'Repeat passphrase', type: 'password', required: true, full: true },
      ...loginFields(sync),
    ], { submit: 'Encrypt & save', note: 'You can let a passkey unlock them later. A forgotten passphrase can’t be recovered: you’d reset and re-enter the logins.' });
    if (!r) return;
    if (r.passphrase !== r.confirm) return toast('Passphrases don’t match');
    const { passphrase, confirm, ...logins } = r;
    try { await api('/vault/setup', { method: 'POST', body: { passphrase, logins } }); toast('Logins encrypted'); } catch (e) { return toast(e.message); }
    render();
  });
  $('#vault-pk')?.addEventListener('click', async () => { await unlockVault(); render(); });
  $('#vault-unlock')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    try { await api('/vault/unlock', { method: 'POST', body: { passphrase: e.target.elements.passphrase.value } }); toast('Unlocked'); render(); }
    catch (err) { toast(err.message); btn.disabled = false; e.target.elements.passphrase.select(); }
  });
  $('#vault-reset')?.addEventListener('click', resetVault);
  $('#vault-lock')?.addEventListener('click', async () => { await api('/vault/lock', { method: 'POST' }); render(); });
  $('#vault-more')?.addEventListener('click', async () => {
    const has = sync.vault.hasPassphrase;
    const r = await ask(has ? 'Change backup passphrase' : 'Add a backup passphrase', [
      ...(has ? [{ name: 'current', label: 'Current passphrase', type: 'password', required: true, full: true }] : []),
      { name: 'next', label: 'New passphrase (10+ characters)', type: 'password', required: true, full: true },
      { name: 'confirm', label: 'Repeat new passphrase', type: 'password', required: true, full: true },
    ], { danger: 'Reset bank logins', note: has ? '' : 'Optional. Lets you unlock the logins without a passkey, for example from a browser that has none.' });
    if (!r) return;
    if (r.__danger) return resetVault();
    if (r.next !== r.confirm) return toast('Passphrases don’t match');
    try { await api('/vault/passphrase', { method: 'POST', body: { current: r.current, next: r.next } }); toast(has ? 'Passphrase changed' : 'Backup passphrase added'); } catch (e) { toast(e.message); }
    render();
  });
}

// ---------- passkeys ----------
function passkeyCard(pk, sync) {
  const supported = passkeysSupported();
  const vaultOk = sync.vault.exists && sync.vault.unlocked;
  return `<div class="card span-12" id="passkeys"><div class="card-head"><h2>🔑 Passkeys</h2>${supported ? '<button id="pk-add">Add passkey</button>' : ''}</div>
    <p class="muted small" style="margin:-6px 0 6px">Sign in with Face ID, Touch ID or your phone. A passkey can also unlock the bank logins after a restart, so one Face ID does both.
    ${supported ? '' : `<br><b class="bad">Passkeys need HTTPS: open <a href="${esc(pk.origin)}">${esc(pk.origin)}</a></b>`}
    ${pk.password && pk.passkeys.length ? '<br>Password sign-in is still on. Once your passkeys work, remove <code>APP_PASSWORD</code> from .env and restart to turn it off.' : ''}</p>
    <div class="rows">${pk.passkeys.map((p) => `<div class="row wrap-sm" data-pk="${esc(p.id)}"><div class="grow"><div class="name"><b>${esc(p.name)}</b> ${p.unlocksVault ? '<span class="pill ok">unlocks logins</span>' : ''}</div>
      <div class="muted small">added ${dateFmt(p.created_at.slice(0, 10))}${p.last_used ? ` · last used ${dateFmt(p.last_used.slice(0, 10))}` : ''}</div></div>
      ${!p.unlocksVault && supported && sync.vault.exists ? `<button class="ghost" data-act="pk-vault" ${vaultOk ? '' : 'disabled title="Unlock the logins with your passphrase first"'}>Use to unlock logins</button>` : ''}
      <button class="ghost" data-act="pk-rename">Rename</button><button class="ghost" data-act="pk-del">Remove</button></div>`).join('') || '<div class="empty">No passkeys yet</div>'}</div></div>`;
}

const vaultMsg = (v) => (v === 'added' ? 'it also unlocks the bank logins'
  : v === 'unsupported' ? 'but this passkey provider can’t unlock logins (no PRF support). Use iCloud Keychain, Google Password Manager or 1Password for that'
    : v === 'skipped' ? 'set up the encrypted logins, then press “Use to unlock logins”' : `unlocking logins didn’t work: ${v}`);

function bindPasskeys(pk, sync) {
  $('#pk-add')?.addEventListener('click', async () => {
    const r = await ask('Add passkey', [{ name: 'name', label: 'Name', value: /iPhone/.test(navigator.userAgent) ? 'iPhone' : /Mac/.test(navigator.userAgent) ? 'Mac' : 'Passkey', required: true, full: true }],
      { submit: 'Continue', note: sync.vault.unlocked ? 'You’ll be asked for Face ID twice: once to create it, once to let it unlock the bank logins.' : '' });
    if (!r) return;
    try {
      const res = await register(r.name, { enrollVault: sync.vault.unlocked });
      toast(sync.vault.exists ? `Passkey added; ${vaultMsg(res.vault)}` : 'Passkey added. Now tap “Encrypt with passkey” to store the bank logins');
    } catch (e) {
      toast(e.name === 'NotAllowedError' ? 'Cancelled' : e.name === 'InvalidStateError' ? 'This device already has a passkey here' : e.message);
    }
    render();
  });
  main.querySelectorAll('[data-pk]').forEach((row) => row.addEventListener('click', async (e) => {
    const act = e.target.dataset.act;
    if (!act) return;
    const p = pk.passkeys.find((x) => x.id === row.dataset.pk);
    if (act === 'pk-vault') {
      const v = await enrollVaultUnlock(p.id);
      toast(v === 'added' ? `${p.name} now unlocks the logins` : vaultMsg(v));
    } else if (act === 'pk-rename') {
      const r = await ask('Rename passkey', [{ name: 'name', label: 'Name', value: p.name, required: true, full: true }]);
      if (!r) return;
      await api(`/passkeys/${encodeURIComponent(p.id)}`, { method: 'PATCH', body: r });
    } else if (act === 'pk-del') {
      if (!(await confirmBox(`Remove ${p.name}?`, 'It will no longer sign you in or unlock the logins. Also delete it from your password manager.', 'Remove'))) return;
      try { await api(`/passkeys/${encodeURIComponent(p.id)}`, { method: 'DELETE' }); } catch (err) { return toast(err.message); }
    }
    render();
  }));
}

// ---------- sync: progress, results, errors ----------
const STAGE_LABEL = { queued: 'Waiting', browser: 'Starting browser', login: 'Logging in', otp: 'Waiting for the SMS code', fetch: 'Downloading transactions', save: 'Saving', done: 'Done' };
const STAGE_PCT = { queued: 0, browser: 12, login: 35, otp: 45, fetch: 65, save: 90, done: 100 };
const fmtElapsed = (iso) => { const s = Math.max(0, Math.round((Date.now() - new Date(iso)) / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const when = (iso) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function errorBox(run, company, locked = true) {
  let x = run.explain ?? { title: 'Sync failed', hint: '', action: 'retry' };
  // A sync that failed while the logins were locked: once they're unlocked, there's nothing to
  // unlock any more (the button would seem to do nothing). Offer to run it again instead.
  if (x.action === 'unlock' && !locked) x = { title: 'The last sync ran while the logins were locked', hint: 'They’re unlocked now. Sync again to catch up.', action: 'retry' };
  const pages = run.debug?.pages ?? [];
  return `<div class="sync-error">
    <div class="t">⚠️ ${esc(x.title)}</div>
    <div class="small">${esc(x.hint)}</div>
    <div class="sync-actions">
      ${x.action === 'logins' ? '<button class="primary" data-sync-act="logins">Edit logins</button>' : ''}
      ${x.action === 'unlock' ? `<button class="primary" data-sync-act="unlock" data-company="${esc(company)}">Unlock logins and sync</button>` : ''}
      ${x.action === 'retry' || x.action === null ? `<button class="primary" data-sync="${esc(company)}">Try again</button>` : ''}
      ${run.screenshot ? `<a href="/api/sync/runs/${run.id}/screenshot" target="_blank" rel="noopener"><button>See what the bank showed</button></a>` : ''}
    </div>
    <details class="small"><summary class="muted">Details</summary>
      <div class="muted" style="margin-top:6px">Failed while: <b>${esc(STAGE_LABEL[run.stage] ?? run.stage ?? '?')}</b> · ${when(run.started_at)}</div>
      <code class="err-raw" dir="auto">${esc(run.error)}</code>
      ${pages.length ? `<div class="muted">Pages visited: ${pages.slice(-4).map((u) => `<code>${esc(u)}</code>`).join(' → ')}</div>` : ''}
      ${run.debug?.text ? `<div class="muted">Last page said:</div><div class="page-text" dir="auto">${esc(run.debug.text)}</div>` : ''}
    </details></div>`;
}

function connectionRow(c, sync, liveEntry) {
  const last = sync.runs.find((r) => r.company === c.company && r.status !== 'running');
  const locked = sync.vault.exists && !sync.vault.unlocked;
  const running = liveEntry && (liveEntry.status === 'running' || liveEntry.status === 'queued');
  let status;
  let tone = '';
  if (editingLogin === c.company && !running && !locked && c.fields) {
    status = loginPanel(c, sync);
    tone = 'editing';
  } else if (running) {
    status = `<div class="sync-progress" data-company="${esc(c.company)}"><div class="small"><span class="spin"></span><b class="stage">${STAGE_LABEL[liveEntry.stage]}</b> <span class="muted elapsed" data-since="${liveEntry.startedAt ?? ''}">${liveEntry.startedAt ? fmtElapsed(liveEntry.startedAt) : ''}</span></div>
      <div class="bar"><span style="width:${STAGE_PCT[liveEntry.stage]}%"></span></div></div>`;
    tone = 'busy';
  } else if (!c.ready) {
    status = `<div class="conn-status muted">${locked ? '🔒 Logins locked' : 'No login saved yet'}</div>`;
    tone = 'idle';
  } else if (locked && c.autoSync && sync.missed?.companies?.includes(c.company)) {
    // Scheduled syncs that couldn't log in (the logins locked after a restart): not a failure.
    status = `<div class="conn-status">🔒 Auto-sync paused since ${when(sync.missed.since)}<span class="muted"> · unlock the logins and it syncs right away</span></div>`;
    tone = 'idle';
  } else if (last?.status === 'error') {
    status = errorBox(last, c.company, locked);
    tone = 'err';
  } else if (last) {
    status = `<div class="conn-status"><span class="pos">✓</span> Synced ${when(last.finished_at)}<span class="muted"> · ${last.added} new</span></div>`;
    tone = 'ok';
  } else {
    status = '<div class="conn-status muted">Never synced</div>';
  }
  const busy = sync.inProgress || sync.live?.running;
  const how = c.needsCode
    ? '<span class="conn-tag" title="It texts a code on every login, so it syncs when you tap Sync">📱 SMS code each time</span>'
    : `<div class="switch-row" title="Include in the scheduled syncs"><button type="button" class="switch" role="switch" data-auto="${esc(c.company)}" aria-checked="${c.autoSync}" aria-label="Sync ${esc(c.name)} automatically"><i></i></button><span>${c.autoSync && sync.schedule !== 'off' ? `Auto · ${esc(cronLabel(sync.schedule))}` : c.autoSync ? 'Auto (schedule off)' : 'Auto-sync off'}</span></div>`;
  const menu = [
    c.ready || locked ? `<button type="button" data-sync-act="logins">${c.ready ? 'Edit login' : 'Add login'}</button>` : '<button type="button" data-sync-act="logins">Add login</button>',
    c.older ? `<button type="button" data-history="${esc(c.company)}" ${!c.ready || busy ? 'disabled' : ''}>Fetch older history…</button>` : '',
    `<button type="button" data-sync-act="remove" ${busy ? 'disabled' : ''}>Remove connection</button>`,
  ].filter(Boolean).join('');
  return `<div class="conn ${tone}" id="conn-${esc(c.company)}">
    <div class="conn-head"><span class="conn-icon" aria-hidden="true">${c.icon ?? '🔗'}</span>
      <div class="conn-title"><b>${esc(c.name)}</b><span class="muted small">${esc(c.covers ?? '')}</span></div>
      <details class="conn-menu"><summary aria-label="More for ${esc(c.name)}">⋯</summary><div class="conn-menu-list">${menu}</div></details></div>
    ${status}
    ${tone === 'editing' ? '' : `<div class="conn-foot">${how}
      ${!c.ready && !running ? `<button class="primary" data-sync-act="${locked ? 'unlock' : 'logins'}">${locked ? 'Unlock' : 'Add login'}</button>`
        : `<button class="${c.needsCode ? 'primary' : ''}" data-sync="${esc(c.company)}" ${busy ? 'disabled' : ''}>Sync</button>`}</div>`}
  </div>`;
}

function connectionsCard(sync) {
  const live = sync.live?.running ? sync.live.companies : [];
  const auto = sync.companies.filter((c) => c.autoSync).map((c) => c.name);
  return `<div class="card span-12" id="connections"><div class="card-head"><h2>Connections</h2>
      <span class="muted small">${auto.length && sync.schedule !== 'off' ? `${esc(auto.join(', '))} sync${auto.length === 1 ? 's' : ''} automatically at ${esc(cronLabel(sync.schedule))}${DESKTOP ? ' while the app is open' : ''}; the rest when you tap Sync` : 'Each one syncs when you tap Sync'}</span>
      <button type="button" id="conn-add" ${sync.inProgress || sync.live?.running ? 'disabled' : ''}>Add connection</button></div>
    <div class="conn-grid">${sync.companies.map((c) => connectionRow(c, sync, live.find((l) => l.company === c.company))).join('') || '<div class="empty">Add your bank and credit cards to start: tap <b>Add connection</b>.</div>'}</div>
    <div class="conn-settings">
      <label class="check small card-month">Card purchases count in
        <select id="card-month" aria-label="Card purchases count in"><option value="billing">the month they’re charged</option><option value="purchase">the month you bought them</option></select></label>
      <details><summary class="muted small">Sync history</summary>
      <div class="rows">${sync.runs.slice(0, 12).map((r) => `<div class="row"><span class="pill ${r.status === 'ok' ? 'ok' : r.status === 'error' ? 'err' : 'warn'}">${r.status === 'ok' ? '✓' : r.status === 'error' ? '✗' : '…'}</span>
        <div class="grow"><div class="name small">${esc(sync.companies.find((c) => c.company === r.company)?.name ?? r.company)} · ${when(r.started_at)}</div>
        ${r.status === 'error' ? `<div class="muted small">${esc(r.explain?.title ?? r.error)}</div>` : ''}</div>
        <span class="small num">${r.status === 'ok' ? `+${r.added}` : ''}</span></div>`).join('') || '<div class="empty">No runs yet</div>'}</div></details>
    </div></div>`;
}

function cronLabel(c) {
  const m = /^(\d+) ([\d,]+) \* \* \*$/.exec(c ?? '');
  return c === 'off' ? 'off' : m ? `${m[2].split(',').map((h) => `${h.padStart(2, '0')}:${m[1].padStart(2, '0')}`).join(' & ')} daily` : c;
}

function bindRetireExtras() {
  const card = $('#retire-extras');
  if (!card) return;
  api('/settings/retire-extras').then((x) => card.querySelectorAll('[data-extra]').forEach((b) => b.setAttribute('aria-checked', String(Boolean(x[b.dataset.extra]))))).catch(() => {});
  card.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-extra]');
    if (!b) return;
    const on = b.getAttribute('aria-checked') !== 'true';
    try { await api('/settings/retire-extras', { method: 'PUT', body: { [b.dataset.extra]: on } }); } catch (err) { return toast(err.message); }
    b.setAttribute('aria-checked', String(on));
    toast(on ? 'Shown on the Retire page' : 'Hidden from the Retire page, and left out of the plan');
  });
}

function redrawConnections(sync) {
  const el = $('#connections');
  if (!el) return;
  el.outerHTML = connectionsCard(sync);
  bindConnections(sync);
}

function bindConnections(sync) {
  const card = $('#connections');
  $('#conn-add')?.addEventListener('click', async () => {
    const { available, configured } = await api('/connections/available');
    const left = available.filter((a) => !configured.includes(a.type));
    const r = await ask('Add connection', [{ name: 'type', label: 'Bank or card', type: 'select', options: left.map((a) => ({ value: a.type, label: a.name })), full: true }],
      { submit: 'Add', note: 'Next, enter its login on the card that appears. It’s stored encrypted, only on this computer.' });
    if (!r?.type) return;
    try { await api('/connections', { method: 'PUT', body: { companies: [...configured, r.type] } }); } catch (e) { return toast(e.message); }
    editingLogin = r.type;
    await render();
    $(`#conn-${CSS.escape(r.type)}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  card?.addEventListener('click', (e) => {
    const eye = e.target.closest('[data-eye]');
    if (eye) { const inp = eye.previousElementSibling; const show = inp.type === 'password'; inp.type = show ? 'text' : 'password'; eye.textContent = show ? 'Hide' : 'Show'; return; }
    if (e.target.closest('[data-login-cancel]')) { editingLogin = null; redrawConnections(sync); }
  });
  card?.addEventListener('keydown', (e) => { if (e.key === 'Escape' && e.target.closest('.login-panel')) { editingLogin = null; redrawConnections(sync); } });
  card?.addEventListener('submit', async (e) => {
    const form = e.target.closest('.login-panel');
    if (!form) return;
    e.preventDefault();
    const company = form.dataset.login;
    const then = e.submitter?.value ?? 'save';
    form.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    try {
      if (!(await saveLoginPanel(form))) { form.querySelectorAll('button').forEach((b) => { b.disabled = false; }); return; }
    } catch (err) {
      form.querySelectorAll('button').forEach((b) => { b.disabled = false; });
      const box = form.querySelector('.login-err'); box.textContent = err.message; box.hidden = false; return;
    }
    editingLogin = null;
    toast('Login saved');
    if (then === 'sync') startSync(company);
    render();
  });
  const cm = $('#card-month');
  if (cm) {
    api('/settings/card-month').then((r) => { cm.value = r.mode; });
    cm.addEventListener('change', async () => {
      const r = await api('/settings/card-month', { method: 'PUT', body: { mode: cm.value } });
      toast(`${r.moved} card purchase${r.moved === 1 ? '' : 's'} moved to the ${r.mode === 'billing' ? 'month they’re charged' : 'month you bought them'}`);
    });
  }
  card?.addEventListener('click', async (e) => {
    const sw = e.target.closest('[data-auto]');
    if (!sw) return;
    const on = sw.getAttribute('aria-checked') !== 'true';
    try { await api(`/sync/auto/${encodeURIComponent(sw.dataset.auto)}`, { method: 'PUT', body: { on } }); } catch (err) { return toast(err.message); }
    toast(on ? 'Included in the scheduled syncs' : 'Syncs only when you tap Sync');
    render();
  });
  card?.addEventListener('click', (e) => {
    const t = e.target.closest('[data-sync],[data-sync-act],[data-history]');
    if (!t) return;
    t.closest('details.conn-menu')?.removeAttribute('open');
    if (t.dataset.sync) return startSync(t.dataset.sync);
    if (t.dataset.history) return fetchHistory(sync.companies.find((c) => c.company === t.dataset.history));
    if (t.dataset.syncAct === 'logins') {
      const company = t.closest('.conn')?.id?.replace(/^conn-/, '');
      return (async () => {
        if (!sync.vault.exists) return ($('#vault-setup-pk') ?? $('#vault-setup'))?.click();
        const wasLocked = sync.vault.exists && !sync.vault.unlocked;
        if (!(await unlockVault())) return;
        editingLogin = company;
        if (wasLocked) return render(); // the whole page changes once unlocked
        redrawConnections(sync);
        $(`#conn-${CSS.escape(company)} input`)?.focus();
      })();
    }
    if (t.dataset.syncAct === 'remove') {
      const company = t.closest('.conn')?.id?.replace(/^conn-/, '');
      const c = sync.companies.find((x) => x.company === company);
      return (async () => {
        if (!(await confirmBox(`Remove ${c?.name ?? company}?`, 'It stops syncing. Its accounts and transactions stay; add it again any time.', 'Remove'))) return;
        try { await api('/connections', { method: 'PUT', body: { companies: sync.companies.map((x) => x.company).filter((x) => x !== company) } }); } catch (err) { return toast(err.message); }
        render();
      })();
    }
    // Unlock, then run the sync that failed for being locked (or just refresh if nothing failed).
    if (t.dataset.syncAct === 'unlock') return unlockVault().then((ok) => { if (!ok) return; if (t.dataset.company) startSync(t.dataset.company); else render(); });
  });
}

async function fetchHistory(c) {
  const d = new Date(); d.setFullYear(d.getFullYear() - 3);
  const r = await ask(`Fetch older ${c.name} history`, [{ name: 'from', label: 'From date', type: 'date', value: d.toISOString().slice(0, 10), required: true, full: true, pick: { from: new Date().getFullYear() - 6, to: new Date().getFullYear(), quick: [3, 6, 12, 24].map((n) => ({ label: `${n < 12 ? `${n} mo` : `${n / 12} yr${n > 12 ? 's' : ''}`} back`, value: fromToday(0, -n) })) } }],
    { submit: 'Fetch', note: 'A one-off sync from this date. Transactions already here aren’t duplicated, and your categories and notes stay. Banks limit how far back they show; if it’s too far, the sync says so. It may ask for an SMS code.' });
  if (!r) return;
  try { await api('/sync', { method: 'POST', body: { company: c.company, from: r.from } }); } catch (e) { return toast(e.message); }
  syncBar.dismissed = false;
  watchSync(true);
}

/**
 * Unlock the bank logins: with a passkey that can (one Face ID / Touch ID), else point at the
 * passphrase box. Returns true when unlocked.
 */
async function unlockVault() {
  const [v, pk] = await Promise.all([api('/vault'), api('/passkeys')]);
  if (!v.exists || v.unlocked) return true;
  if (passkeysSupported() && pk.passkeys.some((p) => p.unlocksVault)) {
    try {
      const r = await signIn();
      if (r.vaultUnlocked) { toast('Bank logins unlocked'); return true; }
      toast(r.vaultError ?? 'That passkey can’t unlock the logins');
    } catch (e) { toast(cancelled(e) ? 'Cancelled' : e.message); }
    return false;
  }
  const input = $('#vault-unlock input');
  if (input) { input.scrollIntoView({ behavior: 'smooth', block: 'center' }); input.focus(); toast('Enter your passphrase to unlock'); }
  else { location.hash = '#/accounts'; toast('Unlock the bank logins on this page'); }
  return false;
}

async function startSync(company) {
  // Locked logins would only fail again: unlock first.
  const v = await api('/vault').catch(() => null);
  if (v?.exists && !v.unlocked && !(await unlockVault())) return;
  try { await api('/sync', { method: 'POST', body: company ? { company } : {} }); } catch (e) { return toast(e.message); }
  syncBar.dismissed = false;
  watchSync(true);
}

// Global bar: live progress on any page, then a summary that stays until dismissed if anything failed.
const syncBar = { el: null, timer: null, tick: null, wasRunning: false, dismissed: false, hideTimer: null };
function barEl() {
  if (!syncBar.el) {
    syncBar.el = document.createElement('div');
    syncBar.el.id = 'syncbar';
    syncBar.el.hidden = true;
    document.body.append(syncBar.el);
    syncBar.el.addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) { syncBar.dismissed = true; syncBar.el.hidden = true; return; }
      if (e.target.closest('.otp')) return;
      if (!location.hash.startsWith('#/accounts')) location.hash = '#/accounts';
      setTimeout(() => $('#connections')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 300);
    });
  }
  return syncBar.el;
}

function otpPrompt(c) {
  const o = c.otp;
  if (o.type === 'choose') {
    return `<div class="otp" data-otp="${o.id}"><div class="sb-line"><b>📱 ${esc(c.name)} wants to text you a code</b><span class="muted">Which phone?</span></div>
      <div class="otp-phones">${o.phones.map((ph) => `<button class="primary" data-otp-phone="${esc(ph)}" dir="ltr">${esc(ph)}</button>`).join('')}</div>
      <div class="sb-line"><span class="muted small">Waits until ${new Date(o.expiresAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span><span class="sb-grow"></span><button class="ghost" data-otp-cancel>Cancel</button></div></div>`;
  }
  return `<form class="otp" data-otp="${o.id}"><div class="sb-line"><b>📱 Enter the code ${esc(c.name)} texted to <span dir="ltr">${esc(o.phone || 'your phone')}</span></b>${o.attempt > 1 ? '<span class="bad">That code was wrong, try again</span>' : ''}</div>
    <div class="otp-row"><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="\\d{6}" maxlength="6" placeholder="6 digits" required aria-label="SMS code">
    <button class="primary">Continue</button><button type="button" class="ghost" data-otp-cancel>Cancel</button></div>
    <div class="muted small">Waits until ${new Date(o.expiresAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</div></form>`;
}

async function sendOtp(company, body) {
  try {
    const r = await api('/sync/otp', { method: 'POST', body: { company, ...body } });
    if (!r.ok) toast(r.error);
  } catch (e) { toast(e.message); }
  barEl().dataset.otp = '';
  watchSync();
}

function drawBar(live) {
  const el = barEl();
  const cs = live.companies ?? [];
  const asking = live.running && cs.find((c) => c.otp);
  document.title = asking ? '📱 SMS code needed · Finance' : 'Finance';
  if (asking) {
    if (el.dataset.otp === asking.otp.id) return; // don't wipe what's being typed
    el.dataset.otp = asking.otp.id;
    el.className = 'otp-needed';
    el.innerHTML = otpPrompt(asking);
    el.hidden = false;
    const form = el.querySelector('form.otp');
    form?.addEventListener('submit', (e) => { e.preventDefault(); sendOtp(asking.company, { id: asking.otp.id, code: form.elements.code.value }); });
    form?.elements.code.focus();
    el.querySelectorAll('[data-otp-phone]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); sendOtp(asking.company, { id: asking.otp.id, phone: b.dataset.otpPhone }); }));
    el.querySelector('[data-otp-cancel]')?.addEventListener('click', (e) => { e.stopPropagation(); sendOtp(asking.company, { id: asking.otp.id, cancel: true }); });
    navigator.vibrate?.(200);
    return;
  }
  el.dataset.otp = '';
  if (live.running) {
    const cur = cs.find((c) => c.status === 'running') ?? cs.find((c) => c.status === 'queued');
    const done = cs.filter((c) => c.status === 'ok' || c.status === 'error').length;
    const pct = Math.round(((done + (cur ? STAGE_PCT[cur.stage] / 100 : 0)) / Math.max(1, cs.length)) * 100);
    el.className = 'running';
    el.innerHTML = `<div class="sb-line"><span class="spin"></span><b>Syncing ${esc(cur?.name ?? '')}</b><span class="muted">${esc(STAGE_LABEL[cur?.stage] ?? '')}</span>
      <span class="muted elapsed" data-since="${cur?.startedAt ?? live.startedAt}">${fmtElapsed(cur?.startedAt ?? live.startedAt)}</span>${cs.length > 1 ? `<span class="muted">${done + 1}/${cs.length}</span>` : ''}</div>
      <div class="bar"><span style="width:${pct}%"></span></div>`;
    el.hidden = false;
    return;
  }
  if (!syncBar.wasRunning || syncBar.dismissed) return;
  const failed = cs.filter((c) => c.status === 'error');
  const added = cs.reduce((n, c) => n + (c.added ?? 0), 0);
  el.className = failed.length ? 'failed' : 'ok';
  el.innerHTML = `<div class="sb-line">${failed.length ? '⚠️' : '✓'} <b>${failed.length ? `${failed.map((c) => esc(c.name)).join(', ')} failed` : 'Sync finished'}</b>
    <span class="muted">${cs.filter((c) => c.status === 'ok').map((c) => `${esc(c.name)} +${c.added}`).join(' · ') || (failed.length ? esc(failed[0].explain?.title ?? '') : `${added} new`)}</span>
    <span class="sb-grow"></span>${failed.length ? '<span class="sb-link">Details</span>' : ''}<button class="ghost" data-close aria-label="Dismiss">✕</button></div>`;
  el.hidden = false;
  clearTimeout(syncBar.hideTimer);
  if (!failed.length) syncBar.hideTimer = setTimeout(() => { el.hidden = true; }, 7000);
}

/** Poll while a sync runs; redraw the bar and, on the Accounts page, the connection rows. */
async function watchSync(started = false) {
  clearTimeout(syncBar.timer);
  let live;
  try { live = await api('/sync/live', { quiet: true }); } catch { return; }
  // Already over before the first look (e.g. it failed at once): show the result now.
  if (started && !live.running && !syncBar.wasRunning) syncBar.wasRunning = true;
  if (live.running) syncBar.wasRunning = true;
  drawBar(live);
  if (location.hash.startsWith('#/accounts')) {
    for (const c of live.companies ?? []) {
      const box = document.querySelector(`.sync-progress[data-company="${CSS.escape(c.company)}"]`);
      if (box && live.running) {
        box.querySelector('.stage').textContent = STAGE_LABEL[c.stage];
        box.querySelector('.elapsed').dataset.since = c.startedAt ?? '';
        box.querySelector('.bar span').style.width = `${STAGE_PCT[c.stage]}%`;
      } else if (live.running && c.status === 'running' && !box) {
        render(); // a row just started: redraw the page once to show its progress block
        break;
      }
    }
  }
  if (live.running) {
    syncBar.timer = setTimeout(() => watchSync(), 1500);
  } else {
    if (syncBar.wasRunning) {
      syncBar.wasRunning = false; // the summary was drawn above, while wasRunning was still set
      await loadRefs();
      render();
    }
    // A sync that started and finished between two looks (e.g. one that failed at once):
    // refresh the Accounts page so it shows the result.
    const lastId = Math.max(0, ...(live.lastRuns ?? []).map((r) => r.id));
    if (syncBar.lastRunId != null && lastId > syncBar.lastRunId && location.hash.startsWith('#/accounts')) render();
    syncBar.lastRunId = lastId;
    // Idle: look again every 15 s, so a scheduled sync (and its SMS-code prompt) shows up too.
    if (!document.hidden) syncBar.timer = setTimeout(() => watchSync(), 15_000);
  }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) watchSync(); });
// The elapsed-time counters tick every second without refetching.
setInterval(() => document.querySelectorAll('.elapsed[data-since]').forEach((e) => { if (e.dataset.since) e.textContent = fmtElapsed(e.dataset.since); }), 1000);

// ---------- router ----------
async function render() {
  DESKTOP = Boolean((await authConfig).desktop);
  const [path, query] = (location.hash.slice(1) || '/').split('?');
  const page = path.replace(/^\//, '') || 'overview';
  document.querySelectorAll('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.page === page));
  // Fresh <main> each render so page-level listeners don't pile up.
  const fresh = main.cloneNode(false);
  fresh.innerHTML = main.innerHTML;
  main.replaceWith(fresh);
  main = fresh;
  const params = new URLSearchParams(query);
  if (params.get('month')) state.month = params.get('month');
  try {
    if (!state.categories.length) await loadRefs();
    await (pages[page] ?? pages.overview)(params);
  } catch (e) {
    main.innerHTML = `<div class="card"><h2>Something went wrong</h2><p class="bad">${esc(e.message)}</p></div>`;
  }
}
authConfig.then((c) => {
  if (!c.required || c.desktop) return;
  const b = $('#signout');
  b.hidden = false;
  b.addEventListener('click', async () => { await fetch('/auth/logout', { method: 'POST' }); location.href = '/login.html'; });
});
window.addEventListener('DOMContentLoaded', () => watchSync());
window.addEventListener('hashchange', render);
window.addEventListener('DOMContentLoaded', render);
