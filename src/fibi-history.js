// Older FIBI history. FIBI's transaction search returns at most about a year per search, and
// the scraper only sets the "from" date, so asking for 3 years still gives one. FIBI's form
// also has a "till" date (#tillDate). After the normal scrape, in the same logged-in browser
// (no new login or SMS code), we run the scraper's own fetch again for each older year, with
// a small hook that fills #tillDate when the scraper presses "הצג". Reusing the scraper's
// reader keeps descriptions and ids identical, so overlaps never duplicate.
import { createScraper } from 'israeli-bank-scrapers';
import { toLocalDate } from './ids.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const DAY = 86_400_000;
const fmt = (d) => { const s = toLocalDate(d.toISOString()); return `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`; };

/** Year-long [from, till] windows going back from `before` (exclusive) to `until`. */
export function olderWindows(before, until, maxWindows = 6) {
  const out = [];
  let till = new Date(before.getTime() - DAY);
  while (till >= until && out.length < maxWindows) {
    const from = new Date(Math.max(until.getTime(), till.getTime() - 364 * DAY));
    out.push({ from, till });
    till = new Date(from.getTime() - DAY);
  }
  return out;
}

/**
 * Fetch older transactions for `company` (beinleumi) between `until` and `before`.
 * Returns { accounts, windows: [{ from, till, oldest, newest, count, error }] }. Never throws.
 */
export async function fetchOlder(browser, company, { before, until, scraperOptions = {}, log = () => {}, diagDir } = {}) {
  const windows = olderWindows(before, until);
  const accounts = new Map();
  const report = [];
  for (const w of windows) {
    const entry = { from: toLocalDate(w.from.toISOString()), till: toLocalDate(w.till.toISOString()) };
    let page;
    try {
      page = await browser.newPage();
      // Runs in every frame (the search lives in an iframe): when "הצג" is pressed, set the
      // till date first. Capture phase, so it happens before FIBI's own handler reads the form.
      await page.evaluateOnNewDocument((till) => {
        document.addEventListener('click', (e) => {
          const t = e.target;
          if (!(t instanceof Element) || !t.matches('input[value="הצג"]')) return;
          const el = document.querySelector('#tillDate');
          if (el) { el.value = till; el.dispatchEvent(new Event('change', { bubbles: true })); }
        }, true);
      }, fmt(w.till));
      const s = createScraper({ ...scraperOptions, companyId: company, startDate: w.from, combineInstallments: false });
      s.page = page; // already logged in: skip login, run only the fetch
      const res = await s.fetchData();
      if (!res?.success) throw new Error(res?.errorMessage ?? 'fetch failed');
      let count = 0;
      const dates = [];
      for (const acc of res.accounts ?? []) {
        const key = String(acc.accountNumber);
        const txns = (acc.txns ?? []).filter((t) => t.status !== 'pending');
        count += txns.length;
        for (const t of txns) dates.push(toLocalDate(t.date));
        if (!accounts.has(key)) accounts.set(key, { accountNumber: acc.accountNumber, txns: [] });
        accounts.get(key).txns.push(...txns);
      }
      dates.sort();
      Object.assign(entry, { count, oldest: dates[0] ?? null, newest: dates.at(-1) ?? null });
      if (!count) {
        // Say why: FIBI's message, what the form actually sent, and a screenshot.
        const f = page.frames().find((x) => x.name() === 'iframe-old-pages') ?? page.mainFrame();
        entry.form = await f.evaluate(() => Object.fromEntries([...document.querySelectorAll('input')].filter((e) => /date/i.test(`${e.id} ${e.name}`)).map((e) => [e.id || e.name, e.value]))).catch(() => null);
        entry.message = (await f.evaluate(() => document.body?.innerText ?? '').catch(() => ''))
          .split('\n').map((l) => l.trim()).filter((l) => /לא נמצאו|ניתן|תקופה|טווח|שנה|חודשים|שגוי|יש לבחור|מקסימלי/.test(l) && l.length < 200).slice(0, 6);
        if (diagDir) { mkdirSync(diagDir, { recursive: true, mode: 0o700 }); await page.screenshot({ path: join(diagDir, `older-${entry.from}.png`), fullPage: true }).catch(() => {}); }
        log(`[history] nothing for ${entry.from} → ${entry.till}. FIBI said: ${JSON.stringify(entry.message)}; form: ${JSON.stringify(entry.form)}`);
      }
      log(`[history] ${entry.from} → ${entry.till}: ${count} transactions${count ? ` (${entry.oldest} … ${entry.newest})` : ''}`);
      report.push(entry);
      // FIBI ignored the range (gave the latest year again) or has nothing older: stop.
      if (!count || (entry.newest && entry.newest > entry.till)) { if (count) log('[history] FIBI ignored the till date; stopping'); break; }
    } catch (e) {
      entry.error = e.message.slice(0, 200);
      log(`[history] ${entry.from} → ${entry.till} failed: ${entry.error}`);
      report.push(entry);
      break;
    } finally {
      await page?.close().catch(() => {});
    }
  }
  return { accounts: [...accounts.values()], windows: report };
}
