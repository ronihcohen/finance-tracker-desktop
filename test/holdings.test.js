import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { grantRates, listHoldings, refreshHoldings, removeHolding, saveEsop, saveHolding } from '../src/holdings.js';
import { netWorth } from '../src/reports.js';

const fakeFetch = (prices) => async (url) => {
  const sym = decodeURIComponent(url.match(/chart\/([^?]+)/)[1]);
  if (!(sym in prices)) return { ok: false, status: 404, json: async () => ({}) };
  const [price, currency] = prices[sym];
  return { ok: true, json: async () => ({ chart: { result: [{ meta: { regularMarketPrice: price, currency } }] } }) };
};

test('holdings: valued in shekels from the live price, in net worth, with history', async () => {
  const db = openDb(':memory:');
  saveHolding(db, { symbol: 'acme', shares: 1500, label: 'ACME (RSUs)' });
  await refreshHoldings(db, { fetchImpl: fakeFetch({ ACME: [300, 'USD'], 'USDILS=X': [3.3] }), now: new Date('2026-11-20T12:00:00Z') });
  const [h] = listHoldings(db);
  assert.deepEqual([h.symbol, h.shares, h.label, h.price, h.fx, h.value_ils], ['ACME', 1500, 'ACME (RSUs)', 300, 3.3, 1485000]);
  assert.equal(netWorth(db).assets, 1485000);
  await refreshHoldings(db, { fetchImpl: fakeFetch({ ACME: [310, 'USD'], 'USDILS=X': [3.3] }), now: new Date('2026-11-21T12:00:00Z') });
  assert.equal(db.prepare("SELECT count(*) n FROM balance_history WHERE account_id = 'stock:ACME'").get().n, 2);
  // A failed lookup keeps the last value and records why.
  await refreshHoldings(db, { fetchImpl: fakeFetch({}), now: new Date('2026-11-22T12:00:00Z') });
  assert.equal(listHoldings(db)[0].value_ils, 1534500);
  assert.match(listHoldings(db)[0].error, /failed/);
  assert.throws(() => saveHolding(db, { symbol: 'bad symbol!', shares: 1 }), /symbol/);
  assert.equal(removeHolding(db, 'ACME'), 1);
  assert.equal(netWorth(db).assets, 0);
});

test('after-tax net worth: RSU 102 (grant value as salary + capital gain), portfolio gain, nothing on cash', async () => {
  const { estimatedTax, netWorth } = await import('../src/reports.js');
  const { savePortfolio } = await import('../src/ingest.js');
  const db = openDb(':memory:');
  const prices = fakeFetch({ ACME: [300, 'USD'], 'USDILS=X': [3] });
  saveHolding(db, { symbol: 'ACME', shares: 100, label: 'ACME (RSUs)', taxMode: 'rsu102' });
  await refreshHoldings(db, { fetchImpl: prices });
  // value ₪90,000; no grant price -> all of it as salary at 47%
  assert.equal(estimatedTax(db).total, 42300);
  saveHolding(db, { symbol: 'ACME', shares: 100, label: 'ACME (RSUs)', costBasis: 200 }); // keeps rsu102
  await refreshHoldings(db, { fetchImpl: prices });
  // grant ₪60,000 × 47% = 28,200 + rise ₪30,000 × 25% = 7,500
  assert.equal(estimatedTax(db).total, 35700);
  savePortfolio(db, 'beinleumi', { total: 100000, gain: 20000, holdings: [] });
  db.prepare("INSERT INTO accounts (id, company, account_number, name, kind, balance) VALUES ('manual:cash', 'manual', '', 'Cash', 'bank', 5000)").run();
  const n = netWorth(db);
  assert.equal(n.tax.total, 35700 + 5000);
  assert.equal(n.netWorth, 195000);
  assert.equal(n.afterTax, 195000 - 40700);
});

test('a holding’s working adds up: shares × price × rate, and the tax in its parts', async () => {
  const { estimatedTax } = await import('../src/reports.js');
  const db = openDb(':memory:');
  saveHolding(db, { symbol: 'ACME', shares: 1000, label: 'ACME (RSUs)', taxMode: 'rsu102', costBasis: 100, incomeRate: 47 });
  db.prepare("UPDATE holdings SET price = 250, currency = 'USD', fx = 3.5, price_at = '2026-11-01T10:00:00Z' WHERE symbol = 'ACME'").run();
  db.prepare("UPDATE accounts SET balance = ? WHERE id = 'stock:ACME'").run(1000 * 250 * 3.5);
  const it = estimatedTax(db).items.find((x) => x.key === 'stock:ACME');
  const c = it.calc;
  assert.equal(c.value, c.shares * c.price * c.fx);
  assert.equal(c.grant, 1000 * 100 * 3.5);
  assert.equal(c.gain, c.value - c.grant);
  assert.equal(c.incomeTax, c.grant * 0.47);
  assert.equal(c.capitalTax, c.gain * 0.25);
  assert.equal(it.tax, c.incomeTax + c.capitalTax);
});

test('RSUs with several grants: each at its own price and its grant date’s dollar rate', async () => {
  const { estimatedTax } = await import('../src/reports.js');
  const db = openDb(':memory:');
  saveEsop(db, { sellable: 300, grantPrice: 90, lots: [
    { date: '2020-07-14', sellable: 100, unvested: 0, price: 60, lockedUntil: '2022-07-14' },
    { date: '2024-09-17', sellable: 200, unvested: 50, price: 105, lockedUntil: '2099-09-17' }] }, { symbol: 'ACME' });
  db.prepare("UPDATE holdings SET price = 200, currency = 'USD', fx = 3.5 WHERE symbol = 'ACME'").run();
  db.prepare("UPDATE accounts SET balance = ? WHERE id = 'stock:ACME'").run(300 * 200 * 3.5);
  // The dollar rate on each grant's date, from a stand-in for the market data (the day before if it was a holiday).
  const rates = { '2020-07-13': 3.2, '2024-09-16': 3.6 };
  const fakeFetch = async (url) => {
    const t1 = Number(/period2=(\d+)/.exec(url)[1]);
    const day = (s) => Date.parse(`${s}T21:00:00Z`) / 1000;
    const pts = Object.entries(rates).filter(([d]) => day(d) <= t1 && day(d) > t1 - 8 * 86400);
    return { ok: true, json: async () => ({ chart: { result: [{ timestamp: pts.map(([d]) => day(d)), indicators: { quote: [{ close: pts.map(([, v]) => v) }] } }] } }) };
  };
  assert.equal(await grantRates(db, { fetchImpl: fakeFetch }), 2);
  const c = estimatedTax(db).items.find((x) => x.key === 'stock:ACME').calc;
  assert.deepEqual(c.lots.map((l) => [l.date, l.fx, l.value]), [['2020-07-14', 3.2, 100 * 60 * 3.2], ['2024-09-17', 3.6, 200 * 105 * 3.6]]);
  assert.equal(c.grant, 100 * 60 * 3.2 + 200 * 105 * 3.6);
  assert.equal(c.gain, c.value - c.grant);
  // The next ESOP sync keeps the rates already found (no lookups again).
  saveEsop(db, { sellable: 300, grantPrice: 90, lots: [
    { date: '2020-07-14', sellable: 100, unvested: 0, price: 60 }, { date: '2024-09-17', sellable: 200, unvested: 50, price: 105 }] }, { symbol: 'ACME' });
  assert.equal(await grantRates(db, { fetchImpl: async () => { throw new Error('should not fetch'); } }), 0);
});

test('holdings: the last year\'s dividends set the yield; the plan taxes them yearly, RSUs too', async () => {
  const { potsFrom, drawdown } = await import('../src/drawdown.js');
  const { planBasics } = await import('../src/retire.js');
  const now = new Date('2026-11-20T12:00:00Z');
  const day = (s) => Date.parse(s) / 1000;
  // four quarterly dividends in the last year, one older (left out)
  const dividends = Object.fromEntries(['2025-09-01', '2025-12-08', '2026-03-09', '2026-06-08', '2026-09-08'].map((d, i) => [i, { amount: 0.25, date: day(d) }]));
  const fetchImpl = async (url) => (/ACME/.test(url)
    ? { ok: true, json: async () => ({ chart: { result: [{ meta: { regularMarketPrice: 200, currency: 'USD' }, events: { dividends } }] } }) }
    : { ok: true, json: async () => ({ chart: { result: [{ meta: { regularMarketPrice: 3.5, currency: 'ILS' } }] } }) });
  const db = openDb(':memory:');
  saveHolding(db, { symbol: 'ACME', shares: 1000, taxMode: 'rsu102', costBasis: 100 });
  await refreshHoldings(db, { fetchImpl, now });
  assert.equal(db.prepare('SELECT div_yield FROM holdings').get().div_yield, 1 / 200); // $1 a year on $200
  const [pot] = potsFrom(db, netWorth(db)).filter((p) => p.kind === 'rsu');
  assert.equal(pot.dividendDrag, 0.25 / 200);
  const b = planBasics({ age: 50, pensionAge: 60, until: 52, ret: 0.03, gainsTax: 0.25, pension: 0, bituachLeumi: false });
  const r = drawdown({ pots: [pot], b, monthly: 0, age: 50, startYear: 2027, ret: 0.03, rsuPerYear: 0 });
  assert.equal(Math.round(r.years[0].pots[pot.id]), Math.round(pot.value * (1 + 0.03 - 0.25 / 200)));
});
