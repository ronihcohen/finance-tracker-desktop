// One-off probe: how far back does FIBI's transaction search go, and can it search a closed
// range (from + to)? The scraper only sets "from", and a request for 3 years came back with
// one year. Runs after a sync in the logged-in browser; saves what it learns under `dir`.
// Never throws.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TRANSACTIONS_URL = 'https://online.fibi.co.il/wps/myportal/FibiMenu/Online/OnAccountMngment/OnBalanceTrans/PrivateAccountFlow';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Find the frame that holds the date search (old pages live in an iframe). */
async function searchFrame(p) {
  const end = Date.now() + 40_000;
  while (Date.now() < end) {
    for (const f of p.frames()) if (await f.$('#fromDate, a#tabHeader4').catch(() => null)) return f;
    await sleep(1000);
  }
  return null;
}

export async function probeHistory(browser, dir, log = () => {}, { from = '01/11/2024', to = '15/11/2025' } = {}) {
  const out = { at: new Date().toISOString(), frame: null, form: null, datepicker: null, search: null, error: null };
  let p;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    p = await browser.newPage();
    await p.setViewport({ width: 1280, height: 900 });
    await p.goto(TRANSACTIONS_URL, { waitUntil: 'networkidle2', timeout: 60_000 });
    const f = await searchFrame(p);
    if (!f) throw new Error('date search not found');
    out.frame = f.url().replace(/\?.*/, '');
    if (await f.$('a#tabHeader4')) { await f.click('a#tabHeader4').catch(() => {}); await sleep(1500); }
    // The form and the date pickers' limits.
    out.form = await f.evaluate(() => [...document.querySelectorAll('#fibi_dates input, #fibi_dates select, input[id*=Date], input[name*=date i]')]
      .map((e) => ({ tag: e.tagName.toLowerCase(), id: e.id, name: e.name, type: e.type, value: e.value, min: e.min || null, max: e.max || null, cls: e.className })));
    out.datepicker = await f.evaluate(() => {
      const $ = window.jQuery;
      if (!$?.fn?.datepicker) return 'no jQuery datepicker';
      return ['#fromDate', '#toDate'].map((sel) => {
        const el = $(sel);
        if (!el.length) return { sel, present: false };
        const opt = (k) => { try { return String(el.datepicker('option', k)); } catch { return null; } };
        return { sel, present: true, minDate: opt('minDate'), maxDate: opt('maxDate'), dateFormat: opt('dateFormat') };
      });
    }).catch((e) => `error: ${e.message}`);
    await p.screenshot({ path: join(dir, '1-form.png'), fullPage: true }).catch(() => {});

    // Try an older, closed range.
    const setVal = (sel, v) => f.evaluate((s, val) => { const e = document.querySelector(s); if (!e) return false; e.value = val; e.dispatchEvent(new Event('change', { bubbles: true })); return true; }, sel, v);
    const setFrom = await setVal('#fromDate', from);
    const setTo = await setVal('#toDate', to);
    await f.click('button[class*=ui-datepicker-close]').catch(() => {});
    const show = await f.$('input[value=הצג]');
    if (show) await Promise.all([p.waitForNavigation({ timeout: 30_000 }).catch(() => {}), show.click()]);
    await sleep(4000);
    const f2 = (await searchFrame(p)) ?? f;
    const text = await f2.evaluate(() => document.body?.innerText ?? '').catch(() => '');
    const dates = [...text.matchAll(/\b(\d{2})\/(\d{2})\/(\d{2,4})\b/g)].map((m) => `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${m[2]}-${m[1]}`).sort();
    out.search = {
      asked: { from, to }, setFrom, setTo, showButton: Boolean(show),
      fieldsAfter: await f2.evaluate(() => ({ from: document.querySelector('#fromDate')?.value ?? null, to: document.querySelector('#toDate')?.value ?? null })).catch(() => null),
      rowDates: dates.length ? { oldest: dates[0], newest: dates.at(-1), count: dates.length } : null,
      messages: text.split('\n').map((l) => l.trim()).filter((l) => /לא נמצאו|ניתן|עד|תקופה|טווח|שנה|חודשים|שגוי|יש לבחור/.test(l) && l.length < 160).slice(0, 12),
    };
    await p.screenshot({ path: join(dir, '2-result.png'), fullPage: true }).catch(() => {});
    log(`[history] form fields ${out.form.map((x) => x.id || x.name).join(',')}; result ${JSON.stringify(out.search.rowDates)}`);
  } catch (e) {
    out.error = e.message.slice(0, 300);
    log(`[history] probe failed: ${out.error}`);
  } finally {
    await p?.close().catch(() => {});
  }
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(out, null, 1), { mode: 0o600 });
  return out;
}
