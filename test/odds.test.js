// The chance the plan lasts: simulated markets, each path's max, and the stress test's 2000s.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ODDS, START_2000, chanceAt, marketPath, oddsFor, spendFor, stressPath } from '../src/odds.js';
import { planBasics } from '../src/retire.js';

test('market paths: the same number gives the same path; stocks centre on the return asked for', () => {
  const a = marketPath(3, { years: 40, ret: 0.03, idioIds: ['acme'] });
  assert.deepEqual(a, marketPath(3, { years: 40, ret: 0.03, idioIds: ['acme'] }));
  assert.notDeepEqual(a.stock, marketPath(4, { years: 40, ret: 0.03 }).stock);
  const years = Array.from({ length: 400 }, (_, i) => marketPath(i, { years: 50, ret: 0.03 }).stock).flat().sort((x, y) => x - y);
  const median = years[Math.floor(years.length / 2)];
  assert.ok(Math.abs(median - 0.03) < 0.01, `median ${median}`);
  const sd = Math.sqrt(years.reduce((t, x) => t + (Math.log(1 + x) - Math.log(1.03)) ** 2, 0) / years.length);
  assert.ok(Math.abs(sd - ODDS.stockVol) < 0.02, `swing ${sd}`);
  assert.ok(years.filter((x) => x < -0.3).length / years.length > 0.005, 'crashes happen');
});

test('chance and safe spend from the paths’ maxes', () => {
  const maxes = [10_000, 12_000, 15_000, 18_000, 20_000, 22_000, 25_000, 27_000, 30_000, 35_000];
  assert.equal(chanceAt(maxes, 20_000), 0.6);
  assert.equal(chanceAt(maxes, 9_000), 1);
  assert.equal(spendFor(maxes, 0.9), 12_000); // 9 of 10 paths last at 12k
  assert.equal(chanceAt(maxes, spendFor(maxes, 0.9)), 0.9);
});

test('stress path: 2000–2009 replayed, then the usual return', () => {
  const p = stressPath(15, 0.03);
  assert.deepEqual(p.stock.slice(0, 10), START_2000);
  assert.deepEqual(p.stock.slice(10), [0.03, 0.03, 0.03, 0.03, 0.03]);
  assert.ok(START_2000.slice(0, 3).reduce((x, r) => x * (1 + r), 1) < 0.6, 'down over 40% by 2002');
});

test('oddsFor: every path’s max, from worker threads, sorted; more saved means more to spend', async () => {
  const b = planBasics({ age: 55, pensionAge: 67, until: 90, ret: 0.03, pension: 0, bituachLeumi: false });
  const args = (v) => ({ pots: [{ id: 'cash', name: 'Cash', kind: 'cash', value: 100_000, basis: 100_000 }, { id: 'spy', name: 'S&P', kind: 'capital', asset: 'fund', value: v, basis: v }],
    payments: [], b, age: 55, startYear: 2027, ret: 0.03, rsuPerYear: 0 });
  const small = await oddsFor(args(2_000_000), { n: 12, hi: 10_000, threads: 3 });
  const big = await oddsFor(args(4_000_000), { n: 12, hi: 10_000, threads: 2 });
  assert.equal(small.length, 12);
  assert.deepEqual(small, [...small].sort((x, y) => x - y));
  assert.ok(small[0] > 0 && small.every((m, i) => big[i] > m), 'the same markets, so each path gives more');
  assert.deepEqual(small, await oddsFor(args(2_000_000), { n: 12, hi: 10_000, threads: 4 }), 'however the work is split');
});
