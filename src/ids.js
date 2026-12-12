import { createHash } from 'node:crypto';

const TIMEZONE = 'Asia/Jerusalem';
const CURRENCY_ALIASES = { '₪': 'ILS', NIS: 'ILS', 'ש"ח': 'ILS', $: 'USD', '€': 'EUR', '£': 'GBP' };

export function normalizeCurrency(c) {
  if (!c) return undefined;
  const t = String(c).trim();
  return CURRENCY_ALIASES[t] ?? CURRENCY_ALIASES[t.toUpperCase()] ?? t.toUpperCase();
}

/** Scraper dates are ISO timestamps for midnight Israel time; take the calendar date in Israel. */
export function toLocalDate(iso, timeZone = TIMEZONE) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date from scraper: ${iso}`);
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export const clean = (s) => (s ?? '').replace(/\s+/g, ' ').trim();

function fingerprint(company, account, t) {
  const parts = [company, account, t.date, t.processedDate, Number(t.chargedAmount).toFixed(2), clean(t.description), clean(t.memo), t.installments?.number ?? ''];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

/**
 * Stable id for one scraped transaction: `<company>:<account>:<date>:<identifier>[:<n>/<total>]`,
 * or a hash of its fields when the scraper gives no identifier.
 *
 * The date is part of it because an identifier isn't unique on its own: FIBI's reference
 * number is per payee (every monthly Cal bill has the same one), and card companies reuse one
 * voucher number for every installment of a purchase (hence the installment suffix). Without
 * the date, repeats got #2, #3… by position in the sync window, so a later sync with a shorter
 * window renumbered them and dropped new transactions as "already stored".
 */
export function baseId(company, account, t) {
  const id = t.identifier;
  if (id !== undefined && id !== null && String(id).trim() !== '') {
    const inst = t.installments ? `:${t.installments.number}/${t.installments.total}` : '';
    return `${company}:${account}:${toLocalDate(t.date)}:${String(id).trim()}${inst}`;
  }
  return `${company}:${account}:h:${fingerprint(company, account, t)}`;
}

/** Truly identical charges (two coffees, same day) get #2, #3… so neither is dropped. */
export function assignIds(company, account, txns) {
  const counts = new Map();
  return txns.map((t) => {
    const b = baseId(company, account, t);
    const n = (counts.get(b) ?? 0) + 1;
    counts.set(b, n);
    return n === 1 ? b : `${b}#${n}`;
  });
}
