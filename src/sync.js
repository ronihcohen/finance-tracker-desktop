import { createScraper, SCRAPERS } from 'israeli-bank-scrapers';
import puppeteer from 'puppeteer';
import { withFibiOtp } from './fibi-otp.js';
import { withCalQuickLogin } from './cal-otp.js';
import { meitavScrape } from './meitav.js';
import { phoenixScrape } from './phoenix.js';
import { esopScrape } from './esop.js';
import { ibkrScrape } from './ibkr.js';
import { refreshHoldings, saveEsop, toIls } from './holdings.js';
import { saveDailyValues } from './savings.js';
import { discoverPortfolio, readPortfolio } from './fibi-portfolio.js';
import { probeHistory } from './fibi-history-probe.js';
import { fetchOlder } from './fibi-history.js';
import { ingest, savePortfolio } from './ingest.js';
import { fakeScrape } from './fake-scraper.js';
import { browserPath } from './browser-path.js';
import { toLocalDate } from './ids.js';
import { mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Companies to sync: COMPANIES="beinleumi,visaCal" (israeli-bank-scrapers company types). */
export function configuredCompanies(env = process.env) {
  return (env.COMPANIES ?? 'beinleumi,visaCal').split(',').map((s) => s.trim()).filter(Boolean);
}

// A connection is a scraper type, optionally with a name for a second login of the same type:
// "visaCal" and "visaCal@partner". Logins, sync history and settings are per connection;
// accounts and transactions are stored under the type (card numbers keep them apart).
export const typeOf = (conn) => String(conn).split('@')[0];
export const ownerOf = (conn) => String(conn).split('@')[1] ?? null;
/** Env / vault key for a login field: visaCal@partner + id -> VISACAL_PARTNER_ID. */
export const keyFor = (conn, field) => `${String(conn).replace('@', '_')}_${field}`.toUpperCase();

/** Connections we scrape ourselves (not in israeli-bank-scrapers). */
export const CUSTOM = { meitav: { name: 'Meitav', loginFields: ['id', 'phone'] }, phoenix: { name: 'Phoenix', loginFields: ['id', 'phone'] }, esop: { name: 'ESOP (RSUs)', loginFields: ['id', 'phone'] }, ibkr: { name: 'IBKR', loginFields: ['token', 'queryId'] } };
const defOf = (conn) => SCRAPERS[typeOf(conn)] ?? CUSTOM[typeOf(conn)];

/** Cal logs in with "כניסה מהירה" (ID + last 4 card digits + SMS code) unless VISACAL_LOGIN=password. */
export const calQuickLogin = (company, env = process.env) => typeOf(company) === 'visaCal' && env.VISACAL_LOGIN !== 'password';

/** The login fields a company needs (the scraper's, except Cal's quick login). */
export function loginFieldsFor(company, env = process.env) {
  if (calQuickLogin(company, env)) return ['id', 'last4'];
  return defOf(company)?.loginFields ?? [];
}

/** Credentials come from env vars named <TYPE>_<FIELD>, e.g. BEINLEUMI_USERNAME, VISACAL_ID. */
export function credentialsFor(company, env = process.env) {
  const def = defOf(company);
  if (!def) throw new Error(`Unknown company type "${company}"`);
  const creds = {};
  const missing = [];
  for (const field of loginFieldsFor(company, env)) {
    const key = keyFor(company, field);
    if (env[key]) creds[field] = env[key];
    else missing.push(key);
  }
  return { creds, missing, name: def.name };
}

export function redact(message, secrets) {
  let out = String(message ?? '');
  for (const s of secrets) if (s && s.length >= 3) out = out.split(s).join('***');
  return out;
}

/**
 * Run one scraper. `onProgress(stage)` gets our stage names; on failure the scraper saves a
 * screenshot to `screenshotPath`, and `debug` collects the pages it went through and the text
 * on the last one, so a failed login can be diagnosed without re-running it.
 */
export async function defaultScrape(conn, creds, startDate, { onProgress = () => {}, screenshotPath, debug = {}, ask, profileDir, preferredPhone, log = () => {}, discoverDir, probeDir, olderUntil, portfolioCaptureDir } = {}) {
  const company = typeOf(conn); // the scraper type; `conn` may be a named second login
  if (company === 'meitav') {
    return meitavScrape(creds, { ask: ask && ((req) => { onProgress('otp'); return ask(req); }), onProgress, log, profileDir, screenshotPath,
      diagDir: screenshotPath ? join(dirname(screenshotPath), 'meitav') : undefined, captureDir: portfolioCaptureDir });
  }
  if (company === 'phoenix') {
    return phoenixScrape(creds, { ask: ask && ((req) => { onProgress('otp'); return ask(req); }), onProgress, log, profileDir, screenshotPath,
      diagDir: screenshotPath ? join(dirname(screenshotPath), 'phoenix') : undefined });
  }
  if (company === 'ibkr') return ibkrScrape(creds, { toIls: (c) => toIls(c), log, onProgress });
  if (company === 'esop') {
    return esopScrape(creds, { ask: ask && ((req) => { onProgress('otp'); return ask(req); }), onProgress, log, screenshotPath,
      diagDir: screenshotPath ? join(dirname(screenshotPath), 'esop') : undefined });
  }
  let page = null;
  let lastPortalUrl = null; // full URL of the last logged-in page, for steps after the scraper (memory only)
  debug.pages = [];
  onProgress('browser');
  const executablePath = await browserPath();
  // --use-fake-device-for-media-stream: FIBI's login SDK (Transmit) lists media devices before it
  // logs in, and in headless Chromium on the Pi that call never returns, so the login hung.
  const args = (process.env.CHROMIUM_FLAGS ?? '--no-sandbox --disable-dev-shm-usage --disable-gpu --use-fake-device-for-media-stream').split(/\s+/).filter(Boolean);
  // FIBI: keep the browser profile between syncs, so its login system can recognise the Pi as a
  // known device and ask for an SMS code less often. The scraper closes the browser when done.
  let browserOpt = { executablePath, args };
  if (company === 'beinleumi' && profileDir) {
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    onProgress('browser');
    // skipCloseBrowser: we close it ourselves, after any post-scrape step that reuses the login.
    browserOpt = { browser: await puppeteer.launch({ executablePath, args, headless: true, userDataDir: profileDir }), skipCloseBrowser: true };
  }
  const scraper = createScraper({
    companyId: company,
    startDate,
    combineInstallments: false,
    showBrowser: false,
    verbose: false,
    timeout: 120_000,
    defaultTimeout: 60_000,
    ...browserOpt,
    storeFailureScreenShotPath: screenshotPath,
    preparePage: async (p) => {
      page = p;
      p.on('framenavigated', (f) => {
        if (f !== p.mainFrame()) return;
        try { const u = new URL(f.url()); debug.pages.push(`${u.host}${u.pathname}`); if (!/MatafLoginService/.test(u.pathname)) lastPortalUrl = f.url(); } catch { /* about:blank */ }
      });
    },
  });
  // What the page says when things go wrong: read it as soon as login fails (the page is still
  // open then), and again when the scraper starts shutting down, before it closes the browser.
  const texts = [];
  const grab = () => { if (page) texts.push(page.evaluate(() => document.body?.innerText ?? '').catch(() => null)); };
  let failed = false;
  scraper.onProgress((_, { type }) => {
    if (type === 'LOGIN_FAILED' || type === 'CHANGE_PASSWORD') { failed = true; grab(); }
    if (type === 'TERMINATING') grab();
    const stage = PROGRESS_STAGES[type];
    if (stage && !failed) onProgress(stage);
  });
  if (company === 'beinleumi' && ask) {
    withFibiOtp(scraper, { ask: (req) => { onProgress('otp'); return ask(req); }, preferredPhone, log });
  }
  if (calQuickLogin(company) && ask) {
    const who = ownerOf(conn);
    withCalQuickLogin(scraper, { ask: (req) => { onProgress('otp'); return ask(req); }, log, diagDir: screenshotPath ? dirname(screenshotPath) : undefined,
      phoneLabel: who ? `${who[0].toUpperCase()}${who.slice(1)}’s phone` : 'your phone' });
  }
  let result;
  try {
    result = await scraper.scrape(creds);
    if (!result.success) {
      const got = await Promise.race([Promise.all(texts), new Promise((r) => setTimeout(() => r([]), 3000))]);
      const text = got.find((t) => t && t.trim());
      if (text) debug.text = text.replace(/\s+/g, ' ').trim().slice(0, 600);
    } else if (browserOpt.browser) {
      onProgress('save');
      // Same logged-in browser: read the securities portfolio too (never fails the sync).
      if (company === 'beinleumi' && process.env.FIBI_PORTFOLIO !== 'off') result.portfolio = await readPortfolio(browserOpt.browser, log, { captureDir: portfolioCaptureDir });
      if (discoverDir) result.discovery = await discoverPortfolio(browserOpt.browser, page, discoverDir, log, { startUrls: [lastPortalUrl] });
      if (probeDir) result.historyProbe = await probeHistory(browserOpt.browser, probeDir, log);
      // "Older history" further back than FIBI's one-year search: year-by-year, same session.
      if (company === 'beinleumi' && olderUntil) {
        const dates = (result.accounts ?? []).flatMap((a) => (a.txns ?? []).map((t) => new Date(t.date).getTime()));
        const before = dates.length ? new Date(Math.min(...dates)) : new Date();
        if (before > olderUntil) {
          onProgress('fetch');
          const older = await fetchOlder(browserOpt.browser, company, { before, until: olderUntil, log, scraperOptions: { showBrowser: false, verbose: false }, diagDir: screenshotPath ? dirname(screenshotPath) : undefined });
          for (const acc of older.accounts) {
            const target = result.accounts.find((a) => String(a.accountNumber) === String(acc.accountNumber));
            if (target) target.txns.push(...acc.txns);
            else result.accounts.push(acc);
          }
          result.older = older.windows;
        }
      }
    }
  } finally {
    if (browserOpt.browser) await browserOpt.browser.close().catch(() => {});
  }
  return result;
}

const PROGRESS_STAGES = {
  INITIALIZING: 'browser', START_SCRAPING: 'browser', LOGGING_IN: 'login', LOGIN_SUCCESS: 'fetch',
  LOGIN_FAILED: 'login', CHANGE_PASSWORD: 'login',
};
export const STAGES = ['queued', 'browser', 'login', 'otp', 'fetch', 'save', 'done'];

/**
 * Turn a scraper failure into something a person can act on.
 * Returns { title, hint, action } where action is 'logins' | 'unlock' | 'retry' | null.
 */
export function explainError(message, stage, pageText = '') {
  const m = String(message ?? '');
  const t = String(pageText ?? '');
  const type = /^([A-Z_]+):/.exec(m)?.[1];
  if (/Missing login/.test(m)) return { title: 'No login saved', hint: 'Add the login details for this bank.', action: 'logins' };
  if (/Cal didn’t accept the ID/.test(m)) return { title: 'Cal didn’t accept the ID or card digits', hint: 'Check the ID number and the last 4 digits of one of your Cal cards, then try again.', action: 'logins' };
  if (/Cal’s code screen didn’t show up|Cal’s login window|Cal’s button|“send me a code”/.test(m)) return { title: 'Cal’s quick login looked different than expected', hint: 'A screenshot was saved for diagnosis. Try again; if it repeats, the quick-login step needs an update.', action: 'retry' };
  if (/reCAPTCHA/.test(m)) return { title: 'Meitav didn’t continue to the code step', hint: 'Its login is protected by Google reCAPTCHA, which may refuse an automated browser. The app won’t try to get around that; if it repeats, update the Meitav balances by hand (Accounts → Manual accounts).', action: null };
  if (/Meitav said:/.test(m)) return { title: 'Meitav refused the login', hint: m.replace(/^GENERIC:\s*/, ''), action: 'logins' };
  if (/Phoenix said:/.test(m)) return { title: 'The Phoenix refused the login', hint: m.replace(/^GENERIC:\s*/, ''), action: 'logins' };
  if (/Phoenix rejected the code/.test(m)) return { title: 'Wrong SMS code', hint: 'The Phoenix rejected the code 3 times. Sync again to get a new code.', action: 'retry' };
  if (/Meitav rejected the code/.test(m)) return { title: 'Wrong SMS code', hint: 'Meitav rejected the code 3 times. Sync again to get a new code.', action: 'retry' };
  if (/Cal rejected the code/.test(m)) return { title: 'Wrong SMS code', hint: 'Cal rejected the code 3 times. Sync again to get a new code.', action: 'retry' };
  if (/Nobody entered the SMS code|Nobody chose a phone/.test(m)) return { title: 'No SMS code was entered', hint: 'The bank sent a one-time code and nobody typed it in within 5 minutes (scheduled syncs at night will hit this). Sync again when you have your phone.', action: 'retry' };
  if (/SMS code cancelled/.test(m)) return { title: 'SMS code cancelled', hint: 'Sync again when you’re ready to type the code.', action: 'retry' };
  if (/rejected the code/.test(m)) return { title: 'Wrong SMS code', hint: 'The bank rejected the code 3 times. Sync again to get a new code.', action: 'retry' };
  // FIBI's new login page says "one of the details was typed wrong" and stays put; the scraper
  // only knows the login failed (UNKNOWN_ERROR).
  if (/הוקש שגוי|שגוי|incorrect|invalid/i.test(t) && stage === 'login') {
    return { title: 'Wrong username or password', hint: `The bank said: “${t.match(/(?:\S+\s){0,3}\S*שגוי\S*/)?.[0]?.trim() ?? 'wrong details'}”. Check the login on the bank’s website, then update it here. Several wrong tries can lock online access.`, action: 'logins' };
  }
  if (/Login failed with UNKNOWN_ERROR/.test(m)) {
    return { title: 'The bank rejected the login', hint: 'Most likely a wrong username or password. Open the screenshot to see the bank’s message, check the login on the bank’s website, then update it here.', action: 'logins' };
  }
  if (/locked/i.test(m) && /Logins/.test(m)) return { title: 'Bank logins are locked', hint: 'Sign in with your passkey (or unlock them on this page), then sync again.', action: 'unlock' };
  if (type === 'INVALID_PASSWORD') return { title: 'Wrong username or password', hint: 'The bank rejected the login. Check it by logging in on the bank’s website, then update it here.', action: 'logins' };
  if (type === 'CHANGE_PASSWORD') return { title: 'The bank wants a new password', hint: 'Log in on the bank’s website, set a new password, then update it here.', action: 'logins' };
  if (type === 'ACCOUNT_BLOCKED') return { title: 'The bank blocked this account', hint: 'Too many failed logins, or the bank locked online access. Call the bank or unblock it on their website.', action: null };
  if (type === 'TWO_FACTOR_RETRIEVER_MISSING') return { title: 'The bank asked for an SMS code', hint: 'This scraper can’t enter one-time codes for this bank.', action: null };
  if (type === 'TIMEOUT' || /timeout/i.test(m)) return { title: 'The bank’s site was too slow', hint: 'Usually temporary. Try again in a few minutes.', action: 'retry' };
  if (/Waiting for selector|waiting for selector/.test(m) && stage === 'login') {
    return { title: 'The bank showed an unexpected page after logging in', hint: 'Often a one-time SMS code, a notice to approve, a password-change prompt, or a wrong password the bank reports in a new way. Open the screenshot to see what it showed.', action: 'retry' };
  }
  if (/Waiting for selector|waiting for selector/.test(m)) return { title: 'The bank’s page looked different than expected', hint: 'The bank may have changed its site. Open the screenshot. If it keeps failing, the scraper needs an update.', action: 'retry' };
  if (/net::|ECONN|ENOTFOUND|EAI_AGAIN/.test(m)) return { title: 'Couldn’t reach the bank', hint: 'A network problem here, or the bank’s site is down. Try again later.', action: 'retry' };
  if (/Failed to launch|chrom/i.test(m)) return { title: 'The browser didn’t start', hint: 'Check that Chrome (or Chromium) is installed and there’s enough free memory.', action: 'retry' };
  return { title: 'Sync failed', hint: 'See the details below.', action: 'retry' };
}

/** Start date: INITIAL_DAYS_BACK on the first sync, then OVERLAP_DAYS before the last good one. */
export function startDateFor(db, company, env = process.env, now = new Date()) {
  const last = db.prepare("SELECT max(started_at) t FROM sync_runs WHERE company = ? AND status = 'ok'").get(company)?.t;
  const days = last ? Number(env.OVERLAP_DAYS ?? 45) : Number(env.INITIAL_DAYS_BACK ?? 365);
  const from = last ? new Date(last) : now;
  return new Date(from.getTime() - days * 86_400_000);
}

const LABELS = { beinleumi: 'FIBI', visaCal: 'Cal', meitav: 'Meitav', phoenix: 'Phoenix', esop: 'ESOP', ibkr: 'IBKR' };
export const companyLabel = (c) => {
  const base = LABELS[typeOf(c)] ?? defOf(c)?.name ?? typeOf(c);
  const who = ownerOf(c);
  return who ? `${base} · ${who[0].toUpperCase()}${who.slice(1)}` : base;
};

let running = null;
/** What the UI polls while a sync runs. */
export const live = { running: false, startedAt: null, finishedAt: null, companies: [] };
export const syncInProgress = () => running !== null;

/** Sync every configured company, one at a time (each starts its own Chromium). */
export function syncAll(db, { env = process.env, scrape = env.SCRAPER === 'fake' ? fakeScrape : defaultScrape, log = console.log, only, vault = null, shotsDir = env.SHOTS_DIR, ask: askOverride, scheduled = false, from } = {}) {
  if (running) return running;
  // Scheduled runs skip banks set to sync only on request (FIBI texts a code every time).
  let list = only ? [only] : configuredCompanies(env).filter((c) => !scheduled || autoSync(db, c, env));
  // A scheduled run while the logins are locked (after a restart, until someone unlocks them) can't
  // log in: rather than a failure per bank, note what was missed; unlocking catches up (catchUp).
  if (scheduled && vault?.exists() && !vault.isUnlocked()) {
    const locked = list.filter((c) => credentialsFor(c, credentialSource(env, vault)).missing.length);
    if (locked.length) {
      const prev = missedSyncs(db);
      setMissed(db, { since: prev?.since ?? new Date().toISOString(), last: new Date().toISOString(), companies: [...new Set([...(prev?.companies ?? []), ...locked])] });
      log(`[sync] scheduled: logins locked, ${locked.join(', ')} will sync when they're unlocked`);
    }
    list = list.filter((c) => !locked.includes(c));
  }
  if (!list.length) return Promise.resolve([]);
  Object.assign(live, {
    running: true, startedAt: new Date().toISOString(), finishedAt: null,
    companies: list.map((c) => ({ company: c, name: companyLabel(c), stage: 'queued', status: 'queued' })),
  });
  running = (async () => {
    cleanShots(shotsDir);
    const results = [];
    for (const [i, company] of list.entries()) {
      const entry = live.companies[i];
      entry.startedAt = new Date().toISOString();
      entry.status = 'running';
      entry.stage = 'browser';
      const ask = askOverride ?? makeAsk(company, entry, Number(env.OTP_TIMEOUT_MS ?? 5 * 60_000));
      const r = await syncCompany(db, company, { env, scrape, log, vault, shotsDir, ask, from, onStage: (st) => { entry.stage = st; } });
      entry.otp = null;
      Object.assign(entry, { status: r.status, stage: r.status === 'ok' ? 'done' : entry.stage, finishedAt: new Date().toISOString(), runId: r.runId,
        added: r.added ?? 0, error: r.error ?? null, explain: r.explain ?? null });
      results.push(r);
    }
    return results;
  })().finally(() => {
    running = null;
    live.running = false;
    live.finishedAt = new Date().toISOString();
  });
  return running;
}

/** Scheduled syncs skipped because the logins were locked: { since, last, companies } or null. */
export function missedSyncs(db) {
  try { return JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'sync:missed'").get()?.value ?? 'null'); } catch { return null; }
}
function setMissed(db, v) {
  if (v == null) db.prepare("DELETE FROM settings WHERE key = 'sync:missed'").run();
  else db.prepare("INSERT INTO settings (key, value) VALUES ('sync:missed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(v));
}

/** Once the logins are unlocked: run the scheduled syncs that were missed while they were locked. */
export function catchUp(db, opts = {}) {
  const m = missedSyncs(db);
  if (!m || !opts.vault?.isUnlocked()) return Promise.resolve([]);
  setMissed(db, null);
  (opts.log ?? console.log)(`[sync] logins unlocked: catching up on syncs missed since ${m.since}`);
  return syncAll(db, { ...opts, scheduled: true });
}

// ---- one-time codes: the scraper asks, the person answers through the app ----
const otpWaiters = new Map(); // company -> { id, resolve, reject }

function makeAsk(company, entry, timeoutMs) {
  return (req) => new Promise((resolve, reject) => {
    const id = Math.random().toString(36).slice(2, 10);
    const done = () => { clearTimeout(timer); otpWaiters.delete(company); entry.otp = null; };
    const timer = setTimeout(() => {
      done();
      reject(new Error(req.type === 'code' ? 'Nobody entered the SMS code in time' : 'Nobody chose a phone for the SMS code in time'));
    }, timeoutMs);
    entry.otp = { ...req, id, expiresAt: new Date(Date.now() + timeoutMs).toISOString() };
    otpWaiters.set(company, { id, req, resolve: (v) => { done(); resolve(v); }, reject: (e) => { done(); reject(e); } });
  });
}

/** Answer the pending code request for `company`: { code } | { phone } | { cancel: true }. */
export function answerOtp(company, { code, phone, cancel, id } = {}) {
  const w = otpWaiters.get(company);
  if (!w) return { ok: false, error: 'Nothing is waiting for a code right now' };
  if (id && id !== w.id) return { ok: false, error: 'That request has expired' };
  if (cancel) { w.reject(new Error('SMS code cancelled')); return { ok: true }; }
  if (w.req.type === 'choose') {
    if (!w.req.phones.includes(phone)) return { ok: false, error: 'Pick one of the listed phones' };
    w.resolve(phone);
    return { ok: true, phone };
  }
  const c = String(code ?? '').replace(/\D/g, '');
  if (c.length !== 6) return { ok: false, error: 'The code is 6 digits' };
  w.resolve(c);
  return { ok: true };
}

function cleanShots(dir) {
  if (!dir) return;
  try {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (Date.now() - statSync(p).mtimeMs > 14 * 86_400_000) unlinkSync(p);
    }
  } catch { /* no dir yet */ }
}
/** Connections that ask for an SMS code on every login: they can't sync unattended. */
export function needsCode(company, env = process.env) {
  const t = typeOf(company);
  return t === 'beinleumi' || t === 'meitav' || t === 'phoenix' || t === 'esop' || Boolean(calQuickLogin(company, env));
}

/** What a connection brings in, in a few words, and whether it can fetch older history. */
export function connectionInfo(company) {
  const t = typeOf(company);
  return {
    beinleumi: { covers: 'Checking account & securities', icon: '🏦', older: true },
    visaCal: { covers: 'Credit cards', icon: '💳', older: true },
    meitav: { covers: 'Pension & keren hishtalmut', icon: '🛡️', older: false },
    phoenix: { covers: 'Pension, gemel & keren hishtalmut', icon: '🔥', older: false },
    esop: { covers: 'RSU grants (trustee)', icon: '📉', older: false },
    ibkr: { covers: 'Brokerage account', icon: '📈', older: false },
  }[t] ?? { covers: '', icon: '🔗', older: true };
}

/** Whether the scheduled syncs include this bank (setting 'auto_sync:<company>', default on; never for SMS logins). */
export function autoSync(db, company, env = process.env) {
  if (needsCode(company, env)) return false;
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(`auto_sync:${company}`)?.value !== 'false';
}

function settingIs(db, key, value) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value === JSON.stringify(value);
}

function discoverWanted(db, company) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(`discover_portfolio:${company}`)?.value === '"on"';
}

/** Logins come from the unlocked vault first, then env vars (kept as a fallback). */
export function credentialSource(env, vault) {
  return vault?.isUnlocked() ? { ...env, ...vault.secrets() } : env;
}

export async function syncCompany(db, company, { env = process.env, scrape = defaultScrape, log = console.log, vault = null, shotsDir = env.SHOTS_DIR, onStage = () => {}, ask, from } = {}) {
  const started = new Date();
  const run = db.prepare("INSERT INTO sync_runs (company, started_at, status, stage) VALUES (?, ?, 'running', 'browser')").run(company, started.toISOString());
  const runId = Number(run.lastInsertRowid);
  let stage = 'browser';
  const setStage = (st) => { stage = st; onStage(st); };
  const finish = (status, fields = {}) =>
    db.prepare('UPDATE sync_runs SET status = ?, finished_at = ?, added = ?, seen = ?, error = ?, stage = ?, debug = ? WHERE id = ?')
      .run(status, new Date().toISOString(), fields.added ?? 0, fields.seen ?? 0, fields.error ?? null, stage, fields.debug ?? null, runId);
  let screenshotPath;
  if (shotsDir) { mkdirSync(shotsDir, { recursive: true }); screenshotPath = join(shotsDir, `run-${runId}.png`); }
  const debug = {};

  let secrets = [];
  try {
    const { creds, missing, name } = credentialsFor(company, credentialSource(env, vault));
    secrets = Object.values(creds);
    if (missing.length && vault?.exists() && !vault.isUnlocked()) throw new Error('Logins are encrypted and locked. Unlock them on the Accounts page');
    if (missing.length) throw new Error(`Missing login: ${missing.join(', ')}. Add it on the Accounts page`);
    // `from`: a one-off backfill ("Fetch older history"); otherwise the usual window.
    const startDate = from ? new Date(`${from}T00:00:00+02:00`) : startDateFor(db, company, env, started);
    log(`[sync] ${company}: scraping since ${toLocalDate(startDate.toISOString())}`);
    const phoneKey = `otp_phone:${company}`;
    const preferredPhone = db.prepare('SELECT value FROM settings WHERE key = ?').get(phoneKey)?.value?.replace(/"/g, '') || env[`${company}_OTP_PHONE`.toUpperCase()] || '';
    const rememberChoice = ask && ((req) => ask(req).then((v) => {
      if (req.type === 'choose') db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(phoneKey, JSON.stringify(v));
      return v;
    }));
    const result = await scrape(company, creds, startDate, {
      onProgress: setStage, screenshotPath, debug, ask: rememberChoice, preferredPhone, log, olderUntil: from ? startDate : undefined,
      profileDir: env.BROWSER_PROFILES ? join(env.BROWSER_PROFILES, company) : undefined,
      // One-off look at FIBI's securities pages, switched on by the 'discover_portfolio:<company>' setting.
      discoverDir: discoverWanted(db, company) && env.DISCOVERY_DIR ? join(env.DISCOVERY_DIR, `${company}-${started.toISOString().slice(0, 16).replace(/:/g, '')}`) : undefined,
      // One-off: how far back FIBI's search goes ('probe_history:<company>' setting).
      probeDir: settingIs(db, `probe_history:${company}`, 'on') && env.DISCOVERY_DIR ? join(env.DISCOVERY_DIR, `history-${started.toISOString().slice(0, 16).replace(/:/g, '')}`) : undefined,
      // One-off: look for a securities value history ('capture_portfolio_history:<company>' setting).
      portfolioCaptureDir: settingIs(db, `capture_portfolio_history:${company}`, 'on') && env.DISCOVERY_DIR ? join(env.DISCOVERY_DIR, `portfolio-history-${started.toISOString().slice(0, 16).replace(/:/g, '')}`) : undefined,
    });
    if ((result.portfolio || (result.success && typeOf(company) === 'meitav')) && settingIs(db, `capture_portfolio_history:${company}`, 'on')) db.prepare("UPDATE settings SET value = '\"done\"' WHERE key = ?").run(`capture_portfolio_history:${company}`);
    if (result.historyProbe) db.prepare("UPDATE settings SET value = '\"done\"' WHERE key = ?").run(`probe_history:${company}`);
    if (result.discovery) {
      const ok = result.discovery.visited.some((v) => v.ok);
      log(`[portfolio] discovery ${ok ? 'saved' : 'found no securities page'}: ${result.discovery.visited.length} page(s) tried`);
      if (ok) db.prepare("UPDATE settings SET value = '\"done\"' WHERE key = ?").run(`discover_portfolio:${company}`);
    }
    if (!result.success) throw new Error(`${result.errorType ?? 'ERROR'}: ${result.errorMessage ?? 'scrape failed'}`);
    setStage('save');
    const summary = ingest(db, typeOf(company), result.accounts ?? [], {
      now: started,
      includePending: (env.INCLUDE_PENDING ?? 'true') !== 'false',
      label: LABELS[typeOf(company)] ?? name,
    });
    if (result.portfolio) {
      const { history, ...portfolio } = result.portfolio;
      savePortfolio(db, typeOf(company), portfolio, { now: started, label: LABELS[typeOf(company)] ?? name });
      if (history?.length > 1) {
        const n = await saveDailyValues(db, `${typeOf(company)}:portfolio`, history, portfolio.base).catch((e) => { log(`[sync] daily values: ${e.message}`); return 0; });
        if (n) log(`[sync] ${company}: ${n} daily value(s) from the report`);
      }
    }
    if (result.esop) {
      if (!env.ESOP_SYMBOL) throw new Error('Set ESOP_SYMBOL in .env to the stock your grants are in (e.g. AAPL)');
      const saved = saveEsop(db, result.esop, { symbol: env.ESOP_SYMBOL });
      log(`[esop] ${saved.symbol}: ${saved.shares} sellable share(s)${saved.grantPrice != null ? `, grant price ${saved.grantPrice}` : ''}`);
      await refreshHoldings(db, { log }).catch((e) => log(`[stocks] ${e.message}`));
    }
    setStage('done');
    finish('ok', summary);
    log(`[sync] ${company}: ${summary.accounts} account(s), ${summary.seen} seen, ${summary.added} new`);
    return { company, status: 'ok', runId, ...summary };
  } catch (e) {
    const error = redact(e?.message ?? e, secrets);
    const dbg = JSON.stringify({ pages: debug.pages ?? [], text: debug.text ? redact(debug.text, secrets) : null });
    finish('error', { error, debug: dbg });
    log(`[sync] ${company}: ERROR at ${stage}: ${error}${debug.pages?.length ? ` (last page ${debug.pages.at(-1)})` : ''}`);
    return { company, status: 'error', runId, error, explain: explainError(error, stage, debug.text) };
  }
}
