// Rule-based categorization. A rule is a case-insensitive substring (or /regex/flags) on the
// transaction description or on the sector the card company reports. Among matching rules the
// highest priority wins, then the longest pattern ("youtube" beats "be").

export function compileRules(rows) {
  return rows
    .map((r) => ({ ...r, test: matcher(r.pattern) }))
    .filter((r) => r.test)
    .sort((a, b) => b.priority - a.priority || Boolean(b.direction) - Boolean(a.direction) || b.pattern.length - a.pattern.length);
}

function matcher(pattern) {
  const m = /^\/(.+)\/([a-z]*)$/.exec(pattern);
  if (m) {
    try {
      const re = new RegExp(m[1], m[2].includes('i') ? m[2] : m[2] + 'i');
      return (s) => re.test(s);
    } catch {
      return null;
    }
  }
  const p = pattern.toLowerCase();
  return (s) => s.includes(p);
}

export const pad = (s) => ` ${(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()} `;

/** Returns { category_id, source } for a transaction-like { description, scraper_category, amount }. */
export function categorize(txn, rules, defaults) {
  const desc = pad(txn.description);
  const sector = pad(txn.scraper_category);
  // A rule with a direction only applies to money in ('in') or out ('out').
  const fits = (r) => !r.direction || (r.direction === 'in' ? txn.amount > 0 : txn.amount < 0);
  for (const r of rules) {
    if (r.field === 'description' && fits(r) && r.test(desc)) return { category_id: r.category_id, source: 'rule' };
  }
  if (txn.scraper_category) {
    for (const r of rules) {
      if (r.field === 'scraper_category' && fits(r) && r.test(sector)) return { category_id: r.category_id, source: 'scraper' };
    }
  }
  return { category_id: txn.amount >= 0 ? defaults.income : defaults.expense, source: 'default' };
}

export function loadRules(db) {
  return compileRules(db.prepare('SELECT id, pattern, field, category_id, priority, direction FROM rules').all());
}

export function loadDefaults(db) {
  const id = (name) => db.prepare('SELECT id FROM categories WHERE name = ?').get(name)?.id ?? null;
  return { expense: id('Other expenses'), income: id('Other income') };
}

/** Re-run rules over every transaction that wasn't categorized by hand. Returns rows changed. */
export function recategorizeAll(db) {
  const rules = loadRules(db);
  const defaults = loadDefaults(db);
  const rows = db.prepare(
    "SELECT id, description, scraper_category, amount, category_id FROM transactions WHERE category_source IS NOT 'manual'",
  ).all();
  const upd = db.prepare('UPDATE transactions SET category_id = ?, category_source = ? WHERE id = ?');
  let changed = 0;
  db.exec('BEGIN');
  try {
    for (const t of rows) {
      const c = categorize(t, rules, defaults);
      if (c.category_id !== t.category_id) changed++;
      upd.run(c.category_id, c.source, t.id);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return changed;
}
