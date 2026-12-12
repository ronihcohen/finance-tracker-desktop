// Cal quick login against a mock of Cal's popup (same ids / formcontrolnames as the real one;
// the code screen is made up, since it isn't public), in real headless Chromium.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import puppeteer from 'puppeteer';
import { withCalQuickLogin } from '../src/cal-otp.js';
import { CHROME, noBrowser } from './browser.js';

const HOME = `<button id="ccLoginDesktopBtn" onclick="document.body.insertAdjacentHTML('beforeend','<iframe src=/connect.cal-online/index.html></iframe>')">כניסה לחשבון</button>`;
const CONNECT = `<div id="send-otp" onclick="window.tab='otp'">כניסה מהירה</div><div id="regular-login">כניסה עם שם משתמש</div>
<form id="f"><input formcontrolname="id" maxlength="9"><input formcontrolname="secondOtpParam" maxlength="4">
<button type="button" id="send">שלחו לי סיסמה ב-SMS</button></form>
<script>
  window.sentWith = null; window.codes = [];
  document.getElementById('send').onclick = () => {
    window.sentWith = [document.querySelector('[formcontrolname=id]').value, document.querySelector('[formcontrolname=secondOtpParam]').value, window.tab];
    setTimeout(() => {
      document.getElementById('f').outerHTML = '<div id="c"><label>קוד <input formcontrolname="otp" maxlength="6"></label><mat-error id="err"></mat-error><button type="button" id="go">כניסה</button></div>';
      document.getElementById('go').onclick = () => {
        const v = document.querySelector('[formcontrolname=otp]').value; window.codes.push(v);
        if (v === '123456') top.location.href = '/dashboard'; else document.getElementById('err').textContent = 'הקוד שגוי';
      };
    }, 300);
  };
</script>`;

test('Cal quick login: fills ID + card digits on the quick tab, asks for the code, retries a wrong one', { skip: noBrowser, timeout: 60_000 }, async () => {
  const srv = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(req.url.includes('connect.cal-online') ? CONNECT : req.url === '/dashboard' ? '<h1>dashboard</h1>' : HOME);
  }).listen(0);
  const b = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  try {
    const page = await b.newPage();
    await page.goto(`http://127.0.0.1:${srv.address().port}/`);
    let postActionRan = false;
    const scraper = { page, getLoginOptions: () => ({ fields: [{ selector: '#x', value: 'y' }], postAction: async () => { postActionRan = true; } }) };
    const asked = [];
    const codes = ['000000', '123456'];
    withCalQuickLogin(scraper, { ask: async (req) => { asked.push(req.attempt); return codes.shift(); } });
    const opts = scraper.getLoginOptions({ id: '123456782', last4: '1111' });
    assert.deepEqual(opts.fields, [], 'no username/password fields');
    const frame = await opts.preAction();
    await opts.submitButtonSelector();
    assert.deepEqual(await frame.evaluate(() => window.sentWith), ['123456782', '1111', 'otp']);
    await opts.postAction();
    assert.equal(new URL(page.url()).pathname, '/dashboard');
    assert.deepEqual(asked, [1, 2]);
    assert.ok(postActionRan, "the scraper's own post-login step still runs");
  } finally {
    await b.close();
    srv.close();
  }
});
