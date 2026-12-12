// The Phoenix (הפניקס) personal area: pension, gemel, keren hishtalmut. Not in
// israeli-bank-scrapers, so our own reader, like Meitav's.
// Login: my.fnx.co.il redirects to auth.fnx.co.il (Auth0, an Angular page): ID number + mobile
// (or email) -> "שלחו לי קוד כניסה" -> a one-time code, asked for through the app.
//
// The balances: the personal area loads its savings products as JSON from
// /api/v1/info/policy/savings/active ({ savingList: [{ productDescription, policyType, sum:
// { value }, tarNehunut: 'dd.mm.yyyy' }] }). Read from there, the page text as a fallback. If
// neither gives anything, a capture of the page (text, screenshot, that JSON) is saved to the
// diagnosis folder to fix the reader: personal data, kept on the Pi (gitignored).
import { browserPath } from './browser-path.js';
import puppeteer from 'puppeteer';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseBalances } from './meitav.js';

const LOGIN_URL = 'https://my.fnx.co.il';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NAV_ERR = /Execution context was destroyed|Cannot find context|detached Frame|frame was detached|Target closed/i;
const safe = (p, fallback) => p.catch((e) => { if (NAV_ERR.test(e?.message ?? '')) return fallback; throw e; });

export class PhoenixError extends Error {}

/** The mobile as Phoenix wants it ("0541234567"), or an email as is. */
export function contactFor(value) {
  const v = String(value ?? '').trim();
  if (v.includes('@')) return v;
  const d = v.replace(/\D/g, '').replace(/^972/, '0');
  if (!/^05\d{8}$/.test(d)) throw new PhoenixError('The mobile number should be 10 digits, like 0541234567 (or use the email registered with the Phoenix)');
  return d;
}

const SAVINGS_API = /\/api\/v1\/info\/policy\/savings\/active$/;

/** The savings/active JSON -> [{ name, kind, balance, asOf }] (empty products left out). */
export function savingsToProducts(body) {
  return (body?.response?.savingList ?? []).map((s) => {
    const name = String(s.productDescription ?? '').trim();
    const t = `${s.policyType ?? ''} ${name}`;
    const kind = /pension|פנסיה/i.test(t) ? 'pension' : /hishtalmut|השתלמות/i.test(t) ? 'hishtalmut' : 'gemel';
    const d = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(s.tarNehunut ?? '');
    return { name, kind, balance: Number(s.sum?.value ?? s.availableSum), asOf: d ? `${d[3]}-${d[2]}-${d[1]}` : null };
  }).filter((p) => Number.isFinite(p.balance) && p.balance > 0);
}

/** Products -> accounts, named "Phoenix pension", "Phoenix keren hishtalmut 2", … */
export function productsToAccounts(products) {
  const seen = {};
  return products.map((p) => {
    seen[p.kind] = (seen[p.kind] ?? 0) + 1;
    const n = seen[p.kind] > 1 ? seen[p.kind] : '';
    return {
      accountNumber: `${p.kind}${n ? `-${n}` : ''}`, balance: p.balance, balanceDate: p.asOf ?? null, txns: [], kind: 'investment', pension: p.kind === 'pension',
      name: `Phoenix ${p.kind === 'pension' ? 'pension' : p.kind === 'hishtalmut' ? 'keren hishtalmut' : 'gemel'}${n ? ` ${n}` : ''}`,
    };
  });
}

/** Visible, enabled buttons whose text matches `re`: clicks the first. */
const clickButton = (page, re) => safe(page.evaluate((src) => {
  const r = new RegExp(src);
  const b = [...document.querySelectorAll('button, [role=button]')].find((x) => x.offsetParent && !x.disabled && r.test(x.innerText || ''));
  b?.click();
  return Boolean(b);
}, re.source), false);

const errorsOnPage = (page) => safe(page.evaluate(() => [...document.querySelectorAll('[class*=error i], [role=alert], [class*=invalid-feedback]')]
  .filter((e) => e.offsetParent && e.innerText.trim()).map((e) => e.innerText.trim()).join(' | ')), '');

/** Marks the code field(s) after the "send me a code" step: one input, or one box per digit. */
function findCodeInPage() {
  const inputs = [...document.querySelectorAll('input')].filter((e) => e.offsetParent && !e.disabled && !['hidden', 'checkbox', 'radio'].includes(e.type)
    && !/ת\.ז|נייד|מייל/.test(e.placeholder || ''));
  const boxes = inputs.filter((e) => e.maxLength === 1);
  if (boxes.length >= 4) { boxes.forEach((e, i) => e.setAttribute('data-ft-code', String(i))); return { boxes: boxes.length }; }
  const one = inputs.find((e) => e.maxLength >= 4 && e.maxLength <= 8) ?? inputs.find((e) => /otp|code|קוד/i.test(`${e.name} ${e.id} ${e.placeholder} ${e.autocomplete}`)) ?? (inputs.length === 1 ? inputs[0] : null);
  if (one) { one.setAttribute('data-ft-code', '0'); return { boxes: 0 }; }
  return null;
}

/**
 * Presses the code's own button. The code comes up in a popup over the login form, whose
 * "שלחו לי קוד כניסה" is still on the page (and also says כניסה): so look outward from the code
 * field for the nearest button, and never the one that sends a new code.
 */
function clickSubmitNearCode() {
  const ok = (b) => b.offsetParent && !b.disabled && /^\s*(כניסה|אישור|המשך|התחבר|אימות)\s*$/.test(b.innerText || '') && !/שלח/.test(b.innerText || '');
  for (let el = document.querySelector('input[data-ft-code="0"]'); el; el = el.parentElement) {
    const b = [...el.querySelectorAll('button, [role=button]')].find(ok);
    if (b) { b.click(); return true; }
  }
  return false;
}

async function typeCode(page, code, boxes) {
  if (!boxes) {
    await page.$eval('input[data-ft-code="0"]', (e) => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.type('input[data-ft-code="0"]', code, { delay: 50 });
    return;
  }
  for (let i = 0; i < boxes; i++) {
    await page.$eval(`input[data-ft-code="${i}"]`, (e) => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
  }
  await page.click('input[data-ft-code="0"]');
  await page.keyboard.type(code, { delay: 80 }); // the boxes move focus along by themselves
}

/** One capture of the personal area, to build the reader from. Personal data, owner-only files. */
async function capture(page, payloads, dir, log) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const save = (name, data) => writeFileSync(join(dir, name), typeof data === 'string' ? data : JSON.stringify(data, null, 1), { mode: 0o600 });
    save('home.txt', await safe(page.evaluate(() => document.body?.innerText ?? ''), ''));
    save('home.html', await safe(page.content(), ''));
    await page.screenshot({ path: join(dir, 'home.png'), fullPage: true }).then(() => chmodSync(join(dir, 'home.png'), 0o600)).catch(() => {});
    const links = await safe(page.$$eval('a', (as) => as.map((a) => ({ t: (a.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60), h: a.href })).filter((l) => l.t)), []);
    save('links.json', { url: page.url(), links });
    save('payloads.json', payloads);
    log(`[phoenix] saved a capture of the personal area (${payloads.length} data responses) for building the reader`);
  } catch (e) {
    log(`[phoenix] capture failed: ${e.message.slice(0, 160)}`);
  }
}

export async function phoenixScrape(creds, { ask, onProgress = () => {}, log = () => {}, profileDir, diagDir, screenshotPath, loginUrl = LOGIN_URL, homeHost = /(^|\.)my\.fnx\.co\.il$/ } = {}) {
  const contact = contactFor(creds.phone);
  const id = String(creds.id ?? '').replace(/\D/g, '');
  if (id.length < 5) throw new PhoenixError('Missing the ID number for the Phoenix');
  if (profileDir) mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  onProgress('browser');
  const browser = await puppeteer.launch({
    executablePath: await browserPath(), headless: true, userDataDir: profileDir,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  let page;
  try {
    page = await browser.newPage();
    // The data the personal area loads: the balances, and the capture if they can't be read.
    const payloads = [];
    page.on('response', async (res) => {
      try {
        const u = new URL(res.url());
        if (!(/fnx/.test(u.host) || SAVINGS_API.test(u.pathname)) || !/json/i.test(res.headers()['content-type'] ?? '')) return;
        if (payloads.length < 200) payloads.push({ url: res.url().replace(/\?.*/, ''), body: await res.json() });
      } catch { /* gone */ }
    });
    await page.setViewport({ width: 1280, height: 900 });
    await page.setUserAgent(UA);
    onProgress('login');
    await page.goto(loginUrl, { waitUntil: 'networkidle2', timeout: 60_000 });
    const atHome = () => { try { return homeHost.test(new URL(page.url()).hostname); } catch { return false; } };
    const idSel = 'input[placeholder*="ת.ז"]';
    // my.fnx.co.il loads first and only then sends a stranger to the login page, so being on it
    // proves nothing: wait for the login form, and take it as a remembered session (browser
    // profile) only if the form never comes and the page stays in the personal area.
    let needLogin = false;
    for (const end = Date.now() + 25_000; Date.now() < end;) {
      if (await safe(page.$(idSel), null)) { needLogin = true; break; }
      await sleep(700);
    }
    if (!needLogin && !atHome()) throw new PhoenixError('The Phoenix’s login page didn’t show up');
    if (needLogin) {
      const contactSel = 'input[placeholder*="נייד"], input[placeholder*="מייל"]';
      await page.waitForSelector(idSel, { visible: true, timeout: 30_000 });
      await page.type(idSel, id, { delay: 40 });
      await page.type(contactSel, contact, { delay: 40 });
      await sleep(600);
      if (!await clickButton(page, /שלחו לי קוד כניסה/)) {
        const err = await errorsOnPage(page);
        throw new PhoenixError(err ? `Phoenix said: ${err.slice(0, 200)}` : 'The Phoenix’s “send me a code” button didn’t become available');
      }
      log('[phoenix] asked the Phoenix to send a code');

      let code = null;
      for (const end = Date.now() + 40_000; Date.now() < end && !code;) {
        await sleep(700);
        const found = await safe(page.evaluate(findCodeInPage), null);
        if (found) { code = found; break; }
        const err = await errorsOnPage(page);
        if (err) throw new PhoenixError(`Phoenix said: ${err.slice(0, 200)}`);
      }
      if (!code) {
        if (diagDir) { mkdirSync(diagDir, { recursive: true, mode: 0o700 }); await page.screenshot({ path: join(diagDir, 'phoenix-no-code-field.png') }).catch(() => {}); }
        throw new PhoenixError('The Phoenix’s code screen didn’t show up');
      }

      onProgress('otp');
      for (let attempt = 1; ; attempt++) {
        const answer = String(await ask({ type: 'code', phone: contact.includes('@') ? contact : 'your phone', attempt })).replace(/\D/g, '');
        const staleErr = await errorsOnPage(page);
        await typeCode(page, answer, code.boxes);
        await sleep(400);
        if (!atHome()) await safe(page.evaluate(clickSubmitNearCode), false); // some code screens send by themselves when full
        const sentAt = Date.now();
        log(`[phoenix] code submitted (attempt ${attempt})`);
        let wrong = '';
        for (const until = Date.now() + 30_000; Date.now() < until;) {
          if (atHome()) break;
          const err = await errorsOnPage(page);
          if (err && (err !== staleErr || Date.now() - sentAt > 2500)) { wrong = err; break; }
          await sleep(600);
        }
        if (atHome()) break;
        if (!wrong) throw new PhoenixError('The Phoenix didn’t continue after the code');
        log(`[phoenix] Phoenix said: ${wrong}`);
        if (attempt >= 3) throw new PhoenixError('Phoenix rejected the code 3 times');
        code = (await safe(page.evaluate(findCodeInPage), null)) ?? code;
      }
    }

    onProgress('fetch');
    // The balances load after the page: wait for the savings data.
    const savings = () => payloads.find((p) => SAVINGS_API.test(p.url))?.body;
    for (const until = Date.now() + 45_000; Date.now() < until && !savings();) await sleep(1000);
    let products = savingsToProducts(savings());
    if (!products.length) {
      await safe(page.waitForNetworkIdle({ idleTime: 1500, timeout: 20_000 }), null).catch(() => {});
      products = parseBalances(await safe(page.evaluate(() => document.body?.innerText ?? ''), ''));
    }
    if (!products.length && diagDir) await capture(page, payloads, diagDir, log);
    log(`[phoenix] at ${page.url().replace(/[?#].*/, '')}: found ${products.length} product(s)${savings() ? '' : ' (no savings data; read the page)'}`);
    if (!products.length) throw new PhoenixError('Logged in, but couldn’t find the balances on the Phoenix’s page (saved for diagnosis)');
    return { success: true, accounts: productsToAccounts(products) };
  } catch (e) {
    if (screenshotPath && page) await page.screenshot({ path: screenshotPath }).catch(() => {});
    return { success: false, errorType: 'GENERIC', errorMessage: e.message };
  } finally {
    await browser.close().catch(() => {});
  }
}
