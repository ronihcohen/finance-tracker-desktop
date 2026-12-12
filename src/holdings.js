// Stocks held outside the synced banks (e.g. employer RSUs): a symbol and a number of shares.
// Prices come from Yahoo Finance's public chart endpoint; non-shekel prices are converted at
// the current rate. Each holding is an 'investment' account (stock:<SYMBOL>) with a daily
// balance history, so it counts in net worth.
import { tx } from './db.js';

// Yahoo answers 429 to a full browser user agent from here but serves plain 'Mozilla/5.0' (as ~/code/stocks uses).
const UA = 'Mozilla/5.0';
const SYMBOL = /^[A-Z0-9][A-Z0-9.\-^=]{0,14}$/;

export const validSymbol = (s) => SYMBOL.test(String(s ?? '').trim().toUpperCase());
const accountId = (symbol) => `stock:${symbol}`;

/**
 * { price, currency, divYield } for a Yahoo symbol: divYield is the dividends paid over the last
 * year ÷ the price (0 when it pays none). `fetchImpl` is injectable for tests.
 */
export async function quote(symbol, fetchImpl = fetch, now = Date.now()) {
  const res = await fetchImpl(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1y&interval=1mo&events=div`, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`price lookup for ${symbol} failed (${res.status})`);
  const r = (await res.json())?.chart?.result?.[0];
  const meta = r?.meta;
  if (!meta || !Number.isFinite(meta.regularMarketPrice)) throw new Error(`no price for ${symbol}`);
  const year = Object.values(r.events?.dividends ?? {}).filter((d) => d.date * 1000 > now - 366 * 86_400_000).reduce((s, d) => s + (Number(d.amount) || 0), 0);
  return { price: meta.regularMarketPrice, currency: meta.currency ?? 'USD', divYield: meta.regularMarketPrice > 0 ? year / meta.regularMarketPrice : null };
}

/** Shekels per one unit of `currency` (ILA = agorot, Tel Aviv prices). */
export async function toIls(currency, fetchImpl = fetch) {
  if (currency === 'ILS') return 1;
  if (currency === 'ILA') return 0.01;
  return (await quote(`${currency}ILS=X`, fetchImpl)).price;
}

export function listHoldings(db) {
  return db.prepare(`SELECT h.*, a.balance value_ils, a.in_net_worth FROM holdings h LEFT JOIN accounts a ON a.id = 'stock:' || h.symbol ORDER BY h.symbol`).all();
}

export const TAX_MODES = ['capital', 'rsu102', 'none'];

export function saveHolding(db, { symbol, shares, label, taxMode, costBasis, incomeRate }) {
  const s = String(symbol).trim().toUpperCase();
  if (!validSymbol(s)) throw Object.assign(new Error('Unknown symbol format'), { status: 400 });
  const n = Number(shares);
  if (!Number.isFinite(n) || n < 0) throw Object.assign(new Error('shares must be a number ≥ 0'), { status: 400 });
  const name = String(label ?? '').trim().slice(0, 60) || s;
  const mode = TAX_MODES.includes(taxMode) ? taxMode : null;
  const cost = costBasis === '' || costBasis == null ? null : Number(costBasis);
  if (cost !== null && !(cost >= 0)) throw Object.assign(new Error('cost must be a number ≥ 0'), { status: 400 });
  const rate = incomeRate === '' || incomeRate == null ? null : Number(incomeRate);
  if (rate !== null && !(rate >= 0 && rate <= 70)) throw Object.assign(new Error('income tax rate must be 0–70%'), { status: 400 });
  tx(db, () => {
    db.prepare(`INSERT INTO holdings (symbol, shares, label, tax_mode, cost_basis, income_rate) VALUES (?, ?, ?, COALESCE(?, 'capital'), ?, COALESCE(?, 47))
      ON CONFLICT(symbol) DO UPDATE SET shares = excluded.shares, label = excluded.label,
        tax_mode = COALESCE(?, holdings.tax_mode), cost_basis = ?, income_rate = COALESCE(?, holdings.income_rate)`)
      .run(s, n, name, mode, cost, rate, mode, cost, rate);
    db.prepare(`INSERT INTO accounts (id, company, account_number, name, kind, currency) VALUES (?, 'stocks', ?, ?, 'investment', 'ILS')
      ON CONFLICT(id) DO UPDATE SET name = excluded.name`).run(accountId(s), s, name);
  });
  return s;
}

/**
 * From an ESOP sync: the shares you can sell now and their weighted grant price. Updates the
 * RSU holding (section 102) for `symbol`, creating it if needed; keeps the grant price already
 * entered when ESOP didn't give one. The last read is kept for the Savings card.
 */
export function saveEsop(db, esop, { symbol } = {}) {
  const s = String(symbol).toUpperCase();
  const cur = db.prepare('SELECT * FROM holdings WHERE symbol = ?').get(s);
  const grantPrice = esop.grantPrice ?? cur?.cost_basis ?? null;
  saveHolding(db, { symbol: s, shares: esop.sellable, label: cur?.label ?? `${s} (RSUs)`, taxMode: 'rsu102', costBasis: grantPrice, incomeRate: cur?.income_rate ?? 47 });
  // Keep each grant's dollar rate (looked up once, by grantRates) across syncs.
  let prev = {};
  try { prev = JSON.parse(db.prepare('SELECT value FROM settings WHERE key = ?').get(`esop:${s}`)?.value ?? '{}'); } catch { /* none */ }
  const rateOf = new Map((prev.lots ?? []).filter((l) => l.fx).map((l) => [l.date, l]));
  const lots = (esop.lots ?? []).map((l) => (rateOf.has(l.date) ? { ...l, fx: rateOf.get(l.date).fx, fxDate: rateOf.get(l.date).fxDate } : l));
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(`esop:${s}`, JSON.stringify({ ...esop, lots, symbol: s }));
  return { symbol: s, shares: esop.sellable, grantPrice };
}

/**
 * Section 102: each grant's salary part is fixed in shekels at its grant date. Looks up the dollar
 * rate on (or just before) each grant's date, once, and keeps it with the grant. Returns how many
 * were added; a failed lookup is just tried again next time.
 */
export async function grantRates(db, { fetchImpl = fetch } = {}) {
  let added = 0;
  for (const row of db.prepare("SELECT key, value FROM settings WHERE key LIKE 'esop:%'").all()) {
    const esop = JSON.parse(row.value);
    const missing = (esop.lots ?? []).filter((l) => l.date && !l.fx);
    if (!missing.length) continue;
    for (const l of missing) {
      try {
        const t = Math.floor(Date.parse(`${l.date}T12:00:00Z`) / 1000);
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/USDILS=X?period1=${t - 7 * 86400}&period2=${t + 86400}&interval=1d`;
        const res = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (!res.ok) continue;
        const r = (await res.json())?.chart?.result?.[0];
        const days = (r?.timestamp ?? []).map((ts, i) => ({ date: new Date(ts * 1000).toISOString().slice(0, 10), close: r.indicators?.quote?.[0]?.close?.[i] }))
          .filter((p) => Number.isFinite(p.close) && p.date <= l.date);
        const day = days.at(-1);
        if (day) { l.fx = Math.round(day.close * 10000) / 10000; l.fxDate = day.date; added++; }
      } catch { /* offline: next time */ }
    }
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(JSON.stringify(esop), row.key);
  }
  return added;
}

export function removeHolding(db, symbol) {
  const s = String(symbol).toUpperCase();
  return tx(db, () => {
    db.prepare('DELETE FROM accounts WHERE id = ?').run(accountId(s)); // balance history goes with it
    return db.prepare('DELETE FROM holdings WHERE symbol = ?').run(s).changes;
  });
}

/** Fetch prices and update each holding's account value. Never throws; errors are stored. */
export async function refreshHoldings(db, { fetchImpl = fetch, now = new Date(), log = () => {} } = {}) {
  const rows = db.prepare('SELECT * FROM holdings').all();
  const rates = new Map();
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(now);
  for (const h of rows) {
    try {
      const q = await quote(h.symbol, fetchImpl, now.getTime());
      if (!rates.has(q.currency)) rates.set(q.currency, await toIls(q.currency, fetchImpl));
      const fx = rates.get(q.currency);
      const value = Math.round(h.shares * q.price * fx * 100) / 100;
      tx(db, () => {
        db.prepare('UPDATE holdings SET price = ?, currency = ?, fx = ?, price_at = ?, div_yield = ?, error = NULL WHERE symbol = ?').run(q.price, q.currency, fx, now.toISOString(), q.divYield, h.symbol);
        db.prepare('UPDATE accounts SET balance = ?, balance_date = ? WHERE id = ?').run(value, day, accountId(h.symbol));
        db.prepare('INSERT INTO balance_history (account_id, date, balance) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET balance = excluded.balance').run(accountId(h.symbol), day, value);
      });
      log(`[stocks] ${h.symbol}: ${h.shares} × ${q.price} ${q.currency} = ₪${value.toLocaleString('en-US')}`);
    } catch (e) {
      db.prepare('UPDATE holdings SET error = ? WHERE symbol = ?').run(e.message.slice(0, 200), h.symbol);
      log(`[stocks] ${h.symbol}: ${e.message}`);
    }
  }
  return listHoldings(db);
}
