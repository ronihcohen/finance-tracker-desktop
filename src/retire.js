// Where could you retire? The method and data sources of RetireWhere
// (github.com/ronihcohen/RetireWhere), run the other way round: instead of "how much do I need
// for city X", check every country against the capital you have.
//
//   targetMonthly = yourMonthly × index[country] / index[Israel]
//   nestEgg       = targetMonthly × 12 / (SWR × (1 − tax))      (4% rule, grossed up for tax)
//
// Indices: WhereNext cost_index (primary) and, for countries it lacks, the World Bank price
// level (PPP / exchange rate, 2020). A ratio always uses one source for both countries, so the
// scales never mix. Cached for a week in the settings table.

const WHERENEXT = 'https://getwherenext.com/api/data/cost-of-living';
const WB = (ind) => `https://api.worldbank.org/v2/country/all/indicator/${ind}?format=json&per_page=300&date=2020`;
const WB_COUNTRIES = 'https://api.worldbank.org/v2/country?format=json&per_page=400';
const CACHE_KEY = 'retire:indices';
const CACHE_MS = 7 * 86_400_000;
const HOME = 'IL';

async function getJson(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${new URL(url).host}: ${res.status}`);
  return res.json();
}

/** { wherenext: [{ id, name, index }], worldbank: [{ id, name, index }] }, from cache when fresh. */
export async function loadIndices(db, { fetchImpl = fetch, now = Date.now() } = {}) {
  const cached = db.prepare('SELECT value FROM settings WHERE key = ?').get(CACHE_KEY);
  const c = cached ? JSON.parse(cached.value) : null;
  if (c && now - c.at < CACHE_MS) return c;
  const out = { at: now, wherenext: [], worldbank: [], errors: [] };
  try {
    out.wherenext = (await getJson(WHERENEXT, fetchImpl)).data
      .filter((r) => r.cost_index > 0)
      .map((r) => ({ id: r.country_code.toUpperCase(), name: r.country, index: r.cost_index, region: r.region }));
  } catch (e) { out.errors.push(`WhereNext: ${e.message}`); }
  try {
    const [ppp, er, meta] = await Promise.all([getJson(WB('PA.NUS.PRVT.PP'), fetchImpl), getJson(WB('PA.NUS.FCRF'), fetchImpl), getJson(WB_COUNTRIES, fetchImpl)]);
    const rate = new Map(er[1].filter((r) => r.value > 0).map((r) => [r.country.id, r.value]));
    // Real countries only: the indicator lists also carry "World", "Euro area" and other aggregates.
    const region = new Map(meta[1].filter((c) => c.region?.value && c.region.value !== 'Aggregates').map((c) => [c.iso2Code, c.region.value.trim()]));
    out.worldbank = ppp[1]
      .filter((r) => region.has(r.country.id) && r.value > 0 && rate.has(r.country.id))
      .map((r) => ({ id: r.country.id, name: r.country.value, region: region.get(r.country.id), index: (r.value / rate.get(r.country.id)) * 100 }))
      .filter((r) => r.index > 0 && r.index < 500);
  } catch (e) { out.errors.push(`World Bank: ${e.message}`); }
  if (!out.wherenext.length && !out.worldbank.length) {
    if (c) return { ...c, stale: true }; // keep the last good copy
    throw new Error(`No cost-of-living data: ${out.errors.join('; ')}`);
  }
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(CACHE_KEY, JSON.stringify(out));
  return out;
}

/** Each country's cost relative to Israel, one source per pair (WhereNext first). */
export function ratios(indices) {
  const out = new Map();
  for (const [source, list] of [['WhereNext', indices.wherenext], ['World Bank 2020', indices.worldbank]]) {
    const home = list.find((r) => r.id === HOME);
    if (!home) continue;
    for (const r of list) {
      if (r.id === HOME || out.has(r.id)) continue;
      out.set(r.id, { id: r.id, name: r.name, region: r.region ?? null, ratio: r.index / home.index, source });
    }
  }
  return [...out.values()];
}

export function nestEgg(monthly, swr, tax) {
  return (monthly * 12) / (swr * (1 - tax));
}

// ---------- retire-now plan ----------
// Israeli pension funds pay a monthly annuity, not a lump sum: balance ÷ conversion factor
// (מקדם המרה). Typical factors for a pension fund by retirement age; earlier means a smaller annuity.
export const PENSION_FACTOR = { 60: 226, 62: 218, 64: 210, 67: 200 };
export const ANNUITY_TAX = 0.1; // after the section 9a exemption, roughly
export const BITUACH_LEUMI = { age: 67, monthly: 1800 }; // old-age allowance, one person, approx.
// Bituach Leumi's old-age allowance abroad: someone who leaves Israel before retirement age gets it
// only in a country with a full social-security treaty with Israel (old age included). Elsewhere it
// stops after 3 months abroad unless it started (or retirement age came) while living in Israel.
// The list from btl.gov.il (FAQ "עם אלו מדינות חתומה ישראל על אמנה לביטחון סוציאלי", 2026). Canada's
// treaty is limited (no old age); the US arrangement only covers a pension that began in Israel.
export const BL_TREATY = new Set(['AT', 'UY', 'IT', 'AR', 'BG', 'BE', 'GB', 'DE', 'DK', 'NL', 'NO', 'SK', 'PL', 'FI', 'CZ', 'FR', 'RO', 'RU', 'SE', 'CH']);
// Not working: Bituach Leumi + health insurance are no longer taken off a salary, you pay them
// (2026 rates, btl.gov.il). At least ₪266 a month; income that isn't from work (rent, a pension
// before 67) above ₪3,442 a month is charged ~12% instead. From 67 only health insurance, roughly.
// Costs a spending average doesn't show. Defaults; both are editable on the page.
export const CAR = { price: 120_000, every: 10, firstIn: 3, lastAge: 80 }; // replacing the car now and then
export const INSURANCE = 800; // ₪/mo: private health and long-term-care insurance for two, once the employer's ends
// Holding investments: their dividends and interest are taxed every year (25%), not only when sold.
// About a 2% yield × 25% ≈ 0.4% a year off the growth of taxable investments.
export const DIVIDEND_TAX_DRAG = 0.004;
// Stress test: a start like 2000's (the S&P 500's 2000–2009 replayed year by year in the plan: see
// odds.js) and nothing counted that hasn't arrived yet. Bonds and cash are spared.
// Buying a home: purchase tax (מס רכישה) for your only home, 2026 brackets (indexed each January).
export const PURCHASE_TAX = [[1_978_745, 0], [2_347_040, 0.035], [6_055_070, 0.05], [20_183_565, 0.08], [Infinity, 0.1]];
export function purchaseTax(price) {
  let tax = 0;
  let lo = 0;
  for (const [hi, rate] of PURCHASE_TAX) { tax += Math.max(0, Math.min(price, hi) - lo) * rate; lo = hi; if (price <= hi) break; }
  return Math.round(tax);
}
export const NOT_WORKING = { min: 266, free: 3442, low: 7703, rateLow: 0.1209, rateHigh: 0.1217, after67: 123 };
export function notWorkingCharge(monthlyIncome, retired = false) {
  if (retired) return NOT_WORKING.after67;
  const n = NOT_WORKING;
  if (monthlyIncome <= n.free) return n.min;
  const due = Math.min(monthlyIncome, n.low) * n.rateLow + Math.max(0, monthlyIncome - n.low) * n.rateHigh;
  return Math.max(n.min, due);
}
/** How much of plan year t (t … t+1) falls between `start` and `end` (years, may be fractional). */
export const share = (t, start, end = Infinity) => Math.max(0, Math.min(t + 1, end) - Math.max(t, start));
// Renting out a home: the 10% flat-tax track on residential rent, and about a month a year empty
// or spent on repairs.
export const RENT_TAX = 0.1;
export const RENT_KEPT = (1 - RENT_TAX) * (11 / 12);
// Owning an apartment: about ₪500 a month (repairs ~150, building insurance ~100, saving to replace
// the ACs and appliances every ~10 years ~125, a new tenant's agent fee every ~3 years ~125), and
// about ₪30,000 once when you get the keys (ACs with installation, wardrobes, fittings).
export const APT_UPKEEP = 500;
export const APT_SETUP = 30_000;
// Selling: agent ~2% + VAT and a lawyer ~0.5%.
export const SALE_COSTS = 0.025;

/** Money you could live on from today: everything but pension, after tax on selling, minus what's owed. */
/** Property (a home, land): the apartment, or a manual account added as property. Other "other"
 *  accounts (an inheritance, cash at home…) are money to live on. */
export const isProperty = (a) => a.kind === 'other' && (a.id === 'manual:apartment' || String(a.id).startsWith('manual:property-'));

/** Money that only arrives later (an account with an `available_from` date still ahead). */
export const isLater = (a, today = new Date().toISOString().slice(0, 10)) => Boolean(a.available_from) && a.available_from > today && !isProperty(a);

export function capitalFrom(nw, { home = false } = {}) {
  const property = Math.round(nw.accounts.filter((a) => isProperty(a) && a.balance > 0).reduce((s, a) => s + a.balance, 0));
  const debt = Math.round(nw.debts.reduce((s, d) => s + d.balance, 0));
  // Money still to come isn't savings yet: it joins the plan as a one-off in the year it arrives.
  const later = nw.accounts.filter((a) => isLater(a) && a.balance > 0).map((a) => ({ id: a.id, name: a.name, amount: Math.round(a.balance), date: a.available_from }));
  const liquid = Math.round(nw.netWorth - property + debt - later.reduce((s, x) => s + x.amount, 0)); // banks, securities, stocks, hishtalmut, less card bills
  const sellTax = Math.round(nw.netWorth - nw.afterTax);
  const capital = liquid - sellTax - debt + (home ? property : 0); // owed money comes out of savings unless the home is sold
  return { capital, liquid, sellTax, debt, property, homeEquity: property - debt, later,
    pension: Math.round(nw.pension - (nw.spousePension ?? 0)), spousePension: Math.round(nw.spousePension ?? 0) };
}

/**
 * Retire today at `age`, live to `until`. Savings earn `ret` a year above inflation, taxed at
 * `gainsTax`. The pension grows untaxed until `pensionAge`, then pays an annuity; Bituach Leumi
 * from 67. Everything in today's shekels.
 */
/**
 * `apt`: what happens to an owned home once you have the keys (`start` years from now):
 * 'rent' it out for `rent` a month, 'live' in it and stop paying `saves` rent, or 'sell' it for
 * `value` once allowed (`sellAt` years; a reduced-price apartment is locked for years) and rent it
 * out until then.
 */
/** `incomes`: other money coming in for a while: [{ name, monthly, start, end }] in years from now. */
export function planBasics({ age, pensionAge = 60, until = 95, ret = 0.03, gainsTax = 0.25, pension = 0, bituachLeumi = true, apt = null, incomes = [], notWorking = false, spouse = null, windfalls = [], car = null, insurance = 0 }) {
  const g = ret * (1 - gainsTax);
  const years = Math.max(1, until - age);
  const pensionStart = Math.max(0, pensionAge - age);
  const factor = PENSION_FACTOR[pensionAge] ?? 200;
  const pensionThen = pension * (1 + ret) ** pensionStart;
  const annuity = (pensionThen / factor) * (1 - ANNUITY_TAX);
  const blStart = Math.max(0, BITUACH_LEUMI.age - age);
  // A spouse's pension: grows until they reach the same pension age, then pays its own annuity.
  const spouseStart = spouse?.pension > 0 ? Math.max(0, pensionAge - (spouse.age ?? age)) : null;
  const spouseAnnuity = spouseStart == null ? 0 : ((spouse.pension * (1 + ret) ** spouseStart) / factor) * (1 - ANNUITY_TAX);
  const bl = bituachLeumi ? BITUACH_LEUMI.monthly : 0;
  // Owning it costs something every month (repairs, insurance, replacing ACs, a new tenant's agent)
  // and once at the keys (ACs, wardrobes, fittings), whatever you do with it.
  const upkeep = apt ? Math.max(0, apt.upkeep ?? APT_UPKEEP) : 0;
  const setup = apt ? Math.max(0, apt.setup ?? APT_SETUP) : 0;
  // 'swap' (sell & buy): rented out until it can be sold, then sold, another home bought and lived
  // in: no more rent to pay from then, less that home's upkeep.
  const rentsOut = ['rent', 'sell', 'swap'].includes(apt?.mode);
  const homeIncome = rentsOut ? apt.rent * RENT_KEPT - upkeep : apt?.mode === 'live' ? apt.saves - upkeep : 0;
  const homeStart = Math.max(0, apt?.start ?? 0); // may be part-way through a year (the keys in June)
  const sellAt = apt?.mode === 'sell' || apt?.mode === 'swap' ? Math.max(homeStart, apt.sellAt ?? 0) : null;
  const rentIn = rentsOut ? apt.rent * RENT_KEPT : 0; // what Bituach Leumi counts
  const swap = apt?.mode === 'swap';
  const buyPrice = swap ? Math.max(0, apt.buyPrice ?? 0) : 0;
  const buyCosts = swap ? Math.max(0, apt.buyCosts ?? 0) : 0;
  const buyTax = swap ? purchaseTax(buyPrice) : 0;
  const ownIncome = swap ? apt.saves - upkeep : 0; // rent you no longer pay, from the purchase
  const salePrice = apt?.salePrice ?? apt?.value ?? 0;
  const saleNet = Math.round(salePrice * (1 - SALE_COSTS));
  const lumps = [];
  if (setup) lumps.push({ at: Math.floor(homeStart), amount: -setup, what: 'setup' });
  if (sellAt != null) lumps.push({ at: Math.floor(sellAt), amount: saleNet, what: 'sale' });
  if (swap) lumps.push({ at: Math.floor(sellAt), amount: -(buyPrice + buyCosts + buyTax), what: 'buy' });
  // Money that arrives later (an inheritance), in the plan year it comes.
  for (const w of windfalls) if (w.amount && !w.off) lumps.push({ at: Math.max(0, Math.floor(w.at)), amount: w.amount, what: 'windfall', name: w.name });
  // A new car every so often, until you're `lastAge`.
  if (car?.price > 0 && car.every > 0 && !car.off) {
    for (let t = Math.max(0, car.firstIn ?? CAR.firstIn); t < years && age + t <= (car.lastAge ?? CAR.lastAge); t += car.every) lumps.push({ at: t, amount: -car.price, what: 'car' });
  }
  return { g, years, pensionStart, factor, pensionThen: Math.round(pensionThen), annuity: Math.round(annuity), blStart, bl,
    homeMode: apt?.mode ?? null, homeIncome: Math.round(homeIncome), homeStart, homeEnd: sellAt ?? Infinity,
    ownIncome: Math.round(ownIncome), buyPrice, buyCosts, buyTax,
    incomes: [...incomes.filter((x) => !x.off), ...(spouseAnnuity > 0 ? [{ name: 'Spouse’s pension', monthly: spouseAnnuity, start: spouseStart, auto: 'spouse' }] : [])]
      .filter((x) => x.monthly).map((x) => ({ name: x.name, monthly: Math.round(x.monthly), start: Math.max(0, x.start ?? 0), end: x.end ?? Infinity, ...(x.auto ? { auto: x.auto } : {}) })),
    spouseStart, spouseAnnuity: Math.round(spouseAnnuity), insurance: Math.max(0, insurance), car,
    notWorking, rentIn, annuityGross: pensionThen / factor, lumpAt: sellAt == null ? null : Math.floor(sellAt), lump: sellAt == null ? 0 : saleNet, lumps, upkeep, setup, salePrice: Math.round(salePrice) };
}

/** Bituach Leumi + health insurance you pay yourself in year t (₪ a month, averaged over the year). */
export function chargeAt(b, t) {
  if (!b.notWorking) return 0;
  if (t >= b.blStart) return notWorkingCharge(0, true);
  const income = (b.rentIn ?? 0) * share(t, b.homeStart, b.homeEnd) + (t >= b.pensionStart ? b.annuityGross ?? 0 : 0);
  return notWorkingCharge(income);
}
// Average a month over year t: an income that starts or ends part-way counts for those months only.
export const incomeAt = (b, t) => (t >= b.pensionStart ? b.annuity : 0) + (t >= b.blStart ? b.bl : 0) + b.homeIncome * share(t, b.homeStart, b.homeEnd)
  + (b.ownIncome ? b.ownIncome * share(t, b.homeEnd, Infinity) : 0)
  + (b.incomes ?? []).reduce((s, x) => s + x.monthly * share(t, x.start, x.end), 0) - chargeAt(b, t) - (b.insurance ?? 0);
/** Year t's one-offs: [{ what: 'setup'|'sale'|'windfall', amount, name }]. */
export const lumpsAt = (b, t) => (b.lumps ?? []).filter((l) => l.at === t);
export const lumpAt = (b, t) => (b.lumps ?? (b.lumpAt != null ? [{ at: b.lumpAt, amount: b.lump }] : [])).reduce((s, l) => s + (l.at === t ? l.amount : 0), 0);

/** Year t's income, item by item (₪ a month): [{ name, monthly }]. */
export function incomeParts(b, t) {
  const out = [];
  const months = (sh) => (sh < 0.999 ? { months: Math.round(sh * 12) } : {});
  for (const x of b.incomes ?? []) { const sh = share(t, x.start, x.end); if (sh > 0) out.push({ name: x.name, monthly: x.monthly, ...months(sh) }); }
  const hs = share(t, b.homeStart, b.homeEnd);
  if (hs > 0 && b.homeIncome) out.push({ name: b.homeMode === 'live' ? 'Rent saved, less upkeep' : 'Apartment rent, net', monthly: b.homeIncome, ...months(hs) });
  const os = b.ownIncome ? share(t, b.homeEnd, Infinity) : 0;
  if (os > 0) out.push({ name: 'Own home: rent saved, less upkeep', monthly: b.ownIncome, ...months(os) });
  if (t >= b.pensionStart && b.annuity) out.push({ name: 'Pension', monthly: b.annuity });
  if (t >= b.blStart && b.bl) out.push({ name: 'Bituach Leumi', monthly: b.bl });
  const c = chargeAt(b, t);
  if (c) out.push({ name: 'Bituach Leumi + health (you pay)', monthly: -Math.round(c) });
  if (b.insurance) out.push({ name: 'Health & care insurance', monthly: -Math.round(b.insurance) });
  return out;
}

/**
 * Savings needed today to spend `monthly` every year of the plan without ever running dry.
 * Worked backwards: a surplus (or a sale) helps the years after it, never the years before.
 */
export function needed(b, monthly) {
  let r = 0;
  for (let t = b.years - 1; t >= 0; t--) r = Math.max(0, r / (1 + b.g) + 12 * (monthly - incomeAt(b, t)) - lumpAt(b, t));
  return r;
}

/** The most you can spend a month and still last the plan. */
export function maxMonthly(b, capital) {
  let lo = 0;
  let hi = 1e6;
  for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; if (needed(b, mid) <= capital) lo = mid; else hi = mid; }
  return lo;
}

/** Year by year: savings balance by age, and the age they run out (null if they last). */
export function simulate({ capital, monthly, age, b }) {
  let bal = capital;
  const series = [];
  let runsOut = null;
  for (let t = 0; t <= b.years; t++) {
    series.push({ age: age + t, balance: Math.round(Math.max(0, bal)) });
    if (t === b.years) break;
    bal = (bal + lumpAt(b, t) - 12 * (monthly - incomeAt(b, t))) * (1 + b.g);
    if (bal < 0 && runsOut == null) runsOut = age + t + 1;
  }
  return { series, runsOut, left: Math.round(bal) };
}

/**
 * Every country against `capital`, retiring now: what you'd spend there, what that plan needs
 * today, how funded you are, and the most you could spend there and still last.
 */
export function whereToRetire({ monthly, capital, places, plan }) {
  const b = planBasics(plan);
  // Abroad: you'd rent the Israeli home out rather than live in it; you no longer pay Israeli
  // Bituach Leumi and health tax as a resident who doesn't work; and the old-age allowance comes
  // only in a treaty country.
  const awayPlan = { ...plan, notWorking: false, ...(plan.apt?.mode === 'live' ? { apt: { ...plan.apt, mode: 'rent' } } : plan.apt?.mode === 'swap' ? { apt: { ...plan.apt, mode: 'sell' } } : {}) };
  const abroadTreaty = planBasics(awayPlan);
  const abroadNoTreaty = planBasics({ ...awayPlan, bituachLeumi: false });
  const abroadFor = (id) => (BL_TREATY.has(id) ? abroadTreaty : abroadNoTreaty);
  const maxSpend = maxMonthly(b, Math.max(0, capital));
  const row = (p) => {
    const targetMonthly = monthly * p.ratio;
    const n = needed(p.id === 'IL' ? b : abroadFor(p.id), targetMonthly);
    return { ...p, targetMonthly: Math.round(targetMonthly), need: Math.round(n), funded: n > 0 ? capital / n : 99, budgetThere: Math.round(maxSpend) };
  };
  const rows = places.map(row).sort((a, b2) => b2.funded - a.funded || a.name.localeCompare(b2.name));
  const home = row({ id: 'IL', name: 'Israel', ratio: 1, source: 'home' });
  const planFor = (id) => (id === 'IL' ? plan : BL_TREATY.has(id) ? awayPlan : { ...awayPlan, bituachLeumi: false });
  return { basics: b, abroadBasics: abroadTreaty, abroadFor, planFor, home, maxSpend: Math.round(maxSpend), affordable: rows.filter((r) => r.funded >= 1).length, rows };
}
