import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { SEED_CATEGORIES, SEED_RULES } from './seed.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,               -- "<company>:<accountNumber>" or "manual:<n>"
  company TEXT NOT NULL,             -- israeli-bank-scrapers company type, or 'manual'
  account_number TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('bank','card','savings','investment','other')),
  currency TEXT NOT NULL DEFAULT 'ILS',
  balance REAL,
  balance_date TEXT,
  in_net_worth INTEGER NOT NULL DEFAULT 1,
  hidden INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS balance_history (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  balance REAL NOT NULL,
  PRIMARY KEY (account_id, date)
);
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('expense','income','transfer')),
  color TEXT NOT NULL DEFAULT '#888888'
);
CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  date TEXT NOT NULL,                -- purchase date (YYYY-MM-DD, Israel time)
  processed_date TEXT,               -- charge date
  month TEXT NOT NULL,               -- YYYY-MM the amount counts in (installments: charge month)
  amount REAL NOT NULL,              -- signed, in currency: negative = money out
  currency TEXT NOT NULL DEFAULT 'ILS',
  original_amount REAL,
  original_currency TEXT,
  description TEXT NOT NULL,
  memo TEXT,
  scraper_category TEXT,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  category_source TEXT,              -- 'rule' | 'scraper' | 'default' | 'manual'
  status TEXT NOT NULL DEFAULT 'completed',
  installment_number INTEGER,
  installment_total INTEGER,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS tx_month ON transactions(month);
CREATE INDEX IF NOT EXISTS tx_account ON transactions(account_id, date);
CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY,
  pattern TEXT NOT NULL,
  field TEXT NOT NULL DEFAULT 'description' CHECK (field IN ('description','scraper_category')),
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL DEFAULT 100,   -- higher wins; seeded rules are 10
  UNIQUE (pattern, field)
);
CREATE TABLE IF NOT EXISTS budgets (
  category_id INTEGER PRIMARY KEY REFERENCES categories(id) ON DELETE CASCADE,
  monthly_limit REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS goals (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  target REAL NOT NULL,
  saved REAL NOT NULL DEFAULT 0,
  target_date TEXT,
  account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,  -- if set, progress = account balance
  color TEXT NOT NULL DEFAULT '#2a9d8f'
);
CREATE TABLE IF NOT EXISTS goal_contributions (
  id INTEGER PRIMARY KEY,
  goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  amount REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS debts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'loan',      -- mortgage | loan | car | card | overdraft | other
  balance REAL NOT NULL,
  apr REAL NOT NULL DEFAULT 0,            -- annual %, e.g. 5.5
  min_payment REAL NOT NULL DEFAULT 0,
  original_amount REAL,
  match_pattern TEXT,                     -- bank description that marks a payment (auto-reduces balance)
  notes TEXT
);
CREATE TABLE IF NOT EXISTS debt_payments (
  id INTEGER PRIMARY KEY,
  debt_id INTEGER NOT NULL REFERENCES debts(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  amount REAL NOT NULL,
  transaction_id TEXT UNIQUE REFERENCES transactions(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS sync_runs (
  id INTEGER PRIMARY KEY,
  company TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,                   -- running | ok | error
  added INTEGER NOT NULL DEFAULT 0,
  seen INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS holdings (            -- stocks held outside the synced banks (holdings.js)
  symbol TEXT PRIMARY KEY,
  shares REAL NOT NULL CHECK (shares >= 0),
  label TEXT NOT NULL,
  price REAL, currency TEXT, fx REAL, price_at TEXT, error TEXT
);
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,                    -- credential id, base64url
  public_key TEXT NOT NULL,               -- SPKI DER, base64url
  alg INTEGER NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  transports TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used TEXT
);
`;

export function openDb(path = process.env.DB_PATH || 'data/finance.db') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  if (seed(db) > 0 && db.prepare('SELECT 1 FROM transactions LIMIT 1').get()) db.needsRecategorize = true;
  return db;
}

function migrate(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(sync_runs)').all().map((c) => c.name));
  if (!cols.has('stage')) db.exec('ALTER TABLE sync_runs ADD COLUMN stage TEXT');
  if (!cols.has('debug')) db.exec('ALTER TABLE sync_runs ADD COLUMN debug TEXT');
  // Pension savings: tracked, but shown apart from net worth (can't be touched until retirement).
  const acols = new Set(db.prepare('PRAGMA table_info(accounts)').all().map((c) => c.name));
  if (!acols.has('pension')) db.exec('ALTER TABLE accounts ADD COLUMN pension INTEGER NOT NULL DEFAULT 0');
  // Whose money it is: 'me' or 'spouse' (a spouse's pension pays from their own retirement age).
  if (!acols.has('owner')) db.exec("ALTER TABLE accounts ADD COLUMN owner TEXT NOT NULL DEFAULT 'me'");
  // Money you'll only have later (an inheritance): the date it arrives; null = yours now.
  if (!acols.has('available_from')) db.exec('ALTER TABLE accounts ADD COLUMN available_from TEXT');
  // Tax treatment of a held stock, for the after-tax net worth estimate (reports.js estimatedTax).
  const hcols = new Set(db.prepare('PRAGMA table_info(holdings)').all().map((c) => c.name));
  if (!hcols.has('tax_mode')) db.exec("ALTER TABLE holdings ADD COLUMN tax_mode TEXT NOT NULL DEFAULT 'capital'"); // capital | rsu102 | none
  if (!hcols.has('cost_basis')) db.exec('ALTER TABLE holdings ADD COLUMN cost_basis REAL');                       // per share, in the price's currency
  if (!hcols.has('income_rate')) db.exec('ALTER TABLE holdings ADD COLUMN income_rate REAL NOT NULL DEFAULT 47'); // % on the RSU grant value
  if (!hcols.has('div_yield')) db.exec('ALTER TABLE holdings ADD COLUMN div_yield REAL');                          // dividends over the last year ÷ price (null = not known yet)
  const rcols = new Set(db.prepare('PRAGMA table_info(rules)').all().map((c) => c.name));
  if (!rcols.has('direction')) db.exec("ALTER TABLE rules ADD COLUMN direction TEXT CHECK (direction IN ('in','out'))");
  migrateIds(db);
  // Pending copies of purchases that are also stored as completed (same account, date, amount, description).
  db.exec(`DELETE FROM transactions WHERE status = 'pending' AND EXISTS (
    SELECT 1 FROM transactions c WHERE c.account_id = transactions.account_id AND c.status = 'completed'
      AND c.date = transactions.date AND c.amount = transactions.amount AND c.description = transactions.description)`);
  db.exec('DROP VIEW IF EXISTS v_tx');
  db.exec(V_TX);
}

/**
 * Transactions as the reports count them. A credit-card bill paid from the bank is normally a
 * transfer (the card's own purchases are the spending). But if that card company isn't synced
 * for the bill's month or the month before, its purchases aren't here, so the bill itself counts
 * as spending ("Card spending (not itemized)"); otherwise the money would vanish from the totals.
 */
const BILL_COMPANY = `CASE
    WHEN t.description LIKE '%ישראכרט%' THEN 'isracard'
    WHEN t.description LIKE '%כאל%' OR t.description LIKE '%כרטיסי אשראי ל%' OR t.description LIKE '%ויזה%' THEN 'visaCal'
    WHEN t.description LIKE '%מקס%' OR lower(t.description) LIKE '%max%' THEN 'max'
    WHEN t.description LIKE '%אמריקן%' OR t.description LIKE '%אמקס%' THEN 'amex' END`;
// A bill that names its card ("1234 - כרטיסי אשראי ל…") is itemized only when that card's own
// purchases are synced. A bill without a card number ("עפ"י הרשאה כאל") is itemized only when a
// synced card of that company isn't already claimed by a numbered bill that month.
const CARD4 = (x) => `CASE WHEN ${x}.description GLOB '[0-9][0-9][0-9][0-9] *' THEN substr(${x}.description, 1, 4) END`;
const SYNCED = (alias, extra) => `EXISTS (
        SELECT 1 FROM transactions t2 JOIN accounts a2 ON a2.id = t2.account_id
        WHERE a2.kind = 'card' AND a2.company = (${BILL_COMPANY}) ${extra}
          AND t2.month IN (${alias}.month, strftime('%Y-%m', ${alias}.month || '-01', '-1 month')))`;
const V_TX = `CREATE VIEW v_tx AS
  SELECT t.*, t.category_id AS raw_category_id,
    CASE WHEN t.category_id = (SELECT id FROM categories WHERE name = 'Credit card bill')
      AND NOT (CASE WHEN ${CARD4('t')} IS NOT NULL
        THEN ${SYNCED('t', `AND a2.account_number = ${CARD4('t')}`)}
        ELSE ${SYNCED('t', `AND a2.account_number NOT IN (
          SELECT ${CARD4('t3')} FROM transactions t3
          WHERE t3.category_id = t.category_id AND t3.month = t.month AND ${CARD4('t3')} IS NOT NULL)`)} END)
    THEN (SELECT id FROM categories WHERE name = 'Card spending (not itemized)')
    ELSE t.category_id END AS eff_category_id
  FROM transactions t`;

/**
 * Built-in categories and rules. Runs on every start and only adds what's missing (by name /
 * pattern), so new built-ins reach existing databases. Returns how many rules it added or changed.
 */
/**
 * Id scheme 2 puts the transaction date in identifier-based ids (see ids.js). Rewrites old ids
 * once: `<account>:<ident>[#k]` -> `<account>:<date>:<ident>`, numbering true same-day repeats
 * #2, #3 in their original order. Hash ids (`:h:`) and manual ones are unchanged.
 */
function migrateIds(db) {
  const done = db.prepare("SELECT value FROM settings WHERE key = 'id_scheme'").get()?.value;
  if (done === '2') return;
  const rows = db.prepare("SELECT rowid, id, account_id, date FROM transactions WHERE id NOT LIKE 'manual:%' ORDER BY rowid").all();
  const seen = new Map();
  const plan = [];
  for (const r of rows) {
    const rest = r.id.slice(r.account_id.length + 1);
    if (!r.id.startsWith(`${r.account_id}:`) || rest.startsWith('h:') || /^\d{4}-\d{2}-\d{2}:/.test(rest)) continue;
    const base = `${r.account_id}:${r.date}:${rest.replace(/#\d+$/, '')}`;
    const k = (seen.get(base) ?? 0) + 1;
    seen.set(base, k);
    plan.push([r.id, k === 1 ? base : `${base}#${k}`]);
  }
  tx(db, () => {
    const setTx = db.prepare('UPDATE transactions SET id = ? WHERE id = ?');
    const setPay = db.prepare('UPDATE debt_payments SET transaction_id = ? WHERE transaction_id = ?');
    // Two passes through temporary ids, so an old id can never collide with a new one mid-way.
    plan.forEach(([from], i) => setTx.run(`tmp-migrate:${i}`, from));
    plan.forEach(([from, to], i) => { setTx.run(to, `tmp-migrate:${i}`); setPay.run(to, from); });
    db.prepare("INSERT INTO settings (key, value) VALUES ('id_scheme', '2') ON CONFLICT(key) DO UPDATE SET value = '2'").run();
  });
  if (plan.length) console.log(`transaction ids: moved ${plan.length} to the dated scheme`);
}

function seed(db) {
  let changed = 0;
  tx(db, () => {
    const ins = db.prepare('INSERT OR IGNORE INTO categories (name, kind, color) VALUES (?, ?, ?)');
    for (const [name, kind, color] of SEED_CATEGORIES) ins.run(name, kind, color);
    const idOf = db.prepare('SELECT id FROM categories WHERE name = ?');
    const rule = db.prepare('INSERT OR IGNORE INTO rules (pattern, field, category_id, priority, direction) VALUES (?, ?, ?, 10, ?)');
    const fixDir = db.prepare('UPDATE rules SET direction = ? WHERE pattern = ? AND field = ? AND priority = 10 AND direction IS NOT ?');
    const fixCat = db.prepare('UPDATE rules SET category_id = ? WHERE pattern = ? AND field = ? AND priority = 10 AND category_id != ?');
    for (const [category, field, patterns, direction = null] of SEED_RULES) {
      const id = idOf.get(category)?.id;
      if (!id) continue;
      for (const p of patterns) {
        changed += rule.run(p, field, id, direction).changes + fixDir.run(direction, p, field, direction).changes;
        if (!direction) changed += fixCat.run(id, p, field, id).changes; // a built-in rule moved to another category
      }
    }
  });
  return changed;
}

/** Run fn inside a transaction (node:sqlite has no helper for this). */
export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}
