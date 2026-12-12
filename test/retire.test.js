import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { PENSION_FACTOR, RENT_KEPT, capitalFrom, isLater, isProperty, lumpAt, lumpsAt, purchaseTax, incomeAt, incomeParts, loadIndices, needed, nestEgg, notWorkingCharge, planBasics, ratios, simulate, whereToRetire } from '../src/retire.js';

const json = (body, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => body });
const wb = (rows) => [{}, rows.map(([id, value]) => ({ country: { id, value: id }, value }))];

function fakeFetch({ whereNextDown = false } = {}) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    if (url.includes('getwherenext')) {
      if (whereNextDown) return json({}, false);
      return json({ data: [
        { country_code: 'il', country: 'Israel', region: 'Middle East', cost_index: 100 },
        { country_code: 'pt', country: 'Portugal', region: 'Europe', cost_index: 50 },
        { country_code: 'ch', country: 'Switzerland', region: 'Europe', cost_index: 150 },
      ] });
    }
    // PPP factor and exchange rate: price level = PPP / rate × 100
    if (url.includes('PA.NUS.PRVT.PP')) return json(wb([['IL', 4], ['PT', 0.6], ['TH', 10], ['1W', 1]]));
    if (url.includes('PA.NUS.FCRF')) return json(wb([['IL', 4], ['PT', 1], ['TH', 40], ['1W', 1]]));
    if (url.includes('/country?')) return json([{}, [['IL', 'Middle East & North Africa'], ['PT', 'Europe & Central Asia'], ['TH', 'East Asia & Pacific'], ['1W', 'Aggregates']]
      .map(([iso2Code, value]) => ({ iso2Code, region: { value } }))]);
    throw new Error(`unexpected ${url}`);
  };
  fn.calls = calls;
  return fn;
}

test('nest egg: 4% rule grossed up for tax (RetireWhere formula)', () => {
  assert.equal(nestEgg(10_000, 0.04, 0.25), 4_000_000);
  assert.equal(nestEgg(10_000, 0.04, 0), 3_000_000);
});

test('ratios: one source per pair, WhereNext first, World Bank fills the gaps', async () => {
  const db = openDb(':memory:');
  const idx = await loadIndices(db, { fetchImpl: fakeFetch() });
  const r = Object.fromEntries(ratios(idx).map((x) => [x.id, x]));
  assert.equal(r.PT.ratio, 0.5); // WhereNext wins over World Bank's 0.6
  assert.equal(r.PT.source, 'WhereNext');
  assert.equal(r.TH.ratio, 0.25); // only in World Bank: (10/40) / (4/4)
  assert.equal(r.TH.source, 'World Bank 2020');
  assert.equal(r.TH.region, 'East Asia & Pacific');
  assert.equal(r.IL, undefined); // home isn't a destination
  assert.equal(r['1W'], undefined); // aggregates ("World") dropped
});

test('indices are cached, and a dead source falls back to the other', async () => {
  const db = openDb(':memory:');
  const f = fakeFetch();
  await loadIndices(db, { fetchImpl: f, now: 1000 });
  await loadIndices(db, { fetchImpl: f, now: 2000 });
  assert.equal(f.calls.length, 4); // second call came from the cache
  const down = await loadIndices(openDb(':memory:'), { fetchImpl: fakeFetch({ whereNextDown: true }) });
  assert.equal(down.wherenext.length, 0);
  assert.equal(ratios(down).find((x) => x.id === 'PT').ratio, 0.6);
  assert.match(down.errors[0], /WhereNext/);
});

test('plan: savings until the pension, then the annuity; Israel and cheaper places', () => {
  const plan = { age: 50, pensionAge: 60, until: 90, ret: 0, gainsTax: 0.25, pension: 2_260_000, bituachLeumi: false };
  const b = planBasics(plan);
  assert.equal(b.annuity, 9000); // 2.26M ÷ 226 − 10% tax, no growth at 0% return
  assert.equal(b.pensionStart, 10);
  // 0% return: 10 years × 12 × 10k from savings, then 30 years × 12 × (10k − 9k)
  const r = whereToRetire({ monthly: 10_000, capital: 1_560_000, places: [{ id: 'PT', name: 'Portugal', ratio: 0.5 }, { id: 'CH', name: 'Switzerland', ratio: 1.5 }], plan });
  assert.equal(r.home.need, 1_200_000 + 360_000);
  assert.equal(r.home.funded, 1);
  assert.deepEqual(r.rows.map((x) => x.id), ['PT', 'CH']);
  assert.equal(r.rows[0].need, 600_000); // 5k/mo: 10 years of savings, then the pension covers it
  assert.equal(r.maxSpend, 10_000);
  assert.equal(r.rows[1].need, 1_800_000 + 30 * 12 * 6000);
  const sim = simulate({ capital: 1_560_000, monthly: 10_000, age: 50, b });
  assert.equal(sim.runsOut, null);
  assert.equal(sim.series.at(-1).age, 90);
  assert.equal(simulate({ capital: 1_000_000, monthly: 10_000, age: 50, b }).runsOut, 59);
});

test('capital: after tax on selling, less what is still owed; selling the home adds it', () => {
  const nw = {
    netWorth: 1_000_000, afterTax: 900_000, pension: 400_000,
    accounts: [{ id: 'x', kind: 'investment', balance: 700_000 }, { id: 'manual:apartment', kind: 'other', balance: 1_500_000 }],
    debts: [{ balance: 1_200_000 }],
  };
  const c = capitalFrom(nw);
  assert.equal(c.liquid, 700_000);
  assert.equal(c.property, 1_500_000);
  assert.equal(c.capital, 700_000 - 100_000 - 1_200_000); // owing more than you have liquid: negative
  assert.equal(capitalFrom(nw, { home: true }).capital, 900_000); // = after-tax net worth
  assert.equal(c.pension, 400_000);
});

test('age from birthdate turns over on the birthday', async () => {
  const { ageOn } = await import('../src/api.js');
  assert.equal(ageOn('1990-05-20', new Date('2026-05-19T12:00:00Z')), 35);
  assert.equal(ageOn('1990-05-20', new Date('2026-05-20T12:00:00Z')), 36);
  assert.equal(ageOn('1990-05-20', new Date('2026-08-01T12:00:00Z')), 36);
});

test('apartment: rent comes in from the keys, net of tax and a vacant month; living in it only helps in Israel', () => {
  const plan = { age: 50, pensionAge: 60, until: 60, ret: 0, gainsTax: 0.25, pension: 0, bituachLeumi: false };
  const rent = planBasics({ ...plan, apt: { mode: 'rent', rent: 8000, saves: 9000, start: 2, upkeep: 0, setup: 0 } });
  assert.equal(rent.homeIncome, 6600); // 8,000 × 90% × 11/12
  // 10 years at 10k: 2 years in full, then 8 years of 10k − 6.6k
  assert.equal(Math.round(needed(rent, 10_000)), 240_000 + 8 * 12 * 3400);
  const live = { ...plan, apt: { mode: 'live', rent: 8000, saves: 9000, start: 0, upkeep: 0, setup: 0 } };
  const r = whereToRetire({ monthly: 10_000, capital: 1_000_000, places: [{ id: 'PT', name: 'Portugal', ratio: 1 }], plan: live });
  assert.equal(r.home.need, 10 * 12 * 1000); // Israel: 9k rent saved
  assert.equal(r.rows[0].need, 10 * 12 * 3400); // abroad: rented out for 6.6k
});

test('apartment sale: rented out until the lock ends, then the money arrives; it cannot fund earlier years', () => {
  const plan = { age: 50, pensionAge: 60, until: 60, ret: 0, gainsTax: 0.25, pension: 0, bituachLeumi: false };
  const b = planBasics({ ...plan, apt: { mode: 'sell', rent: 8000, saves: 0, start: 2, sellAt: 7, value: 1_000_000, upkeep: 0, setup: 0, salePrice: 1_000_000 / 0.975 } });
  assert.equal(b.lumpAt, 7);
  // years 0-1: 10k from savings; 2-6: 3.4k after rent; year 7: sale covers 7-9 (102k) with plenty left
  assert.equal(Math.round(needed(b, 10_000)), 2 * 120_000 + 5 * 12 * 3400);
  const sim = simulate({ capital: 2 * 120_000 + 5 * 12 * 3400, monthly: 10_000, age: 50, b });
  assert.equal(sim.runsOut, null);
  assert.equal(sim.left, 1_000_000 - 3 * 120_000);
});

test('other income counts only while it lasts', () => {
  const b = planBasics({ age: 50, pensionAge: 60, until: 60, ret: 0, gainsTax: 0.25, pension: 0, bituachLeumi: false,
    incomes: [{ name: 'allowance', monthly: 4000, start: 0, end: 7 }] });
  // 7 years at 10k − 4k, then 3 years at the full 10k
  assert.equal(Math.round(needed(b, 10_000)), 7 * 12 * 6000 + 3 * 12 * 10_000);
});

test('apartment costs: upkeep comes off the rent, setup once at the keys, the sale after agent and lawyer', () => {
  const plan = { age: 50, pensionAge: 60, until: 60, ret: 0, gainsTax: 0.25, pension: 0, bituachLeumi: false };
  const b = planBasics({ ...plan, apt: { mode: 'sell', rent: 8000, saves: 0, start: 2, sellAt: 7, value: 1_000_000, upkeep: 500, setup: 30_000, salePrice: 3_000_000 } });
  assert.equal(b.homeIncome, 6100); // 8,000 × 90% × 11/12 − 500
  assert.equal(b.lump, 2_925_000); // 3M less 2.5%
  assert.deepEqual(b.lumps.map((l) => [l.at, l.amount]), [[2, -30_000], [7, 2_925_000]]);
  // years 0-1 in full, the setup at the keys, years 2-6 less the net rent; the sale covers the rest
  assert.equal(Math.round(needed(b, 10_000)), 2 * 120_000 + 30_000 + 5 * 12 * 3900);
  // living in it also costs upkeep
  assert.equal(planBasics({ ...plan, apt: { mode: 'live', rent: 0, saves: 9000, start: 0 } }).homeIncome, 8500);
});

test('other income can start later: it counts only from its start to its end', () => {
  const b = planBasics({ age: 50, pensionAge: 60, until: 60, ret: 0, gainsTax: 0.25, pension: 0, bituachLeumi: false,
    incomes: [{ name: 'old job pension', monthly: 4000, start: 3, end: 8 }] });
  // years 0-2 in full, 3-7 less 4k, 8-9 in full
  assert.equal(Math.round(needed(b, 10_000)), 3 * 120_000 + 5 * 12 * 6000 + 2 * 120_000);
});

test('part-year income: keys in July bring 6 months of rent that year', () => {
  const b = planBasics({ age: 50, until: 60, ret: 0, pension: 0, bituachLeumi: false, apt: { mode: 'rent', rent: 6000, start: 1.5, upkeep: 0, setup: 0 } });
  const full = 6000 * RENT_KEPT;
  assert.equal(incomeAt(b, 0), 0);
  assert.equal(Math.round(incomeAt(b, 1)), Math.round(full / 2));
  assert.equal(Math.round(incomeAt(b, 2)), Math.round(full));
  assert.deepEqual(incomeParts(b, 1).map((x) => x.months), [6]);
});

test('not working: you pay Bituach Leumi + health yourself, more once rent passes the free part', () => {
  assert.equal(notWorkingCharge(0), 266);
  assert.equal(notWorkingCharge(3000), 266);
  assert.equal(Math.round(notWorkingCharge(6000)), Math.round(6000 * 0.1209));
  assert.equal(notWorkingCharge(0, true), 123);
  const b = planBasics({ age: 60, pensionAge: 60, until: 70, ret: 0, pension: 0, bituachLeumi: false, notWorking: true });
  assert.equal(incomeAt(b, 0), -266);
  assert.equal(incomeAt(b, 7), -123); // from 67
  assert.equal(incomeParts(b, 0).at(-1).name, 'Bituach Leumi + health (you pay)');
});

test("a spouse's pension pays from the spouse's own pension age", () => {
  const base = { age: 50, pensionAge: 60, until: 90, ret: 0, pension: 0, bituachLeumi: false };
  const b = planBasics({ ...base, spouse: { pension: 452_000, age: 45 } });
  assert.equal(b.spouseStart, 15); // they turn 60 fifteen years in, five after you would
  assert.equal(b.spouseAnnuity, Math.round((452_000 / PENSION_FACTOR[60]) * 0.9));
  assert.equal(incomeAt(b, 14), 0);
  assert.equal(Math.round(incomeAt(b, 15)), b.spouseAnnuity);
  assert.equal(incomeParts(b, 15)[0].name, 'Spouse’s pension');
  assert.equal(planBasics(base).spouseAnnuity, 0);
});

test('only property is property: other money (a gift, cash) is savings to live on', () => {
  const nw = { netWorth: 3_000_000, afterTax: 3_000_000, pension: 0, debts: [],
    accounts: [{ id: 'manual:apartment', kind: 'other', balance: 1_000_000 }, { id: 'manual:property-x', kind: 'other', balance: 500_000 },
      { id: 'manual:abc', kind: 'other', name: 'A gift', balance: 1_500_000 }] };
  const c = capitalFrom(nw);
  assert.equal(c.property, 1_500_000);
  assert.equal(c.liquid, 1_500_000);
  assert.equal(isProperty(nw.accounts[2]), false);
});

test('money that arrives later is not savings yet; it joins the plan in the year it comes', () => {
  const nw = { netWorth: 1_640_000, afterTax: 1_640_000, pension: 0, debts: [],
    accounts: [{ id: 'b', kind: 'bank', balance: 1_000_000 }, { id: 'manual:g', kind: 'other', name: 'A gift', balance: 640_000, available_from: '2099-03-01' }] };
  const c = capitalFrom(nw);
  assert.equal(c.liquid, 1_000_000);
  assert.deepEqual(c.later, [{ id: 'manual:g', name: 'A gift', amount: 640_000, date: '2099-03-01' }]);
  assert.equal(isLater({ ...nw.accounts[1], available_from: '2000-01-01' }), false); // already arrived: savings
  const b = planBasics({ age: 50, until: 60, ret: 0, pension: 0, bituachLeumi: false, windfalls: [{ name: 'A gift', amount: 640_000, at: 4.2 }] });
  assert.equal(lumpAt(b, 4), 640_000);
  assert.deepEqual(lumpsAt(b, 4).map((l) => [l.what, l.name]), [['windfall', 'A gift']]);
  // it can't pay for the years before it arrives: years 0-3 from savings, then it covers 5⅓ of the last 6
  assert.equal(Math.round(needed(b, 10_000)), 4 * 120_000 + (6 * 120_000 - 640_000));
});

test('costs an average misses: a car every few years until 80, and insurance every month', () => {
  const b = planBasics({ age: 60, until: 90, ret: 0, pension: 0, bituachLeumi: false, car: { price: 100_000, every: 10, firstIn: 3, lastAge: 80 }, insurance: 500 });
  assert.deepEqual(b.lumps.filter((l) => l.what === 'car').map((l) => l.at), [3, 13]); // at 63 and 73; 83 is past 80
  assert.equal(lumpAt(b, 3), -100_000);
  assert.equal(incomeAt(b, 0), -500);
  assert.equal(incomeParts(b, 0).at(-1).name, 'Health & care insurance');
});

test('lines switched off stay listed but are left out of the plan', () => {
  const base = { age: 60, until: 70, ret: 0, pension: 0, bituachLeumi: false };
  const on = planBasics({ ...base, incomes: [{ name: 'Part-time', monthly: 3000, start: 0, end: 5 }], windfalls: [{ name: 'A gift', amount: 100_000, at: 2 }], car: { price: 50_000, every: 5, firstIn: 1, lastAge: 80 } });
  const off = planBasics({ ...base, incomes: [{ name: 'Part-time', monthly: 3000, start: 0, end: 5, off: true }], windfalls: [{ name: 'A gift', amount: 100_000, at: 2, off: true }], car: { price: 50_000, every: 5, firstIn: 1, lastAge: 80, off: true } });
  assert.equal(incomeAt(on, 0), 3000);
  assert.equal(incomeAt(off, 0), 0);
  assert.equal(lumpAt(on, 2), 100_000);
  assert.equal(lumpAt(off, 2), 0);
  assert.equal(lumpAt(on, 1), -50_000);
  assert.equal(lumpAt(off, 1), 0);
});

test('abroad: the old-age allowance only in a treaty country, and no Israeli not-working charge', () => {
  const plan = { age: 60, pensionAge: 60, until: 80, ret: 0, pension: 0, bituachLeumi: true, notWorking: true };
  const r = whereToRetire({ monthly: 10_000, capital: 0, places: [{ id: 'CZ', name: 'Czechia', ratio: 1 }, { id: 'PT', name: 'Portugal', ratio: 1 }], plan });
  const cz = r.abroadFor('CZ');
  const pt = r.abroadFor('PT');
  assert.equal(incomeAt(cz, 10), 1800); // at 70: the allowance, nothing to pay
  assert.equal(incomeAt(pt, 10), 0);
  assert.equal(incomeAt(r.basics, 0), -266); // at home you pay Bituach Leumi + health yourself
  assert.equal(incomeAt(cz, 0), 0);
  assert.ok(r.rows.find((x) => x.id === 'PT').need > r.rows.find((x) => x.id === 'CZ').need);
});

test('purchase tax on your only home, by bracket', () => {
  assert.equal(purchaseTax(1_500_000), 0);
  assert.equal(purchaseTax(2_000_000), Math.round((2_000_000 - 1_978_745) * 0.035));
  assert.equal(purchaseTax(3_150_000), Math.round((2_347_040 - 1_978_745) * 0.035 + (3_150_000 - 2_347_040) * 0.05));
});

test('sell & buy: rented out until it can be sold, then sold and another home bought, and no rent from then', () => {
  const apt = { mode: 'swap', rent: 5500, saves: 9000, start: 1, sellAt: 3, upkeep: 500, setup: 0, salePrice: 2_600_000, buyPrice: 3_150_000, buyCosts: 150_000 };
  const b = planBasics({ age: 45, until: 60, ret: 0, pension: 0, bituachLeumi: false, apt });
  assert.deepEqual(b.lumps.map((l) => [l.what, l.at, l.amount]), [['sale', 3, 2_535_000], ['buy', 3, -(3_150_000 + 150_000 + purchaseTax(3_150_000))]]);
  assert.equal(Math.round(incomeAt(b, 2)), Math.round(5500 * RENT_KEPT - 500)); // a tenant pays you
  assert.equal(incomeAt(b, 5), 9000 - 500); // your own rent, no longer paid
  assert.deepEqual(incomeParts(b, 5).map((x) => x.name), ['Own home: rent saved, less upkeep']);
  // Abroad you don't live in an Israeli home: it's simply sold.
  const r = whereToRetire({ monthly: 10_000, capital: 0, places: [{ id: 'PT', name: 'Portugal', ratio: 1 }], plan: { age: 45, until: 60, ret: 0, pension: 0, bituachLeumi: false, apt } });
  assert.equal(r.abroadFor('PT').homeMode, 'sell');
});
