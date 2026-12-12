import { cardMonth, cardMonthMode } from './card-month.js';
import { tx } from './db.js';
import { assignIds, clean, normalizeCurrency, toLocalDate } from './ids.js';
import { categorize, loadDefaults, loadRules, pad } from './categorize.js';

export const CARD_COMPANIES = new Set(['visaCal', 'max', 'isracard', 'amex']);
const today = (now) => toLocalDate(now.toISOString());

/**
 * Store one company's scrape result. Pending transactions are replaced on every sync (their
 * amount and date change before they settle); completed ones are inserted once and kept.
 */
export function ingest(db, company, accounts, { now = new Date(), includePending = true, label } = {}) {
  const rules = loadRules(db);
  const defaults = loadDefaults(db);
  const cardMode = cardMonthMode(db);
  const summary = { accounts: 0, seen: 0, added: 0 };

  const upsertAccount = db.prepare(`
    INSERT INTO accounts (id, company, account_number, name, kind, currency, balance, balance_date, pension)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET pension = excluded.pension,
      balance = COALESCE(excluded.balance, accounts.balance),
      balance_date = CASE WHEN excluded.balance IS NULL THEN accounts.balance_date ELSE excluded.balance_date END`);
  const upsertBalance = db.prepare(
    'INSERT INTO balance_history (account_id, date, balance) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET balance = excluded.balance');
  const dropPending = db.prepare("DELETE FROM transactions WHERE account_id = ? AND status = 'pending'");
  const exists = db.prepare('SELECT 1 FROM transactions WHERE id = ?');
  const insert = db.prepare(`
    INSERT INTO transactions (id, account_id, date, processed_date, month, amount, currency, original_amount,
      original_currency, description, memo, scraper_category, category_id, category_source, status,
      installment_number, installment_total)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const settle = db.prepare('UPDATE transactions SET status = ?, processed_date = ? WHERE id = ?');

  const newIds = [];
  tx(db, () => {
    for (const acc of accounts) {
      const number = String(acc.accountNumber);
      const id = `${company}:${number}`;
      const kind = acc.kind ?? (CARD_COMPANIES.has(company) ? 'card' : acc.savingsAccount ? 'savings' : 'bank');
      const balance = Number.isFinite(acc.balance) ? acc.balance : null;
      const name = acc.name ?? `${label ?? company} ${number.length > 4 ? '…' + number.slice(-4) : number}`;
      const asOf = acc.balanceDate ?? today(now); // e.g. Meitav's "נכון ליום"
      upsertAccount.run(id, company, number, name, kind, normalizeCurrency(acc.currency) ?? 'ILS', balance, balance === null ? null : asOf, acc.pension ? 1 : 0);
      if (balance !== null) upsertBalance.run(id, asOf, balance);
      summary.accounts++;

      dropPending.run(id);
      // A card company can report one purchase both as pending and as completed (once it has a
      // charge date): keep the completed one only.
      const all = (acc.txns ?? []).filter((t) => includePending || t.status !== 'pending');
      const key = (t) => `${toLocalDate(t.date)}|${Number(t.chargedAmount).toFixed(2)}|${clean(t.description)}`;
      const completedKeys = new Set(all.filter((t) => t.status !== 'pending').map(key));
      const txns = all.filter((t) => t.status !== 'pending' || !completedKeys.has(key(t)));
      const ids = assignIds(company, number, txns);
      txns.forEach((t, i) => {
        summary.seen++;
        const tid = ids[i];
        const status = t.status === 'pending' ? 'pending' : 'completed';
        const processed = t.processedDate ? toLocalDate(t.processedDate) : null;
        if (exists.get(tid)) {
          settle.run(status, processed, tid);
          return;
        }
        const date = toLocalDate(t.date);
        const inst = t.installments && t.installments.total > 1 ? t.installments : null;
        const month = kind === 'card'
          ? cardMonth({ date, processed, status, installment: Boolean(inst) }, cardMode)
          : (inst && processed ? processed : date).slice(0, 7);
        const amount = Number(Number(t.chargedAmount).toFixed(2));
        const row = { description: clean(t.description) || '(no description)', scraper_category: clean(t.category) || null, amount };
        const c = categorize(row, rules, defaults);
        insert.run(tid, id, date, processed, month, amount, normalizeCurrency(t.chargedCurrency) ?? 'ILS',
          Number.isFinite(t.originalAmount) ? t.originalAmount : null, normalizeCurrency(t.originalCurrency) ?? null,
          row.description, clean(t.memo) || null, row.scraper_category, c.category_id, c.source, status,
          inst?.number ?? null, inst?.total ?? null);
        summary.added++;
        if (status === 'completed') newIds.push(tid);
      });
    }
    applyDebtPayments(db, newIds);
  });
  return summary;
}

/**
 * A debt with a match_pattern (e.g. "הלוואה 1234") gets each matching outgoing transaction logged
 * as a payment. The balance drops by the payment minus one month of interest, an estimate that
 * stays close for amortizing loans; the exact balance can be corrected by hand at any time.
 */
export function applyDebtPayments(db, txnIds) {
  if (!txnIds.length) return 0;
  const debts = db.prepare("SELECT * FROM debts WHERE match_pattern IS NOT NULL AND match_pattern != ''").all();
  if (!debts.length) return 0;
  const get = db.prepare('SELECT id, date, amount, description FROM transactions WHERE id = ?');
  const log = db.prepare('INSERT OR IGNORE INTO debt_payments (debt_id, date, amount, transaction_id) VALUES (?, ?, ?, ?)');
  const setBal = db.prepare('UPDATE debts SET balance = ? WHERE id = ?');
  let n = 0;
  for (const tid of txnIds) {
    const t = get.get(tid);
    if (!t || t.amount >= 0) continue;
    const debt = debts.find((d) => pad(t.description).includes(d.match_pattern.toLowerCase()));
    if (!debt) continue;
    const paid = -t.amount;
    if (log.run(debt.id, t.date, paid, t.id).changes === 0) continue;
    const interest = (debt.balance * debt.apr) / 100 / 12;
    debt.balance = Math.max(0, Number((debt.balance - (paid - interest)).toFixed(2)));
    setBal.run(debt.balance, debt.id);
    n++;
  }
  return n;
}

/**
 * Store a securities portfolio read after a sync: an 'investment' account whose balance is the
 * holdings' total (cash for trading is left out: it's the checking balance, already counted),
 * a balance-history point for today, and the details (gain, holdings) for the Savings page.
 */
export function savePortfolio(db, company, p, { now = new Date(), label = 'FIBI' } = {}) {
  const id = `${company}:portfolio`;
  const day = today(now);
  tx(db, () => {
    db.prepare(`INSERT INTO accounts (id, company, account_number, name, kind, currency, balance, balance_date)
      VALUES (?, ?, 'portfolio', ?, 'investment', 'ILS', ?, ?)
      ON CONFLICT(id) DO UPDATE SET balance = excluded.balance, balance_date = excluded.balance_date`).run(id, company, company === 'ibkr' ? 'IBKR' : `${label} securities`, p.total, day);
    db.prepare('INSERT INTO balance_history (account_id, date, balance) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET balance = excluded.balance').run(id, day, p.total);
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(`portfolio:${company}`, JSON.stringify({ ...p, accountId: id, readAt: now.toISOString() }));
  });
  return id;
}
