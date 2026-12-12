// Fake but realistic data, fed through the same ingest path a real sync uses.
import { ingest } from './ingest.js';
import { tx } from './db.js';
import { monthsBack, currentMonth } from './reports.js';

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const CARD = [
  // [description, Cal sector, min, max, times per month]
  ['שופרסל דיל', 'מזון וצריכה', 180, 520, 4],
  ['רמי לוי שיווק השקמה', 'מזון וצריכה', 250, 700, 2],
  ['AM:PM', 'מזון וצריכה', 25, 90, 3],
  ['ארומה תל אביב', 'מסעדות', 28, 75, 4],
  ['WOLT', 'מסעדות', 70, 190, 3],
  ['פז יילו', 'דלק', 220, 380, 2],
  ['פנגו', 'רכב ותחבורה', 12, 45, 3],
  ['רב קו', 'רכב ותחבורה', 50, 50, 1],
  ['סופר-פארם', 'רפואה ובריאות', 40, 210, 1],
  ['NETFLIX.COM', 'שירותים', 54.9, 54.9, 1],
  ['SPOTIFY', 'שירותים', 23.9, 23.9, 1],
  ['APPLE.COM/BILL', 'שירותים', 11.9, 11.9, 1],
  ['פרטנר תקשורת', 'תקשורת ומחשבים', 99, 99, 1],
  ['AMAZON MKTPLACE', 'אופנה וקניות', 60, 420, 1],
  ['קסטרו', 'אופנה', 120, 380, 0.4],
  ['סינמה סיטי', 'פנאי ובילוי', 90, 160, 0.5],
  ['הולמס פלייס', 'ספורט', 289, 289, 1],
];

export function seedDemo(db, { now = new Date(), months = 9 } = {}) {
  const rand = rng(42);
  const between = (a, b) => Math.round((a + rand() * (b - a)) * 100) / 100;
  const end = currentMonth(now);
  const list = monthsBack(end, months);
  let bankBalance = 18_500;
  let total = 0;

  db.prepare("DELETE FROM sync_runs").run();
  for (const m of list) {
    const [y, mo] = m.split('-').map(Number);
    const isCurrent = m === end;
    const lastDay = isCurrent ? Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', day: 'numeric' }).format(now)) : new Date(y, mo, 0).getDate();
    const at = (d) => new Date(Date.UTC(y, mo - 1, Math.min(d, lastDay), -2)).toISOString(); // midnight Israel
    const chargeDate = new Date(Date.UTC(y, mo, 10, -2)).toISOString();

    const card = [];
    for (const [desc, sector, lo, hi, times] of CARD) {
      const n = Math.floor(times) + (rand() < times % 1 ? 1 : 0);
      for (let i = 0; i < n; i++) {
        const d = 1 + Math.floor(rand() * lastDay);
        const amt = between(lo, hi);
        card.push({ type: 'normal', identifier: `${m}-${desc}-${i}`, date: at(d), processedDate: chargeDate, originalAmount: -amt,
          originalCurrency: 'ILS', chargedAmount: -amt, description: desc, status: isCurrent && d > lastDay - 3 ? 'pending' : 'completed', category: sector });
      }
    }
    // A 12-payment laptop bought 4 months before the end.
    const k = list.indexOf(m) - (list.length - 5);
    if (k >= 0) card.push({ type: 'installments', identifier: 'ksp-laptop', date: at(3), processedDate: chargeDate, originalAmount: -5400,
      originalCurrency: 'ILS', chargedAmount: -450, description: 'KSP מחשבים', status: 'completed', category: 'מחשבים', installments: { number: k + 1, total: 12 } });
    if (rand() < 0.3) card.push({ type: 'normal', identifier: `${m}-booking`, date: at(14), processedDate: chargeDate, originalAmount: -310,
      originalCurrency: 'EUR', chargedAmount: -1240.5, description: 'BOOKING.COM', status: 'completed', category: 'תיירות' });

    const cardTotal = card.filter((t) => t.status === 'completed').reduce((s, t) => s - t.chargedAmount, 0);
    const bank = [
      { identifier: `${m}-sal`, date: at(1), chargedAmount: 21_800, description: 'משכורת אקמה טכנולוגיות' },
      { identifier: `${m}-rent`, date: at(2), chargedAmount: -6200, description: 'העברה - שכר דירה' },
      { identifier: `${m}-arnona`, date: at(5), chargedAmount: -640, description: 'עיריית תל אביב ארנונה' },
      { identifier: `${m}-loan`, date: at(10), chargedAmount: -1150, description: 'הלוואה 774412 פרעון' },
      { identifier: `${m}-cal`, date: at(10), chargedAmount: -Math.round(cardTotal * 100) / 100, description: 'כרטיסי אשראי כאל' },
      { identifier: `${m}-save`, date: at(11), chargedAmount: -2000, description: 'הפקדה לפיקדון' },
      { identifier: `${m}-elec`, date: at(18), chargedAmount: -between(280, 520), description: 'חברת החשמל לישראל' },
      { identifier: `${m}-ins`, date: at(20), chargedAmount: -312, description: 'הראל ביטוח בריאות' },
      { identifier: `${m}-fee`, date: at(28), chargedAmount: -12.9, description: 'עמלת ניהול חשבון' },
    ].filter((t) => new Date(t.date) <= now).map((t) => ({ type: 'normal', processedDate: t.date, originalAmount: t.chargedAmount, originalCurrency: 'ILS', status: 'completed', ...t }));
    if (rand() < 0.35) bank.push({ type: 'normal', identifier: `${m}-bit`, date: at(16), processedDate: at(16), chargedAmount: between(150, 900), originalAmount: 0, originalCurrency: 'ILS', description: 'העברה מ-BIT', status: 'completed' });
    bankBalance += bank.reduce((s, t) => s + t.chargedAmount, 0);

    const monthEnd = new Date(Math.min(now.getTime(), Date.UTC(y, mo - 1, lastDay, 12)));
    total += ingest(db, 'beinleumi', [{ accountNumber: '12-345-678901', balance: Math.round(bankBalance), txns: bank }], { now: monthEnd, label: 'FIBI' }).added;
    total += ingest(db, 'visaCal', [{ accountNumber: '1111', txns: card }], { now: monthEnd, label: 'Cal' }).added;
    db.prepare("INSERT INTO sync_runs (company, started_at, finished_at, status, added, seen) VALUES ('beinleumi', ?, ?, 'ok', 0, 0), ('visaCal', ?, ?, 'ok', 0, 0)")
      .run(monthEnd.toISOString(), monthEnd.toISOString(), monthEnd.toISOString(), monthEnd.toISOString());
  }

  tx(db, () => {
    const cat = (n) => db.prepare('SELECT id FROM categories WHERE name = ?').get(n).id;
    const budget = db.prepare('INSERT OR REPLACE INTO budgets (category_id, monthly_limit) VALUES (?, ?)');
    for (const [n, v] of [['Groceries', 3000], ['Dining & Coffee', 900], ['Transport & Fuel', 900], ['Shopping', 700], ['Subscriptions', 150], ['Entertainment', 400]]) budget.run(cat(n), v);
    const today = new Date().toISOString().slice(0, 10);
    db.prepare("INSERT OR IGNORE INTO accounts (id, company, account_number, name, kind, balance, balance_date) VALUES ('manual:pikadon', 'manual', '', 'Pikadon (FIBI)', 'savings', ?, ?)").run(2000 * months + 12_000, today);
    db.prepare("INSERT OR IGNORE INTO accounts (id, company, account_number, name, kind, balance, balance_date) VALUES ('manual:hishtalmut', 'manual', '', 'Keren Hishtalmut', 'investment', 86_400, ?)").run(today);
    const hist = db.prepare('INSERT OR REPLACE INTO balance_history (account_id, date, balance) VALUES (?, ?, ?)');
    list.forEach((m, i) => {
      hist.run('manual:pikadon', `${m}-11`, 12_000 + 2000 * (i + 1));
      hist.run('manual:hishtalmut', `${m}-01`, Math.round(86_400 - (list.length - 1 - i) * 1900));
    });
    db.prepare("DELETE FROM goals").run();
    db.prepare("INSERT INTO goals (name, target, saved, target_date, account_id, color) VALUES ('Emergency fund', 45000, 0, NULL, 'manual:pikadon', '#3a86ff'), ('Japan trip', 18000, 6500, ?, NULL, '#e76f51'), ('New car', 60000, 14000, ?, NULL, '#2a9d8f')")
      .run(`${Number(end.slice(0, 4)) + 1}-04-01`, `${Number(end.slice(0, 4)) + 2}-06-01`);
    db.prepare("DELETE FROM debts").run();
    db.prepare(`INSERT INTO debts (name, kind, balance, apr, min_payment, original_amount, match_pattern) VALUES
      ('Car loan', 'car', 38500, 6.9, 1150, 60000, 'הלוואה 774412'), ('Laptop installments (Cal)', 'card', 3600, 0, 450, 5400, NULL), ('Overdraft line', 'overdraft', 2400, 11.5, 200, NULL, NULL)`).run();
  });
  return total;
}
