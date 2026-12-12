// The retire plan through the real API, on a made-up household: the most you can spend, the
// "Set to max" target, money in & out with their effects, abroad, and the stress test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { household, serve } from './fixtures/household.js';
import { spendVsMax } from '../public/spend-max.js';

const withApp = async (fn, opts) => {
  const s = await serve(household(opts));
  try { return await fn(s); } finally { await s.close(); }
};

test('max: the same whatever you spend now (it must not follow the slider)', () => withApp(async ({ retire }) => {
  const maxes = [];
  for (const monthly of [5_000, 15_000, 25_000, 40_000, 60_000]) maxes.push((await retire({ monthly })).sell.maxSpend);
  assert.equal(new Set(maxes).size, 1, `max moved with spending: ${maxes}`);
}));

test('max: spending the "Set to max" amount lasts; a little more runs out', () => withApp(async ({ retire }) => {
  const { maxSpend } = (await retire()).sell;
  const { target } = spendVsMax(0, maxSpend);
  assert.ok(target <= maxSpend && maxSpend - target < 50);
  assert.equal((await retire({ monthly: target })).sell.runsOut, null, 'the max must last');
  assert.notEqual((await retire({ monthly: maxSpend + 300 })).sell.runsOut, null, 'more than the max must run out');
}));

test('max: stable with a chosen RSU pace too', () => withApp(async ({ retire }) => {
  const a = (await retire({ rsu: 'need', monthly: 8_000 })).sell.maxSpend;
  const b = (await retire({ rsu: 'need', monthly: 30_000 })).sell.maxSpend;
  assert.equal(a, b);
}));

test('max abroad: in that country’s shekels; the same life at Israeli prices lasts up to it', () => withApp(async ({ retire }) => {
  const d = await retire({ place: 'PT' });
  const ratio = d.rows.find((r) => r.id === 'PT').ratio;
  const homeMax = d.sell.maxSpend / ratio; // what the slider shows (Israeli prices)
  const { target } = spendVsMax(0, homeMax);
  assert.equal((await retire({ place: 'PT', monthly: target })).sell.runsOut, null);
  assert.notEqual((await retire({ place: 'PT', monthly: Math.round(homeMax * 1.03) })).sell.runsOut, null);
}));

test('items: each one’s effect is exactly the change in the max when it’s switched', () => withApp(async ({ retire }) => {
  const d = await retire({ monthly: 10_000 });
  for (const it of d.plan.items) {
    const flipped = d.plan.items.map((x) => (x.id === it.id ? { ...x, off: !x.off } : x));
    const other = (await retire({ monthly: 10_000, items: JSON.stringify(flipped) })).sell.maxSpend;
    assert.equal(d.impact[it.id], d.sell.maxSpend - other, it.name);
    await retire({ items: JSON.stringify(d.plan.items) }); // put it back
  }
  assert.ok(d.impact['it-allow'] > 0 && d.impact['it-gift'] > 0, 'money in raises the max');
  assert.ok(d.impact['it-car'] < 0, 'a cost lowers it');
}));

test('items: one switched off is kept, left out of the plan, and shows what it would add', () => withApp(async ({ retire }) => {
  const on = await retire();
  const items = on.plan.items.map((x) => (x.id === 'it-allow' ? { ...x, off: true } : x));
  const off = await retire({ items: JSON.stringify(items) });
  assert.equal(off.plan.items.find((x) => x.id === 'it-allow').off, true, 'kept, marked off');
  assert.ok(off.sell.maxSpend < on.sell.maxSpend);
  assert.equal(off.impact['it-allow'], on.sell.maxSpend - off.sell.maxSpend, 'would add back what it took');
  assert.equal((await retire()).plan.items.find((x) => x.id === 'it-allow').off, true, 'saved on the server');
}));

test('items: a malformed list is cleaned, not saved as is', () => withApp(async ({ retire }) => {
  const d = await retire({ items: JSON.stringify([{ name: 'ok', dir: 'in', kind: 'once', amount: 1000, date: '2030-01-01' }, { name: '' }, { name: 'no date', kind: 'once', amount: 5 }, 42]) });
  assert.deepEqual(d.plan.items.map((x) => x.name), ['ok']);
}));

test('stress test: a lower max, and money in years away isn’t counted', () => withApp(async ({ retire }) => {
  const normal = await retire({ monthly: 10_000 });
  const stressed = await retire({ monthly: 10_000, stress: 1 });
  assert.ok(stressed.sell.maxSpend < normal.sell.maxSpend);
  assert.ok(!stressed.sell.years.some((y) => y.lumps.some((l) => l.name === 'A gift')), 'the far-off gift is left out');
  assert.ok(normal.sell.years.some((y) => y.lumps.some((l) => l.name === 'A gift')));
}));

test('a cost every N years lands in the plan every N years, until its end', () => withApp(async ({ retire }) => {
  const d = await retire();
  const years = d.sell.years.filter((y) => y.lumps.some((l) => l.name === 'A new car')).map((y) => y.year);
  const first = new Date().getUTCFullYear() + 3;
  assert.deepEqual(years, [first, first + 10, first + 20, first + 30]);
}));

test('sell & buy: a choice of its own, with its max; the sale and the purchase in the year it can be sold, then no rent', () => withApp(async ({ retire }) => {
  const d = await retire({ apt: 'swap', monthly: 12_000 });
  assert.ok(d.options.apt.swap.max > 0, 'its own max under the choice');
  assert.notEqual(d.options.best.apt, 'swap', 'not picked automatically: it’s a life decision');
  const y = d.sell.years.find((x) => x.lumps.some((l) => l.what === 'buy'));
  assert.ok(y, 'a purchase year');
  assert.deepEqual(y.lumps.filter((l) => ['sale', 'buy'].includes(l.what)).map((l) => l.what), ['sale', 'buy']);
  assert.equal(y.year, Number(d.plan.apt.sellFrom.slice(0, 4)), 'when it can be sold');
  const later = d.sell.years.find((x) => x.year === y.year + 2);
  assert.ok(later.parts.some((p) => p.name.startsWith('Own home')), 'no rent from then on');
  // Its outcome is the other choices' too: a different max than keeping it rented out.
  assert.notEqual((await retire({ apt: 'rent', monthly: 12_000 })).sell.maxSpend, d.sell.maxSpend);
}, { apartment: true }));

test('the cash goal on Savings uses the Retire plan’s max (at Israeli prices), not a stress test’s', () => withApp(async ({ retire, base }) => {
  const d = await retire({ monthly: 12_000 });
  const mix = await (await fetch(`${base}/api/mix`)).json();
  assert.equal(mix.goal.basis, 'retire');
  assert.equal(mix.goal.monthly, d.sell.maxSpend);
  await retire({ monthly: 12_000, stress: 1 });
  assert.equal((await (await fetch(`${base}/api/mix`)).json()).goal.monthly, d.sell.maxSpend, 'a stress test doesn’t replace it');
  const pt = await retire({ place: 'PT', monthly: 12_000 });
  const ratio = pt.rows.find((r) => r.id === 'PT').ratio;
  assert.equal((await (await fetch(`${base}/api/mix`)).json()).goal.monthly, Math.round(pt.sell.maxSpend / ratio), 'abroad: back at Israeli prices');
}));

test('cushion: on by default; its years are the cash goal’s months on Savings; switched off it’s out of the plan', () => withApp(async ({ retire, base }) => {
  const d = await retire({ monthly: 10_000 });
  assert.equal(d.sell.cushion.on, true);
  assert.equal(d.sell.cushion.years, 2);
  assert.ok(d.sell.pots.some((p) => p.id === 'cushion'));
  assert.ok(Number.isFinite(d.sell.cushion.impact));
  const three = await retire({ monthly: 10_000, cushionYears: 3 });
  assert.equal(three.sell.cushion.years, 3);
  assert.ok(three.sell.cushion.target > d.sell.cushion.target);
  assert.equal((await (await fetch(`${base}/api/mix`)).json()).goal.months, 36, 'the same goal on Savings');
  const off = await retire({ monthly: 10_000, cushion: 0 });
  assert.equal(off.sell.cushion.on, false);
  assert.ok(!off.sell.pots.some((p) => p.id === 'cushion'));
  assert.equal(off.sell.cushion.impact, three.sell.maxSpend - off.sell.maxSpend, 'its effect is the change in the max');
}));

test('investment gemel: hidden by default, and then not in the plan even if it was switched on', () => withApp(async ({ retire, base }) => {
  const d = await retire({ monthly: 12_000, gemel: JSON.stringify({ on: true }) });
  assert.equal(d.sell.gemel.shown, false);
  assert.equal(d.sell.gemel.settings.on, false, 'left out while hidden');
  assert.ok(!d.sell.years.some((y) => y.lumps.some((l) => l.what === 'gemel')));
  const put = await fetch(`${base}/api/settings/retire-extras`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ gemel: true }) });
  assert.deepEqual(await put.json(), { gemel: true });
  assert.equal((await retire({ monthly: 12_000 })).sell.gemel.shown, true);
}));

test('investment gemel: off by default; switched on, its effect is exactly the change in the max, and the annuity starts at 60', () => withApp(async ({ retire, base }) => {
  await fetch(`${base}/api/settings/retire-extras`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ gemel: true }) });
  const off = await retire({ monthly: 12_000, gemel: JSON.stringify({ on: false }) });
  assert.equal(off.sell.gemel.settings.on, false);
  const on = await retire({ monthly: 12_000, gemel: JSON.stringify({ ...off.sell.gemel.settings, on: true }) });
  assert.equal(on.sell.gemel.settings.on, true, 'saved');
  assert.equal(on.sell.gemel.impact, on.sell.maxSpend - off.sell.maxSpend);
  assert.equal(off.sell.gemel.impact, on.sell.gemel.impact, 'the same effect shown before switching it on');
  const acc = on.sell.gemel.accounts[0];
  assert.equal(acc.payAge, 60);
  const y = on.sell.years.find((x) => x.year === acc.payYear);
  assert.ok(y.parts.some((p) => p.name === 'Gemel annuity' && p.monthly > 0), 'annuity from its year');
  assert.ok(!on.sell.years.find((x) => x.year === acc.payYear - 1).parts.some((p) => p.name === 'Gemel annuity'), 'not before');
  await retire({ gemel: JSON.stringify({ ...on.sell.gemel.settings, on: false }) });
}));

test('odds: asked for on their own, from the plan (not a stress test), with the cushion both ways', () => withApp(async ({ retire }) => {
  const d = await retire({ monthly: 10_000 });
  const { odds } = await retire({ monthly: 10_000, odds: 1, stress: 1 });
  assert.equal(odds.n, 200);
  assert.equal(odds.maxes.length, 200);
  assert.equal(odds.other.length, 200);
  assert.equal(odds.cushionOn, d.sell.cushion.on);
  const median = odds.maxes[100];
  assert.ok(median > d.sell.maxSpend * 0.6 && median < d.sell.maxSpend * 1.4, `the middle market is near the steady plan (${median} vs ${d.sell.maxSpend})`);
  assert.ok(odds.maxes[20] < median, 'bad markets allow less');
  if (odds.singles.length) {
    assert.equal(odds.spread.length, 200);
    assert.ok(odds.spread[20] >= odds.maxes[20], 'single stocks swinging like the index: no worse in bad markets');
  } else assert.equal(odds.spread, null);
}));

test('stress test: the 2000s replayed; a lower max, and the plan says which years stocks are down', () => withApp(async ({ retire }) => {
  const normal = await retire({ monthly: 10_000 });
  const stressed = await retire({ monthly: 10_000, stress: 1 });
  assert.ok(stressed.sell.maxSpend < normal.sell.maxSpend);
  assert.equal(stressed.plan.ret, normal.plan.ret, 'the usual return after the 2000s');
  assert.ok(stressed.sell.years[1].down && stressed.sell.years[2].down && !normal.sell.years.some((y) => y.down));
}));
