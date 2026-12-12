import test from 'node:test';
import assert from 'node:assert/strict';
import { itemsFromOld, itemsToPlan, normalizeItems, netOf } from '../src/items.js';

const yearsTo = (iso) => Number(iso.slice(0, 4)) - 2027 + (Number(iso.slice(5, 7)) - 1) / 12;

test('items: one time and recurring, money in and out, become monthly amounts and one-offs', () => {
  const items = normalizeItems([
    { id: 'a', name: 'Allowance', dir: 'in', kind: 'recurring', every: 'month', amount: 3000, from: null, until: '2030-12-31' },
    { id: 'b', name: 'A bonus', dir: 'in', kind: 'once', amount: 72000, tax: 25, date: '2027-04-01' },
    { id: 'c', name: 'A new car', dir: 'out', kind: 'recurring', every: 10, amount: 120000, from: '2030-01-01', until: '2050-12-31' },
    { id: 'd', name: 'Insurance', dir: 'out', kind: 'recurring', every: 'month', amount: 800 },
    { id: 'e', name: 'Switched off', dir: 'in', kind: 'once', amount: 5000, date: '2028-01-01', off: true },
  ]);
  assert.equal(items.length, 5);
  const p = itemsToPlan(items, { yearsTo, years: 40 });
  assert.deepEqual(p.incomes.map((x) => [x.name, x.monthly, x.start]), [['Allowance', 3000, 0], ['Insurance', -800, 0]]);
  assert.deepEqual(p.windfalls.map((x) => [x.name, x.amount, x.at]), [['A bonus', 54000, 3 / 12], ['A new car', -120000, 3], ['A new car', -120000, 13], ['A new car', -120000, 23]]);
  assert.equal(netOf(items[1]), 54000);
});

test('items: the stress test leaves out money in more than 3 years away', () => {
  const items = normalizeItems([{ id: 'i', name: 'Inheritance', dir: 'in', kind: 'once', amount: 1.5e6, date: '2050-01-01' },
    { id: 's', name: 'Severance', dir: 'in', kind: 'once', amount: 1e5, date: '2027-05-01' }]);
  assert.deepEqual(itemsToPlan(items, { yearsTo, years: 40, stress: true }).windfalls.map((x) => x.name), ['Severance']);
});

test('items: made from the older settings (incomes, car, insurance, a future-dated account)', () => {
  const items = itemsFromOld({
    incomes: [{ name: 'Allowance', monthly: 3000, from: null, until: '2030-12-31' }, { name: 'A bonus', once: true, amount: 72000, date: '2027-04-01', tax: 21 }],
    carPrice: 120000, carEvery: 10, insurance: 800, birth: '1980-05-01', startYear: 2027, later: [{ id: 'manual:x', name: 'A gift', amount: 500000, date: '2040-01-01' }],
  });
  assert.deepEqual(items.map((x) => [x.name, x.dir, x.kind]), [['Allowance', 'in', 'recurring'], ['A bonus', 'in', 'once'], ['A gift', 'in', 'once'],
    ['Replacing the car', 'out', 'recurring'], ['Health & care insurance', 'out', 'recurring']]);
  assert.equal(items.find((x) => x.name === 'Replacing the car').until, '2060-12-31'); // until 80
});
