// Money in & out besides savings: one model for every income and cost the retire plan counts —
// a bonus, severance, an allowance, an inheritance, a new car every few years, insurance.
//
// item: { id, name, dir: 'in' | 'out', kind: 'once' | 'recurring', amount (₪, gross for money in),
//         tax (% taken off money in), date (once), from / until (recurring; null = from now / no end),
//         every: 'month' | 'year' | <years, e.g. 10>, off (left out of the plan, kept) }
// A recurring amount is per occurrence: ₪4,000 every month, ₪120,000 every 10 years.

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const num = (v, lo, hi, d = 0) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

/** A clean list from what the page sent (anything malformed is dropped). */
export function normalizeItems(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const x of list.slice(0, 40)) {
    if (!x || typeof x.name !== 'string' || !x.name.trim()) continue;
    const kind = x.kind === 'once' ? 'once' : 'recurring';
    const every = x.every === 'month' || x.every === 'year' ? x.every : Math.round(num(x.every, 1, 50, 0)) || 'month';
    const item = {
      id: typeof x.id === 'string' && /^[\w-]{1,40}$/.test(x.id) && !seen.has(x.id) ? x.id : `it-${Date.now().toString(36)}${out.length}`,
      name: x.name.trim().slice(0, 60),
      dir: x.dir === 'out' ? 'out' : 'in',
      kind,
      amount: num(x.amount, 0, 1e9),
      ...(x.dir !== 'out' ? { tax: num(x.tax, 0, 60) } : {}),
      ...(kind === 'once' ? { date: DATE.test(x.date ?? '') ? x.date : null } : {
        every, from: DATE.test(x.from ?? '') ? x.from : null, until: DATE.test(x.until ?? '') ? x.until : null }),
      ...(x.off ? { off: true } : {}),
    };
    if (!item.amount || (kind === 'once' && !item.date) || (kind === 'recurring' && item.from && item.until && item.from >= item.until)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/** What's left of an item's amount after its tax, signed: money in is +, money out −. */
export const netOf = (it) => (it.dir === 'out' ? -it.amount : it.amount * (1 - (it.tax ?? 0) / 100));

/**
 * The items as the plan takes them: monthly amounts (`incomes`, signed) and one-offs (`windfalls`,
 * signed, in their plan year). `yearsTo(date)` gives a date's position in plan years; `years` is
 * how long the plan runs. Under `stress`, money in that's more than 3 years away is left out
 * (an inheritance is the first thing not to count on).
 */
export function itemsToPlan(items, { yearsTo, years, stress = false }) {
  const incomes = [];
  const windfalls = [];
  for (const it of items) {
    if (it.off) continue;
    if (it.kind === 'once') {
      const at = yearsTo(it.date);
      if (stress && it.dir === 'in' && at > 3) continue;
      windfalls.push({ id: it.id, name: it.name, amount: netOf(it), at });
      continue;
    }
    const start = it.from ? yearsTo(it.from) : 0;
    const end = it.until ? yearsTo(it.until) : Infinity;
    if (it.every === 'month') { incomes.push({ id: it.id, name: it.name, monthly: netOf(it), start, end }); continue; }
    // Every year or every N years: one-offs from the start, while it runs and the plan lasts.
    const step = it.every === 'year' ? 1 : it.every;
    for (let t = start; t < Math.min(end, years); t += step) windfalls.push({ id: it.id, name: it.name, amount: netOf(it), at: t });
  }
  return { incomes, windfalls };
}

/**
 * The list from before items existed: monthly and one-off incomes, the car and insurance settings,
 * and manual "other money" accounts dated in the future (an inheritance used to be one). Returns
 * the items, and the ids of those accounts (now items, so the caller removes them).
 */
export function itemsFromOld({ incomes = [], carPrice, carEvery, insurance, birth, startYear, later = [] }) {
  const items = [];
  const id = (s) => `it-${s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'x'}${items.length}`;
  for (const x of incomes) {
    if (x.once) items.push({ id: id(x.name), name: x.name, dir: 'in', kind: 'once', amount: x.amount, tax: x.tax ?? 0, date: x.date });
    else items.push({ id: id(x.name), name: x.name, dir: 'in', kind: 'recurring', every: 'month', amount: x.monthly, tax: 0, from: x.from ?? null, until: x.until ?? null });
  }
  for (const a of later) items.push({ id: id(a.name), name: a.name, dir: 'in', kind: 'once', amount: a.amount, tax: 0, date: a.date });
  if (carPrice > 0) {
    const lastYear = birth ? Number(birth.slice(0, 4)) + 80 : startYear + 40;
    items.push({ id: 'it-car', name: 'Replacing the car', dir: 'out', kind: 'recurring', every: carEvery || 10, amount: carPrice, from: `${startYear + 3}-01-01`, until: `${lastYear}-12-31` });
  }
  if (insurance > 0) items.push({ id: 'it-insurance', name: 'Health & care insurance', dir: 'out', kind: 'recurring', every: 'month', amount: insurance, from: null, until: null });
  return normalizeItems(items);
}
