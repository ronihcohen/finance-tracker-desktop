// Which month a card purchase counts in. 'billing' (default): the month of the card charge it's
// paid with, which is when the money leaves the bank account. Cal charges on the 15th: purchases
// up to the 13th go on that month's charge, later ones on the next month's. 'purchase': the
// month of the purchase. Installments always count in their charge month.
import { tx } from './db.js';
import { addMonths } from './reports.js';

export const CARD_CYCLE_LAST_DAY = 13;

export function cardMonthMode(db) {
  return db.prepare("SELECT value FROM settings WHERE key = 'card_month'").get()?.value === '"purchase"' ? 'purchase' : 'billing';
}

/** Month for a card transaction. `processed` is the charge date; pending ones don't have a real one yet. */
export function cardMonth({ date, processed, status, installment }, mode = 'billing') {
  if (installment && processed) return processed.slice(0, 7);
  if (mode === 'purchase') return date.slice(0, 7);
  if (status !== 'pending' && processed) return processed.slice(0, 7);
  return Number(date.slice(8, 10)) <= CARD_CYCLE_LAST_DAY ? date.slice(0, 7) : addMonths(date.slice(0, 7), 1);
}

/** Re-date stored card transactions for the current mode. Returns how many moved. */
export function applyCardMonths(db) {
  const mode = cardMonthMode(db);
  const rows = db.prepare(`SELECT t.id, t.date, t.processed_date, t.status, t.installment_total, t.month FROM transactions t
    JOIN accounts a ON a.id = t.account_id WHERE a.kind = 'card'`).all();
  const upd = db.prepare('UPDATE transactions SET month = ? WHERE id = ?');
  let moved = 0;
  tx(db, () => {
    for (const r of rows) {
      const m = cardMonth({ date: r.date, processed: r.processed_date, status: r.status, installment: r.installment_total > 1 }, mode);
      if (m !== r.month) { upd.run(m, r.id); moved++; }
    }
  });
  return moved;
}
