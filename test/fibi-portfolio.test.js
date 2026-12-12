import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import puppeteer from 'puppeteer';
import { discoverPortfolio } from '../src/fibi-portfolio.js';
import { CHROME, noBrowser } from './browser.js';

test('portfolio discovery saves the portal links and the securities pages, never throws', { skip: noBrowser, timeout: 60_000 }, async () => {
  const srv = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/sec') return res.end('<h1>תיק ניירות ערך</h1><div id="total">שווי התיק: 123,456.78 ₪</div>');
    if (req.url === '/broken') { res.statusCode = 500; return res.end('x'); }
    // An SPA-style menu item with no href: clicking it renders the portfolio in place.
    res.end('<a href="/osh">עו"ש</a><a href="/sec">ניירות ערך</a><a href="/broken">שוק ההון</a><a href="javascript:void 0">x</a>' +
      '<li class="menu" onclick="document.body.innerHTML=\'<div>שווי תיק ההשקעות 98,765 ₪</div>\'">תיק השקעות</li>');
  }).listen(0);
  const b = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  try {
    // Like after a real sync: the scraper's tab is gone; discovery reopens the portal itself.
    const dir = `${mkdtempSync(`${tmpdir()}/disc-`)}/fibi`;
    const out = await discoverPortfolio(b, null, dir, () => {}, { startUrls: [`http://127.0.0.1:${srv.address().port}/home`] });
    assert.equal(out.error, null);
    assert.match(out.start, /\/home$/);
    assert.equal(out.links.length, 3, 'javascript: links skipped');
    assert.deepEqual(out.visited.map((v) => [v.via, v.text]), [['link', 'ניירות ערך'], ['link', 'שוק ההון'], ['click', 'תיק השקעות']]);
    assert.match(readFileSync(`${dir}/1-link.txt`, 'utf8'), /123,456\.78/);
    assert.match(readFileSync(`${dir}/3-click.txt`, 'utf8'), /98,765/);
    assert.ok(existsSync(`${dir}/1-link.png`) && existsSync(`${dir}/summary.json`));
  } finally {
    await b.close();
    srv.close();
  }
});

import { parsePortfolioText, parseHoldings } from '../src/fibi-portfolio.js';
import { openDb } from '../src/db.js';
import { savePortfolio } from '../src/ingest.js';
import { netWorth } from '../src/reports.js';

// Made-up numbers in the layout of FIBI's portfolio frame (the visible text, line by line).
const TEXT = 'תיק ני"ע\nנכון ל:\n20.11.2026 10:05\nרענון\nסה״כ\n\n250,500.50₪\n\nסך הכנסה לקבל 0.00₪\nשינוי מצטבר מקניה\n\n₪ -1,234.56\n\n-0.490%\n\nשינוי יומי\n₪ 0.00\nיתרה למסחר\n\n₪ 10,000.00\n';

test('portfolio: parse total, gain (negative too), cash, date; save as an investment account', () => {
  const p = parsePortfolioText(TEXT);
  assert.deepEqual(p, { total: 250500.5, gain: -1234.56, gainPct: -0.49, cash: 10000, asOf: '2026-11-20 10:05' });
  assert.equal(parsePortfolioText('nothing here'), null);
  const holdings = parseHoldings([
    { name: 'TEST ETF', symbol: '123', cells: ['TEST ETF 123', '1,000', '$100.00', '-0.1%', '-5', '$90.00', '+11.11%', '25,000.00', '₪250,500.50 $68,000.00', ''], valueText: '₪250,500.50\n$68,000.00' },
  ]);
  assert.deepEqual(holdings[0], { name: 'TEST ETF', symbol: '123', quantity: 1000, lastPrice: '$100.00', gain: 25000, gainPct: 11.11, value: 250500.5 });
  const db = openDb(':memory:');
  savePortfolio(db, 'beinleumi', { ...p, holdings }, { now: new Date('2026-11-20T10:00:00Z') });
  savePortfolio(db, 'beinleumi', { ...p, total: 260000, holdings }, { now: new Date('2026-11-21T10:00:00Z') });
  const acc = db.prepare("SELECT * FROM accounts WHERE id = 'beinleumi:portfolio'").get();
  assert.deepEqual([acc.kind, acc.name, acc.balance], ['investment', 'FIBI securities', 260000]);
  assert.equal(db.prepare("SELECT count(*) n FROM balance_history WHERE account_id = 'beinleumi:portfolio'").get().n, 2);
  assert.equal(netWorth(db).assets, 260000);
});

test('FIBI portfolio from the securities app’s own data: total, cash, holdings with currency and last change', async () => {
  const { parsePortfolioData } = await import('../src/fibi-portfolio.js');
  const payloads = [
    { url: 'https://apps.fibi.co.il/bff-cpm3/api/v1/portfolio/main-info', body: { portfolioValue: 1500, tradeBalance: 100, incrementalAmountChange: 40, cumulativePercentChange: 2.7 } },
    { url: 'https://apps.fibi.co.il/bff-cpm3/api/v1/portfolio/securities', body: { pagedResult: { results: [
      { name: 'BOND ETF', symbol: '', number: '5000001', amount: 100, lastKnownRate: 400, currencyISOCode: 'ILS', holdingValueInNis: 400, moneyChangeFromAdjustedCostRate: 4, percentageChangeFromAdjustedCostRate: 1, lastPaperMovementDate: '2026-07-20T00:00:00', isIsraeli: true },
      { name: 'S&P ETF', symbol: 'VUSA LN', number: '70000001', amount: 2, lastKnownRate: 165, currencyISOCode: 'USD', holdingValueInNis: 1000, moneyChangeFromAdjustedCostRate: 36, percentageChangeFromAdjustedCostRate: 3.7, lastPaperMovementDate: '2026-07-14T00:00:00', indexStockExchange: 'London' },
    ] } } },
  ];
  const p = parsePortfolioData(payloads);
  assert.equal(p.total, 1500);
  assert.equal(p.cash, 100);
  assert.equal(p.gain, 40);
  assert.deepEqual(p.holdings.map((h) => [h.symbol, h.currency, h.lastPrice, h.value, h.since]), [['5000001', 'ILS', '400', 400, '2026-07-20'], ['VUSA LN', 'USD', '$165', 1000, '2026-07-14']]);
  assert.equal(parsePortfolioData([]), null);
});
