import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { ingest } from '../src/ingest.js';
import { categorize, loadDefaults, loadRules, recategorizeAll } from '../src/categorize.js';
import { amortize, budgetStatus, monthSummary, payoffPlan, recurring } from '../src/reports.js';
import { syncCompany, credentialsFor, redact } from '../src/sync.js';
import { assignIds } from '../src/ids.js';
import { createApp } from '../src/server.js';

const il = (d) => new Date(`${d}T00:00:00+02:00`).toISOString();
const t = (date, amount, description, extra = {}) => ({
  type: 'normal', identifier: extra.id ?? `${date}-${description}-${amount}`, date: il(date), processedDate: il(extra.processed ?? date),
  originalAmount: amount, originalCurrency: 'ILS', chargedAmount: amount, description, status: 'completed', ...extra,
});
const catId = (db, name) => db.prepare('SELECT id FROM categories WHERE name = ?').get(name).id;
const catOf = (db, desc) => db.prepare('SELECT c.name FROM transactions t JOIN categories c ON c.id = t.category_id WHERE description = ?').get(desc)?.name;

test('seeded rules categorize common Israeli merchants; longest match wins', () => {
  const db = openDb(':memory:');
  const rules = loadRules(db);
  const d = loadDefaults(db);
  const name = (desc, amount = -10, sector) => db.prepare('SELECT name FROM categories WHERE id = ?').get(categorize({ description: desc, amount, scraper_category: sector }, rules, d).category_id).name;
  assert.equal(name('שופרסל דיל תל אביב'), 'Groceries');
  assert.equal(name('כרטיסי אשראי כאל'), 'Credit card bill');
  assert.equal(name('YOUTUBE PREMIUM'), 'Subscriptions');
  assert.equal(name('העברה - שכר דירה'), 'Housing');
  assert.equal(name('משכורת חודש 10'), 'Salary', 'salary');
  assert.equal(name('מיכאל לוי'), 'Other expenses', '"כאל" inside a name is not the card bill');
  assert.equal(name('TEN דלק'), 'Transport & Fuel');
  assert.equal(name('עסק כלשהו', -50, 'מסעדות'), 'Dining & Coffee', 'Cal sector used as fallback');
  assert.equal(name('עסק כלשהו', 100), 'Other income');
  assert.equal(name('PAYPAL *NEXT DIRECT', -200, 'מזון'), 'Shopping', 'Next is clothes, whatever sector the card reports');
  assert.equal(name('NEXT STORE'), 'Shopping');
  assert.notEqual(name('NEXTDNS'), 'Shopping', 'a word, not part of one');
});

test('ingest is idempotent, replaces pending, and handles installments + duplicates', () => {
  const db = openDb(':memory:');
  const pending = t('2026-11-18', -40, 'ארומה', { status: 'pending', id: undefined });
  const first = ingest(db, 'visaCal', [{ accountNumber: '1111', txns: [
    t('2026-11-02', -30, 'ארומה', { id: undefined }), t('2026-11-02', -30, 'ארומה', { id: undefined }), // two identical coffees
    t('2026-08-03', -450, 'KSP', { id: 'v1', type: 'installments', installments: { number: 4, total: 12 }, processed: '2026-11-10' }),
    pending,
  ] }]);
  assert.equal(first.added, 4);
  const again = ingest(db, 'visaCal', [{ accountNumber: '1111', txns: [
    t('2026-11-02', -30, 'ארומה', { id: undefined }), t('2026-11-02', -30, 'ארומה', { id: undefined }),
    t('2026-08-03', -450, 'KSP', { id: 'v1', type: 'installments', installments: { number: 4, total: 12 }, processed: '2026-11-10' }),
    { ...pending, chargedAmount: -42 },
  ] }]);
  assert.equal(again.added, 1, 'only the re-scraped pending one is re-added');
  assert.equal(db.prepare('SELECT count(*) n FROM transactions').get().n, 4);
  assert.equal(db.prepare("SELECT amount FROM transactions WHERE status = 'pending'").get().amount, -42);
  assert.equal(db.prepare("SELECT month FROM transactions WHERE description = 'KSP'").get().month, '2026-11', 'installment counts in its charge month');
  assert.equal(db.prepare("SELECT kind FROM accounts").get().kind, 'card');
});

test('ids: date + identifier + installment; identical charges get #2', () => {
  const d = il('2026-10-03');
  const ids = assignIds('visaCal', '1', [
    { identifier: 7, date: d, installments: { number: 2, total: 3 } }, { date: d, chargedAmount: 1, description: 'a' }, { date: d, chargedAmount: 1, description: 'a' }]);
  assert.equal(ids[0], 'visaCal:1:2026-10-03:7:2/3');
  assert.equal(ids[2], `${ids[1]}#2`);
});

test('ids: a payee reference reused every month survives a shorter later sync (no drops, no dupes)', () => {
  const db = openDb(':memory:');
  const bill = (d, amt) => t(d, amt, 'עפ"י הרשאה כאל', { id: '100001' });
  const year = ['2025-12-15', '2026-01-15', '2026-02-15', '2026-09-15', '2026-10-15'].map((d, i) => bill(d, -1000 - i));
  ingest(db, 'beinleumi', [{ accountNumber: '1', txns: year }]);
  // Next sync looks back 45 days: October again, plus November's new bill.
  const r = ingest(db, 'beinleumi', [{ accountNumber: '1', txns: [bill('2026-10-15', -1004), bill('2026-11-15', -2000)] }]);
  assert.equal(r.added, 1, 'only November is new');
  assert.equal(db.prepare('SELECT count(*) n FROM transactions').get().n, 6);
  assert.equal(db.prepare("SELECT amount FROM transactions WHERE date = '2026-11-15'").get().amount, -2000);
});

test('ids: old per-position ids are migrated to the dated scheme once', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = `${mkdtempSync(`${tmpdir()}/ft-`)}/f.db`;
  let db = openDb(path);
  db.prepare("INSERT INTO accounts (id, company, account_number, name, kind) VALUES ('beinleumi:1', 'beinleumi', '1', 'FIBI', 'bank')").run();
  const ins = db.prepare("INSERT INTO transactions (id, account_id, date, month, amount, description, category_source) VALUES (?, 'beinleumi:1', ?, ?, ?, 'x', 'manual')");
  ins.run('beinleumi:1:100001', '2025-12-15', '2025-12', -1);
  ins.run('beinleumi:1:100001#2', '2026-01-15', '2026-01', -2);
  ins.run('beinleumi:1:h:abc', '2026-01-16', '2026-01', -3);
  db.prepare("DELETE FROM settings WHERE key = 'id_scheme'").run();
  db.close();
  db = openDb(path);
  const ids = db.prepare('SELECT id FROM transactions ORDER BY date').all().map((r) => r.id);
  assert.deepEqual(ids, ['beinleumi:1:2025-12-15:100001', 'beinleumi:1:2026-01-15:100001', 'beinleumi:1:h:abc']);
  assert.equal(db.prepare('SELECT count(*) n FROM transactions WHERE category_source = \'manual\'').get().n, 3, 'manual categories kept');
  db.close();
  assert.ok(new DatabaseSync(path));
});

test('month summary: card bill and savings are transfers, refunds net out spending', () => {
  const db = openDb(':memory:');
  ingest(db, 'beinleumi', [{ accountNumber: '12', balance: 5000, txns: [
    t('2026-10-01', 20000, 'משכורת'), t('2026-10-10', -3000, 'כרטיסי אשראי כאל'), t('2026-10-11', -2000, 'הפקדה לפיקדון'), t('2026-10-12', -500, 'חברת החשמל'),
  ] }]);
  ingest(db, 'visaCal', [{ accountNumber: '1111', txns: [t('2026-10-03', -3000, 'שופרסל'), t('2026-10-04', 200, 'שופרסל')] }]);
  const s = monthSummary(db, '2026-10');
  assert.equal(s.income, 20000);
  assert.equal(s.expenses, 3300, 'groceries 3000 − 200 refund + 500 electricity; card bill not double counted');
  assert.equal(s.movedToSavings, 2000);
  assert.equal(s.savingsRate, 83.5);
});

test('budgets: over / ahead-of-pace status', () => {
  const db = openDb(':memory:');
  ingest(db, 'visaCal', [{ accountNumber: '1', txns: [t('2026-11-02', -800, 'שופרסל'), t('2026-11-03', -120, 'NETFLIX')] }]);
  db.prepare('INSERT INTO budgets VALUES (?, 1000), (?, 100)').run(catId(db, 'Groceries'), catId(db, 'Subscriptions'));
  const b = budgetStatus(db, '2026-11', new Date('2026-11-10T10:00:00Z'));
  assert.equal(b.find((x) => x.name === 'Groceries').status, 'ahead');
  assert.equal(b.find((x) => x.name === 'Subscriptions').status, 'over');
});

test('user rule beats seeded rule and survives manual picks', () => {
  const db = openDb(':memory:');
  ingest(db, 'visaCal', [{ accountNumber: '1', txns: [t('2026-11-02', -50, 'GOOGLE *CLOUD'), t('2026-11-03', -60, 'GOOGLE *YOUTUBE')] }]);
  db.prepare("UPDATE transactions SET category_id = ?, category_source = 'manual' WHERE description = 'GOOGLE *YOUTUBE'").run(catId(db, 'Entertainment'));
  db.prepare('INSERT INTO rules (pattern, field, category_id, priority) VALUES (?, ?, ?, 100) ON CONFLICT DO UPDATE SET category_id = excluded.category_id, priority = 100').run('google', 'description', catId(db, 'Bills & Utilities'));
  recategorizeAll(db);
  assert.equal(catOf(db, 'GOOGLE *CLOUD'), 'Bills & Utilities');
  assert.equal(catOf(db, 'GOOGLE *YOUTUBE'), 'Entertainment');
});

test('debt auto-payments from matching bank transactions', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO debts (name, balance, apr, min_payment, match_pattern) VALUES ('Car', 12000, 12, 1000, 'הלוואה 77')").run();
  ingest(db, 'beinleumi', [{ accountNumber: '1', txns: [t('2026-11-10', -1000, 'הלוואה 77 פרעון')] }]);
  ingest(db, 'beinleumi', [{ accountNumber: '1', txns: [t('2026-11-10', -1000, 'הלוואה 77 פרעון')] }]);
  assert.equal(db.prepare('SELECT balance FROM debts').get().balance, 11120, '1000 paid − 120 interest, applied once');
  assert.equal(db.prepare('SELECT count(*) n FROM debt_payments').get().n, 1);
});

test('payoff math', () => {
  const a = amortize(10000, 12, 500);
  assert.equal(a.months, 23);
  assert.equal(amortize(10000, 12, 100).months, Infinity);
  const debts = [{ id: 1, name: 'A', balance: 1000, apr: 20, min_payment: 50 }, { id: 2, name: 'B', balance: 5000, apr: 5, min_payment: 100 }];
  const av = payoffPlan(debts, 200, 'avalanche');
  const sb = payoffPlan(debts, 200, 'snowball');
  const min = payoffPlan(debts, 0);
  assert.ok(av.totalInterest <= sb.totalInterest);
  assert.ok(av.months < min.months);
  assert.equal(av.debts[0].paidOffMonth < av.debts[1].paidOffMonth, true);
});

test('recurring detection ignores multi-charge merchants', () => {
  const db = openDb(':memory:');
  const txns = [];
  for (const m of ['07', '08', '09', '10']) {
    txns.push(t(`2026-${m}-05`, -54.9, 'NETFLIX.COM'), t(`2026-${m}-06`, -300, 'שופרסל'), t(`2026-${m}-20`, -280, 'שופרסל'));
  }
  ingest(db, 'visaCal', [{ accountNumber: '1', txns }]);
  const r = recurring(db, '2026-11');
  assert.deepEqual(r.filter((x) => !x.estimate).map((x) => x.description), ['NETFLIX.COM']);
  // The supermarket isn't a bill, but it's a regular cost: its monthly average, over 6 full months.
  const food = r.find((x) => x.estimate);
  assert.equal(food.description, 'Groceries (supermarkets)');
  assert.equal(food.monthly, Math.round(((300 + 280) * 4 / 6) * 100) / 100);
});

test('recurring: rent and its extra, a varying bill, a price change; not a monthly grocery run', () => {
  const db = openDb(':memory:');
  ingest(db, 'beinleumi', [{ accountNumber: '1', txns: ['06', '07', '08', '09', '10'].flatMap((m, i) => [
    t(`2026-${m}-03`, -7500, 'שכר דירה - הוראת קבע'), t(`2026-${m}-08`, i < 2 ? -300 : -350, 'שכר דירה - הוראת קבע'),
    t(`2026-${m}-12`, -[320, 610, 450, 700, 380][i], 'חברת החשמל'),
    t(`2026-${m}-20`, -[52, 61, 58, 66, 55][i], 'מכולת השכונה'),
  ]) }]);
  const cat = (name) => db.prepare('SELECT id FROM categories WHERE name = ?').get(name).id;
  db.prepare("UPDATE transactions SET category_id = ?, category_source = 'manual' WHERE description = 'שכר דירה - הוראת קבע'").run(cat('Housing'));
  db.prepare("UPDATE transactions SET category_id = ?, category_source = 'manual' WHERE description = 'חברת החשמל'").run(cat('Bills & Utilities'));
  db.prepare("UPDATE transactions SET category_id = ?, category_source = 'manual' WHERE description = 'מכולת השכונה'").run(cat('Groceries'));
  const r = recurring(db, '2026-11').filter((x) => !x.estimate);
  assert.deepEqual(r.map((x) => [x.description, x.amount, x.varies]), [
    ['שכר דירה - הוראת קבע', 7500, false], ['חברת החשמל', 450, true], ['שכר דירה - הוראת קבע', 350, false]]);
});

test('sync: missing credentials and scraper errors are recorded, secrets redacted', async () => {
  const db = openDb(':memory:');
  const log = () => {};
  const r1 = await syncCompany(db, 'beinleumi', { env: {}, log });
  assert.match(r1.error, /BEINLEUMI_USERNAME/);
  const env = { BEINLEUMI_USERNAME: 'someone', BEINLEUMI_PASSWORD: 'hunter2pass' };
  const r2 = await syncCompany(db, 'beinleumi', { env, log, scrape: async () => ({ success: false, errorType: 'INVALID_PASSWORD', errorMessage: 'bad hunter2pass' }) });
  assert.equal(r2.error, 'INVALID_PASSWORD: bad ***');
  let since;
  const r3 = await syncCompany(db, 'beinleumi', { env, log, scrape: async (c, creds, start) => { since = start; return { success: true, accounts: [{ accountNumber: '9', balance: 10, txns: [t('2026-11-01', -5, 'x')] }] }; } });
  assert.equal(r3.added, 1);
  assert.ok(Date.now() - since.getTime() > 300 * 86_400_000, 'first sync goes back a year');
  // Cal: quick login (ID + last 4 card digits) by default; VISACAL_LOGIN=password for the old way.
  assert.deepEqual(credentialsFor('visaCal', { VISACAL_ID: '123456782', VISACAL_LAST4: '1111' }).creds, { id: '123456782', last4: '1111' });
  assert.deepEqual(credentialsFor('visaCal', { VISACAL_LOGIN: 'password', VISACAL_USERNAME: 'a', VISACAL_PASSWORD: 'b' }).creds, { username: 'a', password: 'b' });
  assert.equal(redact('x', ['']), 'x');
});

test('http: API works, password gate protects it', async () => {
  const db = openDb(':memory:');
  const srv = createApp(db, { APP_PASSWORD: 'pw-123' }).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/overview`)).status, 401);
    const login = await fetch(`${base}/login`, { method: 'POST', body: new URLSearchParams({ password: 'pw-123' }), redirect: 'manual' });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const res = await fetch(`${base}/api/overview`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const bad = await fetch(`${base}/api/budgets/1`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ monthly_limit: -5 }) });
    assert.equal(bad.status, 400);
    const wrong = await fetch(`${base}/login`, { method: 'POST', body: new URLSearchParams({ password: 'nope' }), redirect: 'manual' });
    assert.match(wrong.headers.get('location'), /bad=1/);
  } finally {
    srv.close();
  }
});

test('vault: encrypts at rest, wrong passphrase fails, lockout, sync uses it', async () => {
  const { Vault } = await import('../src/vault.js');
  const { mkdtempSync, readFileSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = `${mkdtempSync(`${tmpdir()}/vault-`)}/vault.json`;
  const v = new Vault(path);
  await assert.rejects(v.create('short'), /at least 10/);
  await v.create('correct horse battery', { BEINLEUMI_USERNAME: 'someone', BEINLEUMI_PASSWORD: 'S3cret-pass' });
  const raw = readFileSync(path, 'utf8');
  assert.ok(!raw.includes('S3cret') && !raw.includes('someone'), 'no plaintext on disk');
  // Windows has no Unix file modes; there the file lives in the user's own AppData (per-user access).
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);

  const w = new Vault(path);
  for (let i = 0; i < 5; i++) await assert.rejects(w.unlock('wrong passphrase!'), /Wrong passphrase/);
  await assert.rejects(w.unlock('correct horse battery'), /Too many/, 'locked out after 5 failures');

  const u = new Vault(path);
  assert.equal(u.lockedBy, 'start', 'locked because the app just started');
  await u.unlock('correct horse battery');
  assert.deepEqual(u.keys().sort(), ['BEINLEUMI_PASSWORD', 'BEINLEUMI_USERNAME']);
  u.update({ BEINLEUMI_PASSWORD: 'new-pass-123' });
  await u.changePassphrase('correct horse battery', 'another long one');
  const x = new Vault(path);
  await x.unlock('another long one');
  assert.equal(x.secrets().BEINLEUMI_PASSWORD, 'new-pass-123');

  const db = openDb(':memory:');
  let got;
  const scrape = async (c, creds) => { got = creds; return { success: true, accounts: [] }; };
  assert.equal((await syncCompany(db, 'beinleumi', { env: {}, log: () => {}, vault: x, scrape })).status, 'ok');
  assert.deepEqual(got, { username: 'someone', password: 'new-pass-123' });
  x.lock();
  assert.equal(x.lockedBy, 'manual', 'locked by hand (Lock now)');
  const locked = await syncCompany(db, 'beinleumi', { env: {}, log: () => {}, vault: x, scrape });
  assert.match(locked.error, /locked/);
});

test('sync errors are explained with an action', async () => {
  const { explainError } = await import('../src/sync.js');
  assert.equal(explainError('INVALID_PASSWORD: bad', 'login').action, 'logins');
  assert.equal(explainError('Missing login: VISACAL_USERNAME', 'browser').title, 'No login saved');
  assert.match(explainError('GENERIC: Waiting for selector `#card-header` failed', 'login').title, /unexpected page after logging in/);
  assert.match(explainError('GENERIC: Waiting for selector `.x` failed', 'fetch').title, /looked different/);
  assert.equal(explainError('TIMEOUT: x', 'fetch').action, 'retry');
});

test('sync reports live stages and records where it failed', async () => {
  const { syncAll, live } = await import('../src/sync.js');
  const db = openDb(':memory:');
  const seen = [];
  const scrape = async (c, creds, start, { onProgress }) => {
    for (const st of ['browser', 'login']) { onProgress(st); seen.push(`${c}:${live.companies.find((x) => x.company === c).stage}`); }
    if (c === 'beinleumi') return { success: false, errorType: 'GENERIC', errorMessage: 'Waiting for selector `#card-header` failed' };
    onProgress('fetch');
    return { success: true, accounts: [] };
  };
  const env = { COMPANIES: 'beinleumi,visaCal', BEINLEUMI_USERNAME: 'a', BEINLEUMI_PASSWORD: 'b', VISACAL_ID: 'c', VISACAL_LAST4: 'd' };
  const p = syncAll(db, { env, scrape, log: () => {} });
  assert.equal(live.running, true);
  await p;
  assert.equal(live.running, false);
  assert.deepEqual(seen, ['beinleumi:browser', 'beinleumi:login', 'visaCal:browser', 'visaCal:login']);
  assert.deepEqual(live.companies.map((c) => [c.company, c.status]), [['beinleumi', 'error'], ['visaCal', 'ok']]);
  assert.equal(live.companies[0].explain.action, 'retry');
  assert.equal(db.prepare("SELECT stage FROM sync_runs WHERE company = 'beinleumi'").get().stage, 'login');
});

test('FIBI wrong login: explained from the page text', async () => {
  const { explainError } = await import('../src/sync.js');
  const x = explainError('GENERAL_ERROR: Login failed with UNKNOWN_ERROR error', 'login', 'כניסה עם סיסמה להקליד הפרטים הרלוונטים אחד הנתונים הוקש שגוי שכחתי סיסמה');
  assert.equal(x.title, 'Wrong username or password');
  assert.match(x.hint, /“אחד הנתונים הוקש שגוי”/);
  assert.equal(explainError('GENERAL_ERROR: Login failed with UNKNOWN_ERROR error', 'login', '').action, 'logins');
});

test('rules: direction, investments and FX are transfers, benefits are income', () => {
  const db = openDb(':memory:');
  ingest(db, 'beinleumi', [{ accountNumber: '1', txns: [
    t('2026-10-28', 2500, 'ביטוח לאומי גמלה'), t('2026-10-29', -250, 'ביטוח לאומי דמי ביטוח'), t('2026-10-21', 150, 'קצבת זקנה'),
    t('2026-08-12', 90000, '500001 נע-מכירה'), t('2026-08-10', 40000, 'המרת מט"ח'), t('2026-10-16', -1200, 'גמל ופנסיה בע"מ'),
    t('2026-08-12', -80000, 'העברה מהחשבון'),
  ] }]);
  assert.equal(catOf(db, 'ביטוח לאומי גמלה'), 'Benefits');
  assert.equal(catOf(db, 'ביטוח לאומי דמי ביטוח'), 'Insurance');
  assert.equal(catOf(db, 'קצבת זקנה'), 'Benefits');
  assert.equal(catOf(db, '500001 נע-מכירה'), 'Savings & investments');
  assert.equal(catOf(db, 'המרת מט"ח'), 'Internal transfer');
  assert.equal(catOf(db, 'גמל ופנסיה בע"מ'), 'Savings & investments');
  assert.equal(catOf(db, 'העברה מהחשבון'), 'Internal transfer');
  const s = monthSummary(db, '2026-10');
  assert.equal(s.income, 2650);
  assert.equal(s.expenses, 250);
});

test('card bills count as spending until that card is synced', () => {
  const db = openDb(':memory:');
  ingest(db, 'beinleumi', [{ accountNumber: '1', txns: [
    t('2026-10-15', -5100, 'עפ"י הרשאה כאל'), t('2026-10-15', -3100, '2222 - כרטיסי אשראי לי'), t('2026-10-11', -5200, 'ישראכרט בע"מ'),
  ] }]);
  let s = monthSummary(db, '2026-10');
  assert.equal(s.expenses, 13400, 'nothing synced from the cards: all three bills are spending');
  assert.equal(s.spending[0].name, 'Card spending (not itemized)');
  // Cal syncs one card (1111), not card 2222: the 2222 bill still counts; the unnumbered Cal
  // bill is matched to the synced card, which no numbered bill claims.
  ingest(db, 'visaCal', [{ accountNumber: '1111', txns: [t('2026-09-20', -5100, 'שופרסל')] }]);
  s = monthSummary(db, '2026-10');
  assert.equal(s.expenses, 5200 + 3100, 'Isracard and card 2222 still count; the Cal direct debit is itemized');
  assert.equal(monthSummary(db, '2026-09').expenses, 5100, 'the Cal purchases count in their own month');
});

test('card bills: a numbered bill is itemized only by its own card', () => {
  const db = openDb(':memory:');
  // Like the real case: Cal synced card 1111 only; FIBI pays bills for 1111, 2222 and an unnumbered one.
  ingest(db, 'beinleumi', [{ accountNumber: '1', txns: [
    t('2026-10-15', -5100, 'עפ"י הרשאה כאל'), t('2026-10-15', -3100, '2222 - כרטיסי אשראי לי'), t('2026-10-15', -2200, '1111 - כרטיסי אשראי לי'),
  ] }]);
  ingest(db, 'visaCal', [{ accountNumber: '1111', txns: [t('2026-09-20', -2200, 'שופרסל')] }]);
  const s = monthSummary(db, '2026-10');
  assert.equal(s.expenses, 5100 + 3100, 'only the 1111 bill is replaced by its purchases');
});

test('http: transactions list filters by the category the totals use', async () => {
  const db = openDb(':memory:');
  ingest(db, 'beinleumi', [{ accountNumber: '1', txns: [t('2026-10-11', -5200, 'ישראכרט בע"מ'), t('2026-10-04', -7500, 'שכר דירה - הוראת קבע')] }]);
  const srv = createApp(db, {}).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api`;
  try {
    const cats = await (await fetch(`${base}/categories`)).json();
    const card = cats.find((c) => c.name === 'Card spending (not itemized)');
    assert.equal(card.n, 1);
    const r = await (await fetch(`${base}/transactions?month=2026-10&category=${card.id}`)).json();
    assert.equal(r.count, 1);
    assert.equal(r.rows[0].category, 'Card spending (not itemized)');
    assert.equal(r.rows[0].category_id, card.id);
    const exp = await (await fetch(`${base}/transactions?month=2026-10&kind=expense`)).json();
    assert.equal(exp.count, 2, 'both count as expenses');
  } finally {
    srv.close();
  }
});

test('typical month: complete months only, transfers (home purchase) excluded', async () => {
  const { averages } = await import('../src/reports.js');
  const db = openDb(':memory:');
  const txns = [t('2025-11-20', -500, 'שופרסל'), t('2025-11-21', 9000, 'משכורת')]; // partial first month: left out
  for (const [m, spend] of [['12', 9000], ['01', 11000], ['02', 10000]]) {
    const y = m === '12' ? '2025' : '2026';
    txns.push(t(`${y}-${m}-01`, 20000, 'משכורת'), t(`${y}-${m}-05`, -spend, 'שופרסל'));
  }
  txns.push(t('2025-12-09', -150000, 'תשלום לקבלן שובר דירה'));
  txns.push(t('2026-03-09', -50, 'שופרסל')); // current month: left out
  ingest(db, 'beinleumi', [{ accountNumber: '1', txns }]);
  const home = db.prepare("SELECT id FROM categories WHERE name = 'Home purchase'").get().id;
  db.prepare("UPDATE transactions SET category_id = ?, category_source = 'manual' WHERE description LIKE '%שובר%'").run(home);
  const a = averages(db, new Date('2026-03-15T12:00:00Z'));
  assert.deepEqual([a.months, a.from, a.to], [3, '2025-12', '2026-02']);
  assert.equal(a.expenses, 10000);
  assert.equal(a.medianExpenses, 10000);
  assert.equal(a.income, 20000);
  assert.equal(a.savingsRate, 50);
  assert.equal(a.byCategory[0].name, 'Groceries');
});

test('rules: money arriving from another bank is a transfer, not a refund', () => {
  const db = openDb(':memory:');
  ingest(db, 'beinleumi', [{ accountNumber: '1', txns: [t('2026-05-20', 300000, 'זיכוי מב.פועלים מישראל ישראלי'), t('2026-05-21', 120, 'זיכוי עסקה שבוטלה')] }]);
  assert.equal(catOf(db, 'זיכוי מב.פועלים מישראל ישראלי'), 'Internal transfer');
  assert.equal(catOf(db, 'זיכוי עסקה שבוטלה'), 'Refunds');
  assert.equal(monthSummary(db, '2026-05').income, 120, 'the refund is income; the ₪300,000 transfer is not');
});

test('scheduled syncs skip banks set to sync only on request', async () => {
  const { syncAll } = await import('../src/sync.js');
  const db = openDb(':memory:');
  db.prepare("INSERT INTO settings (key, value) VALUES ('auto_sync:beinleumi', 'false')").run();
  const seen = [];
  const scrape = async (c) => { seen.push(c); return { success: true, accounts: [] }; };
  // Cal with its password login (no SMS code), so it can sync unattended.
  const env = { COMPANIES: 'ibkr,visaCal', VISACAL_LOGIN: 'password', VISACAL_USERNAME: 'c', VISACAL_PASSWORD: 'd', IBKR_TOKEN: 't', IBKR_QUERYID: '1' };
  db.prepare("INSERT INTO settings (key, value) VALUES ('auto_sync:ibkr', 'false')").run();
  await syncAll(db, { env, scrape, log: () => {}, scheduled: true });
  assert.deepEqual(seen, ['visaCal']);
  await syncAll(db, { env, scrape, log: () => {} }); // "Sync all" by hand includes it
  assert.deepEqual(seen, ['visaCal', 'ibkr', 'visaCal']);
});

test('a scheduled sync while the logins are locked fails nothing, and unlocking catches up', async () => {
  const { syncAll, catchUp, missedSyncs } = await import('../src/sync.js');
  const { Vault } = await import('../src/vault.js');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = `${mkdtempSync(`${tmpdir()}/vault-`)}/vault.json`;
  await new Vault(path).create('correct horse battery', { IBKR_TOKEN: 't', IBKR_QUERYID: '1' });
  const vault = new Vault(path); // after a restart: locked
  const db = openDb(':memory:');
  const seen = [];
  const scrape = async (c) => { seen.push(c); return { success: true, accounts: [] }; };
  const env = { COMPANIES: 'ibkr' };
  let caught = null;
  vault.onUnlock(() => { caught = catchUp(db, { env, scrape, vault, log: () => {} }); });
  await syncAll(db, { env, scrape, vault, log: () => {}, scheduled: true });
  await syncAll(db, { env, scrape, vault, log: () => {}, scheduled: true });
  assert.deepEqual(seen, []);
  assert.equal(db.prepare('SELECT count(*) n FROM sync_runs').get().n, 0, 'no failed runs recorded');
  assert.deepEqual(missedSyncs(db).companies, ['ibkr']);
  await vault.unlock('correct horse battery');
  await new Promise((r) => setTimeout(r, 0));
  await caught;
  assert.deepEqual(seen, ['ibkr'], 'synced on unlock');
  assert.equal(missedSyncs(db), null);
  assert.equal(db.prepare("SELECT status FROM sync_runs").get().status, 'ok');
});

test('connections that text a code every time never sync on the schedule', async () => {
  const { syncAll, autoSync, needsCode } = await import('../src/sync.js');
  const db = openDb(':memory:');
  const seen = [];
  const env = { COMPANIES: 'beinleumi,visaCal,meitav,esop,ibkr', BEINLEUMI_USERNAME: 'a', BEINLEUMI_PASSWORD: 'b', VISACAL_ID: 'c', VISACAL_LAST4: 'd',
    MEITAV_ID: '1', MEITAV_PHONE: '2', ESOP_ID: '1', ESOP_PHONE: '2', IBKR_TOKEN: 't', IBKR_QUERYID: '1' };
  assert.deepEqual(['beinleumi', 'visaCal', 'meitav', 'esop', 'ibkr'].map((c) => needsCode(c, env)), [true, true, true, true, false]);
  db.prepare("INSERT INTO settings (key, value) VALUES ('auto_sync:meitav', 'true')").run(); // even if switched on before
  assert.equal(autoSync(db, 'meitav', env), false);
  await syncAll(db, { env, scrape: async (c) => { seen.push(c); return { success: true, accounts: [] }; }, log: () => {}, scheduled: true });
  assert.deepEqual(seen, ['ibkr']);
});

test('older history: a backfill sync starts from the given date and keeps what is stored', async () => {
  const { syncAll } = await import('../src/sync.js');
  const db = openDb(':memory:');
  const env = { COMPANIES: 'beinleumi', BEINLEUMI_USERNAME: 'a', BEINLEUMI_PASSWORD: 'b' };
  let since;
  const year = [t('2025-12-15', -100, 'עפ"י הרשאה כאל', { id: '1' })];
  await syncAll(db, { env, log: () => {}, scrape: async () => ({ success: true, accounts: [{ accountNumber: '1', txns: year }] }) });
  db.prepare("UPDATE transactions SET note = 'mine', category_source = 'manual'").run();
  const older = [t('2024-03-15', -90, 'עפ"י הרשאה כאל', { id: '1' }), ...year];
  await syncAll(db, { env, log: () => {}, only: 'beinleumi', from: '2023-11-20', scrape: async (c, cr, start) => { since = start; return { success: true, accounts: [{ accountNumber: '1', txns: older }] }; } });
  assert.equal(since.toISOString().slice(0, 10), '2023-11-19', 'midnight Israel time on the 20th');
  assert.equal(db.prepare('SELECT count(*) n FROM transactions').get().n, 2);
  assert.equal(db.prepare("SELECT note FROM transactions WHERE date = '2025-12-15'").get().note, 'mine');
});

test('a second login of the same bank (visaCal@partner): own credentials, cards stored under Cal', async () => {
  const { syncAll, credentialsFor, companyLabel, keyFor } = await import('../src/sync.js');
  const db = openDb(':memory:');
  assert.equal(keyFor('visaCal@partner', 'id'), 'VISACAL_PARTNER_ID');
  assert.equal(companyLabel('visaCal@partner'), 'Cal · Partner');
  const env = { COMPANIES: 'visaCal,visaCal@partner', VISACAL_ID: '1', VISACAL_LAST4: '1111', VISACAL_PARTNER_ID: '2', VISACAL_PARTNER_LAST4: '2222' };
  assert.deepEqual(credentialsFor('visaCal@partner', env).creds, { id: '2', last4: '2222' });
  const got = [];
  const scrape = async (conn, creds) => {
    got.push([conn, creds.last4]);
    const card = creds.last4;
    return { success: true, accounts: [{ accountNumber: card, txns: [t('2026-09-20', -100, `shop ${card}`, { id: `x${card}` })] }] };
  };
  const r = await syncAll(db, { env, scrape, log: () => {} });
  assert.deepEqual(got, [['visaCal', '1111'], ['visaCal@partner', '2222']]);
  assert.deepEqual(r.map((x) => x.status), ['ok', 'ok']);
  assert.deepEqual(db.prepare('SELECT id, company, kind FROM accounts ORDER BY id').all().map((a) => [a.id, a.company, a.kind]),
    [['visaCal:1111', 'visaCal', 'card'], ['visaCal:2222', 'visaCal', 'card']]);
  assert.deepEqual(db.prepare('SELECT company FROM sync_runs ORDER BY id').all().map((x) => x.company), ['visaCal', 'visaCal@partner']);
  // Her FIBI bill for 2222 is now itemized by her own card's purchases.
  ingest(db, 'beinleumi', [{ accountNumber: '9', txns: [t('2026-10-15', -100, '2222 - כרטיסי אשראי לי')] }]);
  assert.equal(monthSummary(db, '2026-10').expenses, 0, 'the 2222 bill is a transfer; its purchases are in September');
});

test('rules: home-goods stores are shopping, housing is rent', () => {
  const db = openDb(':memory:');
  ingest(db, 'visaCal', [{ accountNumber: '1', txns: [t('2026-01-05', -870, 'איקאה IKEA'), t('2026-09-05', -15, 'הום סנטר סניף מרכז')] }]);
  ingest(db, 'beinleumi', [{ accountNumber: '2', txns: [t('2026-07-03', -7500, 'שכר דירה - הוראת קבע')] }]);
  assert.equal(catOf(db, 'איקאה IKEA'), 'Shopping');
  assert.equal(catOf(db, 'הום סנטר סניף מרכז'), 'Shopping');
  assert.equal(catOf(db, 'שכר דירה - הוראת קבע'), 'Housing');
});

test('rules: tax payments are Taxes; Cal "children" sector is Kids', () => {
  const db = openDb(':memory:');
  ingest(db, 'visaCal', [{ accountNumber: '1', txns: [t('2026-10-01', -12000, 'נציבות מס הכנסה ומיסים', { category: 'מוסדות' }), t('2026-10-02', -640, 'צעצועי השכונה', { category: 'ילדים' })] }]);
  assert.equal(catOf(db, 'נציבות מס הכנסה ומיסים'), 'Taxes');
  assert.equal(catOf(db, 'צעצועי השכונה'), 'Kids & Education');
});

test('card purchases count in their billing month (Cal charges on the 15th)', async () => {
  const { cardMonth, applyCardMonths } = await import('../src/card-month.js');
  assert.equal(cardMonth({ date: '2026-10-20', processed: '2026-11-15', status: 'completed' }), '2026-11');
  assert.equal(cardMonth({ date: '2026-10-05', processed: '2026-10-15', status: 'completed' }), '2026-10');
  assert.equal(cardMonth({ date: '2026-11-19', processed: '2026-11-19', status: 'pending' }), '2026-12', 'pending after the 13th: next charge');
  assert.equal(cardMonth({ date: '2026-11-10', processed: '2026-11-10', status: 'pending' }), '2026-11');
  assert.equal(cardMonth({ date: '2026-12-20', processed: null, status: 'pending' }), '2027-01');
  assert.equal(cardMonth({ date: '2026-10-20', processed: '2026-11-15', status: 'completed' }, 'purchase'), '2026-10');
  assert.equal(cardMonth({ date: '2026-08-03', processed: '2026-11-15', status: 'completed', installment: true }, 'purchase'), '2026-11');

  const db = openDb(':memory:');
  ingest(db, 'visaCal', [{ accountNumber: '1', txns: [t('2026-10-20', -100, 'שופרסל', { processed: '2026-11-15' })] }]);
  ingest(db, 'beinleumi', [{ accountNumber: '2', txns: [t('2026-10-20', -50, 'חברת החשמל')] }]);
  assert.equal(monthSummary(db, '2026-11').expenses, 100, 'the card purchase counts when it is charged');
  assert.equal(monthSummary(db, '2026-10').expenses, 50, 'bank transactions are unchanged');
  db.prepare("INSERT INTO settings (key, value) VALUES ('card_month', '\"purchase\"')").run();
  assert.equal(applyCardMonths(db), 1);
  assert.equal(monthSummary(db, '2026-10').expenses, 150);
});

test('a purchase reported both pending and completed is stored once', () => {
  const db = openDb(':memory:');
  const pending = t('2026-11-19', -321.45, "חברת החשמל לישראל", { id: undefined, status: 'pending' });
  const done = t('2026-11-19', -321.45, "חברת החשמל לישראל", { id: '30000000001', processed: '2026-12-15' });
  ingest(db, 'visaCal', [{ accountNumber: '2222', txns: [pending, done, t('2026-11-20', -87, 'NETFLIX', { id: undefined, status: 'pending' })] }]);
  const rows = db.prepare('SELECT status, amount FROM transactions ORDER BY date').all().map((r) => [r.status, r.amount]);
  assert.deepEqual(rows, [['completed', -321.45], ['pending', -87]]);
});

test('transactions sort: whitelisted columns and direction, newest first otherwise', async () => {
  const { txOrder } = await import('../src/api.js');
  assert.equal(txOrder(''), 't.date DESC, t.created_at DESC');
  assert.match(txOrder('amount'), /^t\.amount ASC,/);
  assert.match(txOrder('-amount'), /^t\.amount DESC,/);
  assert.match(txOrder('category'), /^c\.name COLLATE NOCASE ASC,/);
  assert.equal(txOrder('t.amount; DROP TABLE x'), 't.date DESC, t.created_at DESC');
  assert.equal(txOrder('-nope'), 't.date DESC, t.created_at DESC');
});

test('a vet is Pets, a cafeteria is food out even with a health fund in its name', () => {
  const db = openDb(':memory:');
  ingest(db, 'visaCal', [{ accountNumber: '1', txns: [t('2026-10-02', -300, 'ד"ר לוי שירותים וטרינריים'), t('2026-10-03', -26, 'קפיטריה מכבי הצפון'), t('2026-10-04', -400, 'מכבי')] }]);
  assert.equal(catOf(db, 'ד"ר לוי שירותים וטרינריים'), 'Pets');
  assert.equal(catOf(db, 'קפיטריה מכבי הצפון'), 'Dining & Coffee');
  assert.equal(catOf(db, 'מכבי'), 'Health');
});
