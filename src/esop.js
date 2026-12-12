// ESOP (Excellence/xnes trustee portal): RSU grants — how many shares can be sold now and each
// grant's price, for the after-tax estimate and the sale plan. Login is ID + mobile -> SMS code
// (asked for through the app like FIBI and Cal); based on an earlier stand-alone ESOP tracker script.
//
// The portal is a single-page app holding its access token in memory, so we move inside it
// (link click / pushState) instead of reloading. While it loads Grant Details we keep the JSON
// it fetches: that's where the grant prices live. The first run saves that JSON (personal data,
// delete after) so the reader can be fitted to it; `parseGrants` tries a generic read meanwhile.
import { browserPath } from './browser-path.js';
import puppeteer from 'puppeteer';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LOGIN_URL = 'https://esop-portal.xnes.co.il/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NAV_ERR = /Execution context was destroyed|Cannot find context|detached Frame|frame was detached|Target closed/i;
const safe = (p, fallback) => p.catch((e) => { if (NAV_ERR.test(e?.message ?? '')) return fallback; throw e; });

export class EsopError extends Error {}

const num = (v) => {
  if (typeof v === 'number') return v;
  const n = Number(String(v ?? '').replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) && String(v ?? '').match(/\d/) ? n : null;
};

/**
 * Grants from the JSON the portal fetched: any array of objects that look like grants (a
 * sellable/vested/granted amount). Field names are matched loosely until the real ones are known.
 * Returns [{ id, date, granted, vested, sellable, unvested, price, currency, type, raw }].
 */
export function parseGrants(payloads) {
  // The portal's own grants list (api/v1/Optionee/Grants/Get): vestedQty is what's held and can be
  // sold (sold/terminated already taken off), averagePrice the 102 grant price, and
  // endOfBlockingPeriod the end of the trustee's 24 months.
  const known = payloads.find((p) => /\/Optionee\/Grants\/Get$/i.test(p.url) && Array.isArray(p.body?.data));
  if (known) {
    return known.body.data.map((o) => ({
      id: String(o.grantId ?? ''), date: String(o.grantDate ?? '').slice(0, 10) || null, granted: num(o.grantQty), vested: num(o.vestedQty),
      sellable: num(o.vestedQty), unvested: num(o.unvestedQty), sold: num(o.soldQty), price: num(o.averagePrice), exercise: num(o.exercisePrice),
      currency: o.curCode ?? o.grantCurrency ?? null, type: o.allocationTypeName ?? null, tax: o.taxTypeName ?? null,
      lockedUntil: String(o.endOfBlockingPeriod ?? '').slice(0, 10) || null,
    }));
  }
  const out = [];
  const pick = (o, re, not) => { for (const [k, v] of Object.entries(o)) if (re.test(k) && !(not && not.test(k)) && v != null && v !== '') return v; return null; };
  const looksLikeGrant = (o) => o && typeof o === 'object' && !Array.isArray(o)
    && Object.keys(o).some((k) => /sellable|vested|granted|grant.?(amount|quantity)|allocat/i.test(k));
  const visit = (node) => {
    if (Array.isArray(node)) {
      if (node.length && node.every(looksLikeGrant)) {
        for (const o of node) {
          out.push({
            id: String(pick(o, /grant.?(id|number|no)$|^id$|^number$/i) ?? ''),
            date: String(pick(o, /grant.?date|allocation.?date|^date$/i) ?? '').slice(0, 10) || null,
            granted: num(pick(o, /^(granted|amount|quantity|grant.?(amount|quantity)|total.?(amount|granted))$/i)),
            vested: num(pick(o, /vested/i, /unvested/i)),
            sellable: num(pick(o, /sellable/i)),
            unvested: num(pick(o, /unvested/i)),
            price: num(pick(o, /fmv|fair.?(market|value)|grant.?(price|value)|market.?(price|value)|share.?price|^price$/i, /exercise|strike/i)),
            exercise: num(pick(o, /exercise|strike/i)),
            currency: pick(o, /currency/i),
            type: pick(o, /type|plan|instrument/i),
            raw: o,
          });
        }
        return;
      }
      node.forEach(visit);
    } else if (node && typeof node === 'object') Object.values(node).forEach(visit);
  };
  for (const p of payloads) visit(p.body);
  // The same grant may come in several payloads: keep one per id (or per whole row).
  const seen = new Set();
  return out.filter((g) => { const k = g.id || JSON.stringify(g.raw); if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Totals for the app: sellable shares and their weighted grant price (null when unknown). */
export function summarize(grants, rows = []) {
  const sellable = grants.length ? grants.reduce((s, g) => s + (g.sellable ?? 0), 0) : rows.reduce((s, r) => s + (r.sellable ?? 0), 0);
  const priced = grants.filter((g) => g.price != null && (g.sellable ?? 0) > 0);
  const weight = priced.reduce((s, g) => s + g.sellable, 0);
  const price = weight ? priced.reduce((s, g) => s + g.sellable * g.price, 0) / weight : null;
  const unvested = grants.reduce((s, g) => s + (g.unvested ?? 0), 0);
  const lots = grants.filter((g) => (g.sellable ?? 0) > 0 || (g.unvested ?? 0) > 0)
    .map((g) => ({ date: g.date, sellable: g.sellable ?? 0, unvested: g.unvested ?? 0, price: g.price, lockedUntil: g.lockedUntil ?? null, tax: g.tax ?? null }));
  return { sellable, grantPrice: price == null ? null : Math.round(price * 10000) / 10000, pricedShares: weight, unvested, grants: grants.length, lots };
}

export async function esopScrape(creds, { ask, onProgress = () => {}, log = () => {}, diagDir, screenshotPath, loginUrl = LOGIN_URL } = {}) {
  const id = String(creds.id ?? '').replace(/\D/g, '');
  const phone = String(creds.phone ?? '').replace(/\D/g, '').replace(/^972/, '0');
  if (id.length < 5) throw new EsopError('Missing the ID number for ESOP');
  if (!/^05\d{8}$/.test(phone)) throw new EsopError('The mobile number should be 10 digits, like 0541234567');
  onProgress('browser');
  const browser = await puppeteer.launch({
    executablePath: await browserPath(), headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--lang=he-IL'],
  });
  let page;
  const payloads = [];
  try {
    page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    page.on('response', async (res) => {
      try {
        if (!/json/i.test(res.headers()['content-type'] ?? '')) return;
        const body = await res.json();
        payloads.push({ url: res.url().replace(/\?.*/, ''), body });
      } catch { /* not JSON / gone */ }
    });

    onProgress('login');
    await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForSelector('input', { visible: true, timeout: 20_000 });
    await sleep(800);
    // Pick the SMS option when offered, then fill ID and phone (fields found by label/name, as in the tracker).
    const filled = await page.evaluate((idv, ph) => {
      const vis = (e) => e && e.offsetParent !== null;
      document.querySelector('button[name="loginOption"][value="1"]')?.click();
      const inputs = [...document.querySelectorAll('input')].filter(vis);
      const labelOf = (e) => `${e.name} ${e.id} ${e.placeholder} ${e.getAttribute('aria-label') ?? ''} ${e.labels?.[0]?.innerText ?? ''}`;
      const idEl = inputs.find((e) => /תעודת|זהות|ת\.?\s*ז|identity|idNumber|tz/i.test(labelOf(e)));
      const phEl = inputs.find((e) => e !== idEl && (/טלפון|נייד|phone|mobile/i.test(labelOf(e)) || e.type === 'tel'));
      if (!idEl || !phEl) return false;
      const set = (el, v) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
      };
      set(idEl, idv);
      set(phEl, ph);
      return true;
    }, id, phone);
    if (!filled) throw new EsopError('Couldn’t find the ID and phone fields on the ESOP page (it may have changed)');
    // Wait for the submit button to be enabled, then click it.
    let sent = false;
    for (const end = Date.now() + 15_000; Date.now() < end && !sent;) {
      sent = await page.evaluate(() => {
        const b = [...document.querySelectorAll('button, input[type=submit]')].find((x) => x.offsetParent && !x.disabled
          && /get\s+one-time\s+code|שלחו|קוד|המשך|כניסה|continue|login|send/i.test(x.innerText || x.value || ''));
        b?.click();
        return Boolean(b);
      });
      if (!sent) await sleep(300);
    }
    if (!sent) throw new EsopError('ESOP’s send-code button stayed disabled (check the ID and phone)');
    log('[esop] asked ESOP to text a code');

    // The code: one field, or one box per digit.
    let mode = null;
    for (const end = Date.now() + 60_000; Date.now() < end && !mode;) {
      mode = await safe(page.evaluate(() => {
        const vis = (e) => e.offsetParent !== null;
        const boxes = [...document.querySelectorAll('input[maxlength="1"]')].filter(vis);
        if (boxes.length > 1) return `boxes:${boxes.length}`;
        const one = [...document.querySelectorAll('input')].filter(vis).find((e) => e.autocomplete === 'one-time-code' || /code|otp|קוד/i.test(`${e.name} ${e.id} ${e.placeholder}`));
        if (one) { one.setAttribute('data-ft-code', '1'); return 'one'; }
        return null;
      }), null);
      if (!mode) await sleep(500);
    }
    if (!mode) throw new EsopError('ESOP’s code screen didn’t show up');

    onProgress('otp');
    for (let attempt = 1; ; attempt++) {
      const code = String(await ask({ type: 'code', phone: `******${phone.slice(-4)}`, attempt })).replace(/\D/g, '');
      if (mode.startsWith('boxes:')) {
        const n = Number(mode.slice(6));
        if (code.length !== n) throw new EsopError(`ESOP expects ${n} digits, got ${code.length}`);
        const boxes = await page.$$('input[maxlength="1"]');
        const visible = [];
        for (const b of boxes) if (await b.evaluate((e) => e.offsetParent !== null)) visible.push(b);
        for (const b of visible) await b.evaluate((e) => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
        // One box at a time, slowly: typing fast drops digits as focus moves (as the tracker found).
        for (let i = 0; i < n; i++) { await visible[i].focus(); await page.keyboard.press(code[i]); await sleep(250); }
      } else {
        await page.$eval('input[data-ft-code="1"]', (e) => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
        await page.type('input[data-ft-code="1"]', code, { delay: 60 });
        await page.keyboard.press('Enter');
      }
      log(`[esop] code entered (attempt ${attempt})`);
      // ESOP verifies by itself once the last digit is in.
      let result = null;
      for (const end = Date.now() + 60_000; Date.now() < end && !result;) {
        const url = page.url();
        if (/\/terms-approval/.test(url)) throw new EsopError('ESOP wants you to approve its terms once in the browser first');
        if (/\/home(?:[/?#]|$)/.test(url)) result = 'ok';
        else if (await safe(page.evaluate(() => /invalid code|המספר לא תקין|קוד שגוי/i.test(document.body?.innerText ?? '')), false)) result = 'wrong';
        else await sleep(500);
      }
      if (result === 'ok') break;
      if (result !== 'wrong') throw new EsopError('ESOP didn’t confirm the login within a minute');
      if (attempt >= 3) throw new EsopError('ESOP rejected the code 3 times');
    }

    onProgress('fetch');
    // Let Home finish loading, then move to Grant Details inside the app (a reload logs out).
    await safe(page.waitForFunction(() => document.readyState === 'complete' && document.body.innerText.trim().length > 100, { timeout: 30_000 }), null);
    await safe(page.waitForNetworkIdle({ idleTime: 800, timeout: 20_000 }), null).catch(() => {});
    await sleep(1000);
    await safe(page.evaluate(() => {
      const a = document.querySelector('a[href="/grant-details"], a[href$="/grant-details"]');
      if (a) a.click();
      else { history.pushState({}, '', '/grant-details'); window.dispatchEvent(new PopStateEvent('popstate')); }
    }), null);
    await page.waitForFunction(() => location.pathname.endsWith('/grant-details'), { timeout: 15_000 });
    await page.waitForFunction(() => document.querySelectorAll('[class*="bodyRow"]').length > 0, { timeout: 45_000 });
    await safe(page.waitForNetworkIdle({ idleTime: 800, timeout: 15_000 }), null).catch(() => {});
    await sleep(1000);

    // The table as shown: header labels and each row's cells (desktop copy).
    const table = await safe(page.evaluate(() => {
      const box = [...document.querySelectorAll('[class*="dashboardContainer"]')].find((e) => /Grant Details/i.test(e.innerText)) ?? document;
      const head = [...box.querySelectorAll('[class*="headerCell"], [class*="headCell"], [role=columnheader], th')].map((e) => e.innerText.trim()).filter(Boolean);
      const rows = [...box.querySelectorAll('[class*="bodyRow"]')].map((r) => {
        const sellCell = r.querySelector('[class*="sellableCell"]') || r.querySelector('[class*="statusText"]');
        const m = (sellCell?.textContent ?? '').match(/([\d,]+)\s*Sellable/i);
        return { text: r.innerText.replace(/\s+/g, ' ').trim(), sellable: m ? Number(m[1].replace(/,/g, '')) : null };
      });
      return { head, rows };
    }), { head: [], rows: [] });

    const grants = parseGrants(payloads);
    const sum = summarize(grants, table.rows);
    log(`[esop] ${table.rows.length} grant row(s), ${grants.length} from data; sellable ${sum.sellable}, grant price ${sum.grantPrice ?? 'not found'}`);
    if (diagDir && (sum.grantPrice == null || process.env.ESOP_CAPTURE === '1')) {
      // One-off: what the portal sent and showed, to fit the reader (personal data; delete after).
      mkdirSync(diagDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(diagDir, 'esop-payloads.json'), JSON.stringify(payloads, null, 1), { mode: 0o600 });
      writeFileSync(join(diagDir, 'esop-table.json'), JSON.stringify(table, null, 1), { mode: 0o600 });
      await page.screenshot({ path: join(diagDir, 'esop-grants.png'), fullPage: true }).catch(() => {});
      log(`[esop] saved the grant data for building the price reader (${payloads.length} responses)`);
    }
    if (!sum.sellable && !grants.length) throw new EsopError('Logged in, but couldn’t read the grants');
    // The data must agree with the "Sellable" column on screen, or nothing is saved.
    const shown = table.rows.reduce((t, r) => t + (r.sellable ?? 0), 0);
    if (shown && shown !== sum.sellable) throw new EsopError(`Read ${sum.sellable} sellable shares from ESOP’s data but the page shows ${shown}; nothing was changed`);
    return { success: true, accounts: [], esop: { ...sum, rows: table.rows.length, at: new Date().toISOString() } };
  } catch (e) {
    if (screenshotPath && page) await page.screenshot({ path: screenshotPath }).catch(() => {});
    return { success: false, errorType: 'GENERIC', errorMessage: e.message };
  } finally {
    await browser.close().catch(() => {});
  }
}
