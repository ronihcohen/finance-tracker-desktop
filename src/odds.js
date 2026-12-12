// How likely the plan is to last: run in many simulated markets instead of one steady return,
// each path's most you could spend found on its own. The share of paths whose max is at least what
// you spend is your chance of lasting; the spend that lasts in 90% of them is a safe one.
// Real (above-inflation) returns, in today's shekels like the rest of the plan.
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';

// Stocks: a fat-tailed year (Student's t, 5 degrees of freedom: a −30% year comes about as often as
// it has) around the plan's return as the median; 17% a year is about a broad stock index's swing.
// Bonds and money-market: ~1% above inflation, 5% swing, a little tied to stocks. A single stock
// (the RSUs, a share) adds its own 25% swing on top of the market's.
export const ODDS = { n: 200, stockVol: 0.17, df: 5, bondRet: 0.01, bondVol: 0.05, corr: 0.1, idioVol: 0.25, seed: 20_261_208, targets: [0.8, 0.9, 0.95] };

// The stress test: a start like 2000's. The S&P 500's total return above US inflation, 2000–2009
// (the "lost decade": −42% by 2002, back, then −37% in 2008), then the plan's usual return.
export const START_2000 = [-0.121, -0.132, -0.239, 0.263, 0.074, 0.014, 0.129, 0.014, -0.371, 0.231];

/** A small fast seeded random generator (mulberry32): the same seed gives the same markets. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
const normal = (rand) => {
  let u = 0;
  while (u === 0) u = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
};
const hash = (s) => { let h = 2_166_136_261; for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16_777_619); return h >>> 0; };

/**
 * Market path number `i`: { stock, bond, idio: { [id]: [] } } for `years`, the stock line with `ret`
 * as its median year. The same `i` always gives the same path, however the work is split.
 */
export function marketPath(i, { years, ret, idioIds = [], o = ODDS }) {
  const rand = rng(o.seed + i * 7_919);
  const mu = Math.log(1 + ret);
  const muB = Math.log(1 + o.bondRet);
  const tScale = Math.sqrt((o.df - 2) / o.df); // a t-distributed year with the swing asked for
  const stock = [];
  const bond = [];
  for (let t = 0; t < years; t++) {
    const z = normal(rand);
    let chi = 0;
    for (let k = 0; k < o.df; k++) chi += normal(rand) ** 2;
    const tz = (z / Math.sqrt(chi / o.df)) * tScale;
    stock.push(Math.exp(mu + o.stockVol * tz) - 1);
    const zb = o.corr * z + Math.sqrt(1 - o.corr ** 2) * normal(rand);
    bond.push(Math.exp(muB + o.bondVol * zb) - 1);
  }
  const idio = {};
  for (const id of idioIds) {
    const r2 = rng((hash(id) ^ (o.seed + i * 104_729)) >>> 0);
    idio[id] = stock.map((x) => (1 + x) * Math.exp(o.idioVol * normal(r2) - o.idioVol ** 2 / 2) - 1);
  }
  return { stock, bond, idio };
}

/** The stress test's path: 2000–2009 replayed, then the usual return; bonds and the cushion as assumed. */
export function stressPath(years, ret, bondRet = ODDS.bondRet) {
  return { stock: Array.from({ length: years }, (_, t) => START_2000[t] ?? ret), bond: Array(years).fill(bondRet) };
}

/** Pots whose own swing adds to the market's: the RSUs and single shares. */
export const singleStocks = (pots) => pots.filter((p) => p.kind === 'rsu' || (p.kind === 'capital' && p.asset === 'stock')).map((p) => p.id);

/**
 * The most each path lets you spend (₪ a month, to the ₪`step`), for paths `from`..`to`.
 * `lasts(monthly, path)`: whether that spend lasts on that path; `hi`: an upper bound to search to.
 */
export function pathMaxes({ lasts, from, to, years, ret, idioIds, hi, step = 100, o = ODDS }) {
  const out = [];
  for (let i = from; i < to; i++) {
    const path = marketPath(i, { years, ret, idioIds, o });
    let lo = 0;
    let top = hi;
    while (lasts(top, path) && top < 1e6) { lo = top; top *= 2; }
    while (top - lo > step) { const mid = (lo + top) / 2; if (lasts(mid, path)) lo = mid; else top = mid; }
    out.push(Math.floor(lo));
  }
  return out;
}

/** Your chance of lasting at `monthly`, from the sorted path maxes. */
export const chanceAt = (maxes, monthly) => (maxes.length ? maxes.filter((m) => m >= monthly).length / maxes.length : null);
/** The most you can spend and still last in a share `p` of the paths. */
export const spendFor = (maxes, p) => (maxes.length ? maxes[Math.min(maxes.length - 1, Math.max(0, Math.floor((1 - p) * maxes.length + 1e-9)))] : null);

/**
 * The path maxes for a plan (`args`: what drawdown takes, but `monthly` and `path`), worked out in
 * worker threads so the server keeps answering meanwhile. Sorted, lowest first.
 */
export async function oddsFor(args, { n = ODDS.n, hi, o = ODDS, threads = Math.max(1, Math.min(4, availableParallelism())) } = {}) {
  const years = args.b.years;
  const idioIds = singleStocks(args.pots);
  const per = Math.ceil(n / threads);
  const parts = await Promise.all(Array.from({ length: threads }, (_, k) => new Promise((resolve, reject) => {
    const from = k * per;
    const to = Math.min(n, from + per);
    if (from >= to) return resolve([]);
    const w = new Worker(new URL('./odds-worker.js', import.meta.url), { workerData: { args, from, to, years, ret: args.ret, idioIds, hi, o } });
    w.once('message', resolve);
    w.once('error', reject);
    w.once('exit', (code) => { if (code) reject(new Error(`odds worker stopped (${code})`)); });
  })));
  return parts.flat().sort((a, b) => a - b);
}
