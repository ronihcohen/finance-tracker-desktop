// Meitav Dash (pension, keren hishtalmut): not in israeli-bank-scrapers, so our own reader.
// Login at customers.meitav.co.il/v2/login/loginAmit: ID number + mobile (prefix menu + 7
// digits) -> "אישור" -> SMS code, asked for through the app like FIBI and Cal.
//
// The personal area isn't public, so this first version captures what it shows after login
// (screenshot, text, links, HTML) for building the balance reader, and also tries a generic
// read of "<product> ... ₪ amount". The page uses Google reCAPTCHA Enterprise; if Meitav refuses
// an automated browser we stop and say so (no attempt to get around it).
import { browserPath } from './browser-path.js';
import puppeteer from 'puppeteer';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LOGIN_URL = 'https://customers.meitav.co.il/v2/login/loginAmit';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NAV_ERR = /Execution context was destroyed|Cannot find context|detached Frame|frame was detached|Target closed/i;
const safe = (p, fallback) => p.catch((e) => { if (NAV_ERR.test(e?.message ?? '')) return fallback; throw e; });

export class MeitavError extends Error {}

/** "0541234567" -> { prefix: '054', rest: '1234567' }. */
export function splitPhone(phone) {
  const d = String(phone ?? '').replace(/\D/g, '').replace(/^972/, '0');
  if (!/^05\d{8}$/.test(d)) throw new MeitavError('The mobile number should be 10 digits, like 0541234567');
  return { prefix: d.slice(0, 3), rest: d.slice(3) };
}

/**
 * Generic first read of the personal area's text: product names followed by a shekel amount.
 * Returns [{ name, kind: 'pension'|'hishtalmut'|'gemel', balance }].
 */
export function parseBalances(text) {
  const out = [];
  const re = /(קרן (?:ה)?פנסיה[^\n₪]{0,40}|קרן (?:ה)?השתלמות[^\n₪]{0,40}|קופ(?:ת|ות) גמל[^\n₪]{0,40})[\s\S]{0,120}?(?:₪[ \t]*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)[ \t]*₪)/g; // ₪ and the number on one line (not a date's year above it)
  for (const m of String(text ?? '').matchAll(re)) {
    const name = m[1].replace(/\s+/g, ' ').trim();
    const balance = Number((m[2] ?? m[3]).replace(/,/g, ''));
    if (!Number.isFinite(balance)) continue;
    const kind = /פנסיה/.test(name) ? 'pension' : /השתלמות/.test(name) ? 'hishtalmut' : 'gemel';
    if (!out.some((o) => o.name === name)) out.push({ name, kind, balance });
  }
  return out;
}

/**
 * Runs in the personal area: the lobby lists each product as .Kupot .mainInfoItem with
 * .productName, the amount in a read-only <input> in .productSum (not in innerText), and
 * "נכון ליום dd/mm/yyyy" in .productDate. The first item is the total.
 */
export function readKupotInPage() {
  return [...document.querySelectorAll('.Kupot .mainInfoItem')].map((el) => ({
    name: el.querySelector('.productName')?.innerText.replace(/\s+/g, ' ').trim() ?? '',
    value: el.querySelector('.productSum input')?.value || el.querySelector('.productSum')?.innerText || '',
    date: (el.querySelector('.productDate')?.innerText.match(/(\d{2})\/(\d{2})\/(\d{4})/) ?? []).slice(1),
    total: el.classList.contains('totalItem'),
  }));
}

/** Items from readKupotInPage -> [{ name, kind, balance, asOf }], the total left out. */
export function kupotToProducts(items) {
  return items.filter((i) => !i.total && i.name).map((i) => {
    const balance = Number(String(i.value).replace(/[^\d.-]/g, ''));
    const kind = /פנסיה/.test(i.name) ? 'pension' : /השתלמות/.test(i.name) ? 'hishtalmut' : 'gemel';
    return { name: i.name, kind, balance, asOf: i.date?.length === 3 ? `${i.date[2]}-${i.date[1]}-${i.date[0]}` : null };
  }).filter((p) => Number.isFinite(p.balance) && p.balance > 0);
}

export function productsToAccounts(products) {
  const seen = {};
  return products.map((p) => {
    seen[p.kind] = (seen[p.kind] ?? 0) + 1;
    return {
      accountNumber: `${p.kind}${seen[p.kind] > 1 ? `-${seen[p.kind]}` : ''}`, balance: p.balance, balanceDate: p.asOf, txns: [], kind: 'investment', pension: p.kind === 'pension',
      name: `Meitav ${p.kind === 'pension' ? 'pension' : p.kind === 'hishtalmut' ? 'keren hishtalmut' : 'gemel'}${seen[p.kind] > 1 ? ` ${seen[p.kind]}` : ''}`,
    };
  });
}

/**
 * One-off: look for a balance history in the personal area. Saves the JSON it fetched, every
 * link, and for each history-looking page (history, reports, movements, deposits, returns,
 * graphs) the text and a screenshot. Personal data — delete after use. Never throws.
 */
const REPORTS_URL = 'https://customers.meitav.co.il/home/myaccount/periodicreports';

/**
 * One-off: the periodic-reports page (quarterly statements per product, with a year selector).
 * Waits for the list, saves its text and HTML, the year options, and every PDF the current
 * year's links open, to build a statement reader from. Personal data — delete after use.
 */
async function captureMeitavHistory(page, payloads, dir, log) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const save = (name, data) => writeFileSync(join(dir, name), typeof data === 'string' ? data : JSON.stringify(data, null, 1), { mode: 0o600 });
    // Statements open as PDFs, either downloaded or in a new tab: catch the PDF bytes either way.
    let pdfs = 0;
    const grabPdf = async (res) => {
      try {
        if (!/pdf/i.test(res.headers()['content-type'] ?? '') && !/\.pdf(\?|$)/i.test(res.url())) return;
        const buf = await res.buffer();
        if (buf.length < 500) return;
        pdfs++;
        writeFileSync(join(dir, `report-${pdfs}.pdf`), buf, { mode: 0o600 });
        save(`report-${pdfs}.url.txt`, res.url().replace(/\?.*/, ''));
      } catch { /* gone */ }
    };
    page.on('response', grabPdf);
    const browser = page.browser();
    browser.on('targetcreated', async (t) => { try { const np = await t.page(); np?.on('response', grabPdf); } catch { /* not a page */ } });
    const cdp = await page.createCDPSession().catch(() => null);
    await cdp?.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir }).catch(() => {});

    await safe(page.goto(REPORTS_URL, { waitUntil: 'networkidle2', timeout: 45_000 }), null);
    for (const end = Date.now() + 30_000; Date.now() < end;) {
      if (await safe(page.evaluate(() => /דוח רבעוני|דוח שנתי/.test(document.body.innerText)), false)) break;
      await sleep(1000);
    }
    await sleep(1500);
    save('reports.txt', await safe(page.evaluate(() => document.body.innerText), ''));
    save('reports.html', await safe(page.content(), ''));
    await page.screenshot({ path: join(dir, 'reports.png'), fullPage: true }).catch(() => {});
    // The year control: a real <select> or a custom dropdown — record what it offers.
    const years = await safe(page.evaluate(() => {
      const sel = [...document.querySelectorAll('select')].map((s) => ({ name: s.name || s.id, options: [...s.options].map((o) => o.text.trim()) }));
      const custom = [...document.querySelectorAll('[role=combobox], [aria-haspopup=listbox], [class*=select i], [class*=dropdown i]')].map((e) => ({ cls: String(e.className).slice(0, 60), text: e.innerText.trim().slice(0, 40) }));
      return { sel, custom };
    }), {});
    save('years.json', years);
    // Click every statement link on the page, one at a time.
    const links = await safe(page.evaluate(() => [...document.querySelectorAll('a, button, [role=button], [role=link]')]
      .filter((e) => /דוח רבעוני|דוח שנתי/.test(e.innerText || ''))
      .map((e, i) => { e.setAttribute('data-ft-r', String(i)); return { i, text: e.innerText.trim().replace(/\s+/g, ' '), href: e.getAttribute('href') }; })), []);
    save('report-links.json', links);
    for (const l of links) {
      await safe(page.evaluate((i) => document.querySelector(`[data-ft-r="${i}"]`)?.click(), l.i), null);
      await sleep(5000);
    }
    await sleep(3000);
    save('payloads.json', payloads);
    const downloaded = readdirSync(dir).filter((f) => /\.pdf$/i.test(f)).length;
    log(`[meitav] saved the periodic-reports page: ${links.length} statement link(s), ${downloaded} PDF(s), years ${JSON.stringify(years.sel?.[0]?.options ?? years.custom?.map((c) => c.text) ?? [])}`);
  } catch (e) {
    log(`[meitav] history capture failed: ${e.message.slice(0, 160)}`);
  }
}

export async function meitavScrape(creds, { ask, onProgress = () => {}, log = () => {}, profileDir, diagDir, screenshotPath, loginUrl = LOGIN_URL, captureDir } = {}) {
  const { prefix, rest } = splitPhone(creds.phone);
  const id = String(creds.id ?? '').replace(/\D/g, '');
  if (id.length < 5) throw new MeitavError('Missing the ID number for Meitav');
  if (profileDir) mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  onProgress('browser');
  const browser = await puppeteer.launch({
    executablePath: await browserPath(), headless: true, userDataDir: profileDir,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--use-fake-device-for-media-stream'],
  });
  let page;
  try {
    page = await browser.newPage();
    // The data the personal area fetches (kept for a one-off capture).
    const payloads = [];
    page.on('response', async (res) => {
      try {
        if (!captureDir || !/meitav/.test(res.url()) || !/json/i.test(res.headers()['content-type'] ?? '')) return;
        payloads.push({ url: res.url().replace(/\?.*/, ''), body: await res.json() });
      } catch { /* gone */ }
    });
    await page.setViewport({ width: 1280, height: 900 });
    await page.setUserAgent(UA);
    onProgress('login');
    await page.goto(loginUrl, { waitUntil: 'networkidle2', timeout: 60_000 });
    await page.waitForSelector('#id-identity-input', { visible: true, timeout: 30_000 });
    await page.type('#id-identity-input', id, { delay: 40 });
    await page.select('select[name=prefixPhone]', prefix).catch(async () => {
      // A custom dropdown instead of a real <select>: pick the option by its text.
      await page.evaluate((pre) => { const s = document.querySelector('select[name=prefixPhone]'); if (s) { s.value = pre; s.dispatchEvent(new Event('change', { bubbles: true })); } }, prefix);
    });
    await page.type('input[name=phoneNumber]', rest, { delay: 40 });
    await sleep(500);
    const clicked = await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => x.offsetParent && /אישור/.test(x.innerText)); b?.click(); return Boolean(b); });
    if (!clicked) throw new MeitavError('Meitav’s login button wasn’t found');
    log('[meitav] asked Meitav to text a code');

    // Next: a code field, or an error (wrong details / blocked).
    let codeSel = null;
    const end = Date.now() + 40_000;
    while (Date.now() < end && !codeSel) {
      const state = await safe(page.evaluate(() => {
        const inputs = [...document.querySelectorAll('input')].filter((e) => e.offsetParent && !['identity', 'phoneNumber'].includes(e.name) && e.type !== 'hidden' && e.type !== 'checkbox');
        const code = inputs.find((e) => e.maxLength >= 4 && e.maxLength <= 8) ?? inputs.find((e) => /otp|code|קוד|סיסמ/i.test(`${e.name} ${e.id} ${e.placeholder}`));
        const err = [...document.querySelectorAll('[class*=error], [role=alert], .invalid-feedback')].filter((e) => e.offsetParent && e.innerText.trim()).map((e) => e.innerText.trim()).join(' | ');
        if (code) code.setAttribute('data-ft-code', '1');
        return { code: Boolean(code), err };
      }), {});
      if (state.code) { codeSel = 'input[data-ft-code="1"]'; break; }
      if (state.err) throw new MeitavError(`Meitav said: ${state.err.slice(0, 200)}`);
      await sleep(700);
    }
    if (!codeSel) {
      if (diagDir) await page.screenshot({ path: join(diagDir, 'meitav-no-code-field.png') }).catch(() => {});
      throw new MeitavError('Meitav’s code screen didn’t show up (possibly blocked by its reCAPTCHA)');
    }

    onProgress('otp');
    for (let attempt = 1; ; attempt++) {
      const code = String(await ask({ type: 'code', phone: 'your phone', attempt })).replace(/\D/g, '');
      await page.$eval(codeSel, (e) => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
      await page.type(codeSel, code, { delay: 40 });
      const before = page.url();
      // The last wrong code's message can still be showing just after this one is sent: it's this
      // code's answer only if it's new, or still there after a couple of seconds (as for Cal).
      const errorsNow = () => safe(page.evaluate(() => [...document.querySelectorAll('[class*=error], [role=alert]')].filter((e) => e.offsetParent && e.innerText.trim()).map((e) => e.innerText.trim()).join(' | ')), '');
      const staleErr = await errorsNow();
      const sentAt = Date.now();
      await safe(page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => x.offsetParent && /אישור|כניסה|המשך|שלח/.test(x.innerText)); b?.click(); }), null);
      log(`[meitav] code submitted (attempt ${attempt})`);
      const until = Date.now() + 30_000;
      let wrong = '';
      while (Date.now() < until) {
        if (page.url() !== before && !/login/i.test(page.url())) break;
        const err = await errorsNow();
        if (err && (err !== staleErr || Date.now() - sentAt > 2500)) { wrong = err; break; }
        await sleep(600);
      }
      if (!wrong) break;
      log(`[meitav] Meitav said: ${wrong}`);
      if (attempt >= 3) throw new MeitavError('Meitav rejected the code 3 times');
    }

    onProgress('fetch');
    // The amounts load after the page: wait until the product boxes have values.
    let products = [];
    const until = Date.now() + 40_000;
    while (Date.now() < until) {
      products = kupotToProducts(await safe(page.evaluate(readKupotInPage), []));
      if (products.length) break;
      await sleep(1000);
    }
    const text = await safe(page.evaluate(() => document.body?.innerText ?? ''), '');
    if (!products.length) products = parseBalances(text); // other layouts: "<product> … ₪ amount" in the text
    if (!products.length && diagDir) {
      // Couldn't read it: save what the page showed, to fix the reader (has personal details; delete after).
      // One-off capture of the personal area, to build the real reader from.
      mkdirSync(diagDir, { recursive: true, mode: 0o700 });
      await page.screenshot({ path: join(diagDir, 'meitav-home.png'), fullPage: true }).catch(() => {});
      writeFileSync(join(diagDir, 'meitav-home.txt'), text, { mode: 0o600 });
      writeFileSync(join(diagDir, 'meitav-home.html'), await safe(page.content(), ''), { mode: 0o600 });
      const links = await safe(page.$$eval('a', (as) => as.map((a) => ({ t: (a.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60), h: a.href })).filter((l) => l.t)), []);
      writeFileSync(join(diagDir, 'meitav-links.json'), JSON.stringify({ url: page.url(), links }, null, 1), { mode: 0o600 });
    }
    log(`[meitav] at ${page.url().replace(/\?.*/, '')}: found ${products.length} product(s) ${JSON.stringify(products.map((p) => [p.name, p.balance, p.asOf]))}`);
    if (!products.length) throw new MeitavError('Logged in, but couldn’t find the balances on Meitav’s page (saved for diagnosis)');
    if (captureDir) await captureMeitavHistory(page, payloads, captureDir, log);
    return { success: true, accounts: productsToAccounts(products) };
  } catch (e) {
    if (screenshotPath && page) await page.screenshot({ path: screenshotPath }).catch(() => {});
    return { success: false, errorType: 'GENERIC', errorMessage: e.message };
  } finally {
    await browser.close().catch(() => {});
  }
}
