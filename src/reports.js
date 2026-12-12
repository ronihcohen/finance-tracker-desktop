// Read-side queries. Sign convention: transaction.amount < 0 is money out. "Spent" in an expense
// category is -sum(amount), so a refund booked to that category lowers it. Transfer categories
// (card bill, savings deposits, moves between own accounts) count as neither income nor expense.

const VISIBLE = 'a.hidden = 0';
const r2 = (n) => Math.round((n ?? 0) * 100) / 100 || 0; // || 0: no "-₪0"

export function monthsBack(month, n) {
  const [y, m] = month.split('-').map(Number);
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
}

export function addMonths(month, k) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + k, 1)).toISOString().slice(0, 7);
}

export function currentMonth(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit' }).format(now);
}

export function categoryTotals(db, month) {
  return db.prepare(`
    SELECT c.id, c.name, c.kind, c.color, count(*) n, sum(t.amount) total
    FROM v_tx t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.eff_category_id
    WHERE t.month = ? AND ${VISIBLE}
    GROUP BY c.id ORDER BY total`).all(month)
    .map((r) => ({ ...r, total: r2(r.total) }));
}

export function monthSummary(db, month, now = new Date()) {
  const cats = categoryTotals(db, month);
  const income = r2(cats.filter((c) => c.kind === 'income').reduce((s, c) => s + c.total, 0));
  const expenses = r2(-cats.filter((c) => c.kind === 'expense').reduce((s, c) => s + c.total, 0));
  const transfers = cats.filter((c) => c.kind === 'transfer');
  const saved = r2(-(transfers.find((c) => c.name === 'Savings & investments')?.total ?? 0));
  return {
    month,
    income,
    expenses,
    net: r2(income - expenses),
    savingsRate: income > 0 ? Math.round(((income - expenses) / income) * 1000) / 10 : null,
    movedToSavings: saved,
    spending: cats.filter((c) => c.kind === 'expense').map((c) => ({ ...c, spent: r2(-c.total) })).sort((a, b) => b.spent - a.spent),
    incomeBy: cats.filter((c) => c.kind === 'income').sort((a, b) => b.total - a.total),
    budgets: budgetStatus(db, month, now),
  };
}

/** Each budget with spent so far and, for the current month, where spending "should" be by today. */
export function budgetStatus(db, month, now = new Date()) {
  const rows = db.prepare(`
    SELECT b.category_id, b.monthly_limit, c.name, c.color,
      COALESCE((SELECT -sum(t.amount) FROM v_tx t JOIN accounts a ON a.id = t.account_id
                WHERE t.eff_category_id = b.category_id AND t.month = ? AND ${VISIBLE}), 0) spent
    FROM budgets b JOIN categories c ON c.id = b.category_id ORDER BY c.name`).all(month);
  const cur = currentMonth(now);
  let pace = 1;
  if (month === cur) {
    const [y, m] = month.split('-').map(Number);
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const day = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', day: 'numeric' }).format(now));
    pace = day / days;
  } else if (month > cur) pace = 0;
  return rows.map((b) => {
    const spent = r2(b.spent);
    const pct = b.monthly_limit > 0 ? spent / b.monthly_limit : 0;
    const status = pct >= 1 ? 'over' : pct > pace + 0.1 ? 'ahead' : 'ok';
    return { ...b, spent, remaining: r2(b.monthly_limit - spent), pct: Math.round(pct * 1000) / 10, pace: Math.round(pace * 1000) / 10, status };
  });
}

export function cashflow(db, endMonth, n = 12) {
  const months = monthsBack(endMonth, n);
  const rows = db.prepare(`
    SELECT t.month, c.kind, sum(t.amount) total
    FROM v_tx t JOIN accounts a ON a.id = t.account_id JOIN categories c ON c.id = t.eff_category_id
    WHERE t.month BETWEEN ? AND ? AND ${VISIBLE} AND c.kind != 'transfer'
    GROUP BY t.month, c.kind`).all(months[0], months.at(-1));
  return months.map((m) => {
    const income = r2(rows.find((r) => r.month === m && r.kind === 'income')?.total ?? 0);
    const expenses = r2(-(rows.find((r) => r.month === m && r.kind === 'expense')?.total ?? 0));
    return { month: m, income, expenses, net: r2(income - expenses) };
  });
}

/**
 * A typical month: averages over the last `n` complete months that have data. The current
 * month is left out (still running), and so is the first month of data when it starts after
 * the 5th (a partial month would pull the average down). Transfers (savings, investments, a
 * home purchase, moves between accounts) are never expenses, so they're already excluded.
 */
export function averages(db, now = new Date(), n = 12) {
  const first = db.prepare(`SELECT min(t.date) d FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE ${VISIBLE}`).get()?.d;
  if (!first) return null;
  const cur = currentMonth(now);
  let start = first.slice(0, 7);
  if (Number(first.slice(8, 10)) > 5) start = addMonths(start, 1);
  const last = addMonths(cur, -1);
  if (start > last) return { months: 0 };
  const months = monthsBack(last, n).filter((m) => m >= start);
  const flow = cashflow(db, last, n).filter((m) => months.includes(m.month));
  const avg = (xs) => r2(xs.reduce((a, b) => a + b, 0) / xs.length);
  const exp = flow.map((m) => m.expenses).sort((a, b) => a - b);
  const median = exp.length % 2 ? exp[(exp.length - 1) / 2] : r2((exp[exp.length / 2 - 1] + exp[exp.length / 2]) / 2);
  const cats = db.prepare(`
    SELECT c.id, c.name, c.color, -sum(t.amount) spent
    FROM v_tx t JOIN accounts a ON a.id = t.account_id JOIN categories c ON c.id = t.eff_category_id
    WHERE t.month BETWEEN ? AND ? AND ${VISIBLE} AND c.kind = 'expense'
    GROUP BY c.id HAVING spent > 0 ORDER BY spent DESC`).all(months[0], months.at(-1));
  const income = avg(flow.map((m) => m.income));
  const expenses = avg(flow.map((m) => m.expenses));
  return {
    months: flow.length, from: months[0], to: months.at(-1),
    expenses, medianExpenses: median, income, net: r2(income - expenses),
    savingsRate: income > 0 ? Math.round(((income - expenses) / income) * 1000) / 10 : null,
    byCategory: cats.map((c) => ({ ...c, monthly: r2(c.spent / flow.length) })),
  };
}

/** Spending per expense category per month, for the trends chart. */
export function categoryTrend(db, endMonth, n = 6) {
  const months = monthsBack(endMonth, n);
  const rows = db.prepare(`
    SELECT t.month, c.id, c.name, c.color, -sum(t.amount) spent
    FROM v_tx t JOIN accounts a ON a.id = t.account_id JOIN categories c ON c.id = t.eff_category_id
    WHERE t.month BETWEEN ? AND ? AND ${VISIBLE} AND c.kind = 'expense'
    GROUP BY t.month, c.id`).all(months[0], months.at(-1));
  const byCat = new Map();
  for (const r of rows) {
    if (!byCat.has(r.id)) byCat.set(r.id, { id: r.id, name: r.name, color: r.color, values: Object.fromEntries(months.map((m) => [m, 0])) });
    byCat.get(r.id).values[r.month] = r2(r.spent);
  }
  const series = [...byCat.values()].map((c) => ({ ...c, values: months.map((m) => c.values[m]), avg: r2(months.reduce((s, m) => s + c.values[m], 0) / n) }));
  return { months, series: series.sort((a, b) => b.avg - a.avg) };
}

/**
 * Rough tax due if everything were sold today, for an after-tax net worth. Not tax advice:
 *  - Israeli capital gains: 25% of the gain (CAPITAL_RATE; surtax and inflation adjustment ignored).
 *  - RSUs, section 102 capital-gains track: the value at grant is taxed as salary at the
 *    holding's income rate (default 47%), the rise since grant as a capital gain. Unknown grant
 *    price -> the whole value is treated as salary (overstates the tax, on purpose).
 *  - FIBI portfolio: 25% of the gain over cost FIBI reports.
 * Cash, checking, the apartment (a single home is usually exempt) and debts: no tax.
 */
export const CAPITAL_RATE = 25;

const PORTFOLIO_LABEL = { beinleumi: 'FIBI securities', ibkr: 'IBKR' };
export const portfolioName = (key) => PORTFOLIO_LABEL[key.replace(/^portfolio:/, '')] ?? `${key.replace(/^portfolio:/, '')} securities`;

export function estimatedTax(db) {
  const items = [];
  const visible = (id) => db.prepare('SELECT 1 FROM accounts WHERE id = ? AND hidden = 0 AND in_net_worth = 1').get(id);
  for (const r of db.prepare("SELECT key, value FROM settings WHERE key LIKE 'portfolio:%'").all()) {
    const p = JSON.parse(r.value);
    if (!visible(p.accountId)) continue;
    const gain = Math.max(0, p.gain ?? 0);
    items.push({ key: r.key, accountId: p.accountId, name: portfolioName(r.key), value: p.total, tax: r2(gain * CAPITAL_RATE / 100),
      how: `${CAPITAL_RATE}% of the ₪${Math.round(gain).toLocaleString('en-US')} gain` });
  }
  for (const h of db.prepare('SELECT * FROM holdings').all()) {
    const acc = db.prepare('SELECT balance FROM accounts WHERE id = ? AND hidden = 0 AND in_net_worth = 1').get(`stock:${h.symbol}`);
    if (!acc?.balance || h.price == null || h.tax_mode === 'none') continue;
    const value = acc.balance;
    const fx = h.fx ?? 1;
    const basis = h.cost_basis == null ? null : h.shares * h.cost_basis * fx; // in ₪, at today's rate
    if (h.tax_mode === 'rsu102') {
      // Grant by grant when the trustee's grants are known: each at its own price and its grant
      // date's dollar rate (section 102 fixes the salary part then); else the average at today's rate.
      let lots = null;
      try { lots = JSON.parse(db.prepare('SELECT value FROM settings WHERE key = ?').get(`esop:${h.symbol}`)?.value ?? 'null')?.lots ?? null; } catch { /* none */ }
      const held = (lots ?? []).filter((l) => l.sellable > 0 && l.price != null);
      const perGrant = held.length && held.reduce((t, l) => t + l.sellable, 0) === h.shares;
      const grantLots = perGrant ? held.map((l) => ({ date: l.date, shares: l.sellable, price: l.price, fx: l.fx ?? fx, fxDate: l.fx ? l.fxDate : null,
        value: l.sellable * l.price * (l.fx ?? fx), lockedUntil: l.lockedUntil ?? null })) : null;
      const grant = grantLots ? grantLots.reduce((t, l) => t + l.value, 0) : basis ?? value;
      const gain = Math.max(0, value - grant);
      const tax = grant * h.income_rate / 100 + gain * CAPITAL_RATE / 100;
      items.push({ key: `stock:${h.symbol}`, accountId: `stock:${h.symbol}`, name: h.label, value, tax: r2(tax), estimated: basis == null,
        how: basis == null ? `no grant price: all of it as salary at ${h.income_rate}%` : `${h.income_rate}% of the grant value + ${CAPITAL_RATE}% of the rise since`,
        // The working, for the page: shares × price × rate, and the two parts of the tax.
        calc: { mode: 'rsu102', shares: h.shares, price: h.price, currency: h.currency ?? 'USD', fx, priceAt: h.price_at ?? null, value: r2(value),
          grantPrice: h.cost_basis, grant: r2(grant), gain: r2(gain), incomeRate: h.income_rate, incomeTax: r2(grant * h.income_rate / 100),
          lots: grantLots ? grantLots.map((l) => ({ ...l, value: r2(l.value) })) : null,
          capitalRate: CAPITAL_RATE, capitalTax: r2(gain * CAPITAL_RATE / 100) } });
    } else {
      if (basis == null) { items.push({ key: `stock:${h.symbol}`, accountId: `stock:${h.symbol}`, name: h.label, value, tax: 0, estimated: true, how: 'no cost entered: tax not estimated' }); continue; }
      const gain = Math.max(0, value - basis);
      items.push({ key: `stock:${h.symbol}`, accountId: `stock:${h.symbol}`, name: h.label, value, tax: r2(gain * CAPITAL_RATE / 100), how: `${CAPITAL_RATE}% of the gain`,
        calc: { mode: 'capital', shares: h.shares, price: h.price, currency: h.currency ?? 'USD', fx, priceAt: h.price_at ?? null, value: r2(value),
          costPrice: h.cost_basis, cost: r2(basis), gain: r2(gain), capitalRate: CAPITAL_RATE, capitalTax: r2(gain * CAPITAL_RATE / 100) } });
    }
  }
  return { total: r2(items.reduce((s, i) => s + i.tax, 0)), items };
}

export function netWorth(db) {
  const all = db.prepare(`SELECT id, name, kind, currency, balance, balance_date, pension, owner, available_from FROM accounts a
    WHERE ${VISIBLE} AND in_net_worth = 1 AND balance IS NOT NULL ORDER BY kind, name`).all();
  // Pension is shown apart: it can't be touched until retirement.
  const accounts = all.filter((a) => !a.pension);
  const pensionAccounts = all.filter((a) => a.pension);
  const pension = r2(pensionAccounts.reduce((s, a) => s + a.balance, 0));
  const spousePension = r2(pensionAccounts.filter((a) => a.owner === 'spouse').reduce((s, a) => s + a.balance, 0));
  const debts = db.prepare('SELECT id, name, kind, balance FROM debts WHERE balance > 0 ORDER BY balance DESC').all();
  const assets = r2(accounts.filter((a) => a.balance > 0).reduce((s, a) => s + a.balance, 0));
  const negative = r2(-accounts.filter((a) => a.balance < 0).reduce((s, a) => s + a.balance, 0));
  const liabilities = r2(debts.reduce((s, d) => s + d.balance, 0) + negative);
  const tax = estimatedTax(db);
  return { assets, liabilities, netWorth: r2(assets - liabilities), afterTax: r2(assets - liabilities - tax.total), tax, accounts, debts,
    pension, spousePension, pensionAccounts, withPension: r2(assets - liabilities + pension) };
}

/** Daily net worth from balance snapshots (last known balance per account, minus current debts). */
export function netWorthHistory(db, days = 365) {
  const rows = db.prepare(`SELECT h.account_id, h.date, h.balance FROM balance_history h JOIN accounts a ON a.id = h.account_id
    WHERE ${VISIBLE} AND a.in_net_worth = 1 AND a.pension = 0 AND h.date >= date('now', ?) ORDER BY h.date`).all(`-${days} days`);
  const debt = db.prepare('SELECT COALESCE(sum(balance), 0) d FROM debts').get().d;
  // Before an account's first snapshot, assume its earliest known balance, so adding a manual
  // account today doesn't show up as a jump in net worth.
  const last = new Map();
  for (const r of rows) if (!last.has(r.account_id)) last.set(r.account_id, r.balance);
  const out = [];
  for (const r of rows) {
    last.set(r.account_id, r.balance);
    const v = r2([...last.values()].reduce((s, b) => s + b, 0) - debt);
    if (out.at(-1)?.date === r.date) out.at(-1).value = v;
    else out.push({ date: r.date, value: v });
  }
  return out;
}

/**
 * Likely recurring charges: the same merchant charged once a month in at least 3 of the last 4 full months
 * with amounts within 15% of their median. Installments are excluded (they end on their own).
 */
// Where you shop isn't a bill, however regularly you go.
const NOT_RECURRING = new Set(['Groceries', 'Dining & Coffee', 'Shopping', 'Transport & Fuel', 'Cash & ATM', 'Card spending (not itemized)', 'Travel', 'Gifts & Donations', 'Other expenses']);
// Bills whose amount moves month to month (electricity, rent + extras, health fund).
const BILLS = new Set(['Housing', 'Bills & Utilities', 'Insurance', 'Taxes', 'Health', 'Debt payments']);

const monthIndex = (m) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;
const median = (xs) => { const a = [...xs].sort((x, y) => x - y); return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2; };

/**
 * Charges that come back on a schedule. A payee's charges are grouped by similar amount, so one
 * payee can hold several (rent and its extras, several Apple subscriptions). A group counts when
 * it shows up in at least 3 of the last 8 months, about once per period, and recently enough that
 * it hasn't been cancelled. For bill-type categories the amount may vary; the rest must stay
 * within 15%.
 */
export function recurring(db, endMonth) {
  // Eight months back, plus next month's already-known card charges.
  const months = monthsBack(addMonths(endMonth, 1), 9);
  const rows = db.prepare(`
    SELECT t.description, t.month, t.date, -t.amount amt, c.name category, c.kind
    FROM v_tx t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.eff_category_id
    WHERE t.month BETWEEN ? AND ? AND ${VISIBLE} AND t.amount < 0 AND t.installment_total IS NULL AND c.kind = 'expense'
    ORDER BY t.date`).all(months[0], months.at(-1));
  const byPayee = new Map();
  for (const r of rows) {
    if (NOT_RECURRING.has(r.category)) continue;
    if (!byPayee.has(r.description)) byPayee.set(r.description, []);
    byPayee.get(r.description).push(r);
  }
  const end = monthIndex(endMonth);
  const out = [];
  const consider = (description, list, bill, tight = false) => {
    const perMonth = new Map();
    for (const r of list) perMonth.set(r.month, (perMonth.get(r.month) ?? 0) + r.amt);
    const ms = [...perMonth.keys()].sort();
    if (ms.length < 3 || list.length > ms.length * 1.25) return false; // repeated within a month = shopping
    const gaps = ms.slice(1).map((m, i) => monthIndex(m) - monthIndex(ms[i]));
    const every = Math.max(1, Math.round(median(gaps)));
    if (every > 3 || end - monthIndex(ms.at(-1)) > every + 1) return false; // irregular, or stopped
    // Bills by month (water + sewage on one bill), subscriptions by charge (two the same month is a catch-up).
    const amts = bill ? ms.map((m) => perMonth.get(m)) : list.map((r) => r.amt);
    const mid = median(amts);
    const close = (xs, m, tol) => xs.every((a) => Math.abs(a - m) <= m * tol);
    // Steady, or steady since its last price change (rent extras 330 → 400).
    const since = list[0].category === 'Subscriptions' ? 2 : 3; // a plan change shows in two charges
    const steady = close(amts, mid, tight ? 0.05 : 0.15) || (amts.length >= 3 && close(amts.slice(-since), amts.at(-1), 0.02));
    if (!steady && (!bill || list.length > ms.length)) return false; // a varying amount must still be one bill per period
    // A steady charge is what it costs now (rent goes up); a varying bill is its typical amount.
    const amount = steady ? amts.at(-1) : mid;
    out.push({ description, category: list[0].category, amount: r2(amount), every, monthly: r2(amount / every), yearly: r2((amount * 12) / every),
      months: ms.length, last: list.at(-1).date, varies: !steady });
    return true;
  };
  for (const [description, list] of byPayee) {
    const bill = BILLS.has(list[0].category);
    // One charge per period (electricity, Netflix): the payee as a whole.
    if (consider(description, list, bill)) continue;
    // Several a month: split by amount, so a 7,500 rent and its 350 extra are two charges, and each
    // Apple subscription is its own. Outside bills, only near-identical amounts (a price, not a basket).
    // A busy store (several visits a month) repeats prices by chance; don't fish in it.
    if (list[0].category !== 'Subscriptions' && list.length > 2 * new Set(list.map((r) => r.month)).size) continue;
    const sorted = [...list].sort((a, b) => a.amt - b.amt);
    const groups = [];
    for (const r of sorted) {
      const g = groups.at(-1);
      if (g && r.amt <= g[0].amt * (bill ? 1.25 : 1.05)) g.push(r); else groups.push([r]);
    }
    for (const g of groups) consider(description, g.sort((a, b) => a.date.localeCompare(b.date)), bill, !bill);
  }
  // Spending that comes back without being one bill: food from the supermarket, the dog's vet.
  // Their monthly average over the last 6 complete months (restaurants stay out: Dining & Coffee).
  const full = monthsBack(addMonths(endMonth, -1), 6);
  for (const [category, label] of [['Groceries', 'Groceries (supermarkets)'], ['Pets', 'Pets (vet, food)']]) {
    const r = db.prepare(`SELECT -sum(t.amount) spent, count(*) n, count(DISTINCT t.month) ms FROM v_tx t JOIN accounts a ON a.id = t.account_id
      JOIN categories c ON c.id = t.eff_category_id WHERE c.name = ? AND t.month BETWEEN ? AND ? AND ${VISIBLE}`).get(category, full[0], full.at(-1));
    if (!r?.spent || r.spent <= 0 || r.ms < 3) continue; // needs a few months to be an estimate
    const monthly = r.spent / full.length;
    out.push({ description: label, category, amount: r2(monthly), every: 1, monthly: r2(monthly), yearly: r2(monthly * 12), months: r.ms, varies: true, estimate: true, n: r.n });
  }
  return out.sort((a, b) => b.monthly - a.monthly);
}

/** Months until paid off and total interest, paying `payment` a month at `apr` %. */
export function amortize(balance, apr, payment) {
  const rate = apr / 100 / 12;
  let b = balance;
  let months = 0;
  let interest = 0;
  if (payment <= b * rate) return { months: Infinity, interest: Infinity };
  while (b > 0.005 && months < 1200) {
    const i = b * rate;
    interest += i;
    b = b + i - payment;
    months++;
  }
  return { months, interest: r2(interest) };
}

/**
 * Payoff plan across all debts with `extra` on top of the minimums. Avalanche puts the extra on
 * the highest rate first, snowball on the smallest balance first; freed-up minimums roll over.
 */
export function payoffPlan(debts, extra = 0, strategy = 'avalanche') {
  const ds = debts.filter((d) => d.balance > 0).map((d) => ({ id: d.id, name: d.name, balance: d.balance, apr: d.apr, min: d.min_payment, paidOffMonth: null, interest: 0 }));
  const budget = ds.reduce((s, d) => s + d.min, 0) + extra;
  const order = () => ds.filter((d) => d.balance > 0).sort(strategy === 'snowball' ? (a, b) => a.balance - b.balance : (a, b) => b.apr - a.apr || a.balance - b.balance);
  let month = 0;
  let totalInterest = 0;
  while (ds.some((d) => d.balance > 0.005) && month < 1200) {
    month++;
    for (const d of ds) {
      if (d.balance <= 0) continue;
      const i = (d.balance * d.apr) / 100 / 12;
      d.balance += i;
      d.interest += i;
      totalInterest += i;
    }
    let left = budget;
    for (const d of ds) {
      if (d.balance <= 0) continue;
      const pay = Math.min(d.min, d.balance, left);
      d.balance -= pay;
      left -= pay;
    }
    for (const d of order()) {
      if (left <= 0) break;
      const pay = Math.min(d.balance, left);
      d.balance -= pay;
      left -= pay;
    }
    for (const d of ds) if (d.balance <= 0.005 && d.paidOffMonth === null) { d.balance = 0; d.paidOffMonth = month; }
    if (left === budget) break; // nothing can be paid: minimums are zero
  }
  const stuck = ds.some((d) => d.balance > 0.005);
  return {
    strategy,
    monthlyPayment: r2(budget),
    months: stuck ? null : month,
    totalInterest: stuck ? null : r2(totalInterest),
    debts: ds.map((d) => ({ id: d.id, name: d.name, paidOffMonth: d.paidOffMonth, interest: r2(d.interest) })),
  };
}
