import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGrants, summarize } from '../src/esop.js';
import { openDb } from '../src/db.js';
import { saveEsop } from '../src/holdings.js';

test('esop: grants found in whatever JSON the portal sent; weighted grant price over sellable shares', () => {
  const payloads = [
    { url: 'x/user', body: { name: 'someone' } },
    { url: 'x/grants', body: { data: { grants: [
      { grantNumber: 'A1', grantDate: '2021-09-01T00:00:00', grantedAmount: 400, vestedAmount: 400, sellableAmount: 400, unvestedAmount: 0, fairMarketValue: '135.50', exercisePrice: 0 },
      { grantNumber: 'B2', grantDate: '2024-03-01T00:00:00', grantedAmount: 600, vestedAmount: 300, sellableAmount: 300, unvestedAmount: 300, fairMarketValue: 140, exercisePrice: 0 },
    ] } } },
    { url: 'x/grants-again', body: [{ grantNumber: 'A1', sellableAmount: 400, grantedAmount: 400 }] }, // same grant twice
  ];
  const g = parseGrants(payloads);
  assert.equal(g.length, 2);
  assert.deepEqual(g.map((x) => [x.id, x.date, x.sellable, x.unvested, x.price, x.exercise]), [['A1', '2021-09-01', 400, 0, 135.5, 0], ['B2', '2024-03-01', 300, 300, 140, 0]]);
  const s = summarize(g);
  assert.equal(s.sellable, 700);
  assert.equal(s.unvested, 300);
  assert.equal(s.grantPrice, Math.round(((400 * 135.5 + 300 * 140) / 700) * 10000) / 10000);
});

test('esop: no price in the data — sellable from the table rows, price unknown', () => {
  const s = summarize([], [{ sellable: 1000 }, { sellable: 500 }]);
  assert.equal(s.sellable, 1500);
  assert.equal(s.grantPrice, null);
});

test('esop: updates the RSU holding, keeps an entered grant price when ESOP has none', () => {
  const db = openDb(':memory:');
  saveEsop(db, { sellable: 1500, grantPrice: null }, { symbol: 'ACME' });
  let h = db.prepare("SELECT * FROM holdings WHERE symbol = 'ACME'").get();
  assert.equal(h.shares, 1500);
  assert.equal(h.tax_mode, 'rsu102');
  assert.equal(h.cost_basis, null);
  db.prepare("UPDATE holdings SET cost_basis = 120 WHERE symbol = 'ACME'").run();
  saveEsop(db, { sellable: 2000, grantPrice: null }, { symbol: 'ACME' });
  h = db.prepare("SELECT * FROM holdings WHERE symbol = 'ACME'").get();
  assert.equal(h.shares, 2000);
  assert.equal(h.cost_basis, 120);
  saveEsop(db, { sellable: 2000, grantPrice: 137.25 }, { symbol: 'ACME' });
  assert.equal(db.prepare("SELECT cost_basis FROM holdings WHERE symbol = 'ACME'").get().cost_basis, 137.25);
});

test('esop: the portal’s grants list — vested is sellable, averagePrice is the grant price', () => {
  const row = (grantId, grantQty, vestedQty, unvestedQty, soldQty, averagePrice, endOfBlockingPeriod) => ({
    allocationTypeName: 'RSU', grantId, grantDate: '2023-02-14T00:00:00', grantQty, vestedQty, unvestedQty, soldQty, terminatedQty: 0,
    averagePrice, exercisePrice: 0, curCode: 'USD', taxTypeName: '102 Capital Gains', vestedValue: 1, unvestedValue: 2, endOfBlockingPeriod });
  const payloads = [
    { url: 'https://esop/api/v1/Summaries/Get', body: { data: { companies: [{ vestedQty: 999 }] } } },
    { url: 'https://esop/api/v1/Optionee/Grants/Get', body: { status: 'ok', data: [row('1', 400, 100, 300, 0, 200, '2026-02-14T00:00:00'), row('2', 1000, 500, 0, 500, 50, '2020-06-15T00:00:00')] } },
  ];
  const g = parseGrants(payloads);
  assert.equal(g.length, 2);
  const s = summarize(g);
  assert.equal(s.sellable, 600);
  assert.equal(s.unvested, 300);
  assert.equal(s.grantPrice, 75); // (100 × 200 + 500 × 50) / 600
  assert.deepEqual(s.lots.map((l) => [l.sellable, l.price, l.lockedUntil]), [[100, 200, '2026-02-14'], [500, 50, '2020-06-15']]);
});
