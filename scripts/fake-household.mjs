// The playground's fake household: 12 months of made-up spending (src/demo.js), a pension, a
// brokerage account read as positions, and RSUs. Nothing here comes from real accounts.
// Used by the static playground (build-playground.mjs) and the live demo (demo-server.mjs).
import { seedDemo } from '../src/demo.js';
import { refreshHoldings, saveHolding } from '../src/holdings.js';
import { savePortfolio } from '../src/ingest.js';

export async function seedHousehold(db) {
  seedDemo(db, { months: 12 });
  const today = new Date().toISOString().slice(0, 10);
  const set = (k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, typeof v === 'string' ? v : JSON.stringify(v));
  db.prepare("INSERT INTO accounts (id, company, account_number, name, kind, currency, balance, balance_date, pension) VALUES ('manual:pension', 'manual', '', 'Pension fund', 'investment', 'ILS', 980000, ?, 1)").run(today);
  // A brokerage account read as positions (as a Flex report would give it), in dollars.
  const fx = 3.6;
  const positions = [['VOO', 'VANGUARD S&P 500 ETF', 700, 520, 290000], ['QQQ', 'INVESCO QQQ TRUST', 260, 480, 98000], ['VXUS', 'VANGUARD TOTAL INTL STOCK', 1500, 62, 96000], ['BND', 'VANGUARD TOTAL BOND MARKET', 900, 73, 68000]];
  savePortfolio(db, 'ibkr', {
    total: Math.round((positions.reduce((t, [, , q, p]) => t + q * p, 0) + 1200) * fx), cash: 1200 * fx, base: 'USD', fx, asOf: today,
    gain: Math.round(positions.reduce((t, [, , q, p, c]) => t + (q * p - c), 0) * fx),
    holdings: positions.map(([symbol, name, q, p, cost]) => ({ symbol, name, quantity: q, currency: 'USD', lastPrice: `${p} USD`, value: Math.round(q * p * fx), gain: Math.round((q * p - cost) * fx) })),
  }, { label: 'IBKR' });
  // Employee RSUs (section 102) in a real ticker so prices load.
  saveHolding(db, { symbol: 'MSFT', shares: 450, label: 'MSFT (RSUs)', taxMode: 'rsu102', costBasis: 310, incomeRate: 47 });
  await refreshHoldings(db, { log: () => {} });
  set('retire:birthdate', '1979-04-12');
  set('retire:incomes', [{ name: 'Child allowance', monthly: 600, until: `${Number(today.slice(0, 4)) + 8}-01-01` }]);
}
