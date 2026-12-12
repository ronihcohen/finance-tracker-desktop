// Cal "כניסה מהירה" (quick login): ID number + last 4 digits of a card, then a one-time code by
// SMS. israeli-bank-scrapers only does Cal's username/password tab; everything after login uses
// Cal's API with the token Cal keeps in session storage, so only the login step changes here.
// The code is asked for through the app, like FIBI's.
//
// Known DOM (public login popup on www.cal-online.co.il, iframe connect.cal-online.co.il):
//   tab #send-otp "כניסה מהירה", inputs [formcontrolname=id] and [formcontrolname=secondOtpParam],
//   button "שלחו לי סיסמה ב-SMS". The code screen after it isn't public, so it's found
//   generically (a new visible input) and dumped for diagnosis if anything goes wrong.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NAV_ERR = /Execution context was destroyed|Cannot find context|detached Frame|frame was detached|Target closed|Session closed/i;
const safe = (p, fallback) => p.catch((e) => { if (NAV_ERR.test(e?.message ?? '')) return fallback; throw e; });

export class CalOtpError extends Error {}

const findFrame = (page) => page.frames().find((f) => f.url().includes('connect.cal-online')) ?? null;

async function waitFrame(page, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const f = findFrame(page);
    if (f) return f;
    await sleep(500);
  }
  throw new CalOtpError('Cal’s login window didn’t open');
}

/** Visible inputs in the login frame (for finding the code field, and for diagnostics). */
const inputs = (f) => safe(f.evaluate(() => [...document.querySelectorAll('input')]
  .filter((e) => e.offsetParent && e.type !== 'radio' && e.type !== 'checkbox')
  .map((e) => ({ fc: e.getAttribute('formcontrolname'), id: e.id, type: e.type, max: e.maxLength, label: e.closest('mat-form-field, label')?.innerText?.trim().slice(0, 40) ?? '' }))), []);

const errorsText = (f) => safe(f.evaluate(() => [...document.querySelectorAll('mat-error, .error, .error-message, [class*=error]')]
  .filter((e) => e.offsetParent && e.innerText.trim()).map((e) => e.innerText.trim()).join(' | ').slice(0, 300)), '');

async function clickButtonByText(f, re) {
  return safe(f.evaluate((src) => {
    const r = new RegExp(src);
    const b = [...document.querySelectorAll('button')].find((x) => x.offsetParent && !x.disabled && r.test(x.innerText.trim()));
    if (b) b.click();
    return Boolean(b);
  }, re.source), false);
}

async function dump(page, f, dir, name) {
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    await page.screenshot({ path: join(dir, `${name}.png`) }).catch(() => {});
    writeFileSync(join(dir, `${name}.html`), await safe(f.content(), ''), { mode: 0o600 });
  } catch { /* diagnostics only */ }
}

/**
 * Make a visaCal scraper log in with quick login. `credentials` given to scrape() are
 * { id, last4 }. `ask({ type: 'code', phone, attempt })` resolves with the code.
 */
export function withCalQuickLogin(scraper, { ask, log = () => {}, diagDir, phoneLabel = 'your phone' } = {}) {
  const orig = scraper.getLoginOptions.bind(scraper);
  scraper.getLoginOptions = (credentials) => {
    const o = orig({ username: '', password: '' }); // sets up the scraper's token capture
    let frame = null;
    return {
      ...o,
      fields: [],
      preAction: async () => {
        const page = scraper.page;
        await page.waitForSelector('#ccLoginDesktopBtn', { timeout: 30_000 });
        await page.$eval('#ccLoginDesktopBtn', (e) => e.click());
        frame = await waitFrame(page);
        await frame.waitForSelector('#send-otp', { timeout: 20_000 });
        await frame.$eval('#send-otp', (e) => e.click()); // the quick-login tab
        await frame.waitForSelector('input[formcontrolname=id]', { visible: true, timeout: 20_000 });
        await frame.type('input[formcontrolname=id]', String(credentials.id ?? ''), { delay: 30 });
        await frame.type('input[formcontrolname=secondOtpParam]', String(credentials.last4 ?? ''), { delay: 30 });
        return frame;
      },
      submitButtonSelector: async () => {
        if (!(await clickButtonByText(frame, /שלחו לי|SMS/))) throw new CalOtpError('Couldn’t find Cal’s “send me a code” button');
        log('[cal] asked Cal to text a code');
      },
      postAction: async () => {
        await enterCode(scraper.page, frame, { ask, log, diagDir, phoneLabel });
        return o.postAction();
      },
    };
  };
  return scraper;
}

const KNOWN = new Set(['id', 'secondOtpParam']);

async function enterCode(page, frame, { ask, log, diagDir, phoneLabel }) {
  // Wait for the code field (or an error about the ID / card digits).
  let codeSel = null;
  const end = Date.now() + 30_000;
  while (Date.now() < end && !codeSel) {
    const f = findFrame(page) ?? frame;
    const list = await inputs(f);
    const code = list.find((i) => !KNOWN.has(i.fc) && (i.max === 6 || /otp|code|password|קוד|סיסמה/i.test(`${i.fc} ${i.id} ${i.label}`)));
    if (code) { codeSel = code.fc ? `input[formcontrolname="${code.fc}"]` : `#${code.id}`; frame = f; break; }
    const err = await errorsText(f);
    if (err && list.some((i) => i.fc === 'id')) {
      await dump(page, f, diagDir, 'cal-login-error');
      throw new CalOtpError(`Cal didn’t accept the ID / card digits: ${err}`);
    }
    await sleep(700);
  }
  if (!codeSel) {
    await dump(page, frame, diagDir, 'cal-no-code-field');
    throw new CalOtpError(`Cal’s code screen didn’t show up (inputs: ${JSON.stringify(await inputs(frame))})`);
  }
  log(`[cal] code field: ${codeSel}`);

  for (let attempt = 1; attempt <= 3; attempt++) {
    const code = String(await ask({ type: 'code', phone: phoneLabel, attempt })).replace(/\D/g, '');
    if (code.length < 4) throw new CalOtpError('The code is too short');
    const f = findFrame(page) ?? frame;
    await f.$eval(codeSel, (e) => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
    await f.type(codeSel, code, { delay: 40 });
    const before = page.url();
    // The last wrong code's message can still be on screen for a moment after sending this one:
    // it's this code's answer only if it's new, or still there after a couple of seconds.
    const staleErr = await errorsText(f);
    const sentAt = Date.now();
    const clicked = (await clickButtonByText(f, /כניסה|אישור|המשך|התחבר/)) || (await safe(f.$eval('button[type=submit]', (b) => { b.click(); return true; }), false));
    if (!clicked) { await dump(page, f, diagDir, 'cal-no-submit'); throw new CalOtpError('Couldn’t find Cal’s button to send the code'); }
    log(`[cal] code submitted (attempt ${attempt})`);
    // Success: the page leaves the home page (dashboard) or the login frame goes away.
    const until = Date.now() + 30_000;
    let wrong = false;
    while (Date.now() < until) {
      if (page.url() !== before || !findFrame(page)) { log('[cal] code accepted'); return; }
      const err = await errorsText(findFrame(page) ?? f);
      if (err && (err !== staleErr || Date.now() - sentAt > 2500)) { wrong = true; log(`[cal] Cal said: ${err}`); break; }
      await sleep(600);
    }
    if (!wrong) { await dump(page, f, diagDir, 'cal-after-code'); return; } // let the scraper's own check decide
  }
  throw new CalOtpError('Cal rejected the code 3 times');
}
