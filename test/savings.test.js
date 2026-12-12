import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { saveHolding } from '../src/holdings.js';
import { savingsHistory } from '../src/savings.js';

const NOW = Date.parse('2026-11-21T12:00:00Z');
const day = (d) => Date.parse(`${d}T20:00:00Z`) / 1000;
const chart = (pts) => ({ ok: true, json: async () => ({ chart: { result: [{ timestamp: pts.map(([d]) => day(d)), indicators: { quote: [{ close: pts.map(([, c]) => c) }] } }] } }) });

test('savings history: RSU past from prices × today’s shares × that day’s rate; other accounts from readings', async () => {
  const db = openDb(':memory:');
  saveHolding(db, { symbol: 'ACME', shares: 10, taxMode: 'rsu102', costBasis: 100 });
  db.prepare("UPDATE holdings SET price = 200, currency = 'USD', fx = 3.5 WHERE symbol = 'ACME'").run();
  db.prepare("UPDATE accounts SET balance = 7000, balance_date = '2026-11-20' WHERE id = 'stock:ACME'").run();
  db.prepare("INSERT INTO balance_history (account_id, date, balance) VALUES ('stock:ACME', '2026-11-20', 7000)").run();
  db.prepare("INSERT INTO accounts (id, company, account_number, name, kind, currency, balance, balance_date) VALUES ('meitav:hishtalmut', 'meitav', 'hishtalmut', 'Keren hishtalmut', 'investment', 'ILS', 500, '2026-10-31')").run();
  db.prepare("INSERT INTO balance_history (account_id, date, balance) VALUES ('meitav:hishtalmut', '2026-09-30', 400), ('meitav:hishtalmut', '2026-10-31', 500)").run();
  const fetchImpl = async (url) => (url.includes('USDILS') ? chart([['2026-09-01', 3.0], ['2026-10-01', 4.0]]) : chart([['2026-09-01', 150], ['2026-10-01', 180], ['2026-11-20', 200]]));
  const h = await savingsHistory(db, { range: '3m', fetchImpl, now: NOW });
  const rsu = h.accounts.find((a) => a.id === 'stock:ACME');
  assert.deepEqual(rsu.points.map((p) => [p.date, p.value, p.est]), [['2026-09-01', 4500, true], ['2026-10-01', 7200, true], ['2026-11-20', 7000, false]]);
  assert.equal(rsu.tag, 'RSUs · taxed when sold');
  assert.equal(rsu.change.abs, 2500);
  const kh = h.accounts.find((a) => a.id === 'meitav:hishtalmut');
  assert.equal(kh.tag, 'Tax-free');
  assert.deepEqual(kh.points.map((p) => p.value), [400, 500]);
  // total: before the fund's first reading it's held at that reading
  assert.deepEqual(h.total.map((p) => [p.date, p.value]), [['2026-09-01', 4900], ['2026-09-30', 4900], ['2026-10-01', 7600], ['2026-10-31', 7700], ['2026-11-20', 7500]]);
});

test('highs: the highest point against today, or "at its high"', async () => {
  const { peakOf } = await import('../src/savings.js');
  const pts = [{ date: '2026-05-04', value: 200, est: true }, { date: '2026-08-01', value: 150 }, { date: '2026-11-20', value: 160 }];
  assert.deepEqual(peakOf(pts, 160), { value: 200, date: '2026-05-04', est: true, drop: 40, pct: 80, at: false });
  assert.equal(peakOf(pts, 210).at, true);
  assert.equal(peakOf([{ date: '2026-11-20', value: 100.4 }], 100).at, true); // rounding isn't a drop
});

test('market symbols: broker symbols, foreign ETFs listed by exchange, none for TASE numbers', async () => {
  const { marketSymbol } = await import('../src/savings.js');
  assert.deepEqual(marketSymbol({ symbol: 'NVDA', currency: 'USD' }), { symbol: 'NVDA', currency: 'USD' });
  assert.deepEqual(marketSymbol({ name: 'VUSA LN', symbol: 'VANGUARD S&P 500...', lastPrice: '$771.13' }), { symbol: 'VUSA.L', currency: 'USD' });
  assert.equal(marketSymbol({ name: 'תכלית תל בונד', symbol: '5000001', lastPrice: '412.50' }), null);
});

test('bank portfolio past: only since the holdings last changed; unpriced holdings and cash held flat', async () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO accounts (id, company, account_number, name, kind, currency, balance, balance_date) VALUES ('beinleumi:portfolio', 'beinleumi', 'portfolio', 'FIBI securities', 'investment', 'ILS', 1500, '2026-11-20')").run();
  db.prepare("INSERT INTO balance_history (account_id, date, balance) VALUES ('beinleumi:portfolio', '2026-11-20', 1500)").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('portfolio:beinleumi', ?)").run(JSON.stringify({ accountId: 'beinleumi:portfolio', cash: 100, holdings: [
    { symbol: '5000001', quantity: 100, currency: 'ILS', value: 400, since: '2026-08-28' },
    { symbol: 'VUSA LN', quantity: 2, currency: 'USD', value: 1000, since: '2026-08-03' }] }));
  const fetchImpl = async (url) => (url.includes('USDILS') ? chart([['2026-08-01', 3], ['2026-09-01', 3]]) : chart([['2026-08-10', 100], ['2026-09-01', 150], ['2026-10-01', 160]]));
  const h = await savingsHistory(db, { range: '1y', fetchImpl, now: NOW, peaks: false });
  const a = h.accounts[0];
  // 2026-08-10 is before the fund was bought: not estimated
  assert.deepEqual(a.points.map((p) => [p.date, p.value, p.est]), [['2026-09-01', 1400, true], ['2026-10-01', 1460, true], ['2026-11-20', 1500, false]]);
  assert.equal(a.partialEstimate, true);
});
