// What to sell, and when. Year by year from the first full tax year after you stop working:
// pay what's due (apartment instalments), cover spending not met by income, and spread the
// RSU sales so their salary part fills the low tax brackets instead of landing at 47%.
// Everything in today's shekels; a rough guide, not tax advice.
import { DIVIDEND_TAX_DRAG, incomeAt, incomeParts, isLater, isProperty, lumpAt, lumpsAt } from './retire.js';
import { estimatedTax, portfolioName } from './reports.js';

// Israeli income tax brackets, yearly (frozen at the 2025 levels through 2027), and the 3%
// surtax above the last one. Credit points: 2.25 for a resident man, ₪2,904 each a year.
export const BRACKETS = [[84_120, 0.10], [120_720, 0.14], [193_800, 0.20], [269_280, 0.31], [560_280, 0.35], [721_560, 0.47], [Infinity, 0.50]];
export const CREDITS = 2.25 * 2_904;
export const CAPITAL = 0.25;
// מס יסף: 3% on a year's taxable income above the line, and since 2025 another 2% on the part of
// capital income (gains, including a section 102 share's capital part) above it. The 3% on salary
// and pension is already the top bracket's 50%; `surtax` adds what the capital part brings.
export const SURTAX_AT = 721_560;
// What the trustee keeps from an RSU sale once you've left (no payslip to fold it into): the top
// income-tax rate on the salary part (its Bituach Leumi + health, to 62.17%, come back within three
// months, so they're left out) and 25% on the capital part. The difference from the real tax (lower
// brackets; the surtax) is settled in the next year's tax return: a refund then, or more to pay.
export const RSU_WITHHOLD = { salary: 0.50, capital: 0.25 };
export function surtax(income, capital) {
  return 0.03 * (Math.max(0, income + capital - SURTAX_AT) - Math.max(0, income - SURTAX_AT)) + 0.02 * Math.max(0, capital - SURTAX_AT);
}
// A pension is taxed as income. From the eligibility age (67 for a man, whenever the pension
// started) קיבוע זכויות exempts a share of the qualifying-pension ceiling: 57.5% in 2026, 62.5% in
// 2027, 67% from 2028 (ceiling ₪9,430/mo in 2026, in today's shekels after that).
export const PENSION_CEILING = 9_430;
export const PENSION_EXEMPT_AGE = 67;
export const pensionExemptShare = (year) => (year <= 2026 ? 0.575 : year === 2027 ? 0.625 : 0.67);
/** Yearly tax on your own pension (gross ₪/yr) at `age` in `year`, and the part that's taxable. */
export function pensionTax(gross, age, year) {
  const exempt = age >= PENSION_EXEMPT_AGE ? 12 * PENSION_CEILING * pensionExemptShare(year) : 0;
  const taxable = Math.max(0, gross - exempt);
  return { taxable, tax: incomeTax(taxable) };
}

export function incomeTax(income) {
  let tax = 0;
  let lo = 0;
  for (const [hi, rate] of BRACKETS) {
    if (income <= lo) break;
    tax += (Math.min(income, hi) - lo) * rate;
    lo = hi;
  }
  return Math.max(0, tax - CREDITS);
}

/**
 * The pots money can come from, from net worth, holdings and portfolios:
 *   cash (bank less card bills), taxable investments with their gain, RSUs with the part taxed
 *   as salary, and tax-free savings (keren hishtalmut).
 */
export function potsFrom(db, nw) {
  const pots = [];
  const cash = nw.accounts.filter((a) => a.kind === 'bank' || a.kind === 'card').reduce((s, a) => s + a.balance, 0);
  pots.push({ id: 'cash', name: 'Cash (FIBI checking)', kind: 'cash', value: Math.max(0, cash), basis: Math.max(0, cash) });
  for (const r of db.prepare("SELECT key, value FROM settings WHERE key LIKE 'portfolio:%'").all()) {
    const p = JSON.parse(r.value);
    const acc = nw.accounts.find((a) => a.id === p.accountId);
    if (!acc) continue;
    const where = portfolioName(r.key);
    const hs = (p.holdings ?? []).filter((h) => h.value > 0);
    const inHoldings = hs.reduce((t, h) => t + h.value, 0);
    if (!hs.length || Math.abs(inHoldings - acc.balance) > Math.max(1000, acc.balance * 0.1)) {
      // No usable breakdown: the account as one.
      pots.push({ id: r.key, accountId: p.accountId, name: where, short: where, where, kind: 'capital', value: acc.balance, basis: acc.balance - Math.max(0, p.gain ?? 0) });
      continue;
    }
    // One pot per holding, so the plan can say which to sell. Its own gain sets its tax.
    for (const h of hs) {
      const sym = String(h.symbol ?? '').replace(/ (LN|US|GY|NA)$/, '');
      const short = /^[A-Z][A-Z0-9.]{0,9}$/.test(sym) ? sym : String(h.name ?? sym).slice(0, 18);
      pots.push({ id: `${r.key}:${h.number ?? h.symbol}`, accountId: p.accountId, name: h.name || short, short, where, symbol: sym, kind: 'capital',
        value: h.value, basis: h.value - (h.gain ?? 0), asset: assetClass(h) });
    }
    // A broker's own cash (IBKR); a bank portfolio's trading cash is already in the checking balance.
    if (p.base && p.cash > 0 && Math.abs(inHoldings + p.cash - acc.balance) < Math.max(1000, acc.balance * 0.02)) {
      pots.push({ id: `${r.key}:cash`, accountId: p.accountId, name: `${where} cash`, short: `${where} cash`, where, kind: 'cash', value: p.cash, basis: p.cash });
    }
  }
  for (const h of db.prepare('SELECT * FROM holdings').all()) {
    const acc = nw.accounts.find((a) => a.id === `stock:${h.symbol}`);
    if (!acc?.balance) continue;
    // The grant value as on Savings: grant by grant at each grant date's dollar rate when known.
    const calcGrant = estimatedTax(db).items.find((x) => x.accountId === acc.id)?.calc?.grant;
    const grant = h.cost_basis == null ? acc.balance : Math.min(acc.balance, calcGrant ?? h.shares * h.cost_basis * (h.fx ?? 1));
    pots.push({ id: acc.id, name: h.label || h.symbol, symbol: h.symbol, kind: h.tax_mode === 'rsu102' ? 'rsu' : h.tax_mode === 'none' ? 'free' : 'capital',
      value: acc.balance, basis: h.tax_mode === 'rsu102' ? 0 : grant, salaryPart: h.tax_mode === 'rsu102' ? grant : 0, grantKnown: h.cost_basis != null,
      // Its own dividends are taxed every year (25%, withheld by the trustee for RSUs), when known.
      ...(h.div_yield != null && h.tax_mode !== 'none' ? { dividendDrag: CAPITAL * h.div_yield } : {}) });
  }
  const seen = new Set(pots.flatMap((p) => [p.id, p.accountId]));
  for (const a of nw.accounts.filter((x) => x.kind === 'investment' && !seen.has(x.id) && x.balance > 0)) {
    const free = /hishtalmut|השתלמות/i.test(`${a.id} ${a.name}`);
    // A keren hishtalmut in a bonds or cash track (set on Savings) is out of the stock market.
    const track = db.prepare('SELECT value FROM settings WHERE key = ?').get(`mix:${a.id}`)?.value;
    pots.push({ id: a.id, name: a.name, kind: free ? 'free' : 'capital', value: a.balance, basis: a.balance, ...(track === 'bonds' || track === 'cash' ? { safe: true } : {}) });
  }
  // Savings (a pikadon) and other money that isn't property (an inheritance): cash, no gains tax.
  for (const a of nw.accounts.filter((x) => (x.kind === 'savings' || (x.kind === 'other' && !isProperty(x))) && !isLater(x) && !seen.has(x.id) && x.balance > 0)) {
    pots.push({ id: a.id, name: a.name, short: a.name, kind: 'cash', value: a.balance, basis: a.balance });
  }
  return pots;
}

// A money-market fund or short treasury bills: as good as cash for spending through a bad year.
export const CASH_LIKE = /כספית|מק["״]?מ|money.?market|treasury bill|t-bill|\bsgov\b|\bbil\b|\bshv\b/i;

/**
 * The cushion: a few years of spending kept out of the stock market (cash, a money-market fund,
 * bonds), so a fall doesn't force selling stocks low. Spending comes from it first; in a year the
 * market is up it's topped back up from stocks, in a year it's down it isn't, and the stocks get
 * time to recover. `ret`: what the money bought for it earns above inflation.
 */
export const CUSHION = { years: 2, ret: 0.01 };
/** Safe from a stock-market fall: cash, the cushion, bonds, a money-market fund, a bonds or cash track. */
export const isSafe = (p) => p.kind === 'cash' || p.kind === 'cushion' || p.safe === true
  || (p.kind === 'capital' && (p.asset === 'bond' || CASH_LIKE.test(`${p.name ?? ''} ${p.symbol ?? ''}`)));

/** 'bond', 'fund' (a broad ETF or index fund) or 'stock', from what the broker tells us. */
export function assetClass(h) {
  const text = `${h.name ?? ''} ${h.symbol ?? ''} ${h.index ?? ''}`;
  if (/bond|treasur|אג["״]?ח|בונד|תב צב|תל בונד|שקלי|צמוד/i.test(text)) return 'bond';
  if (/ishares|vanguard|spdr|invesco|ucits|\betf\b|index|s&p|msci|קסם|הראל סל|מחקה/i.test(text) || h.type === 'Etf') return 'fund';
  return 'stock';
}

/**
 * The order to sell taxable holdings in, by name: 'tax' (holdings below cost, then the smallest
 * gains), 'bonds' (bonds, then broad funds, then single stocks), 'keepIbkr' (everything else
 * first), or 'custom' with the ids in the order given. Returns the capital pots' ids in order.
 */
export const SELL_ORDERS = ['tax', 'bonds', 'keepIbkr', 'custom'];
export function sellOrder(pots, mode = 'tax', custom = []) {
  const all = [...pots.filter((p) => p.id !== 'index'), { id: 'index', kind: 'index', value: 0, basis: 0 }];
  const cap = all.filter((p) => p.kind === 'capital');
  const gain = (x) => (x.value > 0 ? 1 - x.basis / x.value : 0);
  // Everything else keeps its usual place around the taxable holdings: cash and the index fund
  // first, the tax-free fund and the RSUs last.
  const around = (ids) => [...all.filter((p) => p.kind === 'cash'), all.find((p) => p.id === 'index')].map((p) => p.id)
    .concat(ids, all.filter((p) => p.kind === 'free').map((p) => p.id), all.filter((p) => p.kind === 'rsu').map((p) => p.id));
  const rank = { bond: 0, fund: 1, stock: 2 };
  const by = {
    tax: (a, b) => gain(a) - gain(b),
    bonds: (a, b) => (rank[a.asset ?? 'stock'] - rank[b.asset ?? 'stock']) || gain(a) - gain(b),
    keepIbkr: (a, b) => (Number(/^ibkr/.test(a.accountId ?? '')) - Number(/^ibkr/.test(b.accountId ?? ''))) || gain(a) - gain(b),
  };
  if (mode === 'custom') {
    // Your order, for everything; anything new goes where the default would put it.
    const base = around([...cap].sort(by.tax).map((x) => x.id));
    // Yours fill the slots of the ones you placed; the rest keep their default places.
    const mine = custom.filter((id) => base.includes(id));
    const slots = base.map((id, i) => (mine.includes(id) ? i : -1)).filter((i) => i >= 0);
    const out = [...base];
    slots.forEach((slot, k) => { out[slot] = mine[k]; });
    return out;
  }
  return around([...cap].sort(by[mode] ?? by.tax).map((x) => x.id));
}

/** Instalments still due on debts with a payment schedule: [{ t, amount, name }]. */
export function scheduledPayments(db, nw, now = Date.now(), planStart = now) {
  const out = [];
  for (const d of nw.debts) {
    const raw = db.prepare('SELECT value FROM settings WHERE key = ?').get(`debt:${d.id}:schedule`)?.value;
    const sched = raw ? JSON.parse(raw).filter((p) => Date.parse(p.date) >= now - 86_400_000) : [];
    const total = sched.reduce((s, p) => s + p.pct, 0);
    if (!total) { out.push({ t: 0, amount: d.balance, name: d.name, date: null }); continue; }
    for (const p of sched) {
      // year 0 = the plan's first calendar year; anything due before it is paid in year 0
      out.push({ t: Math.max(0, Math.floor((Date.parse(p.date) - planStart) / (365.25 * 86_400_000))), amount: (d.balance * p.pct) / total, name: d.name, date: p.date });
    }
  }
  return out;
}

// Draw cheapest-to-touch first, tax-free last but one; the gemel only after all that (a lump sum
// loses the tax-free annuity it's there for), but before the RSUs (see `pos` in drawdown).
const ORDER = ['cash', 'cushion', 'index', 'capital', 'free', 'rsu', 'gemel'];
const TAXED = new Set(['capital', 'index', 'gemel', 'cushion']); // 25% of the real gain when sold (a gemel taken as a lump sum too)

/**
 * A קופת גמל להשקעה (investment provident fund) for you and, optionally, your spouse: the yearly
 * ceiling moved in each year until it pays out, from cash and investments (sold with their tax);
 * it grows at the return less its management fee, with no tax on dividends or switching; at the
 * payout age the whole balance buys a monthly annuity (balance ÷ annuity factor) that's tax-free
 * from 60. Before that it stays liquid: taken as a lump sum it pays 25% of the real gain.
 * `gemel`: { fee, keep (sell it last, to keep it for the annuity; default), accounts: [{ id, name, deposits: { [t]: ₪ }, payT, factor,
 *   payouts? ([{ t, part, factor }]: in stages; default all at payT), start?, startBasis? }] }.
 */
export const GEMEL = { cap2026: 83_641, factorMan: 210, factorWoman: 220, factor67: 185, factor67Woman: 195, fee: 0.0046, age: 60 }; // fee: the total yearly cost of an S&P 500 track (0.35% management + 0.11% external, 0% on deposits; Mor, Oct 2026)

/**
 * Run the plan. `rsuPerYear`: most of the RSUs' salary part to realise in one year (Infinity =
 * sell them all in the first year). Spending surpluses and RSU money not needed yet go into a
 * diversified index fund.
 * `cushion`: { years, ret } keeps that many years of spending (less what comes in) safe (see CUSHION).
 * `path`: a market year by year, in place of the steady `ret`: { stock: [], bond: [], idio?: { [potId]: [] } },
 * real returns (a replayed history or a simulated market). Stocks and funds follow `stock` (a single
 * stock its own `idio` line if given), bonds and the cushion `bond`; cash keeps up with inflation.
 * The market is down in a year that starts more than 3% below its last high.
 */
export function drawdown({ pots, payments = [], b, monthly, age, startYear, ret = 0.03, rsuPerYear = 560_280, order = null, gemel = null, withhold = true, cushion = null, path = null }) {
  const P = pots.map((p) => ({ ...p }));
  const index = { id: 'index', name: 'Index fund (from RSU sales)', kind: 'index', value: 0, basis: 0 };
  P.push(index);
  const C = cushion?.years > 0 ? { id: 'cushion', name: 'Cushion: bonds & money-market', kind: 'cushion', value: 0, basis: 0 } : null;
  if (C) P.push(C);
  const downYears = [];
  if (path) {
    let level = 1;
    let high = 1;
    for (let t = 0; t < b.years; t++) { downYears.push(level < high * 0.97); level *= 1 + (path.stock[t] ?? 0); high = Math.max(high, level); }
  }
  const down = (t) => Boolean(downYears[t]);
  const safeNow = () => P.reduce((s, p) => s + (isSafe(p) ? p.value : 0), 0);
  // What the cushion should hold in year t: the coming `years` of spending less what comes in, and
  // any instalments due then (money needed that soon shouldn't be in stocks either).
  const dueAt = (t) => payments.reduce((s, p) => s + (p.t === t ? p.amount : 0), 0);
  const drawAt = (t) => (t < b.years ? Math.max(0, 12 * (monthly - incomeAt(b, t))) + dueAt(t) : 0);
  const target = (t) => { let s = 0; for (let k = 0; k < Math.ceil(cushion?.years ?? 0); k++) s += drawAt(t + k) * Math.min(1, cushion.years - k); return s; };
  const cushionInfo = C ? { years: cushion.years, target: Math.round(target(0)), due: Math.round(Array.from({ length: Math.ceil(cushion.years) }, (_, k) => dueAt(k) * Math.min(1, cushion.years - k)).reduce((x, y) => x + y, 0)), safe: Math.round(safeNow()), bought: 0 } : null;
  // A gemel can start with money already in it (`start`, of which `startBasis` was put in).
  const G = (gemel?.accounts ?? []).map((g) => ({ ...g, pot: { id: g.id, name: g.name, kind: 'gemel', value: g.start ?? 0, basis: g.startBasis ?? g.start ?? 0 }, annuity: 0 }));
  for (const g of G) P.push(g.pot);
  const years = [];
  let runsOut = null;
  const taxOfCapital = (p, gross) => (p.value > 0 ? CAPITAL * gross * Math.max(0, 1 - p.basis / p.value) : 0);
  let settle = 0; // last year's RSU withholding less the real tax: back (or due) with this year's return
  for (let t = 0; t < b.years; t++) {
    const row = { t, age: age + t, year: startYear + t, sales: [], paid: 0, spend: 0, income: incomeAt(b, t) * 12, parts: incomeParts(b, t), lumps: lumpsAt(b, t), lump: lumpAt(b, t), tax: 0 };
    // A gemel reaching its payout age: the balance becomes a tax-free monthly annuity from now on.
    // It can go in stages (`payouts`: a share of what's there then, at its own factor): moving part
    // to an annuity fund from 60 is no tax event; the rest stays liquid in the gemel.
    for (const g of G) {
      for (const st of g.payouts ?? [{ t: g.payT, part: 1, factor: g.factor }]) {
        if (t !== st.t || g.pot.value <= 1) continue;
        const amt = g.pot.value * Math.min(1, st.part);
        g.annuity += amt / st.factor;
        row.gemelPaid = (row.gemelPaid ?? 0) + amt;
        g.pot.basis *= 1 - amt / g.pot.value;
        g.pot.value -= amt;
      }
      if (g.annuity) { row.income += g.annuity * 12; row.parts.push({ name: g.id === 'gemel-spouse' ? 'Spouse’s gemel annuity' : 'Gemel annuity', monthly: g.annuity }); }
    }
    // Your pension is taxed (and it's the base the RSUs' salary part is taxed on top of).
    const own = row.parts.filter((x) => x.name === 'Pension').reduce((a, x) => a + x.monthly * (x.months ?? 12), 0);
    const pt = pensionTax(own, row.age, row.year);
    row.tax += pt.tax;
    row.pensionTax = pt.tax;
    let salary = pt.taxable; // taxed as income this year: the pension, then RSU salary parts realised
    let capital = 0; // capital gains realised this year (for the surtax)
    // The tax on selling `gross` from pot p, given what was realised so far this year.
    const saleTax = (p, gross) => {
      if (p.kind === 'rsu') {
        const sal = p.value > 0 ? gross * Math.min(1, p.salaryPart / p.value) : 0; // below the grant value, all of it is salary
        const cap = gross - sal;
        const tax = incomeTax(salary + sal) - incomeTax(salary) + CAPITAL * cap + surtax(salary + sal, capital + cap) - surtax(salary, capital);
        return { sal, cap, tax, held: withhold ? RSU_WITHHOLD.salary * sal + RSU_WITHHOLD.capital * cap : tax };
      }
      if (TAXED.has(p.kind)) {
        const cap = Math.max(0, gross * (p.value > 0 ? 1 - p.basis / p.value : 0));
        const tax = taxOfCapital(p, gross) + surtax(salary, capital + cap) - surtax(salary, capital);
        return { sal: 0, cap, tax, held: tax };
      }
      return { sal: 0, cap: 0, tax: 0, held: 0 };
    };
    const gainShare = (x) => (x.value > 0 ? 1 - x.basis / x.value : 0);
    // Everything that can be sold, in the chosen order; by default cash, the index fund, taxable
    // holdings (the cheapest to sell first: below cost, then the smallest gains), tax-free, RSUs.
    // The gemel: kept for its annuity, it's sold only when nothing else is left; otherwise it goes
    // just before the RSUs (whose salary part can be taxed far more than its 25% of the gain).
    // With a cushion, the safe money is spent first in a year the market is down (it's there for
    // that), and kept otherwise: then spending comes from the rest, and the safe money only last.
    const rsuAt = order ? Math.min(...P.filter((x) => x.kind === 'rsu').map((x) => order.indexOf(x.id)).filter((i) => i >= 0)) : Infinity;
    const pos = (x) => {
      if (C && isSafe(x)) return (down(t) ? -1000 : 4000) + (x.kind === 'cash' ? 0 : x.kind === 'cushion' ? 2 : 1);
      if (x.kind === 'gemel') return gemel?.keep !== false ? 5000 : Number.isFinite(rsuAt) ? rsuAt - 0.5 : 1000 + ORDER.indexOf('rsu') * 10 - 5;
      const i = order ? order.indexOf(x.id) : -1;
      return i === -1 ? 1000 + ORDER.indexOf(x.kind) * 10 : i;
    };
    const take = (p, gross) => {
      gross = Math.min(gross, p.value);
      if (gross <= 0) return 0;
      const st = saleTax(p, gross);
      const tax = st.tax;
      settle += st.held - st.tax;
      salary += st.sal;
      capital += st.cap;
      if (p.kind === 'rsu') {
        p.salaryPart -= st.sal;
      } else if (TAXED.has(p.kind)) {
        p.basis -= p.basis * (gross / p.value);
      } else p.basis -= Math.min(p.basis, gross);
      p.value -= gross;
      row.tax += tax;
      const s = row.sales.find((x) => x.id === p.id);
      if (s) { s.gross += gross; s.tax += tax; } else row.sales.push({ id: p.id, name: p.name, gross, tax });
      return gross - st.held; // what reaches you now; the rest is settled next year
    };
    // Gross amount from pot p that nets `net` after tax.
    const grossFor = (p, net) => {
      let lo = 0;
      let hi = p.value;
      const probe = (g) => g - saleTax(p, g).held;
      if (probe(hi) <= net) return hi;
      for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (probe(mid) < net) lo = mid; else hi = mid; }
      return hi;
    };
    // Into the cushion until the safe money covers the coming years (from `t0`): bought by selling
    // stocks in the sell order (never the gemel), money already left over first.
    // Returns what was put in, and how much of it came from `spare`.
    const fillCushion = (t0, spare = 0, sell = true) => {
      let want = target(t0) - safeNow();
      const used = Math.max(0, Math.min(want, spare));
      let got = used;
      want -= got;
      for (const p of sell ?  P.filter((x) => !isSafe(x) && x.kind !== 'gemel' && x.value > 1).sort((a, c) => pos(a) - pos(c) || gainShare(a) - gainShare(c)) : []) {
        if (want <= 0.5) break;
        const net = take(p, grossFor(p, want));
        got += net;
        want -= net;
      }
      if (got < 1) return { got: 0, used: 0 };
      C.value += got;
      C.basis += got;
      row.toCushion = (row.toCushion ?? 0) + got;
      return { got, used };
    };
    // Set up before the plan starts.
    if (t === 0 && C) cushionInfo.bought = Math.round(fillCushion(0).got);
    row.down = down(t);
    const due = payments.filter((p) => p.t === t).reduce((s, p) => s + p.amount, 0);
    // Last year's RSU sales settled in this year's return.
    const settled = settle;
    settle = 0;
    if (Math.abs(settled) >= 1) {
      row.lumps.push({ what: 'settle', name: settled > 0 ? 'Tax refund on last year’s RSU sales' : 'Tax due on last year’s RSU sales', amount: settled });
      row.lump += settled;
    }
    let need = 12 * monthly - row.income + pt.tax + due - lumpAt(b, t) - settled;
    row.paid = due;
    row.spend = 12 * monthly;
    // 1. Spread the RSUs: realise up to the cap's worth of salary each year, the rest waits.
    let extra = 0;
    for (const p of P.filter((x) => x.kind === 'rsu' && x.value > 1)) {
      const room = Math.max(0, rsuPerYear - salary);
      if (room <= 0) break;
      const gross = p.salaryPart > 0 ? Math.min(p.value, room * Math.max(1, p.value / p.salaryPart)) : p.value;
      extra += take(p, gross);
    }
    // 2. Then the rest of what's needed, cheapest pot first.
    const cover = Math.min(extra, Math.max(0, need));
    need -= cover;
    extra -= cover;
    const list = P.filter((x) => x.value > 1).sort((a, c) => pos(a) - pos(c) || gainShare(a) - gainShare(c));
    // In an up year, safe money beyond what the coming years need (once the pension comes in, say)
    // is spent first rather than left earning less.
    if (C && !down(t)) {
      let excess = Math.max(0, safeNow() - target(t + 1));
      for (const p of list.filter(isSafe)) {
        if (need <= 0.5 || excess <= 0.5) break;
        const net = take(p, grossFor(p, Math.min(need, excess)));
        need -= net;
        excess -= net;
      }
    }
    for (const p of list) {
      if (need <= 0.5) break;
      need -= take(p, grossFor(p, need));
    }
    // Into the gemel: this year's deposit, from money left over first, then from cash and taxable
    // investments (never when spending isn't covered, nor from RSUs or the keren hishtalmut).
    let surplus = extra + Math.max(0, -need);
    for (const g of G) {
      const want = need > 0.5 ? 0 : g.deposits[t] ?? 0;
      if (want <= 0) continue;
      let got = Math.min(want, surplus);
      surplus -= got;
      for (const p of list.filter((x) => ['cash', 'index', 'capital'].includes(x.kind) && !(C && isSafe(x)))) { // never the cushion
        if (got >= want - 0.5) break;
        if (p.value > 1) got += take(p, grossFor(p, want - got));
      }
      if (got < 1) continue;
      g.pot.value += got;
      g.pot.basis += got;
      row.lump -= got;
      row.lumps.push({ what: 'gemel', id: g.id, name: g.id === 'gemel-spouse' ? 'Spouse’s gemel' : 'Into the gemel', amount: -got });
    }
    // The cushion back up to the coming years' spending: from what's left over, and in a year the
    // market is up also by selling stocks; in a down year nothing is sold for it.
    if (C && need <= 0.5) surplus -= fillCushion(t + 1, surplus, !down(t)).used;
    // A surplus (sale money not needed, rent above spending, the apartment sale) is invested.
    if (surplus > 0) { index.value += surplus; index.basis += surplus; }
    if (need > 0.5 && runsOut == null) runsOut = age + t;
    row.short = Math.max(0, need);
    // Real growth; basis stays (Israeli capital tax is on real gains). Cash only keeps up with
    // inflation; taxable investments and RSUs lose their yearly dividend tax; the keren hishtalmut doesn't.
    // A holding whose dividend is known pays tax on that (RSUs included); others the usual guess.
    // The cushion earns what bonds and a money-market fund do. On a market path, each pot follows
    // its part of it (a fall can take a pot below what was paid: then no tax on selling it).
    for (const p of P) {
      const r = !path ? ret : isSafe(p) ? path.bond[t] ?? 0 : path.idio?.[p.id]?.[t] ?? path.stock[t] ?? 0;
      const net = (x) => (path ? x : Math.max(0, x));
      p.value *= 1 + (p.kind === 'cash' ? 0 : p.kind === 'cushion' ? (path ? r : cushion.ret ?? CUSHION.ret) : p.dividendDrag != null ? net(r - p.dividendDrag) : p.kind === 'capital' || p.kind === 'index' ? net(r - DIVIDEND_TAX_DRAG) : p.kind === 'gemel' ? r - (gemel?.fee ?? 0) : r);
    }
    if (C) row.cushion = safeNow();
    row.left = P.reduce((s, p) => s + p.value, 0);
    row.pots = Object.fromEntries(P.map((p) => [p.id, Math.round(p.value)]));
    years.push(row);
  }
  const totalTax = years.reduce((s, y) => s + y.tax, 0);
  return { years, runsOut, totalTax: Math.round(totalTax), left: Math.round(years.at(-1)?.left ?? 0), pots: P.map(({ id, name, kind }) => ({ id, name, kind })), cushion: cushionInfo,
    gemel: G.map((g) => ({ id: g.id, name: g.name, annuity: Math.round(g.annuity), paidAt: g.payT, deposited: Math.round(years.reduce((t2, y) => t2 + (y.lumps.find((l) => l.what === 'gemel' && l.id === g.id)?.amount ?? 0), 0) * -1) })) };
}

/**
 * The suggestion: try spreading the RSUs to the top of the 31% and 35% brackets and selling
 * them all at once, pick what lasts longest (then pays least tax), and say it in steps.
 */
export function suggest({ pots, payments, b, monthly, age, startYear, ret, order = null, gemel = null, cushion = null, path = null }) {
  const options = [
    { id: 'need', label: 'As needed, in your order', cap: 0 },
    { id: '31', label: 'Up to the 31% bracket', cap: 269_280 },
    { id: '35', label: 'Up to the 35% bracket', cap: 560_280 },
    { id: 'all', label: 'All in the first year', cap: Infinity },
  ].map((o) => ({ ...o, run: drawdown({ pots, payments, b, monthly, age, startYear, ret, rsuPerYear: o.cap, order, gemel, cushion, path }) }));
  const score = (r) => [r.runsOut ?? Infinity, r.left - r.totalTax];
  const best = [...options].sort((x, y) => score(y.run)[0] - score(x.run)[0] || score(y.run)[1] - score(x.run)[1])[0];
  return { options, best: best.id };
}

/** Plain steps from a run: per pot, the years it's drawn, how much, and the tax. */
export function steps(run) {
  const by = new Map();
  let seq = 0;
  for (const y of run.years) {
    for (const s of y.sales) {
      if (s.gross < 1) continue;
      const e = by.get(s.id) ?? { id: s.id, name: s.name, from: y.year, to: y.year, fromAge: y.age, toAge: y.age, gross: 0, tax: 0, years: 0, seq: seq++ };
      e.to = y.year; e.toAge = y.age; e.gross += s.gross; e.tax += s.tax; e.years += 1;
      by.set(s.id, e);
    }
  }
  return [...by.values()].sort((a, b) => a.seq - b.seq)
    .map((e) => ({ ...e, gross: Math.round(e.gross), tax: Math.round(e.tax), perYear: Math.round(e.gross / e.years), rate: e.gross ? e.tax / e.gross : 0 }));
}

/**
 * Set money aside from taxable investments (e.g. a child's portfolio): sold where the gain is
 * smallest first, losses offsetting gains, and the 25% on what's left of the gain paid from cash.
 * Returns the pots after it, and the tax.
 */
export function setAside(pots, amount) {
  const out = pots.map((p) => ({ ...p }));
  if (!(amount > 0)) return out;
  const gain = (p) => (p.value > 0 ? 1 - p.basis / p.value : 0);
  let need = amount;
  let gains = 0;
  for (const p of out.filter((x) => x.kind === 'capital' && x.value > 0).sort((a, b) => gain(a) - gain(b))) {
    if (need <= 0) break;
    const take = Math.min(p.value, need);
    gains += take * gain(p);
    p.basis -= p.basis * (take / p.value);
    p.value -= take;
    need -= take;
  }
  const tax = CAPITAL * Math.max(0, gains);
  let due = tax;
  for (const p of out.filter((x) => x.kind === 'cash')) { const t = Math.min(p.value, due); p.value -= t; p.basis -= t; due -= t; }
  out.tax = tax;
  return out;
}
