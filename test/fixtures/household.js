// A small made-up household for the retire tests: a year of spending, cash, an investment account,
// a pension, a birthdate, and country price levels stored as if fetched (so no network is needed).
import { openDb } from '../../src/db.js';
import { ingest } from '../../src/ingest.js';
import { saveHolding } from '../../src/holdings.js';

const il = (d) => `${d}T00:00:00.000+02:00`;
const tx = (date, amount, description) => ({ identifier: `${date}-${description}-${amount}`, date: il(date), processedDate: il(date), chargedAmount: amount, originalAmount: amount, originalCurrency: 'ILS', description, status: 'completed', type: 'normal' });

export function household({ items = null, apartment = false } = {}) {
  const db = openDb(':memory:');
  const now = new Date();
  const txns = [];
  // 12 complete months back: salary in, rent and groceries out (₪20k a month spent).
  for (let k = 1; k <= 12; k++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 5)).toISOString().slice(0, 10);
    txns.push(tx(d, 30_000, 'משכורת'), tx(d, -8_000, 'שכר דירה - הוראת קבע'), tx(d, -12_000, 'שופרסל דיל'));
  }
  ingest(db, 'beinleumi', [{ accountNumber: '1', balance: 300_000, txns }]);
  const today = now.toISOString().slice(0, 10);
  const add = db.prepare("INSERT INTO accounts (id, company, account_number, name, kind, currency, balance, balance_date, pension) VALUES (?, 'manual', '', ?, ?, 'ILS', ?, ?, ?)");
  add.run('manual:broker', 'Brokerage', 'investment', 2_500_000, today, 0);
  add.run('manual:pension', 'Pension fund', 'investment', 900_000, today, 1);
  // RSUs (section 102): the grant value is taxed as salary, so how fast they're sold matters.
  saveHolding(db, { symbol: 'ACME', shares: 5000, label: 'ACME (RSUs)', taxMode: 'rsu102', costBasis: 100 });
  db.prepare("UPDATE holdings SET price = 250, currency = 'USD', fx = 3.6, price_at = ? WHERE symbol = 'ACME'").run(today);
  db.prepare("UPDATE accounts SET balance = ?, balance_date = ? WHERE id = 'stock:ACME'").run(5000 * 250 * 3.6, today);
  const set = (k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, typeof v === 'string' ? v : JSON.stringify(v));
  set('retire:birthdate', '1981-06-15');
  if (apartment) {
    // A newly bought apartment: keys next year, sellable two years later (a lottery flat's lock).
    add.run('manual:apartment', 'New apartment (property)', 'other', 1_500_000, today, 0);
    set('retire:keys', `${now.getUTCFullYear() + 1}-06-30`);
    set('retire:lottery', `${now.getUTCFullYear() - 4}-07-01`);
    set('retire:aptRent', 5500); set('retire:aptPrice', 2_600_000); set('retire:aptBuy', 3_150_000); set('retire:aptBuyCosts', 150_000);
  }
  set('retire:items', items ?? [
    { id: 'it-allow', name: 'An allowance', dir: 'in', kind: 'recurring', every: 'month', amount: 3000, tax: 0, from: null, until: `${now.getUTCFullYear() + 6}-12-31` },
    { id: 'it-gift', name: 'A gift', dir: 'in', kind: 'once', amount: 400_000, tax: 0, date: `${now.getUTCFullYear() + 12}-06-01` },
    { id: 'it-car', name: 'A new car', dir: 'out', kind: 'recurring', every: 10, amount: 100_000, from: `${now.getUTCFullYear() + 3}-01-01`, until: `${now.getUTCFullYear() + 35}-12-31` },
  ]);
  set('retire:indices', { at: Date.now(), worldbank: [], errors: [], wherenext: [
    { id: 'IL', name: 'Israel', index: 70, region: 'Middle East' }, { id: 'CZ', name: 'Czechia', index: 49, region: 'Europe' },
    { id: 'PT', name: 'Portugal', index: 52, region: 'Europe' }, { id: 'TH', name: 'Thailand', index: 35, region: 'Asia' }] });
  return db;
}

/** The household's retire plan through the real API: start the app, return a getter and a closer. */
export async function serve(db) {
  const { createApp } = await import('../../src/server.js');
  const srv = createApp(db, { PUBLIC_ORIGIN: 'http://localhost', SYNC_CRON: 'off' }, null).listen(0);
  await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const retire = async (q = {}) => {
    const qs = new URLSearchParams({ avg: 12, monthly: '', apt: 'rent', rsu: '', pensionAge: 67, until: 95, ret: 0.03, bl: 1, place: 'IL', ...q });
    const r = await fetch(`${base}/api/retire?${qs}`);
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    return r.json();
  };
  return { base, retire, close: () => new Promise((r) => srv.close(r)) };
}
