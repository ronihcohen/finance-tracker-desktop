import test from 'node:test';
import assert from 'node:assert/strict';
import { household } from './fixtures/household.js';
import { assetMix } from '../src/mix.js';

test('stocks vs cash: what each holding counts as, a fund’s track, and the cash goal', () => {
  const db = household();
  const today = new Date().toISOString().slice(0, 10);
  const add = db.prepare("INSERT INTO accounts (id, company, account_number, name, kind, currency, balance, balance_date, pension) VALUES (?, 'manual', '', ?, ?, 'ILS', ?, ?, 0)");
  add.run('manual:hishtalmut-1', 'Keren hishtalmut', 'investment', 400_000, today);
  add.run('manual:mm', 'קרן כספית שקלית', 'investment', 100_000, today);
  const pct = (m) => Object.fromEntries(m.groups.map((g) => [g.key, g.value]));
  let m = assetMix(db);
  // bank 300k → cash; brokerage 2.5M and the RSUs → stocks; the money-market fund → cash; the pension isn't counted.
  const rsu = 5000 * 250 * 3.6;
  assert.deepEqual(pct(m), { stocks: 2_500_000 + rsu + 400_000, bonds: 0, cash: 300_000 + 100_000 }, 'a keren hishtalmut with no track set counts as stocks');
  assert.equal(m.tracks[0].chosen, false);
  // Its track set to "general": half stocks, half bonds.
  m = assetMix(db, { track: { id: 'manual:hishtalmut-1', value: 'general' } });
  assert.deepEqual(pct(m), { stocks: 2_500_000 + rsu + 200_000, bonds: 200_000, cash: 400_000 });
  assert.equal(m.total, m.groups.reduce((t, g) => t + g.value, 0));
  assert.equal(Math.round(m.groups.reduce((t, g) => t + g.pct, 0)), 100);
  // The goal before the Retire plan has run: 24 months × the 12-month spending average (₪20k).
  // Cash and bonds both count: 400k cash + 200k bonds.
  assert.deepEqual([m.goal.basis, m.goal.months, m.goal.monthly, m.goal.target, m.goal.cash, m.goal.gap], ['spending', 24, 20_000, 480_000, 600_000, 0]);
  // With the Retire plan's max (₪30k): 24 × 30k = 720k, so 120k short.
  db.prepare("INSERT INTO settings (key, value) VALUES ('retire:lastMax', ?)").run(JSON.stringify({ monthly: 30_000, at: '2026-11-26', place: 'IL' }));
  m = assetMix(db);
  assert.deepEqual([m.goal.basis, m.goal.monthly, m.goal.target, m.goal.gap], ['retire', 30_000, 720_000, 120_000]);
  m = assetMix(db, { goalMonths: 12 });
  assert.deepEqual([m.goal.target, m.goal.gap, m.goal.pct], [360_000, 0, 100]);
});
