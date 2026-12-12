import test from 'node:test';
import assert from 'node:assert/strict';
import { CREDITS, RSU_WITHHOLD, drawdown, incomeTax, pensionTax, potsFrom, setAside, steps, suggest, surtax } from '../src/drawdown.js';
import { planBasics } from '../src/retire.js';

test('income tax: brackets, then credit points', () => {
  assert.equal(incomeTax(0), 0);
  assert.equal(Math.round(incomeTax(84_120)), 1_878); // 8,412 − 6,534 credits
  assert.equal(Math.round(incomeTax(269_280) + CREDITS), 51_551); // 8,412 + 5,124 + 14,616 + 23,398.8
  // the top: 50% at the margin
  assert.equal(Math.round(incomeTax(1_000_001) - incomeTax(1_000_000)), 1);
});

const basics = () => planBasics({ age: 50, pensionAge: 60, until: 60, ret: 0, gainsTax: 0.25, pension: 0, bituachLeumi: false });

test('drawdown: cash first, then the cheapest to sell; tax-free last', () => {
  const pots = [
    { id: 'cash', name: 'Cash', kind: 'cash', value: 100_000, basis: 100_000 },
    { id: 'sec', name: 'Securities', kind: 'capital', value: 500_000, basis: 400_000 },
    { id: 'kh', name: 'Hishtalmut', kind: 'free', value: 500_000, basis: 500_000 },
  ];
  const r = drawdown({ pots, b: basics(), monthly: 8_000, age: 50, startYear: 2027, ret: 0 }); // 960k over 10 years, 1.1M to draw on
  const order = steps(r).map((s) => s.id);
  assert.deepEqual(order, ['cash', 'sec', 'kh']);
  assert.equal(r.years[0].sales[0].id, 'cash');
  // 20% of the securities is gain: 25% of that = 5% tax on what's sold
  const sec = steps(r).find((s) => s.id === 'sec');
  assert.ok(Math.abs(sec.rate - 0.05) < 0.001);
  assert.equal(r.runsOut, null);
});

test('drawdown: spreading RSUs over the low brackets costs far less than selling at once', () => {
  const pots = [{ id: 'rsu', name: 'RSU', kind: 'rsu', value: 1_000_000, basis: 0, salaryPart: 1_000_000 }];
  const slow = drawdown({ pots, b: basics(), monthly: 5_000, age: 50, startYear: 2027, ret: 0, rsuPerYear: 269_280 });
  const fast = drawdown({ pots, b: basics(), monthly: 5_000, age: 50, startYear: 2027, ret: 0, rsuPerYear: Infinity });
  assert.ok(slow.totalTax < fast.totalTax * 0.6, `${slow.totalTax} vs ${fast.totalTax}`);
  assert.equal(slow.years[0].sales[0].gross, 269_280); // one bracket-full in the first year
  // what isn't spent yet goes to the index fund, not lost
  assert.ok(slow.years[0].left > 0);
  const s = suggest({ pots, payments: [], b: basics(), monthly: 5_000, age: 50, startYear: 2027, ret: 0 });
  assert.equal(s.best, 'need'); // with nothing else to sell, selling only what each year needs keeps it in the lowest brackets
});

test('drawdown: scheduled payments come out in their year; a shortfall says when', () => {
  const pots = [{ id: 'cash', name: 'Cash', kind: 'cash', value: 300_000, basis: 300_000 }];
  const r = drawdown({ pots, payments: [{ t: 1, amount: 200_000 }], b: basics(), monthly: 5_000, age: 50, startYear: 2027, ret: 0 });
  assert.equal(r.years[1].paid, 200_000);
  assert.equal(r.runsOut, 51); // 60k + 260k > 300k in the second year
});

test('drawdown: each holding is its own pot, and the ones below cost are sold first', async () => {
  const { openDb } = await import('../src/db.js');
  const { potsFrom } = await import('../src/drawdown.js');
  const db = openDb(':memory:');
  db.prepare("INSERT INTO accounts (id, company, account_number, name, kind, currency, balance) VALUES ('ibkr:portfolio', 'ibkr', 'portfolio', 'IBKR', 'investment', 'ILS', 3100)").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('portfolio:ibkr', ?)").run(JSON.stringify({ accountId: 'ibkr:portfolio', base: 'USD', cash: 100, holdings: [
    { symbol: 'WIN', name: 'WINNER', value: 2000, gain: 1000 }, { symbol: 'LOSE', name: 'LOSER', value: 1000, gain: -500 }] }));
  const nw = { accounts: [{ id: 'ibkr:portfolio', kind: 'investment', balance: 3100 }], debts: [] };
  const pots = potsFrom(db, nw);
  assert.deepEqual(pots.map((p) => [p.id, p.short, p.kind, p.value, p.basis]), [
    ['cash', undefined, 'cash', 0, 0], // no bank account here
    ['portfolio:ibkr:WIN', 'WIN', 'capital', 2000, 1000], ['portfolio:ibkr:LOSE', 'LOSE', 'capital', 1000, 1500], ['portfolio:ibkr:cash', 'IBKR cash', 'cash', 100, 100]]);
  const r = drawdown({ pots, b: basics(), monthly: 100, age: 50, startYear: 2027, ret: 0 });
  // year 1 needs 1,200: the cash (100), the one below cost in full (1,000, no tax), then a little of the winner
  assert.deepEqual(r.years[0].sales.map((x) => x.id), ['portfolio:ibkr:cash', 'portfolio:ibkr:LOSE', 'portfolio:ibkr:WIN']);
  assert.equal(r.years[0].sales[1].gross, 1000);
  assert.ok(r.years[0].sales[2].gross < 150);
});

test('sell order: least tax, bonds first, keep IBKR last, or my own', async () => {
  const { sellOrder, assetClass } = await import('../src/drawdown.js');
  const pots = [
    { id: 'fund1', kind: 'capital', accountId: 'beinleumi:portfolio', value: 100, basis: 95, asset: 'fund' },
    { id: 'bond', kind: 'capital', accountId: 'beinleumi:portfolio', value: 100, basis: 99, asset: 'bond' },
    { id: 'stock1', kind: 'capital', accountId: 'ibkr:portfolio', value: 100, basis: 150, asset: 'stock' },
    { id: 'acme', kind: 'rsu', value: 100, basis: 0 },
  ];
  // the full order: the index fund (from RSU sales) first, taxable holdings, then the RSUs
  assert.deepEqual(sellOrder(pots, 'tax'), ['index', 'stock1', 'bond', 'fund1', 'acme']);
  assert.deepEqual(sellOrder(pots, 'bonds'), ['index', 'bond', 'fund1', 'stock1', 'acme']);
  assert.deepEqual(sellOrder(pots, 'keepIbkr'), ['index', 'bond', 'fund1', 'stock1', 'acme']);
  // your own order, ACME included; anything you didn't place keeps its usual spot
  assert.deepEqual(sellOrder(pots, 'custom', ['acme', 'fund1', 'index', 'bond', 'stock1']), ['acme', 'fund1', 'index', 'bond', 'stock1']);
  assert.deepEqual(sellOrder(pots, 'custom', ['fund1', 'stock1']), ['index', 'fund1', 'bond', 'stock1', 'acme']);
  assert.equal(assetClass({ name: 'תכלית תל בונד' }), 'bond');
  assert.equal(assetClass({ name: 'VANGUARD S&P 500 UCITS ETF', symbol: 'VUSA LN' }), 'fund');
  assert.equal(assetClass({ name: 'ACME CORP', symbol: 'ACME' }), 'stock');
});

test('drawdown: with ACME "as needed" and placed first in the order, it is what gets sold', () => {
  const pots = [
    { id: 'acme', name: 'ACME', kind: 'rsu', value: 1_000_000, basis: 0, salaryPart: 500_000 },
    { id: 'bond', name: 'Bond', kind: 'capital', value: 500_000, basis: 495_000 },
  ];
  const first = drawdown({ pots, b: basics(), monthly: 10_000, age: 50, startYear: 2027, ret: 0, rsuPerYear: 0, order: ['acme', 'bond'] });
  assert.deepEqual(first.years[0].sales.map((x) => x.id), ['acme']);
  const last = drawdown({ pots, b: basics(), monthly: 10_000, age: 50, startYear: 2027, ret: 0, rsuPerYear: 0, order: ['bond', 'acme'] });
  assert.deepEqual(last.years[0].sales.map((x) => x.id), ['bond']);
});

test('savings and other money (not property) are cash in the plan', async () => {
  const { openDb } = await import('../src/db.js');
  const { netWorth } = await import('../src/reports.js');
  const db = openDb(':memory:');
  const add = db.prepare("INSERT INTO accounts (id, company, account_number, name, kind, currency, balance, balance_date) VALUES (?, 'manual', '', ?, ?, 'ILS', ?, '2026-11-01')");
  add.run('manual:apartment', 'New apartment', 'other', 1_000_000);
  add.run('manual:inh', 'A gift', 'other', 640_000);
  add.run('manual:pik', 'Pikadon', 'savings', 50_000);
  const pots = potsFrom(db, netWorth(db));
  assert.deepEqual(pots.filter((p) => p.id.startsWith('manual:')).map((p) => [p.id, p.kind, p.value]), [['manual:inh', 'cash', 640_000], ['manual:pik', 'cash', 50_000]]);
});

test('cash keeps up with inflation only; taxable investments lose the yearly dividend tax', async () => {
  const { DIVIDEND_TAX_DRAG } = await import('../src/retire.js');
  const b = planBasics({ age: 60, until: 62, ret: 0.03, pension: 0, bituachLeumi: false });
  const pots = [{ id: 'cash', kind: 'cash', value: 1000, basis: 1000 }, { id: 'f', kind: 'capital', value: 1000, basis: 1000 }, { id: 'h', kind: 'free', value: 1000, basis: 1000 }];
  const r = drawdown({ pots, b, monthly: 0, age: 60, startYear: 2027, ret: 0.03 });
  const y0 = r.years[0].pots;
  assert.equal(y0.cash, 1000);
  assert.equal(y0.f, Math.round(1000 * (1 + 0.03 - DIVIDEND_TAX_DRAG)));
  assert.equal(y0.h, 1030);
});

// The investment gemel (קופת גמל להשקעה): made-up amounts.
const gemelPlan = (over = {}) => ({ fee: 0, accounts: [{ id: 'gemel-me', name: 'Investment gemel', deposits: { 0: 100_000, 1: 100_000 }, payT: 5, factor: 200, ...over }] });
const gb = () => planBasics({ age: 55, pensionAge: 67, until: 70, ret: 0, gainsTax: 0.25, pension: 0, bituachLeumi: false });

test('gemel: deposits come from cash, grow, and at the payout age become a tax-free annuity of balance ÷ factor', () => {
  const pots = [{ id: 'cash', name: 'Cash', kind: 'cash', value: 1_000_000, basis: 1_000_000 }];
  const r = drawdown({ pots, b: gb(), monthly: 5_000, age: 55, startYear: 2027, ret: 0.04, gemel: gemelPlan() });
  assert.deepEqual(r.years.slice(0, 3).map((y) => Math.round(-(y.lumps.find((l) => l.what === 'gemel')?.amount ?? 0)) || 0), [100_000, 100_000, 0]);
  const before = r.years[4].pots['gemel-me']; // after year 4's growth: what's there at the start of year 5
  assert.ok(before > 200_000, 'it grew');
  assert.equal(r.years[5].pots['gemel-me'], 0, 'all of it bought the annuity');
  const ann = r.years[5].parts.find((p) => p.name === 'Gemel annuity');
  assert.ok(Math.abs(ann.monthly - before / 200) < 1, `${ann.monthly} vs ${before / 200}`);
  assert.ok(r.years.slice(5).every((y) => y.parts.some((p) => p.name === 'Gemel annuity')), 'paid every year after');
  assert.equal(r.totalTax, 0, 'cash in, annuity out: no tax anywhere');
  assert.equal(r.gemel[0].deposited, 200_000);
});

test('gemel: spending comes first, and it is the last pot sold (a lump sum pays 25% of the gain)', () => {
  // Only enough for a little over two years of spending besides the gemel.
  const pots = [{ id: 'cash', name: 'Cash', kind: 'cash', value: 300_000, basis: 300_000 }, { id: 'kh', name: 'Hishtalmut', kind: 'free', value: 50_000, basis: 50_000 }];
  const r = drawdown({ pots, b: gb(), monthly: 10_000, age: 55, startYear: 2027, ret: 0.03, gemel: gemelPlan() });
  // Year 1: 120k spent, 100k in, 80k left; year 2 needs all of that and more for spending: no deposit.
  assert.equal(r.gemel[0].deposited, 100_000, 'a deposit never takes what spending needs');
  const firstGemelSale = r.years.findIndex((y) => y.sales.some((s) => s.id === 'gemel-me'));
  const lastKh = r.years.findLastIndex((y) => y.sales.some((s) => s.id === 'kh'));
  const ids = r.years[firstGemelSale].sales.map((x) => x.id);
  assert.ok(firstGemelSale > lastKh || (firstGemelSale === lastKh && ids.indexOf('kh') < ids.indexOf('gemel-me')), 'the keren hishtalmut goes before the gemel');
  const sale = r.years[firstGemelSale].sales.find((s) => s.id === 'gemel-me');
  assert.ok(sale.tax > 0 && sale.tax < 0.25 * sale.gross, 'taxed on the gain only');
});

test('gemel: money already in it starts the pot; setting the same aside from investments moves no tax', () => {
  const pots = [{ id: 'a', name: 'A', kind: 'capital', value: 300_000, basis: 150_000 }, { id: 'b', name: 'B', kind: 'capital', value: 100_000, basis: 100_000 }, { id: 'c', name: 'Cash', kind: 'cash', value: 50_000, basis: 50_000 }];
  const left = setAside(pots, 200_000);
  // B first (no gain): all 100k; then 100k of A (half gain): 50k of gain, 12.5k tax from cash.
  assert.deepEqual(left.map((p) => [Math.round(p.value), Math.round(p.basis)]), [[200_000, 100_000], [0, 0], [37_500, 37_500]], 'the smallest gain first; the tax from cash');
  assert.equal(left.tax, 12_500);
  const withLoss = setAside([{ id: 'l', name: 'L', kind: 'capital', value: 50_000, basis: 60_000 }, ...pots], 150_000);
  assert.equal(withLoss.tax, 0, 'the loss on L first, then B with no gain: no tax');
  const r = drawdown({ pots: [{ id: 'c', name: 'Cash', kind: 'cash', value: 500_000, basis: 500_000 }], b: gb(), monthly: 5_000, age: 55, startYear: 2027, ret: 0, gemel: gemelPlan({ deposits: {}, start: 200_000 }) });
  assert.equal(r.years[0].pots['gemel-me'], 200_000);
  assert.equal(Math.round(r.years[5].parts.find((p) => p.name === 'Gemel annuity').monthly), 1_000, '200k ÷ 200');
});

test('gemel: kept for the annuity it is sold after the RSUs; otherwise before them', () => {
  const pots = [{ id: 'c', name: 'Cash', kind: 'cash', value: 100_000, basis: 100_000 }, { id: 'rsu', name: 'RSU', kind: 'rsu', value: 400_000, basis: 0, salaryPart: 400_000 }];
  const run = (keep) => drawdown({ pots, b: gb(), monthly: 10_000, age: 55, startYear: 2027, ret: 0, rsuPerYear: 0, gemel: { ...gemelPlan({ deposits: {}, start: 300_000 }), keep } });
  const first = (r, id) => r.years.findIndex((y) => y.sales.some((s) => s.id === id));
  const kept = run(true);
  assert.ok(first(kept, 'rsu') === 0 && first(kept, 'gemel-me') > first(kept, 'rsu'), 'the RSUs pay first; the gemel only once they are gone');
  const used = run(false);
  assert.ok(first(used, 'gemel-me') === 0 && first(used, 'rsu') > first(used, 'gemel-me'), 'the gemel before the RSUs');
});

test('gemel: an annuity in stages: a share at the first age, the rest later, each at its factor', () => {
  const r = drawdown({ pots: [{ id: 'c', name: 'Cash', kind: 'cash', value: 500_000, basis: 500_000 }], b: gb(), monthly: 5_000, age: 55, startYear: 2027, ret: 0,
    gemel: gemelPlan({ deposits: {}, start: 200_000, payouts: [{ t: 5, part: 0.5, factor: 200 }, { t: 8, part: 1, factor: 100 }] }) });
  const ann = (t) => Math.round(r.years[t].parts.find((p) => p.name === 'Gemel annuity')?.monthly ?? 0);
  assert.equal(r.years[5].pots['gemel-me'], 100_000, 'half stays liquid');
  assert.deepEqual([ann(4), ann(5), ann(7), ann(8)], [0, 500, 500, 1_500], '100k ÷ 200, then + 100k ÷ 100');
  assert.equal(r.years[8].pots['gemel-me'], 0);
});

test('surtax: 3% above the line on the capital part, and 2% more on capital income above it', () => {
  assert.equal(surtax(500_000, 0), 0);
  assert.equal(Math.round(surtax(0, 1_000_000)), 13_922); // 5% of 278,440
  assert.equal(Math.round(surtax(800_000, 100_000)), 3_000); // all of it above the line once with the salary: 3%, capital alone under it
  // selling all the RSUs in one year: 25% of the gain plus the surtax on it
  const pots = [{ id: 'rsu', name: 'RSU', kind: 'rsu', value: 2_000_000, basis: 0, salaryPart: 0 }];
  const r = drawdown({ pots, b: basics(), monthly: 5_000, age: 50, startYear: 2027, ret: 0, rsuPerYear: Infinity });
  assert.equal(Math.round(r.years[0].sales[0].tax), 500_000 + Math.round(surtax(0, 2_000_000)));
});

test('pension: taxed as income; the קיבוע זכויות exemption only from 67', () => {
  assert.deepEqual(pensionTax(120_000, 64, 2030), { taxable: 120_000, tax: incomeTax(120_000) });
  const at67 = pensionTax(120_000, 67, 2030); // 67% of the ₪9,430 ceiling is exempt
  assert.equal(Math.round(at67.taxable), Math.round(120_000 - 12 * 9_430 * 0.67));
  assert.ok(pensionTax(120_000, 67, 2026).taxable > at67.taxable, 'a smaller share exempt in 2026');
});

test('drawdown: the pension pays its tax, and the RSUs\' salary part is taxed on top of it', () => {
  const withPension = planBasics({ age: 62, pensionAge: 62, until: 66, ret: 0, gainsTax: 0.25, pension: 2_000_000, bituachLeumi: false });
  const pots = [{ id: 'rsu', name: 'RSU', kind: 'rsu', value: 1_000_000, basis: 0, salaryPart: 1_000_000 }];
  // the yearly cap is the top of the bracket for all taxable income: the pension takes part of it
  const run = (b) => drawdown({ pots, b, monthly: 3_000, age: 62, startYear: 2030, ret: 0, rsuPerYear: 300_000 });
  const a = run(withPension);
  const y = a.years[0];
  const own = y.parts.find((x) => x.name === 'Pension').monthly * 12;
  assert.ok(own > 0);
  assert.equal(Math.round(y.pensionTax), Math.round(incomeTax(own)), 'before 67, no exemption');
  const rsuTax = y.sales.find((x) => x.id === 'rsu').tax;
  assert.equal(Math.round(y.sales.find((x) => x.id === 'rsu').gross), Math.round(300_000 - own));
  assert.equal(Math.round(rsuTax), Math.round(incomeTax(300_000) - incomeTax(own)));
  const b = run(planBasics({ age: 62, pensionAge: 62, until: 66, ret: 0, gainsTax: 0.25, pension: 0, bituachLeumi: false }));
  const alone = b.years[0].sales.find((x) => x.id === 'rsu');
  assert.ok(rsuTax / (300_000 - own) > alone.tax / alone.gross, 'a higher rate with the pension under it');
});

test('RSU sales: the trustee withholds the top rate; the difference comes back with next year\'s return', () => {
  const pots = [
    { id: 'cash', name: 'Cash', kind: 'cash', value: 0, basis: 0 },
    { id: 'rsu', name: 'RSU', kind: 'rsu', value: 1_000_000, basis: 0, salaryPart: 400_000 },
  ];
  const b = basics();
  const r = drawdown({ pots, b, monthly: 0, age: 50, startYear: 2027, ret: 0, rsuPerYear: 100_000 });
  const [y0, y1] = r.years;
  const sale = y0.sales.find((x) => x.id === 'rsu');
  assert.equal(Math.round(sale.gross), 250_000); // 100k salary part at 40%
  const held = RSU_WITHHOLD.salary * 100_000 + RSU_WITHHOLD.capital * 150_000;
  assert.equal(Math.round(sale.tax), Math.round(incomeTax(100_000) + 0.25 * 150_000), 'the real tax is the brackets');
  const back = y1.lumps.find((l) => l.what === 'settle');
  assert.equal(Math.round(back.amount), Math.round(held - sale.tax));
  assert.match(back.name, /refund/);
  // with a reduced-rate certificate (withholding = the real tax) nothing is left to settle
  const cert = drawdown({ pots, b, monthly: 0, age: 50, startYear: 2027, ret: 0, rsuPerYear: 100_000, withhold: false });
  assert.equal(cert.years[1].lumps.some((l) => l.what === 'settle'), false);
});

// The cushion: a few years of spending kept in bonds and cash, spent when stocks are down.
const cushionPots = () => [
  { id: 'cash', name: 'Cash', kind: 'cash', value: 50_000, basis: 50_000 },
  { id: 'bond', name: 'Gov bond', kind: 'capital', value: 30_000, basis: 30_000, asset: 'bond' },
  { id: 'spy', name: 'S&P 500', kind: 'capital', value: 3_000_000, basis: 2_000_000, asset: 'fund' },
];
const cbasics = () => planBasics({ age: 50, pensionAge: 67, until: 80, ret: 0.03, pension: 0, bituachLeumi: false });

test('isSafe: cash, bonds, a money-market fund and a bonds or cash track; not stocks', async () => {
  const { isSafe } = await import('../src/drawdown.js');
  assert.ok(isSafe({ kind: 'cash' }) && isSafe({ kind: 'capital', asset: 'bond' }) && isSafe({ kind: 'capital', name: 'קרן כספית שקלית' }) && isSafe({ kind: 'free', safe: true }));
  assert.ok(!isSafe({ kind: 'capital', asset: 'fund', name: 'S&P 500' }) && !isSafe({ kind: 'rsu' }) && !isSafe({ kind: 'free' }));
});

test('cushion: set up from stocks before the start, to the first years’ spending; what is safe already counts', () => {
  const r = drawdown({ pots: cushionPots(), b: cbasics(), monthly: 10_000, age: 50, startYear: 2027, ret: 0.03, cushion: { years: 2, ret: 0.01 } });
  assert.equal(r.cushion.target, 240_000);
  assert.equal(r.cushion.safe, 80_000, 'cash and the bond');
  assert.equal(r.cushion.bought, 160_000);
  assert.ok(r.years[0].sales.some((s) => s.id === 'spy'));
  // In steady markets it's kept: spending comes from stocks, the safe money stays at the target.
  for (const y of r.years.slice(1, 10)) {
    const safe = y.sales.filter((s) => s.id !== 'spy').reduce((t, s) => t + s.gross, 0);
    assert.ok(safe < 10_000, `${y.year}: only what it earned beyond the target (${Math.round(safe)})`);
    assert.ok(y.cushion >= 239_000, `${y.year}: ${y.cushion}`);
  }
});

test('cushion: when stocks are down, spending comes from it for its years, and stocks are sold only after', () => {
  // A market that falls 25% in the first year and takes a few years to make it up.
  const stock = [-0.25, -0.05, 0.15, 0.15, 0.10, ...Array(30).fill(0.03)];
  const path = { stock, bond: Array(35).fill(0.01) };
  const r = drawdown({ pots: cushionPots(), b: cbasics(), monthly: 10_000, age: 50, startYear: 2027, ret: 0.03, cushion: { years: 2, ret: 0.01 }, path });
  assert.deepEqual(r.years.map((y) => y.down).slice(0, 6), [false, true, true, true, true, false]);
  const sold = (y, id) => r.years[y].sales.some((s) => s.id === id);
  assert.ok(!sold(1, 'spy') && !sold(2, 'spy'), 'two down years: from the cushion');
  assert.ok(sold(3, 'spy'), 'used up: stocks again');
  assert.ok(!(r.years[3].toCushion > 0) && r.years[5].toCushion > 100_000, 'topped up only once the market is back');
  // Each pot follows its part of the market: the bond its line, stocks theirs (and can fall below cost).
  const still = drawdown({ pots: cushionPots(), b: cbasics(), monthly: 0, age: 50, startYear: 2027, ret: 0.03, path });
  assert.equal(still.years[0].pots.bond, Math.round(30_000 * (1 + 0.01 - 0.004)));
  assert.equal(still.years[0].pots.spy, Math.round(3_000_000 * (1 - 0.25 - 0.004)));
});

test('cushion: safe money beyond the coming years’ need is spent first, not left earning less', () => {
  const pots = [{ id: 'cash', name: 'Cash', kind: 'cash', value: 1_000_000, basis: 1_000_000 }, ...cushionPots().slice(2)];
  const r = drawdown({ pots, b: cbasics(), monthly: 10_000, age: 50, startYear: 2027, ret: 0.03, cushion: { years: 2, ret: 0.01 } });
  assert.equal(r.cushion.bought, 0);
  assert.deepEqual(r.years[0].sales.map((s) => s.id), ['cash']);
  const firstStock = r.years.findIndex((y) => y.sales.some((s) => s.id === 'spy'));
  assert.ok(firstStock >= 5, `cash spent down to the cushion first (stocks from year ${firstStock})`);
  assert.ok(r.years[firstStock].cushion >= 239_000);
});

test('cushion: instalments due in its years are kept safe too', () => {
  const r = drawdown({ pots: cushionPots(), payments: [{ t: 1, amount: 300_000 }, { t: 5, amount: 100_000 }], b: cbasics(), monthly: 10_000, age: 50, startYear: 2027, ret: 0.03, cushion: { years: 2, ret: 0.01 } });
  assert.equal(r.cushion.target, 540_000);
  assert.equal(r.cushion.due, 300_000);
});

test('RSUs below their grant value: all of what is sold is taxed as salary, none as a capital gain', () => {
  const pots = [{ id: 'rsu', name: 'RSU', kind: 'rsu', value: 300_000, basis: 0, salaryPart: 400_000 }];
  const r = drawdown({ pots, b: basics(), monthly: 5_000, age: 50, startYear: 2027, ret: 0, rsuPerYear: 0, withhold: false });
  const sale = r.years[0].sales[0];
  assert.equal(Math.round(sale.tax), Math.round(incomeTax(sale.gross)));
});
