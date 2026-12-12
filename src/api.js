import { Router } from 'express';
import { recategorizeAll } from './categorize.js';
import { averages, budgetStatus, cashflow, categoryTrend, currentMonth, monthSummary, netWorth, netWorthHistory, payoffPlan, recurring, amortize } from './reports.js';
import { CUSTOM, answerOtp, autoSync, missedSyncs, companyLabel, connectionInfo, needsCode, configuredCompanies, keyFor, loginFieldsFor, credentialSource, credentialsFor, explainError, live, syncAll, syncInProgress } from './sync.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SCRAPERS } from 'israeli-bank-scrapers';
import { setSetting as saveSetting, tx } from './db.js';
import { pickLogins } from './logins.js';
import { applyCardMonths, cardMonthMode } from './card-month.js';
import { itemsFromOld, itemsToPlan, normalizeItems } from './items.js';
import { assetMix } from './mix.js';
import { APT_SETUP, APT_UPKEEP, BL_TREATY, CAR, INSURANCE, capitalFrom, isLater, isProperty, loadIndices, maxMonthly, planBasics, ratios, simulate, whereToRetire } from './retire.js';

// Cash-like money (banks, savings, other money that's yours now): what a market fall doesn't touch.
const nwCash = (nw) => nw.accounts.filter((a) => ['bank', 'card', 'savings'].includes(a.kind) || (a.kind === 'other' && !isProperty(a) && !isLater(a)))
  .reduce((s, a) => s + a.balance, 0);
import { savingsHistory } from './savings.js';
import { ODDS, START_2000, oddsFor, singleStocks, stressPath } from './odds.js';
import { CUSHION, GEMEL, SELL_ORDERS, drawdown, isSafe, setAside, potsFrom, scheduledPayments, sellOrder, steps as drawSteps, suggest } from './drawdown.js';
import { grantRates, listHoldings, refreshHoldings, removeHolding, saveHolding } from './holdings.js';

const MONTH = /^\d{4}-\d{2}$/;
const FRIENDLY = { beinleumi: 'FIBI', visaCal: 'Cal' };
const DATE = /^\d{4}-\d{2}-\d{2}$/;

class BadRequest extends Error { status = 400; }
const bad = (msg) => { throw new BadRequest(msg); };
const num = (v, name, { min = -Infinity, optional = false } = {}) => {
  if ((v === undefined || v === null || v === '') && optional) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) bad(`${name} must be a number${min > -Infinity ? ` ≥ ${min}` : ''}`);
  return n;
};
const str = (v, name, { optional = false, max = 200 } = {}) => {
  if ((v === undefined || v === null || String(v).trim() === '') && optional) return null;
  const s = String(v ?? '').trim();
  if (!s) bad(`${name} is required`);
  if (s.length > max) bad(`${name} is too long`);
  return s;
};
const monthOf = (q) => (q && MONTH.test(q) ? q : currentMonth());
const notFound = (res) => res.status(404).json({ error: 'not found' });

/** PATCH helper: update only whitelisted fields that are present in body. */
function patch(db, table, id, body, fields) {
  const sets = [];
  const vals = [];
  for (const [key, conv] of Object.entries(fields)) {
    if (!(key in body)) continue;
    sets.push(`${key} = ?`);
    vals.push(conv(body[key]));
  }
  if (!sets.length) bad('nothing to update');
  return db.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id).changes;
}

/** Whole years old today (Israel time), from YYYY-MM-DD. */
export function ageOn(birth, now = new Date()) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(now);
  const [y, m, d] = birth.split('-').map(Number);
  const [ty, tm, td] = today.split('-').map(Number);
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}

// Sorting on the Transactions page: column and direction ("amount" or "-amount"), whitelisted.
const SORTS = { date: 't.date', amount: 't.amount', description: 't.description COLLATE NOCASE', account: 'a.name COLLATE NOCASE', category: 'c.name COLLATE NOCASE' };
export function txOrder(sort) {
  const m = /^(-?)(\w+)$/.exec(String(sort ?? ''));
  const col = m && SORTS[m[2]];
  if (!col) return 't.date DESC, t.created_at DESC';
  const dir = m[1] ? 'DESC' : 'ASC';
  return `${col} ${dir}, t.date DESC, t.created_at DESC`;
}

/**
 * Largest whole-shekel monthly amount for which `lasts(m)` holds (lasts is monotone in m). In whole
 * shekels, so the answer is exact and doesn't depend on the starting guess.
 */
function maxMonthlyBy(lasts, guess) {
  let lo = 0;
  let hi = Math.max(1000, Math.ceil(guess * 2));
  while (lasts(hi) && hi < 1e6) { lo = hi; hi *= 2; }
  while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (lasts(mid)) lo = mid; else hi = mid; }
  return lo;
}

export function api(db, env = process.env, vault = null) {
  const oddsCache = new Map(); // plan → a promise of its path maxes (only the spend may differ)
  // The most you can spend doesn't depend on what you spend now, so a plan's max (and each item's
  // effect on it) is kept: moving the spend, or "Set to", then only re-runs the plan itself.
  const maxCache = new Map();
  const r = Router();

  // ---------- overview ----------
  r.get('/overview', (req, res) => {
    const month = monthOf(req.query.month);
    const goals = goalsWithProgress(db);
    res.json({
      month,
      summary: monthSummary(db, month),
      cashflow: cashflow(db, month, 12),
      netWorth: netWorth(db),
      averages: averages(db, new Date(), [3, 6, 12].includes(Number(req.query.avg)) ? Number(req.query.avg) : 3),
      netWorthHistory: netWorthHistory(db),
      recurring: recurring(db, month),
      goals: { count: goals.length, target: goals.reduce((s, g) => s + g.target, 0), saved: goals.reduce((s, g) => s + g.progress, 0) },
      lastSync: db.prepare("SELECT company, max(finished_at) at, status FROM sync_runs WHERE status != 'running' GROUP BY company").all(),
      vault: vault ? { exists: vault.exists(), unlocked: vault.isUnlocked() } : null,
      missedSyncs: missedSyncs(db),
      months: db.prepare('SELECT DISTINCT month FROM transactions ORDER BY month DESC').all().map((m) => m.month),
    });
  });

  r.get('/trends', (req, res) => res.json(categoryTrend(db, monthOf(req.query.month), Math.min(24, Number(req.query.n) || 6))));

  // ---------- transactions ----------
  r.get('/transactions', (req, res) => {
    const where = ['a.hidden = 0'];
    const args = [];
    const q = req.query;
    if (q.month && MONTH.test(q.month)) { where.push('t.month = ?'); args.push(q.month); }
    if (q.from && DATE.test(q.from)) { where.push('t.date >= ?'); args.push(q.from); }
    if (q.to && DATE.test(q.to)) { where.push('t.date <= ?'); args.push(q.to); }
    if (q.account) { where.push('t.account_id = ?'); args.push(q.account); }
    if (q.category === 'none') where.push("t.category_source = 'default'");
    else if (q.category) { where.push('t.eff_category_id = ?'); args.push(Number(q.category)); }
    if (q.kind) { where.push('c.kind = ?'); args.push(q.kind); }
    if (q.q) { where.push('(t.description LIKE ? OR t.memo LIKE ? OR t.note LIKE ?)'); const like = `%${q.q}%`; args.push(like, like, like); }
    const limit = Math.min(1000, Number(q.limit) || 200);
    const offset = Math.max(0, Number(q.offset) || 0);
    const base = `FROM v_tx t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.eff_category_id WHERE ${where.join(' AND ')}`;
    const rows = db.prepare(`SELECT t.*, a.name account_name, a.kind account_kind, c.name category, c.kind category_kind, c.color
      ${base} ORDER BY ${txOrder(q.sort)} LIMIT ? OFFSET ?`).all(...args, limit, offset);
    // Net like the Overview: income − spending. Transfers (card bills paying for purchases already
    // listed, money moved to savings) are totalled apart, unless they're what's being looked at.
    const t2 = db.prepare(`SELECT count(*) n,
      COALESCE(sum(CASE WHEN c.kind = 'transfer' THEN 0 ELSE t.amount END), 0) net,
      COALESCE(sum(CASE WHEN c.kind = 'income' THEN t.amount ELSE 0 END), 0) income,
      COALESCE(sum(CASE WHEN c.kind = 'expense' OR c.kind IS NULL THEN t.amount ELSE 0 END), 0) spent,
      COALESCE(sum(CASE WHEN c.kind = 'transfer' THEN t.amount ELSE 0 END), 0) transfers,
      COALESCE(sum(t.amount), 0) total ${base}`).get(...args);
    for (const row of rows) row.category_id = row.eff_category_id; // what the totals count it as
    const r2 = (x) => Math.round(x * 100) / 100;
    res.json({ rows, count: t2.n, total: r2(q.kind === 'transfer' ? t2.total : t2.net), income: r2(t2.income), spent: r2(t2.spent), transfers: r2(t2.transfers), all: r2(t2.total) });
  });

  r.patch('/transactions/:id', (req, res) => {
    const b = req.body ?? {};
    const fields = {};
    if ('category_id' in b) {
      const id = num(b.category_id, 'category_id');
      if (!db.prepare('SELECT 1 FROM categories WHERE id = ?').get(id)) bad('unknown category');
      fields.category_id = () => id;
      b.category_source = 'manual';
      fields.category_source = () => 'manual';
    }
    if ('note' in b) fields.note = (v) => str(v, 'note', { optional: true, max: 1000 });
    if (!patch(db, 'transactions', req.params.id, b, fields)) return notFound(res);
    res.json(db.prepare('SELECT * FROM transactions WHERE id = ?').get(req.params.id));
  });

  // Manual (cash) transactions live on manual accounts.
  r.post('/transactions', (req, res) => {
    const b = req.body ?? {};
    const acc = db.prepare("SELECT id FROM accounts WHERE id = ? AND company = 'manual'").get(String(b.account_id ?? ''));
    if (!acc) bad('account_id must be a manual account');
    const date = DATE.test(b.date ?? '') ? b.date : bad('date must be YYYY-MM-DD');
    const amount = num(b.amount, 'amount');
    const category = b.category_id == null ? null : num(b.category_id, 'category_id');
    const id = `manual:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    db.prepare(`INSERT INTO transactions (id, account_id, date, processed_date, month, amount, description, category_id, category_source, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?)`).run(id, acc.id, date, date, date.slice(0, 7), amount,
      str(b.description, 'description'), category, str(b.note, 'note', { optional: true, max: 1000 }));
    res.status(201).json(db.prepare('SELECT * FROM transactions WHERE id = ?').get(id));
  });

  r.delete('/transactions/:id', (req, res) => {
    const n = db.prepare("DELETE FROM transactions WHERE id = ? AND id LIKE 'manual:%'").run(req.params.id).changes;
    n ? res.status(204).end() : res.status(404).json({ error: 'only manual transactions can be deleted' });
  });

  r.get('/export.csv', (req, res) => {
    const month = req.query.month && MONTH.test(req.query.month) ? req.query.month : null;
    const rows = db.prepare(`SELECT t.date, t.processed_date, a.name account, t.description, t.memo, t.amount, t.currency, c.name category, c.kind, t.status,
        t.installment_number, t.installment_total, t.note
      FROM v_tx t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.eff_category_id
      ${month ? 'WHERE t.month = ?' : ''} ORDER BY t.date`).all(...(month ? [month] : []));
    const cols = ['date', 'processed_date', 'account', 'description', 'memo', 'amount', 'currency', 'category', 'kind', 'status', 'installment_number', 'installment_total', 'note'];
    const esc = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="transactions${month ? '-' + month : ''}.csv"`);
    res.send('﻿' + [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n'));
  });

  // ---------- categories & rules ----------
  r.get('/categories', (req, res) => res.json(db.prepare(`SELECT c.*, (SELECT count(*) FROM v_tx t WHERE t.eff_category_id = c.id) n,
    b.monthly_limit FROM categories c LEFT JOIN budgets b ON b.category_id = c.id ORDER BY c.kind, c.name`).all()));
  r.post('/categories', (req, res) => {
    const b = req.body ?? {};
    const kind = ['expense', 'income', 'transfer'].includes(b.kind) ? b.kind : bad('kind must be expense, income or transfer');
    const color = /^#[0-9a-f]{6}$/i.test(b.color ?? '') ? b.color : '#888888';
    try {
      const { lastInsertRowid } = db.prepare('INSERT INTO categories (name, kind, color) VALUES (?, ?, ?)').run(str(b.name, 'name', { max: 60 }), kind, color);
      res.status(201).json(db.prepare('SELECT * FROM categories WHERE id = ?').get(lastInsertRowid));
    } catch (e) {
      if (/UNIQUE/.test(e.message)) bad('a category with that name exists');
      throw e;
    }
  });
  r.patch('/categories/:id', (req, res) => {
    const n = patch(db, 'categories', Number(req.params.id), req.body ?? {}, {
      name: (v) => str(v, 'name', { max: 60 }),
      color: (v) => (/^#[0-9a-f]{6}$/i.test(v) ? v : bad('color must be #rrggbb')),
      kind: (v) => (['expense', 'income', 'transfer'].includes(v) ? v : bad('bad kind')),
    });
    n ? res.json(db.prepare('SELECT * FROM categories WHERE id = ?').get(req.params.id)) : notFound(res);
  });
  r.delete('/categories/:id', (req, res) => {
    const n = db.prepare('DELETE FROM categories WHERE id = ?').run(Number(req.params.id)).changes;
    if (n) recategorizeAll(db);
    n ? res.status(204).end() : notFound(res);
  });

  r.get('/rules', (req, res) => res.json(db.prepare(`SELECT r.*, c.name category, c.color FROM rules r JOIN categories c ON c.id = r.category_id
    ORDER BY r.priority DESC, c.name, r.pattern`).all()));
  r.post('/rules', (req, res) => {
    const b = req.body ?? {};
    const pattern = str(b.pattern, 'pattern', { max: 200 });
    const field = b.field === 'scraper_category' ? 'scraper_category' : 'description';
    const category = num(b.category_id, 'category_id');
    if (!db.prepare('SELECT 1 FROM categories WHERE id = ?').get(category)) bad('unknown category');
    db.prepare(`INSERT INTO rules (pattern, field, category_id, priority) VALUES (?, ?, ?, ?)
      ON CONFLICT(pattern, field) DO UPDATE SET category_id = excluded.category_id, priority = excluded.priority`)
      .run(pattern, field, category, b.priority == null ? 100 : num(b.priority, 'priority'));
    // A rule made from a transaction should also win over a manual pick on matching ones if asked.
    if (b.overrideManual) db.prepare("UPDATE transactions SET category_source = 'rule' WHERE category_source = 'manual' AND instr(lower(description), lower(?)) > 0").run(pattern);
    res.status(201).json({ recategorized: recategorizeAll(db) });
  });
  r.delete('/rules/:id', (req, res) => {
    const n = db.prepare('DELETE FROM rules WHERE id = ?').run(Number(req.params.id)).changes;
    n ? res.json({ recategorized: recategorizeAll(db) }) : notFound(res);
  });

  // ---------- budgets ----------
  r.get('/budgets', (req, res) => {
    const month = monthOf(req.query.month);
    const prev = db.prepare(`SELECT t.eff_category_id category_id, -sum(t.amount) / 3.0 avg FROM v_tx t JOIN categories c ON c.id = t.eff_category_id
      WHERE c.kind = 'expense' AND t.month IN (?, ?, ?) GROUP BY t.eff_category_id`).all(...lastMonths(month, 3));
    res.json({ month, budgets: budgetStatus(db, month), avg3: Object.fromEntries(prev.map((p) => [p.category_id, Math.round(p.avg)])) });
  });
  r.put('/budgets/:categoryId', (req, res) => {
    const id = Number(req.params.categoryId);
    const cat = db.prepare('SELECT kind FROM categories WHERE id = ?').get(id);
    if (!cat) return notFound(res);
    if (cat.kind !== 'expense') bad('budgets are for expense categories');
    db.prepare('INSERT INTO budgets (category_id, monthly_limit) VALUES (?, ?) ON CONFLICT DO UPDATE SET monthly_limit = excluded.monthly_limit')
      .run(id, num(req.body?.monthly_limit, 'monthly_limit', { min: 0 }));
    res.json({ ok: true });
  });
  r.delete('/budgets/:categoryId', (req, res) => {
    db.prepare('DELETE FROM budgets WHERE category_id = ?').run(Number(req.params.categoryId));
    res.status(204).end();
  });

  // ---------- savings goals ----------
  // Card purchases count in their billing month (default) or purchase month.
  r.get('/settings/card-month', (req, res) => res.json({ mode: cardMonthMode(db) }));
  r.put('/settings/card-month', (req, res) => {
    const mode = req.body?.mode === 'purchase' ? 'purchase' : 'billing';
    db.prepare("INSERT INTO settings (key, value) VALUES ('card_month', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(mode));
    res.json({ mode, moved: applyCardMonths(db) });
  });

  // Optional sections of the Retire page, off until switched on here: { gemel }.
  const retireExtras = () => { try { return { gemel: false, ...JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'retire:extras'").get()?.value ?? '{}') }; } catch { return { gemel: false }; } };
  r.get('/settings/retire-extras', (req, res) => res.json(retireExtras()));
  r.put('/settings/retire-extras', (req, res) => {
    const v = { ...retireExtras(), ...(typeof req.body?.gemel === 'boolean' ? { gemel: req.body.gemel } : {}) };
    db.prepare("INSERT INTO settings (key, value) VALUES ('retire:extras', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(v));
    res.json(v);
  });

  // Stocks held elsewhere (e.g. RSUs): symbol + shares, valued from live prices.
  r.get('/holdings', (req, res) => res.json(listHoldings(db)));
  // Stocks vs bonds vs cash, and the cash goal (?goalMonths=24, ?trackId=…&track=stocks|general|bonds|cash).
  r.get('/mix', (req, res) => res.json(assetMix(db, { goalMonths: req.query.goalMonths, track: req.query.trackId ? { id: String(req.query.trackId), value: String(req.query.track) } : null })));
  r.get('/savings', async (req, res) => {
    await grantRates(db).catch(() => 0); // each RSU grant's dollar rate on its date, looked up once
    res.json(await savingsHistory(db, { range: String(req.query.range ?? '1y') }));
  });
  r.put('/holdings/:symbol', async (req, res) => {
    const s = saveHolding(db, { symbol: req.params.symbol, shares: req.body?.shares, label: req.body?.label, taxMode: req.body?.taxMode, costBasis: req.body?.costBasis, incomeRate: req.body?.incomeRate });
    await refreshHoldings(db);
    res.json(listHoldings(db).find((h) => h.symbol === s));
  });
  r.delete('/holdings/:symbol', (req, res) => (removeHolding(db, req.params.symbol) ? res.status(204).end() : notFound(res)));
  r.post('/holdings/refresh', async (req, res) => res.json(await refreshHoldings(db)));

  // Securities portfolios read after syncs (FIBI): total, gain over cost, holdings.
  r.get('/portfolios', (req, res) => res.json(db.prepare("SELECT key, value FROM settings WHERE key LIKE 'portfolio:%'").all()
    .map((r) => ({ key: r.key, company: r.key.slice('portfolio:'.length), ...JSON.parse(r.value) }))));
  r.get('/goals', (req, res) => res.json(goalsWithProgress(db)));
  const goalFields = {
    name: (v) => str(v, 'name', { max: 80 }),
    target: (v) => num(v, 'target', { min: 0 }),
    saved: (v) => num(v, 'saved', { min: 0 }),
    target_date: (v) => (v ? (DATE.test(v) ? v : bad('target_date must be YYYY-MM-DD')) : null),
    account_id: (v) => (v ? (db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(v) ? v : bad('unknown account')) : null),
    color: (v) => (/^#[0-9a-f]{6}$/i.test(v) ? v : '#2a9d8f'),
  };
  r.post('/goals', (req, res) => {
    const b = req.body ?? {};
    const { lastInsertRowid } = db.prepare('INSERT INTO goals (name, target, saved, target_date, account_id, color) VALUES (?, ?, ?, ?, ?, ?)')
      .run(goalFields.name(b.name), goalFields.target(b.target), b.saved ? goalFields.saved(b.saved) : 0, goalFields.target_date(b.target_date),
        goalFields.account_id(b.account_id), goalFields.color(b.color ?? ''));
    res.status(201).json(goalsWithProgress(db).find((g) => g.id === Number(lastInsertRowid)));
  });
  r.patch('/goals/:id', (req, res) => (patch(db, 'goals', Number(req.params.id), req.body ?? {}, goalFields) ? res.json({ ok: true }) : notFound(res)));
  r.delete('/goals/:id', (req, res) => (db.prepare('DELETE FROM goals WHERE id = ?').run(Number(req.params.id)).changes ? res.status(204).end() : notFound(res)));
  r.post('/goals/:id/contribute', (req, res) => {
    const id = Number(req.params.id);
    const amount = num(req.body?.amount, 'amount');
    const date = DATE.test(req.body?.date ?? '') ? req.body.date : new Date().toISOString().slice(0, 10);
    const n = tx(db, () => {
      const c = db.prepare('UPDATE goals SET saved = max(0, saved + ?) WHERE id = ?').run(amount, id).changes;
      if (c) db.prepare('INSERT INTO goal_contributions (goal_id, date, amount) VALUES (?, ?, ?)').run(id, date, amount);
      return c;
    });
    n ? res.json(goalsWithProgress(db).find((g) => g.id === id)) : notFound(res);
  });

  // ---------- debts ----------
  const debtFields = {
    name: (v) => str(v, 'name', { max: 80 }),
    kind: (v) => (['mortgage', 'loan', 'car', 'card', 'overdraft', 'student', 'other'].includes(v) ? v : 'other'),
    balance: (v) => num(v, 'balance', { min: 0 }),
    apr: (v) => num(v, 'apr', { min: 0 }),
    min_payment: (v) => num(v, 'min_payment', { min: 0 }),
    original_amount: (v) => num(v, 'original_amount', { min: 0, optional: true }),
    match_pattern: (v) => str(v, 'match_pattern', { optional: true, max: 100 }),
    notes: (v) => str(v, 'notes', { optional: true, max: 1000 }),
  };
  r.get('/debts', (req, res) => {
    const debts = db.prepare('SELECT * FROM debts ORDER BY balance DESC').all().map((d) => ({
      ...d,
      payoff: amortize(d.balance, d.apr, d.min_payment),
      payments: db.prepare('SELECT date, amount, transaction_id FROM debt_payments WHERE debt_id = ? ORDER BY date DESC LIMIT 24').all(d.id),
      paid: db.prepare('SELECT count(*) n, COALESCE(sum(amount), 0) total FROM debt_payments WHERE debt_id = ?').get(d.id),
    })).map((d) => ({ ...d, payoff: { months: Number.isFinite(d.payoff.months) ? d.payoff.months : null, interest: Number.isFinite(d.payoff.interest) ? d.payoff.interest : null } }));
    const extra = Math.max(0, Number(req.query.extra) || 0);
    res.json({ debts, plans: { avalanche: payoffPlan(debts, extra, 'avalanche'), snowball: payoffPlan(debts, extra, 'snowball'), minimum: payoffPlan(debts, 0, 'avalanche') }, extra });
  });
  r.post('/debts', (req, res) => {
    const b = req.body ?? {};
    const { lastInsertRowid } = db.prepare(`INSERT INTO debts (name, kind, balance, apr, min_payment, original_amount, match_pattern, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(debtFields.name(b.name), debtFields.kind(b.kind), debtFields.balance(b.balance), debtFields.apr(b.apr ?? 0),
      debtFields.min_payment(b.min_payment ?? 0), debtFields.original_amount(b.original_amount), debtFields.match_pattern(b.match_pattern), debtFields.notes(b.notes));
    res.status(201).json(db.prepare('SELECT * FROM debts WHERE id = ?').get(lastInsertRowid));
  });
  r.patch('/debts/:id', (req, res) => (patch(db, 'debts', Number(req.params.id), req.body ?? {}, debtFields) ? res.json({ ok: true }) : notFound(res)));
  r.delete('/debts/:id', (req, res) => (db.prepare('DELETE FROM debts WHERE id = ?').run(Number(req.params.id)).changes ? res.status(204).end() : notFound(res)));
  r.post('/debts/:id/payments', (req, res) => {
    const id = Number(req.params.id);
    const debt = db.prepare('SELECT * FROM debts WHERE id = ?').get(id);
    if (!debt) return notFound(res);
    const amount = num(req.body?.amount, 'amount', { min: 0 });
    const date = DATE.test(req.body?.date ?? '') ? req.body.date : new Date().toISOString().slice(0, 10);
    // Manual entry: the user says how much of it was principal (default: all of it).
    const principal = req.body?.principal == null ? amount : num(req.body.principal, 'principal', { min: 0 });
    tx(db, () => {
      db.prepare('INSERT INTO debt_payments (debt_id, date, amount) VALUES (?, ?, ?)').run(id, date, amount);
      db.prepare('UPDATE debts SET balance = max(0, balance - ?) WHERE id = ?').run(principal, id);
    });
    res.json(db.prepare('SELECT * FROM debts WHERE id = ?').get(id));
  });

  // ---------- accounts ----------
  r.get('/accounts', (req, res) => res.json(db.prepare(`SELECT a.*, (SELECT count(*) FROM transactions t WHERE t.account_id = a.id) n,
    (SELECT max(date) FROM transactions t WHERE t.account_id = a.id) last_txn FROM accounts a ORDER BY a.company = 'manual', a.kind, a.name`).all()));
  r.post('/accounts', (req, res) => {
    const b = req.body ?? {};
    // A pension fund or a keren hishtalmut is an investment account; the pension is kept apart from
    // net worth, and the id marks a keren hishtalmut as tax-free whatever it's called.
    const special = ['pension', 'hishtalmut', 'property'].includes(b.kind) ? b.kind : null;
    const kind = special === 'property' ? 'other' : special ? 'investment' : ['bank', 'savings', 'investment', 'other'].includes(b.kind) ? b.kind : 'other';
    const owner = b.owner === 'spouse' ? 'spouse' : 'me';
    const availableFrom = /^\d{4}-\d{2}-\d{2}$/.test(b.available_from ?? '') ? b.available_from : null;
    const id = `manual:${special && special !== 'pension' ? `${special}-` : ''}${Date.now().toString(36)}`;
    const balance = num(b.balance ?? 0, 'balance');
    const today = new Date().toISOString().slice(0, 10);
    tx(db, () => {
      db.prepare(`INSERT INTO accounts (id, company, account_number, name, kind, currency, balance, balance_date, pension, owner, available_from) VALUES (?, 'manual', '', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, str(b.name, 'name', { max: 80 }), kind, /^[A-Z]{3}$/.test(b.currency ?? '') ? b.currency : 'ILS', balance, today, special === 'pension' ? 1 : 0, owner, availableFrom);
      db.prepare('INSERT INTO balance_history (account_id, date, balance) VALUES (?, ?, ?)').run(id, today, balance);
    });
    res.status(201).json(db.prepare('SELECT * FROM accounts WHERE id = ?').get(id));
  });
  r.patch('/accounts/:id', (req, res) => {
    const b = req.body ?? {};
    const acc = db.prepare('SELECT * FROM accounts WHERE id = ?').get(req.params.id);
    if (!acc) return notFound(res);
    const fields = {
      name: (v) => str(v, 'name', { max: 80 }),
      hidden: (v) => (v ? 1 : 0),
      in_net_worth: (v) => (v ? 1 : 0),
      kind: (v) => (['bank', 'card', 'savings', 'investment', 'other'].includes(v) ? v : bad('bad kind')),
      owner: (v) => (v === 'spouse' ? 'spouse' : 'me'),
      available_from: (v) => (v == null || v === '' ? null : /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : bad('available_from must be a date')),
    };
    if ('balance' in b) {
      const bal = num(b.balance, 'balance');
      const today = new Date().toISOString().slice(0, 10);
      fields.balance = () => bal;
      fields.balance_date = () => today;
      b.balance_date = today;
      db.prepare('INSERT INTO balance_history (account_id, date, balance) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET balance = excluded.balance').run(acc.id, today, bal);
    }
    patch(db, 'accounts', acc.id, b, fields);
    res.json(db.prepare('SELECT * FROM accounts WHERE id = ?').get(acc.id));
  });
  r.delete('/accounts/:id', (req, res) => {
    const n = db.prepare("DELETE FROM accounts WHERE id = ? AND company = 'manual'").run(req.params.id).changes;
    n ? res.status(204).end() : res.status(400).json({ error: 'only manual accounts can be deleted; hide synced ones instead' });
  });

  // ---------- connections (which banks and cards to sync) ----------
  // One Zero is left out: its login needs a long-term OTP token flow this app doesn't do.
  const PICKABLE = [...Object.entries(SCRAPERS).filter(([t]) => t !== 'oneZero').map(([type, d]) => ({ type, name: d.name })),
    ...Object.entries(CUSTOM).map(([type, d]) => ({ type, name: d.name }))];
  r.get('/connections/available', (req, res) => res.json({ available: PICKABLE, configured: configuredCompanies(env) }));
  r.put('/connections', (req, res) => {
    const list = Array.isArray(req.body?.companies) ? req.body.companies.map(String) : null;
    if (!list || list.length > 30) return res.status(400).json({ error: 'companies: a list of connection types' });
    for (const c of list) {
      const [type, who, extra] = c.split('@');
      if (extra !== undefined || !PICKABLE.some((p) => p.type === type) || (who !== undefined && !/^[a-z0-9]{1,20}$/.test(who))) return res.status(400).json({ error: `unknown connection "${c}"` });
    }
    const unique = [...new Set(list)];
    saveSetting(db, 'companies', unique);
    env.COMPANIES = unique.join(',');
    res.json({ configured: unique });
  });

  // ---------- sync ----------
  r.get('/sync', (req, res) => {
    const companies = configuredCompanies(env).map((c) => {
      try {
        const { missing, name } = credentialsFor(c, credentialSource(env, vault));
        const fields = loginFieldsFor(c, env).map((f) => ({ field: f, key: keyFor(c, f), inEnv: Boolean(env[keyFor(c, f)]) }));
        return { company: c, name: companyLabel(c), ready: missing.length === 0, missing, fields, autoSync: autoSync(db, c, env), needsCode: needsCode(c, env), ...connectionInfo(c) };
      } catch (e) {
        return { company: c, name: c, ready: false, missing: [], error: e.message };
      }
    });
    res.json({
      inProgress: syncInProgress(),
      schedule: env.SYNC_CRON ?? '23 6,18 * * *',
      companies,
      vault: vaultStatus(),
      missed: missedSyncs(db),
      live,
      runs: db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 20').all().map(runView),
    });
  });
  // Poll target while a sync runs: small and cheap.
  r.get('/sync/live', (req, res) => res.json({ ...live, lastRuns: live.running ? [] : db.prepare('SELECT * FROM sync_runs WHERE id IN (SELECT max(id) FROM sync_runs GROUP BY company)').all().map(runView) }));
  r.get('/sync/runs/:id/screenshot', (req, res) => {
    const f = shotPath(Number(req.params.id));
    if (!f || !existsSync(f)) return notFound(res);
    res.setHeader('Cache-Control', 'private, no-store');
    res.sendFile(f);
  });
  r.put('/sync/auto/:company', (req, res) => {
    if (!configuredCompanies(env).includes(req.params.company)) return notFound(res);
    if (needsCode(req.params.company, env)) return res.status(409).json({ error: 'This connection asks for an SMS code each time, so it can only sync when you tap Sync' });
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(`auto_sync:${req.params.company}`, req.body?.on ? 'true' : 'false');
    res.json({ company: req.params.company, autoSync: Boolean(req.body?.on) });
  });
  r.post('/sync/otp', (req, res) => {
    const b = req.body ?? {};
    const out = answerOtp(String(b.company ?? ''), { code: b.code, phone: b.phone, cancel: Boolean(b.cancel), id: b.id });
    res.status(out.ok ? 200 : 409).json(out);
  });
  r.post('/sync', (req, res) => {
    if (syncInProgress()) return res.status(409).json({ error: 'a sync is already running' });
    const only = req.body?.company && configuredCompanies(env).includes(req.body.company) ? req.body.company : undefined;
    let from;
    if (req.body?.from) {
      if (!only) bad('"from" needs a company');
      if (!DATE.test(req.body.from) || req.body.from > new Date().toISOString().slice(0, 10) || req.body.from < '2000-01-01') bad('from must be a past date, YYYY-MM-DD');
      from = req.body.from;
    }
    syncAll(db, { env, only, vault, from }).catch((e) => console.error('[sync]', e));
    res.status(202).json({ started: true });
  });

  // ---------- encrypted logins ----------
  const vaultStatus = () => (vault ? { enabled: true, exists: vault.exists(), unlocked: vault.isUnlocked(), lockedBy: vault.isUnlocked() ? null : vault.lockedBy, lockedAt: vault.isUnlocked() ? null : vault.lockedAt, keys: vault.keys(), hasPassphrase: vault.hasPassphrase(), passkeys: vault.passkeyIds().length } : { enabled: false });
  const needVault = () => vault ?? bad('vault not configured');
  r.get('/vault', (req, res) => res.json(vaultStatus()));
  r.post('/vault/setup', async (req, res) => {
    const v = needVault();
    // Logins still in .env move into the vault, so they can be deleted from .env.
    await v.create(String(req.body?.passphrase ?? ''), pickLogins(env, req.body?.logins, { includeEnv: true }));
    res.status(201).json(vaultStatus());
  });
  r.post('/vault/unlock', async (req, res) => {
    await needVault().unlock(String(req.body?.passphrase ?? ''));
    res.json(vaultStatus());
  });
  r.post('/vault/lock', (req, res) => { needVault().lock(); res.json(vaultStatus()); });
  r.put('/vault/logins', (req, res) => { needVault().update(pickLogins(env, req.body?.logins)); res.json(vaultStatus()); });
  // Add a backup passphrase, or change it. Changing needs the current one; adding needs the vault unlocked.
  r.post('/vault/passphrase', async (req, res) => {
    const v = needVault();
    if (v.hasPassphrase()) await v.changePassphrase(String(req.body?.current ?? ''), String(req.body?.next ?? ''));
    else await v.setPassphrase(String(req.body?.next ?? ''));
    res.json(vaultStatus());
  });
  r.post('/vault/reset', (req, res) => {
    if (req.body?.confirm !== 'RESET') bad('confirm must be "RESET"');
    needVault().reset();
    res.json(vaultStatus());
  });

  function shotPath(id) { return env.SHOTS_DIR && Number.isInteger(id) ? join(env.SHOTS_DIR, `run-${id}.png`) : null; }
  function runView(run) {
    let debug = null;
    try { debug = run.debug ? JSON.parse(run.debug) : null; } catch { /* old row */ }
    const f = shotPath(run.id);
    return { ...run, debug, explain: run.status === 'error' ? explainError(run.error, run.stage, debug?.text) : null, screenshot: Boolean(f && existsSync(f)) };
  }

  const getSetting = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value ?? null;
  const setSetting = (k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));

  // ---------- where could I retire ----------
  r.get('/retire', async (req, res) => {
    const q = req.query;
    const clamp = (v, lo, hi, d) => (v !== '' && v != null && Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
    const n = [3, 6, 12].includes(Number(q.avg)) ? Number(q.avg) : 12;
    const avg = averages(db, new Date(), n);
    const typical = avg?.expenses ?? 0;
    const rent = avg?.byCategory?.find((c) => c.name === 'Housing')?.monthly ?? 0;
    const monthly = clamp(q.monthly, 0, 1e6, 0) || typical;
    const aptMode = ['rent', 'live', 'sell', 'swap'].includes(q.apt) ? q.apt : 'rent';
    // Selling isn't today: the debt is still paid from savings, the money comes in later.
    const money = capitalFrom(netWorth(db));
    // Birthdate is kept on the server so every device plans with it; age follows the calendar.
    if (q.birth && DATE.test(q.birth) && ageOn(q.birth) >= 18 && ageOn(q.birth) <= 90) {
      db.prepare("INSERT INTO settings (key, value) VALUES ('retire:birthdate', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(q.birth);
    }
    const birth = db.prepare("SELECT value FROM settings WHERE key = 'retire:birthdate'").get()?.value;
    if (q.spouseBirth && DATE.test(q.spouseBirth) && ageOn(q.spouseBirth) >= 18 && ageOn(q.spouseBirth) <= 100) {
      db.prepare("INSERT INTO settings (key, value) VALUES ('retire:spouseBirth', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(q.spouseBirth);
    }
    const spouseBirth = db.prepare("SELECT value FROM settings WHERE key = 'retire:spouseBirth'").get()?.value ?? null;
    if (!birth) return res.json({ needBirth: true });
    const plan = {
      age: ageOn(birth), birth, pensionAge: [60, 62, 64, 67].includes(Number(q.pensionAge)) ? Number(q.pensionAge) : 67,
      until: [90, 95, 100].includes(Number(q.until)) ? Number(q.until) : 95, ret: clamp(q.ret, 0, 0.08, 0.03), gainsTax: 0.25,
      pension: money.pension, bituachLeumi: q.bl !== '0', incomes: [],
      apt: null, notWorking: true, // you pay Bituach Leumi + health yourself once retired
    };
    // Handover from the purchase contract (appendix A). A reduced-price (מחיר מופחת) apartment can't
    // be sold until 5 years after its completion certificate or 7 years after the lottery, whichever
    // comes first (clause 4.16, appendix ח); ₪450,000 to the Housing Ministry otherwise.
    if (q.keysDate && DATE.test(q.keysDate)) setSetting('retire:keys', q.keysDate);
    if (q.lotteryDate && DATE.test(q.lotteryDate)) setSetting('retire:lottery', q.lotteryDate);
    const keysDate = getSetting('retire:keys') ?? new Date().toISOString().slice(0, 10); // set on the page
    const lotteryDate = getSetting('retire:lottery');
    const plusYears = (iso, n) => `${Number(iso.slice(0, 4)) + n}${iso.slice(4)}`;
    const afterCompletion = plusYears(keysDate, 5); // completion certificate ≈ handover
    const afterLottery = lotteryDate ? plusYears(lotteryDate, 7) : null;
    const sellFrom = afterLottery && afterLottery < afterCompletion ? afterLottery : afterCompletion;
    // The plan's years are calendar years from next January (year 0 = next year), so a dated event
    // lands in its own year: the keys in Jun 2028 in 2028, a sale in Jul 2029 in 2029.
    const planStart = Date.UTC(Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric' }).format(new Date())) + 1, 0, 1);
    const yearsTo = (iso) => Math.max(0, (Date.parse(iso) - planStart) / (365.25 * 86_400_000));
    if (money.property) {
      // Rent, sale price, upkeep and setup: entered on the page and kept on the server.
      for (const [k, max] of [['aptRent', 1e5], ['aptPrice', 5e7], ['aptUpkeep', 1e5], ['aptSetup', 1e7], ['aptBuy', 5e7], ['aptBuyCosts', 1e7]]) {
        if (q[k] !== undefined && q[k] !== '' && Number.isFinite(Number(q[k]))) setSetting(`retire:${k}`, Math.min(max, Math.max(0, Number(q[k]))));
      }
      const saved = (k, d) => { const v = Number(getSetting(`retire:${k}`)); return Number.isFinite(v) && getSetting(`retire:${k}`) != null ? v : d; };
      plan.apt = { mode: aptMode, rent: saved('aptRent', 0), saves: rent, start: yearsTo(keysDate), value: money.property,
        salePrice: saved('aptPrice', money.property), upkeep: saved('aptUpkeep', APT_UPKEEP), setup: saved('aptSetup', APT_SETUP),
        // Sell & buy: the next home's price and the costs of moving into it (purchase tax is worked out).
        buyPrice: saved('aptBuy', Math.round(saved('aptPrice', money.property) * 1.15 / 50_000) * 50_000), buyCosts: saved('aptBuyCosts', 100_000),
        sellAt: yearsTo(sellFrom), keysDate, lotteryDate, sellFrom, sellRule: sellFrom === afterLottery ? 'lottery' : 'completion' };
    }
    const kept = (k, d) => { const v = getSetting(`retire:${k}`); return v != null && Number.isFinite(Number(v)) ? Number(v) : d; };
    // Stress test: a start like 2000's, nothing that hasn't arrived yet. (The odds are worked out
    // on the plan itself, never on a stress test.)
    const oddsOnly = q.odds === '1';
    const stress = q.stress === '1' && !oddsOnly;
    plan.stress = stress;
    // Money in & out (items): every income and cost besides savings, kept on the server. Made once
    // from the older settings (incomes, the car, insurance, a future-dated "other money" account).
    const planStartYear = new Date(planStart).getUTCFullYear();
    if (getSetting('retire:items') == null) {
      let oldIncomes = [];
      try { oldIncomes = JSON.parse(getSetting('retire:incomes') ?? '[]'); } catch { /* none */ }
      const items0 = itemsFromOld({ incomes: oldIncomes, carPrice: kept('carPrice', CAR.price), carEvery: kept('carEvery', CAR.every), insurance: kept('insurance', INSURANCE),
        birth, startYear: planStartYear, later: money.later });
      setSetting('retire:items', JSON.stringify(items0));
      for (const a of money.later) db.prepare("DELETE FROM accounts WHERE id = ? AND company = 'manual'").run(a.id); // they're items now
    }
    if (q.items) { try { setSetting('retire:items', JSON.stringify(normalizeItems(JSON.parse(q.items)))); } catch { /* ignore a bad list */ } }
    const items = normalizeItems(JSON.parse(getSetting('retire:items') ?? '[]'));
    const planYears = Math.max(1, plan.until - plan.age);
    const fromItems = itemsToPlan(items, { yearsTo, years: planYears, stress });
    plan.items = items;
    plan.incomes = fromItems.incomes;
    plan.windfalls = fromItems.windfalls;
    plan.car = null;
    plan.insurance = 0;
    if (money.spousePension > 0) plan.spouse = { pension: money.spousePension, age: spouseBirth ? ageOn(spouseBirth) : plan.age, birth: spouseBirth };
    const indices = await loadIndices(db);
    // Under stress the quick model (the choices' "max") starts the invested part lower by what the
    // 2000s took from it against the usual return over those ten years.
    const invested = Math.max(0, money.liquid - nwCash(netWorth(db)));
    const decadeLoss = 1 - START_2000.reduce((x, r) => x * (1 + r), 1) / (1 + plan.ret) ** START_2000.length;
    if (stress) money.capital -= Math.round(invested * decadeLoss);
    const out = whereToRetire({ monthly, capital: money.capital, places: ratios(indices), plan });
    const pick = q.place && q.place !== 'IL' ? out.rows.find((r) => r.id === q.place) : null;
    const chosen = pick ?? out.home;
    const chosenBasics = pick ? out.abroadFor(pick.id) : out.basics;
    // What each choice would mean, for the option buttons.
    const cap = Math.max(0, money.capital);
    const variant = (over, c = cap) => { const vb = planBasics({ ...plan, ...over }); return { annuity: vb.annuity, max: Math.round(maxMonthly(vb, c)) }; };
    const options = {
      pensionAge: Object.fromEntries([60, 62, 64, 67].map((a) => [a, variant({ pensionAge: a })])),
      ret: Object.fromEntries([0.02, 0.03, 0.04, 0.05].map((x) => [x, variant({ ret: x })])),
      until: Object.fromEntries([90, 95, 100].map((x) => [x, variant({ until: x })])),
      bl: variant({ bituachLeumi: !plan.bituachLeumi }),
      apt: plan.apt ? Object.fromEntries(['rent', 'live', 'sell', 'swap'].map((m) => [m, variant({ apt: { ...plan.apt, mode: m } })])) : null,
    };
    // The best pension age and apartment plan together: one can change which of the other wins, so
    // every pair is tried rather than each on its own.
    options.best = [60, 62, 64, 67].flatMap((a) => (plan.apt ? ['rent', 'live', 'sell'] : [null]).map((m) => ({ pensionAge: a, apt: m,
      max: variant({ pensionAge: a, ...(m ? { apt: { ...plan.apt, mode: m } } : {}) }).max })))
      .reduce((x, y) => (y.max > x.max ? y : x));
    // What to sell, and when: from the first tax year without salary.
    const nwNow = netWorth(db);
    let pots = potsFrom(db, nwNow);
    // Under stress the plan runs on the 2000s' market instead of the steady return.
    const market = stress ? stressPath(Math.max(1, plan.until - plan.age), plan.ret) : null;
    const payments = scheduledPayments(db, nwNow, Date.now(), planStart);
    const startYear = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric' }).format(new Date())) + 1;
    // The order to sell taxable holdings in: chosen on the page, kept on the server.
    if (q.sellMode && SELL_ORDERS.includes(q.sellMode)) {
      let custom = [];
      try { custom = q.sellIds ? JSON.parse(q.sellIds).filter((x) => typeof x === 'string').slice(0, 100) : JSON.parse(getSetting('retire:sellOrder') ?? '{}').custom ?? []; } catch { /* keep none */ }
      setSetting('retire:sellOrder', JSON.stringify({ mode: q.sellMode, custom }));
    }
    // A קופת גמל להשקעה, paid out as a tax-free annuity from 60: its settings are kept on the server.
    let gs = {};
    try { gs = JSON.parse(getSetting('retire:gemel') ?? '{}') ?? {}; } catch { /* defaults */ }
    if (q.gemel) {
      try {
        const g = JSON.parse(q.gemel);
        const num = (v, lo, hi, d) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Math.min(hi, Math.max(lo, Number(v))) : d);
        gs = { on: Boolean(g.on), who: g.who === 'both' ? 'both' : 'me', perYear: num(g.perYear, 0, 1e6, GEMEL.cap2026), thisYear: g.thisYear !== false,
          age: Math.round(num(g.age, 60, 80, GEMEL.age)), years: g.years == null || g.years === '' ? null : Math.round(num(g.years, 1, 40, null)),
          factor: num(g.factor, 100, 400, GEMEL.factorMan), factorSpouse: num(g.factorSpouse, 100, 400, GEMEL.factorWoman), fee: num(g.fee, 0, 2, GEMEL.fee * 100),
          start: num(g.start, 0, 1e8, 0), swap: Boolean(g.swap), keep: g.keep !== false && g.keep !== 'false',
          // In stages: this share (%) at the first age, the rest at age2 with its own factor.
          part: num(g.part, 0, 100, 100), age2: Math.round(num(g.age2, 60, 85, 67)), factor2: num(g.factor2, 100, 400, GEMEL.factor67), factor2Spouse: num(g.factor2Spouse, 100, 400, GEMEL.factor67Woman) };
        setSetting('retire:gemel', JSON.stringify(gs));
      } catch { /* ignore a bad value */ }
    }
    const gset = { on: false, who: 'me', perYear: GEMEL.cap2026, thisYear: true, age: GEMEL.age, years: null, factor: GEMEL.factorMan, factorSpouse: GEMEL.factorWoman, fee: GEMEL.fee * 100, start: 0, swap: false, keep: true, part: 100, age2: 67, factor2: GEMEL.factor67, factor2Spouse: GEMEL.factor67Woman, ...gs };
    // Deposits each year until its payout age (or for `years`), and this year's ceiling now, by 31 Dec,
    // counted in the plan's first year. The ceiling rises with the מדד: the same in today's shekels.
    const gemelFor = (on) => {
      if (!on) return null;
      const people = [{ id: 'gemel-me', name: gset.who === 'both' ? 'Your investment gemel' : 'Investment gemel', age: plan.age, factor: gset.factor, factor2: gset.factor2 }];
      if (gset.who === 'both' && plan.spouse?.birth) people.push({ id: 'gemel-spouse', name: 'Spouse’s investment gemel', age: plan.spouse.age, factor: gset.factorSpouse, factor2: gset.factor2Spouse });
      const accounts = people.map((x) => {
        const payT = Math.max(1, gset.age - x.age);
        const deposits = {};
        for (let t = 0; t < payT && (gset.years == null || t < gset.years); t++) deposits[t] = gset.perYear;
        if (gset.thisYear) deposits[0] = (deposits[0] ?? 0) + GEMEL.cap2026;
        const t2 = Math.max(payT, gset.age2 - x.age);
        const payouts = gset.part >= 100 || t2 <= payT ? [{ t: payT, part: 1, factor: x.factor }]
          : [...(gset.part > 0 ? [{ t: payT, part: gset.part / 100, factor: x.factor }] : []), { t: t2, part: 1, factor: x.factor2 }];
        return { id: x.id, name: x.name, deposits, payT, factor: x.factor, payouts, payAge: x.age + payT, ...(x.id === 'gemel-me' && gset.start > 0 ? { start: gset.start } : {}) };
      });
      return { fee: gset.fee / 100, keep: gset.keep, accounts };
    };
    // Hidden (the default) means not in the plan either: nothing changes the numbers out of sight.
    const gemelShown = retireExtras().gemel;
    if (!gemelShown) gset.on = false;
    const gemel = gemelFor(gset.on);
    // The cushion: years of spending kept in bonds and cash (the same months as the cash goal on Savings).
    if (q.cushion === '0' || q.cushion === '1') setSetting('retire:cushion', q.cushion);
    if (q.cushionYears !== undefined && Number(q.cushionYears) >= 0.5 && Number(q.cushionYears) <= 5) setSetting('mix:goalMonths', Math.round(Number(q.cushionYears) * 12));
    const cushionOn = getSetting('retire:cushion') !== '0'; // on unless switched off
    const cushionYears = (Number(getSetting('mix:goalMonths')) || CUSHION.years * 12) / 12;
    const cushionFor = (on) => (on ? { years: cushionYears, ret: CUSHION.ret } : null);
    const cushion = cushionFor(cushionOn);
    // The gemel's money already in it, swapped for the same amount of your investments set aside
    // (relabelled, e.g. as a child's portfolio): those leave the plan, the gemel's balance joins it.
    const potsWith = (on) => (on && gset.swap && gset.start > 0 ? setAside(pots, gset.start) : pots);
    const potsOff = pots;
    pots = potsWith(gset.on);
    const so = JSON.parse(getSetting('retire:sellOrder') ?? '{"mode":"tax","custom":[]}');
    const order = sellOrder(pots, so.mode, so.custom);
    const sug = suggest({ pots, payments, b: chosenBasics, monthly: chosen.targetMonthly, age: plan.age, startYear, ret: plan.ret, order, gemel, cushion, path: market });
    // Your own order decides when the RSUs are sold too, unless you pick a pace for them.
    const pickId = ['need', '31', '35', 'all'].includes(q.rsu) ? q.rsu : so.mode === 'custom' ? 'need' : sug.best;
    const run = sug.options.find((o) => o.id === pickId).run;
    const capFor = { need: 0, 31: 269_280, 35: 560_280, all: Infinity }[pickId];
    // The odds: the plan in many simulated markets, with the cushion as set and the other way round.
    // Asked for on their own (?odds=1), after the plan is on screen: they take a few seconds.
    if (oddsOnly) {
      const args = { pots, payments, b: chosenBasics, age: plan.age, startYear, ret: plan.ret, rsuPerYear: capFor, order, gemel };
      const run = (cu, o = ODDS) => {
        const key = JSON.stringify({ ...args, cu, o });
        if (!oddsCache.has(key)) {
          oddsCache.set(key, oddsFor({ ...args, cushion: cu }, { hi: Math.max(5_000, chosen.targetMonthly * 1.5), o }).catch((e) => { oddsCache.delete(key); throw e; }));
          if (oddsCache.size > 24) oddsCache.delete(oddsCache.keys().next().value);
        }
        return oddsCache.get(key);
      };
      // Single stocks (the RSUs, a share): the same markets as if they swung like the index, to show
      // what their own risk costs (before the tax of selling them to spread it).
      const singles = pots.filter((p) => singleStocks(pots).includes(p.id) && p.value > 0).map((p) => ({ name: p.short ?? p.name, value: Math.round(p.value) }));
      const [maxes, other, spread] = await Promise.all([run(cushion), run(cushionFor(!cushionOn)), singles.length ? run(cushion, { ...ODDS, idioVol: 0 }) : null]);
      return res.json({ odds: { n: maxes.length, maxes, other, spread, singles, cushionOn, until: plan.until, place: pick?.id ?? 'IL',
        assumptions: { ret: plan.ret, stockVol: ODDS.stockVol, bondRet: ODDS.bondRet, bondVol: ODDS.bondVol, idioVol: ODDS.idioVol } } });
    }
    // What each order would mean, for the buttons.
    const orderOptions = Object.fromEntries(SELL_ORDERS.map((m) => {
      const r2 = drawdown({ pots, payments, b: chosenBasics, monthly: chosen.targetMonthly, age: plan.age, startYear, ret: plan.ret, rsuPerYear: capFor, order: sellOrder(pots, m, so.custom), gemel, cushion, path: market });
      return [m, { tax: r2.totalTax, runsOut: r2.runsOut, left: Math.round(r2.left) }];
    }));
    // The most you can spend, on its own: with the RSU pace you picked, or else the best of all
    // paces. (The "best" pace for today's spend can differ from the one that allows the most, so the
    // max mustn't follow the spend on the slider.)
    const paceCaps = ['need', '31', '35', 'all'].includes(q.rsu) || so.mode === 'custom' ? [capFor] : [0, 269_280, 560_280, Infinity];
    const bestMax = (b, gm = gemel, ps = pots, cu = cushion, mk = market) => {
      const key = JSON.stringify([b, gm, ps, cu, mk, paceCaps, payments, plan.age, startYear, plan.ret, order]);
      if (!maxCache.has(key)) {
        maxCache.set(key, Math.max(...paceCaps.map((cap) => maxMonthlyBy((m) => drawdown({ pots: ps, payments, b, monthly: m, age: plan.age, startYear, ret: plan.ret, rsuPerYear: cap, order, gemel: gm, cushion: cu, path: mk }).runsOut == null, chosen.targetMonthly))));
        if (maxCache.size > 300) maxCache.delete(maxCache.keys().next().value);
      }
      return maxCache.get(key);
    };
    const sell = {
      best: sug.best, pick: pickId, startYear,
      options: sug.options.map((o) => ({ id: o.id, label: o.label, runsOut: o.run.runsOut, tax: o.run.totalTax, left: Math.round(o.run.left) })),
      steps: drawSteps(run), runsOut: run.runsOut, tax: run.totalTax, left: Math.round(run.left),
      years: run.years.map((y) => ({ age: y.age, year: y.year, spend: Math.round(y.spend), paid: Math.round(y.paid), income: Math.round(y.income), tax: Math.round(y.tax), pensionTax: Math.round(y.pensionTax ?? 0), short: Math.round(y.short),
        parts: y.parts, lump: Math.round(y.lump), down: y.down, toCushion: Math.round(y.toCushion ?? 0), cushion: y.cushion == null ? null : Math.round(y.cushion), lumps: y.lumps.map((l) => ({ what: l.what, name: l.name ?? null, amount: Math.round(l.amount) })), left: Math.round(y.left), pots: y.pots,
        sales: y.sales.map((x) => ({ id: x.id, gross: Math.round(x.gross), tax: Math.round(x.tax) })) })),
      // The most you could spend a month (in the chosen place) and still last, selling the same way.
      maxSpend: Math.floor(bestMax(chosenBasics)), // down: a shekel more may not last
      gemel: { shown: gemelShown, settings: gset, cap: GEMEL.cap2026, asideTax: gset.swap && gset.start > 0 ? Math.round(potsWith(true).tax ?? 0) : null, spouseOk: Boolean(plan.spouse?.birth), runs: run.gemel ?? [],
        accounts: (gemelFor(true)?.accounts ?? []).map((a) => ({ id: a.id, name: a.name, payAge: a.payAge, payYear: startYear + a.payT, years: Object.keys(a.deposits).length, total: Object.values(a.deposits).reduce((x, y) => x + y, 0) })) },
      sellMode: so.mode, order, orderOptions,
      cushion: { on: cushionOn, years: cushionYears, ret: CUSHION.ret, ...(run.cushion ?? {}) },
      pots: pots.map((x) => ({ id: x.id, name: x.name, short: x.short ?? null, where: x.where ?? null, kind: x.kind, value: Math.round(x.value), grantKnown: x.grantKnown,
        gainPct: x.kind === 'capital' && x.value > 0 ? Math.round((1 - x.basis / x.value) * 1000) / 10 : null, asset: x.asset ?? null, safe: isSafe(x) })).concat([{ id: 'index', name: 'Index fund (from RSU sales)', short: 'Index fund', kind: 'index', value: 0 }])
        .concat((gemel?.accounts ?? []).map((a) => ({ id: a.id, name: a.name, short: 'Gemel', kind: 'gemel', value: 0 })))
        .concat(cushion ? [{ id: 'cushion', name: 'Cushion: bonds & money-market', short: 'Cushion', kind: 'cushion', value: 0 }] : []),
      payments: payments.map((x) => ({ ...x, amount: Math.round(x.amount) })),
    };
    // The most you can spend, at Israeli prices, for the cash goal on Savings (not from a stress test).
    if (!stress) setSetting('retire:lastMax', JSON.stringify({ monthly: Math.round(sell.maxSpend / (pick?.ratio ?? 1)), at: new Date().toISOString().slice(0, 10), place: pick?.id ?? 'IL' }));
    // What each item does to the most you can spend: switched the other way, everything else as is.
    const maxWith = (list) => {
      const fp = itemsToPlan(list, { yearsTo, years: planYears, stress });
      const b = planBasics({ ...out.planFor(pick?.id ?? 'IL'), incomes: fp.incomes, windfalls: fp.windfalls });
      return bestMax(b);
    };
    // The gemel's effect on the most you can spend: the max with it against without.
    // The cushion's effect on the most you can spend (its effect on the odds comes with them).
    sell.cushion.impact = Math.round(cushionOn ? sell.maxSpend - bestMax(chosenBasics, gemel, pots, null)
      : bestMax(chosenBasics, gemel, pots, cushionFor(true)) - sell.maxSpend);
    sell.gemel.impact = Math.round(gset.on ? sell.maxSpend - bestMax(chosenBasics, null, potsOff) : bestMax(chosenBasics, gemelFor(true), potsWith(true)) - sell.maxSpend);
    const impact = Object.fromEntries(items.map((it) => {
      const m2 = maxWith(items.map((x) => (x.id === it.id ? { ...x, off: !x.off } : x)));
      return [it.id, Math.round(it.off ? m2 - sell.maxSpend : sell.maxSpend - m2)];
    }));
    res.json({
      months: avg?.months ?? 0, typical, rent, monthly, plan, options, sell, impact, ...money, ...out,
      blAbroad: pick ? (BL_TREATY.has(pick.id) ? 'treaty' : 'none') : null,
      chosen: { ...chosen, basics: chosenBasics, ...simulate({ capital: money.capital, monthly: chosen.targetMonthly, age: plan.age, b: chosenBasics }) },
      dataAt: new Date(indices.at).toISOString(), stale: !!indices.stale, errors: indices.errors ?? [],
    });
  });

  return r;
}

function lastMonths(month, n) {
  const [y, m] = month.split('-').map(Number);
  return Array.from({ length: n }, (_, i) => new Date(Date.UTC(y, m - 2 - i, 1)).toISOString().slice(0, 7));
}

export function goalsWithProgress(db) {
  return db.prepare(`SELECT g.*, a.name account_name, a.balance account_balance FROM goals g LEFT JOIN accounts a ON a.id = g.account_id ORDER BY g.id`).all()
    .map((g) => {
      const progress = g.account_id ? Math.max(0, g.account_balance ?? 0) : g.saved;
      let monthlyNeeded = null;
      if (g.target_date && progress < g.target) {
        const months = Math.max(1, (new Date(g.target_date) - new Date()) / (30.44 * 86_400_000));
        monthlyNeeded = Math.ceil((g.target - progress) / months);
      }
      return { ...g, progress, pct: g.target > 0 ? Math.min(100, Math.round((progress / g.target) * 1000) / 10) : 0, monthlyNeeded };
    });
}
