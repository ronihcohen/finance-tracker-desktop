// FIBI securities (ני"ע): the scraper only reads the checking account, so after it finishes we
// reuse its logged-in browser (the session cookies) to look at the securities pages.
//
// discoverPortfolio(): one-off, to learn FIBI's page structure. Opens the portal again (the
// scraper closes its own tab), then saves, under `dir`: every link and menu item, plus a
// screenshot, the HTML and the visible text of each securities-looking page it reaches, by
// link or by clicking a menu item (FIBI's newer portal is a single-page app). Never throws:
// discovery must not fail a sync.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SECURITIES = /ני"ע|ניירות ערך|שוק ההון|תיק ה?השקעות|תיק ני|מסחר|securit|capital|portfolio|stock|OnCapitalMarket|Trade/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FALLBACK_STARTS = [
  'https://online.fibi.co.il/wps/myportal/FibiMenu/Online/OnAccountMngment/OnBalanceTrans/PrivateAccountFlow',
  'https://online.fibi.co.il/wps/myportal/FibiMenu/Online',
];

export async function discoverPortfolio(browser, page, dir, log = () => {}, { startUrls = [] } = {}) {
  const out = { at: new Date().toISOString(), start: null, links: [], menu: [], visited: [], error: null };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const p = page && !page.isClosed() ? page : await browser.newPage();
    await p.setViewport({ width: 1280, height: 900 });
    // Back into the portal: the scraper's last page, else FIBI's account pages.
    for (const url of [...startUrls, ...FALLBACK_STARTS].filter(Boolean)) {
      try {
        await p.goto(url, { waitUntil: 'networkidle2', timeout: 45_000 });
        await sleep(3000);
        if (!/MatafLoginService|about:blank/.test(p.url())) break; // logged-in page, not the login form
      } catch { /* try the next one */ }
    }
    out.start = p.url();
    await collect(p, out);
    await save(p, dir, '0-start');
    log(`[portfolio] start ${out.start.replace(/\?.*/, '')}: ${out.links.length} links, ${out.menu.length} securities-looking menu items`);

    let n = 0;
    // 1. Securities-looking links.
    for (const c of out.links.filter((l) => SECURITIES.test(`${l.text} ${l.href}`)).slice(0, 4)) {
      n++;
      try {
        await p.goto(c.href, { waitUntil: 'networkidle2', timeout: 45_000 });
        await sleep(3000);
        await save(p, dir, `${n}-link`);
        out.visited.push({ via: 'link', ...c, url: p.url(), ok: true });
      } catch (e) {
        out.visited.push({ via: 'link', ...c, ok: false, error: e.message.slice(0, 200) });
      }
    }
    // 2. Menu items without a usable href: go back to the start page and click them.
    for (const m of out.menu.slice(0, 4)) {
      n++;
      try {
        await p.goto(out.start, { waitUntil: 'networkidle2', timeout: 45_000 });
        await sleep(2000);
        const clicked = await clickByText(p, m.text);
        if (!clicked) { out.visited.push({ via: 'click', ...m, ok: false, error: 'not found again' }); continue; }
        await sleep(5000);
        await save(p, dir, `${n}-click`);
        out.visited.push({ via: 'click', ...m, url: p.url(), ok: true });
      } catch (e) {
        out.visited.push({ via: 'click', ...m, ok: false, error: e.message.slice(0, 200) });
      }
    }
  } catch (e) {
    out.error = e.message.slice(0, 300);
    log(`[portfolio] discovery failed: ${out.error}`);
  }
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(out, null, 1), { mode: 0o600 });
  return out;
}

/** Links (with href) and securities-looking clickable items (without one), in all frames. */
async function collect(p, out) {
  for (const f of p.frames()) {
    const found = await f.evaluate((reSrc) => {
      const re = new RegExp(reSrc, 'i');
      const txt = (e) => (e.innerText || e.title || e.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      const links = [...document.querySelectorAll('a[href]')].map((a) => ({ text: txt(a), href: a.href }));
      const menu = [...document.querySelectorAll('a, button, li, [role=menuitem], [role=button], [onclick], span, div')]
        .filter((e) => e.children.length <= 3 && re.test(txt(e)) && txt(e).length < 40 && (!e.href || e.href.startsWith('javascript:') || e.getAttribute('href') === '#'))
        .map((e) => ({ text: txt(e), tag: e.tagName.toLowerCase() }));
      return { links, menu };
    }, SECURITIES.source).catch(() => ({ links: [], menu: [] }));
    for (const l of found.links) if (l.href && !l.href.startsWith('javascript:') && !out.links.some((x) => x.href === l.href)) out.links.push({ ...l, frame: f.url().replace(/\?.*/, '') });
    for (const m of found.menu) if (!out.menu.some((x) => x.text === m.text)) out.menu.push(m);
  }
}

async function clickByText(p, text) {
  for (const f of p.frames()) {
    const ok = await f.evaluate((t) => {
      const el = [...document.querySelectorAll('a, button, li, [role=menuitem], [role=button], [onclick], span, div')]
        .find((e) => (e.innerText || '').replace(/\s+/g, ' ').trim() === t && e.offsetParent);
      if (!el) return false;
      el.click();
      return true;
    }, text).catch(() => false);
    if (ok) return true;
  }
  return false;
}

async function save(p, dir, name) {
  await p.screenshot({ path: join(dir, `${name}.png`), fullPage: true }).catch(() => {});
  const frames = [];
  for (const f of p.frames()) {
    if (f === p.mainFrame()) continue;
    frames.push({ url: f.url(), text: await f.evaluate(() => document.body?.innerText ?? '').catch(() => ''), html: await f.content().catch(() => '') });
  }
  writeFileSync(join(dir, `${name}.url`), p.url(), { mode: 0o600 });
  writeFileSync(join(dir, `${name}.html`), await p.content().catch(() => ''), { mode: 0o600 });
  writeFileSync(join(dir, `${name}.frames.json`), JSON.stringify(frames, null, 1), { mode: 0o600 });
  writeFileSync(join(dir, `${name}.txt`), await p.evaluate(() => document.body?.innerText ?? '').catch(() => ''), { mode: 0o600 });
}

// ---------------------------------------------------------------------------------------------
// readPortfolio(): after each FIBI sync, open "תיק ני"ע" (securities portfolio) in the logged-in
// browser and read the total value, the gain over cost and the holdings. The portfolio is an
// Angular app in an iframe on apps.fibi.co.il/cpm3. Returns null (never throws) if it can't.

const PORTFOLIO_URL = 'https://online.fibi.co.il/appsng/Resources/PortalNG/shell/#/Online/OnCapitalMarket/OnMyportfolio/cpmDevelope';
const num = (s) => {
  // Bidi marks out; whitespace stays, so a number never runs into the next line's.
  const m = String(s ?? '').replace(/[\u200e\u200f]/g, '').match(/-?[\d,]*\d(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0].replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};

/** Parse the portfolio frame's visible text. Total excludes cash (it's the sum of holdings). */
/**
 * From the securities app's own data (bff-cpm3 portfolio/main-info and portfolio/securities):
 * the total, cash for trading, gain, and each holding with its currency and the date it last
 * changed (so we know since when today's holdings are what was held). null when not there.
 */
export function parsePortfolioData(payloads) {
  const info = payloads.find((x) => /\/portfolio\/main-info$/.test(x.url))?.body;
  const sec = payloads.filter((x) => /\/portfolio\/securities$/.test(x.url)).flatMap((x) => x.body?.pagedResult?.results ?? []);
  if (!info || !Number.isFinite(info.portfolioValue)) return null;
  const sym = (c) => ({ ILS: '₪', USD: '$', EUR: '€', GBP: '£' }[c] ?? `${c} `);
  const holdings = sec.map((r) => ({
    name: r.name, symbol: r.symbol || r.number, number: r.number, quantity: r.amount, currency: r.currencyISOCode,
    lastPrice: `${r.currencyISOCode === 'ILS' ? '' : sym(r.currencyISOCode)}${r.lastKnownRate}`,
    value: r.holdingValueInNis ?? r.holdingValue, gain: r.moneyChangeFromAdjustedCostRate ?? null, gainPct: r.percentageChangeFromAdjustedCostRate ?? null,
    since: String(r.lastPaperMovementDate ?? '').slice(0, 10) || null, exchange: r.indexStockExchange ?? (r.isIsraeli ? 'TASE' : null), type: r.type ?? null, index: r.referenceIndexName ?? null,
  }));
  const gain = info.incrementalAmountChange ?? (holdings.some((h) => h.gain != null) ? holdings.reduce((t, h) => t + (h.gain ?? 0), 0) : null);
  return { total: info.portfolioValue, cash: info.tradeBalance ?? null, gain, gainPct: info.cumulativePercentChange ?? null,
    asOf: new Date().toISOString().slice(0, 16).replace('T', ' '), holdings, source: 'data' };
}

export function parsePortfolioText(text) {
  const t = String(text ?? '');
  const after = (label) => {
    const i = t.search(label);
    return i < 0 ? null : num(t.slice(i).replace(label, '').slice(0, 60));
  };
  const total = after(/סה[״"]כ/);
  if (total === null) return null;
  const neg = (label) => new RegExp(`${label.source}\\s*₪?\\s*-|${label.source}\\s*-\\s*₪`).test(t);
  const gainLabel = /שינוי מצטבר מקניה/;
  const gain = after(gainLabel);
  const asOf = t.match(/נכון ל:?\s*(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(\d{1,2}:\d{2})/);
  return {
    total,
    gain: gain === null ? null : (neg(gainLabel) ? -Math.abs(gain) : gain),
    gainPct: num(t.match(/שינוי מצטבר מקניה[\s\S]{0,40}?(-?[\d.]+)\s*%/)?.[1]),
    cash: after(/יתרה למסחר/),
    asOf: asOf ? `${asOf[3]}-${asOf[2].padStart(2, '0')}-${asOf[1].padStart(2, '0')} ${asOf[4]}` : null,
  };
}

/** Runs inside the portfolio frame: one entry per holding row. */
function holdingsInFrame() {
  return [...document.querySelectorAll('tr.with-pointer')].map((tr) => {
    const cells = [...tr.querySelectorAll(':scope > td')].map((td) => td.innerText.replace(/\s+/g, ' ').trim());
    return {
      name: tr.querySelector('.stock-name')?.innerText.trim() ?? cells[0],
      symbol: tr.querySelector('.stock-symbol')?.innerText.trim() ?? null,
      cells,
      valueText: tr.querySelector('td.last-row')?.innerText ?? cells.at(-2) ?? '',
    };
  });
}

export function parseHoldings(rows) {
  return rows.map((r) => ({
    name: r.name,
    symbol: r.symbol,
    quantity: num(r.cells[1]),
    lastPrice: r.cells[2] ?? null,         // as shown, may be in $ for foreign securities
    gain: num(r.cells[7]),                 // change from adjusted cost, ₪
    gainPct: num(r.cells[6]),
    value: num((r.valueText.match(/₪\s*-?[\d,.]+/) ?? [r.valueText])[0]), // ₪ value (foreign ones also show $)
  })).filter((h) => h.name && h.value !== null);
}

/**
 * One-off: look for a value history in the securities app. Saves the JSON it fetched, the
 * clickable items, and for each history-looking tab (performance, returns, history, graph,
 * reports) the text and a screenshot after opening it. Personal data — delete after use.
 */
const HISTORY = /ביצוע|תשוא|היסטור|גרף|התפתחות|שווי התיק|דוח|תנועות|performance|history|return|chart/i;
async function captureHistory(p, frame, payloads, dir, log) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const save = (name, data) => writeFileSync(join(dir, name), typeof data === 'string' ? data : JSON.stringify(data, null, 1), { mode: 0o600 });
    const clickables = await frame.evaluate(() => [...document.querySelectorAll('a, button, [role=tab], [role=button], li[class*=tab i], [class*=tab i]')]
      .filter((e) => e.offsetParent && (e.innerText || '').trim()).map((e, i) => { e.setAttribute('data-ft-i', String(i)); return { i, tag: e.tagName, text: e.innerText.trim().replace(/\s+/g, ' ').slice(0, 60), href: e.getAttribute('href') }; })).catch(() => []);
    save('clickables.json', clickables);
    save('home.txt', await frame.evaluate(() => document.body.innerText).catch(() => ''));
    await p.screenshot({ path: join(dir, 'home.png'), fullPage: true }).catch(() => {});
    const tried = [];
    for (const c of clickables.filter((x) => HISTORY.test(x.text)).slice(0, 8)) {
      const ok = await frame.evaluate((i) => { const e = document.querySelector(`[data-ft-i="${i}"]`); if (!e) return false; e.click(); return true; }, c.i).catch(() => false);
      if (!ok) continue;
      await sleep(4000);
      const f = p.frames().find((x) => /apps\.fibi\.co\.il\/cpm/.test(x.url())) ?? frame;
      const n = tried.length + 1;
      save(`tab-${n}.txt`, `${c.text}\n\n${await f.evaluate(() => document.body.innerText).catch(() => '')}`);
      await p.screenshot({ path: join(dir, `tab-${n}.png`), fullPage: true }).catch(() => {});
      tried.push(c.text);
    }
    save('payloads.json', payloads);
    log(`[portfolio] saved a one-off look for value history: ${payloads.length} data response(s), tabs ${tried.length ? tried.join(' | ') : 'none matched'}`);
  } catch (e) {
    log(`[portfolio] history capture failed: ${e.message.slice(0, 160)}`);
  }
}

export async function readPortfolio(browser, log = () => {}, { captureDir } = {}) {
  let p;
  const payloads = [];
  try {
    p = await browser.newPage();
    await p.setViewport({ width: 1280, height: 900 });
    // The data the securities app fetches: read from it directly (and keep it for a capture).
    {
      p.on('response', async (res) => {
        try {
          if (!/apps\.fibi\.co\.il/.test(res.url()) || !/json/i.test(res.headers()['content-type'] ?? '')) return;
          payloads.push({ url: res.url().replace(/\?.*/, ''), body: await res.json() });
        } catch { /* gone */ }
      });
    }
    await p.goto(PORTFOLIO_URL, { waitUntil: 'networkidle2', timeout: 60_000 });
    if (/MatafLoginService/.test(p.url())) throw new Error('not logged in');
    const end = Date.now() + 90_000; // the securities app can be slow to fill in
    let frame = null;
    let text = '';
    while (Date.now() < end) {
      frame = p.frames().find((f) => /apps\.fibi\.co\.il\/cpm/.test(f.url()));
      if (parsePortfolioData(payloads)?.holdings.length) break;
      text = frame ? await frame.evaluate(() => document.body?.innerText ?? '').catch(() => '') : '';
      if (/סה[״"]כ/.test(text) && /\d/.test(text) && (/יתרה למסחר/.test(text) || /ניירות/.test(text))) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    const fromData = parsePortfolioData(payloads);
    if (fromData) {
      log(`[portfolio] total ₪${fromData.total.toLocaleString('en-US')} in ${fromData.holdings.length} holding(s) (from the app's data)`);
      if (captureDir) await captureHistory(p, frame ?? p.mainFrame(), payloads, captureDir, log);
      return fromData;
    }
    const summary = parsePortfolioText(text);
    if (!summary) {
      if (captureDir) await captureHistory(p, frame ?? p.mainFrame(), payloads, captureDir, log);
      throw new Error(`portfolio total not found (${frame ? `page says: ${text.replace(/\s+/g, ' ').slice(0, 120)}` : 'the securities app didn’t open'})`);
    }
    const holdings = parseHoldings(await frame.evaluate(holdingsInFrame).catch(() => []));
    const sum = holdings.reduce((s, h) => s + h.value, 0);
    if (holdings.length && Math.abs(sum - summary.total) > 1) log(`[portfolio] holdings add up to ${sum.toFixed(2)}, total says ${summary.total}`);
    log(`[portfolio] total ₪${summary.total.toLocaleString('en-US')} in ${holdings.length} holding(s)`);
    if (captureDir) await captureHistory(p, frame, payloads, captureDir, log);
    return { ...summary, holdings };
  } catch (e) {
    log(`[portfolio] couldn't read it: ${e.message.slice(0, 200)}`);
    return null;
  } finally {
    await p?.close().catch(() => {});
  }
}
