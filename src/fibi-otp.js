// FIBI's login (Transmit Security) may stop after the password and ask for a one-time code:
// first "choose a phone" (SMS / voice), then "type the 6-digit code". israeli-bank-scrapers has no
// step for that, so we wrap its post-login wait: if the code screen shows up, pick the phone,
// send the SMS, ask the person for the code through the app, and type it in. Then the scraper's
// own wait for the account page carries on.
//
// Selectors come from FIBI's /MatafLoginService/js/services/otp.js.

const SEL = {
  targets: '#otpTargetSelectionSms',
  smsTab: '#type2',
  send: '#sendSms',
  codeInput: '#codeinput',
  submit: '.otpSubmitButton',
  wrongCode: '#wrongCode',
  loggedIn: '#card-header, #account_num, #matafLogoutLink',
  loginError: '#validationMsg',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// While FIBI moves to its next page, any DOM call throws "Execution context was destroyed".
// That just means "not there yet", so every check below swallows it.
const NAV_ERR = /Execution context was destroyed|Cannot find context|detached Frame|frame was detached|Target closed|Session closed/i;
const safe = (p, fallback) => p.catch((e) => { if (NAV_ERR.test(e?.message ?? '')) return fallback; throw e; });
const exists = (page, sel) => safe(page.$(sel).then(Boolean), false);
const visible = (page, sel) => page.$eval(sel, (e) => Boolean(e.offsetParent || e.getClientRects().length)).catch(() => false);

export class OtpError extends Error {}

/**
 * Wrap a beinleumi scraper so its login handles the SMS-code step.
 * `ask(request)` is called with { type: 'choose', phones } or { type: 'code', phone, attempt }
 * and resolves with the chosen phone / the code (it should reject on timeout or cancel).
 */
export function withFibiOtp(scraper, { ask, preferredPhone = '', log = () => {} }) {
  const orig = scraper.getLoginOptions.bind(scraper);
  scraper.getLoginOptions = (credentials) => {
    const o = orig(credentials);
    return {
      ...o,
      postAction: async () => {
        await handleOtp(scraper.page, { ask, preferredPhone, log });
        return o.postAction();
      },
    };
  };
  return scraper;
}

/** Wait until the login either finishes, fails, or reaches the code screen; handle the latter. */
export async function handleOtp(page, { ask, preferredPhone = '', log = () => {}, waitMs = 45_000 }) {
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    if (await exists(page, SEL.loggedIn)) return 'logged-in';
    if (await visible(page, SEL.loginError)) return 'login-error';
    if (await page.evaluate(() => /הוקש שגוי/.test(document.body?.innerText ?? '')).catch(() => false)) return 'login-error';
    if (await visible(page, SEL.send)) break;
    if (await visible(page, SEL.codeInput)) break; // phone already chosen automatically
    await sleep(500);
  }
  if (!(await visible(page, SEL.send)) && !(await visible(page, SEL.codeInput))) return 'no-otp';

  let phone = '';
  if (await visible(page, SEL.send)) {
    if (await page.$(SEL.smsTab)) await page.click(SEL.smsTab).catch(() => {});
    await sleep(300);
    const phones = await page.$$eval(`${SEL.targets} .itemwrapper span[dir=ltr]`, (els) => els.map((e) => e.textContent.trim()));
    if (!phones.length) throw new OtpError('FIBI asked for a one-time code but listed no phones');
    const digits = String(preferredPhone).replace(/\D/g, '');
    phone = phones.find((p) => digits && digits.endsWith(p.replace(/\D/g, ''))) // full number given
      ?? phones.find((p) => digits && p.replace(/\D/g, '').endsWith(digits.slice(-4)));
    if (!phone) phone = phones.length === 1 ? phones[0] : await ask({ type: 'choose', phones });
    if (!phones.includes(phone)) throw new OtpError(`Unknown phone ${phone}`);
    log(`[otp] sending SMS to ${phone}`);
    const rows = await page.$$(`${SEL.targets} .itemwrapper`);
    for (const row of rows) {
      const t = await row.$eval('span[dir=ltr]', (e) => e.textContent.trim()).catch(() => '');
      if (t === phone) { await row.$eval('button', (b) => b.click()); break; }
    }
    await sleep(300);
    await page.click(SEL.send);
    await page.waitForSelector(SEL.codeInput, { visible: true, timeout: 30_000 });
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    const code = String(await ask({ type: 'code', phone, attempt })).replace(/\D/g, '');
    if (code.length !== 6) throw new OtpError('The code must be 6 digits');
    await page.waitForSelector(SEL.codeInput, { visible: true, timeout: 15_000 });
    await page.$eval(SEL.codeInput, (e) => { e.value = ''; });
    await page.type(SEL.codeInput, code, { delay: 40 });
    const oldInput = await page.$(SEL.codeInput);
    // A right code makes FIBI submit its login form, i.e. load a new page; a wrong one just
    // redraws the code form. So a main-frame navigation after submitting means "accepted".
    let navigated = false;
    const onNav = (f) => { if (f === page.mainFrame()) navigated = true; };
    page.on('framenavigated', onNav);
    try {
      await page.click(SEL.submit);
      log(`[otp] code submitted (attempt ${attempt})`);
      const end = Date.now() + 40_000;
      while (Date.now() < end) {
        if (navigated) {
          log('[otp] code accepted, FIBI is loading the account');
          // Let the new page settle (the navigation is already under way, so poll rather than
          // waitForNavigation, which would wait for the *next* one).
          const settle = Date.now() + 30_000;
          while (Date.now() < settle && (await safe(page.evaluate(() => document.readyState), 'loading')) === 'loading') await sleep(300);
          return 'submitted'; // the scraper's own wait for the account page takes over
        }
        if (await exists(page, SEL.loggedIn)) return 'logged-in';
        // Wait for the old form to go first, or we'd read the previous attempt's "wrong code".
        const replaced = await oldInput.evaluate((e) => !e.isConnected).catch(() => true);
        if (replaced) {
          if (await visible(page, SEL.wrongCode)) break;
          if (!(await exists(page, SEL.codeInput))) return 'submitted'; // left the code screen
        }
        await sleep(500);
      }
    } finally {
      page.off('framenavigated', onNav);
    }
    if (!(await visible(page, SEL.wrongCode))) return 'submitted';
    log('[otp] FIBI said the code was wrong');
  }
  throw new OtpError('FIBI rejected the code 3 times');
}
