// Savings over time, per account. Real readings come from balance_history (one per sync or
// price refresh). Stocks held by symbol (e.g. RSUs) also get their past filled in from daily
// prices: today's share count × that day's close × that day's exchange rate — marked as an
// estimate, since the share count itself changed over time (vesting, sales).
import { estimatedTax } from './reports.js';

const UA = 'Mozilla/5.0'; // what Yahoo serves from here (see holdings.js)
const DAY = 86_400_000;
export const RANGES = { '3m': 92, '1y': 366, all: 3650 };

/** Daily closes for a Yahoo symbol: [{ date: 'YYYY-MM-DD', close }]. Cached for 12 hours. */
export async function priceHistory(db, symbol, days, { fetchImpl = fetch, now = Date.now() } = {}) {
  const range = days > 366 ? '5y' : days > 92 ? '1y' : '3mo';
  const interval = days > 366 ? '1wk' : '1d';
  const key = `hist:${symbol}:${range}`;
  const cached = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
  if (cached) { const c = JSON.parse(cached); if (now - c.at < 12 * 3600_000) return c.points; }
  const res = await fetchImpl(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}`, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`price history for ${symbol} failed (${res.status})`);
  const r = (await res.json())?.chart?.result?.[0];
  const ts = r?.timestamp ?? [];
  const closes = r?.indicators?.quote?.[0]?.close ?? [];
  const points = ts.map((t, i) => ({ date: new Date(t * 1000).toISOString().slice(0, 10), close: closes[i] })).filter((p) => Number.isFinite(p.close));
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify({ at: now, points }));
  return points;
}

/**
 * A broker's own daily values (in its base currency) into the account's history, in shekels at
 * each day's rate. Days already read are left alone. Returns how many were added.
 */
export async function saveDailyValues(db, accountId, history, base, { fetchImpl = fetch, now = Date.now() } = {}) {
  const days = Math.ceil((now - Date.parse(history[0].date)) / DAY) + 7;
  const fxs = base && !['ILS', 'ILA'].includes(base) ? await priceHistory(db, `${base}ILS=X`, days, { fetchImpl, now }) : null;
  let i = 0;
  const fxAt = (d) => { if (!fxs?.length) return base === 'ILA' ? 0.01 : 1; while (i + 1 < fxs.length && fxs[i + 1].date <= d) i++; return fxs[i].close; };
  const ins = db.prepare('INSERT OR IGNORE INTO balance_history (account_id, date, balance) VALUES (?, ?, ?)');
  let added = 0;
  for (const h of [...history].sort((a, b) => a.date.localeCompare(b.date))) {
    if (!h.total && h.total !== 0) continue;
    added += ins.run(accountId, h.date, Math.round(h.total * fxAt(h.date) * 100) / 100).changes;
  }
  return added;
}

/** The highest point and how far today is below it: { value, date, est, drop, pct, at: true when today is the high }. */
export function peakOf(points, today) {
  let best = null;
  for (const p of points) if (!best || p.value > best.value) best = p;
  if (!best || today >= best.value - 1) return { value: Math.round(today), date: null, est: false, drop: 0, pct: 100, at: true };
  return { value: Math.round(best.value), date: best.date, est: Boolean(best.est), drop: Math.round(best.value - today), pct: Math.round((today / best.value) * 1000) / 10, at: false };
}

/**
 * A portfolio holding's market symbol and currency, when it has one: IBKR gives both; FIBI lists
 * foreign ETFs by name with the exchange ("VUSA LN" → VUSA.L) and a "$" price. Israeli funds known
 * only by their TASE number have no public price feed here, so they get null.
 */
export function marketSymbol(x) {
  const cur = x.currency ?? (String(x.lastPrice ?? '').match(/\b(USD|EUR|GBP|ILS|ILA)\b/)?.[1] || (String(x.lastPrice ?? '').startsWith('$') ? 'USD' : null));
  if (x.symbol && cur && /^[A-Z][A-Z0-9.\-]{0,9}$/.test(x.symbol)) return { symbol: x.symbol, currency: cur };
  const ex = String(x.symbol ?? '').match(/^([A-Z0-9]{2,6}) (LN|US|GY|NA)$/) ?? String(x.name ?? '').match(/^([A-Z0-9]{2,6}) (LN|US|GY|NA)$/);
  if (ex && cur) return { symbol: ex[2] === 'LN' ? `${ex[1]}.L` : ex[2] === 'GY' ? `${ex[1]}.DE` : ex[2] === 'NA' ? `${ex[1]}.AS` : ex[1], currency: cur };
  return null;
}

/** What kind of money it is, in a few words. */
function tagFor(a, h) {
  if (a.pension) return { tag: 'Locked until 60', kind: 'pension' };
  if (/hishtalmut|השתלמות/i.test(`${a.id} ${a.name}`)) return { tag: 'Tax-free', kind: 'free' };
  if (h?.tax_mode === 'rsu102') return { tag: 'RSUs · taxed when sold', kind: 'rsu' };
  if (h?.tax_mode === 'none') return { tag: 'No tax', kind: 'free' };
  return { tag: '25% tax on gains', kind: 'capital' };
}

/**
 * { accounts: [{ id, name, tag, kind, value, tax, afterTax, how, points: [{ date, value, est }],
 *   change, first }], total: [{ date, value, withPension }], from, to }
 */
export async function savingsHistory(db, { range = '1y', fetchImpl = fetch, now = Date.now(), log = () => {}, peaks = true } = {}) {
  const days = RANGES[range] ?? RANGES['1y'];
  const today = new Date(now).toISOString().slice(0, 10);
  const from = new Date(now - days * DAY).toISOString().slice(0, 10);
  const accs = db.prepare(`SELECT id, name, kind, balance, balance_date, pension FROM accounts
    WHERE hidden = 0 AND in_net_worth = 1 AND balance IS NOT NULL AND (kind IN ('investment', 'savings') OR pension = 1) ORDER BY balance DESC`).all();
  const tax = estimatedTax(db).items;
  const out = [];
  for (const a of accs) {
    const h = a.id.startsWith('stock:') ? db.prepare('SELECT * FROM holdings WHERE symbol = ?').get(a.id.slice(6)) : null;
    const real = db.prepare('SELECT date, balance FROM balance_history WHERE account_id = ? AND date >= ? ORDER BY date').all(a.id, from)
      .map((p) => ({ date: p.date, value: p.balance, est: false }));
    let points = real;
    let partial = false; // some holdings held at today's value in the estimate
    if (h && h.price != null) {
      try {
        const px = await priceHistory(db, h.symbol, days, { fetchImpl, now });
        const fxs = h.currency && !['ILS', 'ILA'].includes(h.currency) ? await priceHistory(db, `${h.currency}ILS=X`, days, { fetchImpl, now }) : null;
        const fxAt = (() => { let i = 0; return (d) => { if (!fxs?.length) return h.currency === 'ILA' ? 0.01 : 1; while (i + 1 < fxs.length && fxs[i + 1].date <= d) i++; return fxs[i].close; }; })();
        const firstReal = real[0]?.date ?? today;
        const est = px.filter((p) => p.date >= from && p.date < firstReal).map((p) => ({ date: p.date, value: h.shares * p.close * fxAt(p.date), est: true }));
        points = [...est, ...real];
      } catch (e) { log(`[savings] ${h.symbol} history: ${e.message}`); }
    }
    // A broker account read as positions (IBKR): today's positions at each day's prices, plus its
    // cash — only before its first reading, and only when every position has a market symbol.
    const pf = !h ? db.prepare("SELECT value FROM settings WHERE key = ?").get(`portfolio:${a.id.replace(/:portfolio$/, '')}`)?.value : null;
    const port = pf ? JSON.parse(pf) : null;
    // Only while there's little real history: once the account's own readings cover a month, they're the truth.
    const firstEver = db.prepare('SELECT min(date) d FROM balance_history WHERE account_id = ?').get(a.id)?.d ?? today;
    const longHistory = Date.parse(today) - Date.parse(firstEver) > 30 * DAY;
    const priced = (port?.holdings ?? []).map(marketSymbol);
    // Since when today's holdings are what was held: a broker report's positions, or the latest
    // "last changed" date of a bank portfolio's holdings (FIBI) — before that the mix was different.
    const heldSince = port?.base ? from : (port?.holdings?.length && port.holdings.every((x) => x.since) ? port.holdings.map((x) => x.since).sort().at(-1) : null);
    if (!longHistory && heldSince && priced.some(Boolean)) {
      // Today's holdings at past prices: the ones with a market symbol move with it, the rest (e.g. an
      // Israeli fund known only by its TASE number) stay at today's value, and so does the cash.
      try {
        const firstReal = real[0]?.date ?? today;
        const series = [];
        let fixed = port.cash ?? 0;
        for (const [i, x] of port.holdings.entries()) {
          const m = priced[i];
          if (!m) { fixed += x.value ?? 0; continue; }
          const px = await priceHistory(db, m.symbol, days, { fetchImpl, now });
          const fxs = ['ILS', 'ILA'].includes(m.currency) ? null : await priceHistory(db, `${m.currency}ILS=X`, days, { fetchImpl, now });
          series.push({ q: x.quantity, px: new Map(px.map((p) => [p.date, p.close])), fxs, k: m.currency === 'ILA' ? 0.01 : 1 });
        }
        const dates = [...series[0].px.keys()].filter((d) => d >= from && d >= heldSince && d < firstReal).sort();
        const last = series.map(() => null);
        const est = [];
        for (const d of dates) {
          let v = fixed;
          let ok = true;
          series.forEach((x, i) => {
            if (x.px.has(d)) last[i] = x.px.get(d);
            const fx = x.fxs ? (x.fxs.filter((f) => f.date <= d).at(-1)?.close ?? x.fxs[0]?.close) : x.k;
            if (last[i] == null || fx == null) ok = false; else v += x.q * last[i] * fx;
          });
          if (ok) est.push({ date: d, value: v, est: true });
        }
        points = [...est, ...real];
        partial = priced.some((m) => !m);
      } catch (e) { log(`[savings] ${a.name} history: ${e.message}`); }
    }
    if (!points.length || points.at(-1).date < (a.balance_date ?? today)) points.push({ date: a.balance_date ?? today, value: a.balance, est: false });
    const t = tax.find((i) => i.accountId === a.id);
    const { tag, kind } = tagFor(a, h);
    const first = points[0];
    out.push({
      id: a.id, name: a.name, tag, kind, pension: Boolean(a.pension), value: a.balance, updated: a.balance_date,
      tax: Math.round(t?.tax ?? 0), afterTax: Math.round(a.balance - (t?.tax ?? 0)), how: t?.how ?? null, calc: t?.calc ?? null, rough: Boolean(t?.estimated),
      points: points.map((p) => ({ ...p, value: Math.round(p.value) })),
      change: points.length > 1 ? { since: first.date, abs: Math.round(a.balance - first.value), pct: first.value ? Math.round(((a.balance - first.value) / first.value) * 1000) / 10 : null } : null,
      estimatedUntil: points.find((p) => !p.est)?.date ?? null, partialEstimate: partial,
    });
  }
  // Total over time: each account carried at its latest reading, and before its first reading at
  // that first value (as the net worth chart does), so a new account isn't a jump.
  const dates = [...new Set(out.flatMap((a) => a.points.map((p) => p.date)))].sort();
  const total = dates.map((d) => {
    let value = 0;
    let pension = 0;
    for (const a of out) {
      let v = a.points[0].value;
      for (const p of a.points) { if (p.date > d) break; v = p.value; }
      if (a.pension) pension += v; else value += v;
    }
    return { date: d, value: Math.round(value), withPension: Math.round(value + pension) };
  });
  // Each account's highest value over all the history we have (whatever period is shown).
  if (peaks) {
    const all = range === 'all' ? { accounts: out, total } : await savingsHistory(db, { range: 'all', fetchImpl, now, log, peaks: false });
    for (const a of out) {
      const pts = all.accounts.find((x) => x.id === a.id)?.points ?? a.points;
      a.peak = peakOf(pts, a.value);
    }
    const peakTotal = peakOf(all.total.map((p) => ({ date: p.date, value: p.value })), total.at(-1)?.value ?? 0);
    const peakWith = peakOf(all.total.map((p) => ({ date: p.date, value: p.withPension })), total.at(-1)?.withPension ?? 0);
    return { range, from, to: today, accounts: out, total, peak: peakTotal, peakWithPension: peakWith };
  }
  return { range, from, to: today, accounts: out, total };
}
