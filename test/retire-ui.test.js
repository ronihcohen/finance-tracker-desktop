// The spending slider on the Retire page, in a real browser (headless Chromium via puppeteer), on a
// made-up household. The line under the slider — the max, how far you are from it, and the
// "Set to" button — must always agree with each other and with the spend shown, however you get
// there: loading, dragging (past the max and back), typing, the button itself, switching items,
// the stress test, planning abroad. Skipped when no browser is available.
import test from 'node:test';
import assert from 'node:assert/strict';
import { household, serve } from './fixtures/household.js';
import { spendVsMax } from '../public/spend-max.js';

const chromium = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium';
let puppeteer = null;
try { puppeteer = (await import('puppeteer')).default; } catch { /* not installed */ }

const shekels = (s) => Number(String(s).replace(/[^\d]/g, ''));

/** Everything the line says, read off the page. */
async function readLine(page) {
  return page.evaluate(() => {
    const line = document.querySelector('#rt-maxline');
    const btn = line.querySelector('[data-act=spend-max]');
    return {
      cls: line.className, max: line.querySelector('#rt-maxval').textContent, room: line.querySelector('#rt-room').textContent,
      button: btn ? btn.textContent : null, atMax: Boolean(line.querySelector('.rt-atmax')),
      spend: document.querySelector('#rt-spend-n').value, slider: document.querySelector('#rt-spend').value,
    };
  });
}

/** The line must match the spend on the slider and its own max. */
function checkLine(l, label) {
  const max = shekels(l.max);
  const spend = shekels(l.spend); // the spend itself (the slider moves in ₪250 steps, so its handle can sit just below it)
  const v = spendVsMax(spend, max);
  assert.equal(l.cls.includes('over'), v.state === 'over', `${label}: colour (${l.cls}) vs ${v.state} at ${spend}/${max}`);
  if (v.state === 'at') assert.ok(l.atMax && l.button == null, `${label}: at the max shows ✓, no button`);
  else {
    assert.ok(!l.atMax && l.button, `${label}: ${v.state} needs the button (${JSON.stringify(l)})`);
    assert.equal(shekels(l.button), v.target, `${label}: the button sets the max shown (${l.button} vs ${l.max})`);
    assert.match(l.room, v.state === 'over' ? /over/ : /to spare/, `${label}: the gap text`);
  }
}

test('spending slider: the max, the gap and the button always agree', { skip: !puppeteer && 'puppeteer not installed' }, async (t) => {
  let browser;
  try { browser = await puppeteer.launch({ executablePath: chromium, headless: true, args: ['--no-sandbox'] }); } catch (e) { t.skip(`no browser: ${e.message}`); return; }
  const app = await serve(household());
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const settle = async () => {
    await page.waitForFunction(() => !document.querySelector('#rt-grid')?.classList.contains('busy'), { timeout: 30_000 });
    await new Promise((r) => setTimeout(r, 250));
  };
  const drag = async (to, { hold = false } = {}) => {
    const box = await (await page.$('#rt-spend')).boundingBox();
    const y = box.y + box.height / 2;
    const thumb = await page.$eval('#rt-spend', (el) => (el.value - el.min) / (el.max - el.min));
    await page.mouse.move(box.x + 8 + (box.width - 16) * thumb, y);
    await page.mouse.down();
    await page.mouse.move(box.x + 8 + (box.width - 16) * to, y, { steps: 10 });
    // Right away, before the plan updates in the background: the line must already follow the slider.
    checkLine(await readLine(page), `while dragging to ${to}, at once`);
    await new Promise((r) => setTimeout(r, 900)); // and after the background update
    if (!hold) { await page.mouse.up(); await settle(); }
  };
  try {
    await page.goto(`${app.base}/#/retire`);
    await page.waitForSelector('#rt-maxline', { timeout: 60_000 });
    await settle();
    checkLine(await readLine(page), 'loaded');

    // Set to max: ✓, and the plan lasts.
    await page.click('[data-act=spend-max]'); await settle();
    let l = await readLine(page);
    checkLine(l, 'after Set to');
    assert.ok(l.atMax, 'Set to lands at the max');
    assert.match(await page.$eval('.rt-verdict', (e) => e.textContent), /last past/);

    // From the max, drag far up: over, with the button (the reported bug), while dragging and after.
    await drag(0.9, { hold: true });
    checkLine(await readLine(page), 'dragging up from the max');
    assert.match((await readLine(page)).cls, /over/);
    await page.mouse.up(); await settle();
    checkLine(await readLine(page), 'released above the max');

    // Back down below it: to spare, green button.
    await drag(0.02);
    l = await readLine(page);
    checkLine(l, 'dragged below the max');
    assert.match(l.room, /to spare/);

    // Typing a number.
    await page.click('#rt-spend-n', { clickCount: 3 }); await page.keyboard.type('40000'); await page.keyboard.press('Enter'); await settle();
    checkLine(await readLine(page), 'typed 40,000');

    // Switching an item: the max changes, the line follows.
    const before = shekels((await readLine(page)).max);
    await page.click('[data-item-tog="it-gift"]'); await settle();
    l = await readLine(page);
    checkLine(l, 'gift switched off');
    assert.ok(shekels(l.max) < before, 'without the gift the max is lower');
    await page.click('[data-item-tog="it-gift"]'); await settle();
    checkLine(await readLine(page), 'gift back on');

    // From the max, picking how "now" is averaged goes back to spending what you spend now.
    await page.click('[data-act=spend-max]'); await settle();
    assert.deepEqual(await page.$$eval('[data-k=avg]', (els) => els.map((e) => e.getAttribute('aria-pressed'))), ['false', 'false', 'false'], 'a set spend: no average chosen');
    await page.click('[data-k=avg][data-v="3"]'); await settle();
    assert.equal(await page.$eval('[data-k=avg][data-v="3"]', (e) => e.getAttribute('aria-pressed')), 'true');
    assert.equal(await page.$eval('[data-act=spend-now]', (e) => e.disabled), true, 'back on "now" spending');
    checkLine(await readLine(page), 'averaged over 3 months');

    // Stress test on and off.
    await page.click('[data-k=stress]'); await settle();
    checkLine(await readLine(page), 'stress test');
    await page.click('[data-k=stress]'); await settle();

    // Abroad: the max is shown at Israeli prices; Set to still lasts.
    await page.select('#rt-place', 'PT'); await settle();
    l = await readLine(page);
    checkLine(l, 'Portugal');
    assert.match(await page.$eval('#rt-maxline', (e) => e.textContent), /Israeli prices/);
    await page.click('[data-act=spend-max]'); await settle();
    checkLine(await readLine(page), 'Portugal, Set to');
    assert.match(await page.$eval('.rt-verdict', (e) => e.textContent), /last past/);

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await app.close();
  }
});

/** "₪3.69M" or "₪613.8k" → shekels. */
const shortShekels = (s) => { const m = /([\d.,]+)\s*([MK]?)/i.exec(s); const n = Number(m[1].replace(/,/g, '')); return m[2].toUpperCase() === 'M' ? n * 1e6 : m[2].toUpperCase() === 'K' ? n * 1e3 : n; };

test('badges compare with where a drag started, not with the values it passed on the way', { skip: !puppeteer && 'puppeteer not installed' }, async (t) => {
  let browser;
  try { browser = await puppeteer.launch({ executablePath: chromium, headless: true, args: ['--no-sandbox'] }); } catch (e) { t.skip(`no browser: ${e.message}`); return; }
  const app = await serve(household());
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  const settle = async () => { await page.waitForFunction(() => !document.querySelector('#rt-grid')?.classList.contains('busy'), { timeout: 30_000 }); await new Promise((r) => setTimeout(r, 250)); };
  const left = async () => shortShekels(/with (₪[\d.,]+[MK]?) left/i.exec(await page.$eval('.rt-verdict-sub', (e) => e.textContent))[1]);
  try {
    await page.goto(`${app.base}/`);
    await page.evaluate(() => localStorage.setItem('ft.retire', JSON.stringify({ rsuV: 2, pensionV: 2, spend: 'custom', monthly: 12000 })));
    await page.goto(`${app.base}/#/retire`);
    await page.waitForSelector('#rt-maxline', { timeout: 60_000 }); await settle();
    const before = await left();
    const box = await (await page.$('#rt-spend')).boundingBox();
    const y = box.y + box.height / 2;
    const at = async (v) => page.$eval('#rt-spend', (el, val) => (val - el.min) / (el.max - el.min), v).then((f) => box.x + 8 + (box.width - 16) * f);
    await page.mouse.move(await at(12000), y); await page.mouse.down();
    await page.mouse.move(await at(5000), y, { steps: 6 }); await new Promise((r) => setTimeout(r, 900)); // long enough for a plan at ₪5k
    await page.mouse.move(await at(13000), y, { steps: 6 }); await page.mouse.up(); await settle();
    const after = await left();
    const badge = await page.$eval('.rt-deltas', (e) => e.textContent);
    const m = /([−+-])(₪[\d.,]+[MK]?) left at/.exec(badge);
    assert.ok(m, `a "left at" badge: ${badge}`);
    const shown = (m[1] === '+' ? 1 : -1) * shortShekels(m[2]);
    assert.ok(Math.abs(shown - (after - before)) <= 0.02 * Math.abs(after - before) + 15_000,
      `badge ${shown} should be the change from the start (${before} → ${after} = ${after - before}), not from ₪5k on the way`);
  } finally {
    await browser.close();
    await app.close();
  }
});
