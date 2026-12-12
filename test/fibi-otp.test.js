// The FIBI one-time-code flow against a copy of FIBI's code screens (same ids and classes as
// /MatafLoginService/js/services/otp.js), in real headless Chromium.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer';
import http from 'node:http';
import { handleOtp } from '../src/fibi-otp.js';
import { CHROME, noBrowser } from './browser.js';

const PAGE = `<!doctype html><html dir="rtl"><body><div id="loginDiv"></div><script>
  const div = document.getElementById('loginDiv');
  window.sent = null; window.codes = [];
  window.showTargets = () => {
    div.innerHTML = '<div class="container"><div id="sms_voice_button_container"><button id="type2" class="btnchoise buttonactive">SMS</button><button id="type1" class="btnchoise">הודעה קולית</button></div>' +
      '<div id="otpTargetSelectionSms">' + ['******4567', '******5635'].map((p, i) =>
        '<div class="row"><div><div id="' + i + '" name="1" class="itemwrapper"><button type="button" class="uilabel"><input type="radio" id="1_' + i + '"><div class="uitem"><span dir="ltr">' + p + '</span></div></button></div></div></div>').join('') +
      '</div><div id="big_btn_container"><button id="sendSms" type="button">שלח</button></div></div>';
    document.querySelectorAll('#otpTargetSelectionSms .row').forEach((r) => r.addEventListener('click', () => { window.selected = r.querySelector('span').textContent; }));
    document.getElementById('sendSms').onclick = () => { window.sent = window.selected ?? '******4567'; setTimeout(showCode, 200, false); };
  };
  window.showCode = (wrong) => {
    div.innerHTML = '<div class="otpForm"><div id="otpErrorMessage">' + (wrong ? '<p id="wrongCode">הקוד שגוי</p>' : '') + '</div><form id="formcode" onsubmit="return false"><input type="tel" id="codeinput" maxlength="6"><button class="otpSubmitButton" type="submit">כניסה</button></form></div>';
    document.querySelector('.otpSubmitButton').onclick = () => {
      const v = document.getElementById('codeinput').value; window.codes.push(v);
      setTimeout(() => (v === '123456' ? (location.href = '/home') : showCode(true)), 200);
    };
  };
</script></body></html>`;

// Served over HTTP so a right code can load a new page, like FIBI does (that navigation is what
// broke the first real run: "Execution context was destroyed").
async function withPage(fn) {
  const srv = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/home') return setTimeout(() => res.end('<div id="card-header">ok</div>'), 400);
    res.end(PAGE);
  }).listen(0);
  const b = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const p = await b.newPage();
    await p.goto(`http://127.0.0.1:${srv.address().port}/`);
    return await fn(p);
  } finally {
    await b.close();
    srv.close();
  }
}

test('FIBI OTP: picks the preferred phone, retries a wrong code, logs in', { skip: noBrowser, timeout: 60_000 }, () => withPage(async (p) => {
  await p.evaluate(() => setTimeout(window.showTargets, 300));
  const asked = [];
  const answers = ['000000', '123456'];
  // Read what the page recorded before the right code navigates away from it.
  const recorded = [];
  const result = await handleOtp(p, { preferredPhone: '0541234567', ask: async (req) => {
    asked.push(req);
    recorded.push(await p.evaluate(() => ({ sent: window.sent, codes: [...window.codes] })));
    return answers.shift();
  } });
  assert.equal(result, 'submitted', 'a right code loads a new page; the scraper takes over from there');
  assert.equal(await p.$eval('#card-header', (e) => e.textContent), 'ok');
  assert.equal(recorded[0].sent, '******4567');
  assert.deepEqual(recorded[1].codes, ['000000']);
  assert.deepEqual(asked.map((r) => [r.type, r.phone, r.attempt]), [['code', '******4567', 1], ['code', '******4567', 2]]);
}));

test('FIBI OTP: asks which phone when there is no preference', { skip: noBrowser, timeout: 60_000 }, () => withPage(async (p) => {
  await p.evaluate(() => window.showTargets());
  const asked = [];
  let sent;
  const result = await handleOtp(p, { ask: async (req) => {
    asked.push(req.type);
    if (req.type === 'code') sent = await p.evaluate(() => window.sent);
    return req.type === 'choose' ? req.phones[1] : '123456';
  } });
  assert.equal(result, 'submitted');
  assert.deepEqual(asked, ['choose', 'code']);
  assert.equal(sent, '******5635');
}));

test('FIBI OTP: gives up after 3 wrong codes; no code screen means nothing to do', { skip: noBrowser, timeout: 90_000 }, async () => {
  await withPage(async (p) => {
    await p.evaluate(() => window.showTargets());
    await assert.rejects(handleOtp(p, { preferredPhone: '4567', ask: async () => '111111' }), /rejected the code 3 times/);
  });
  await withPage(async (p) => {
    await p.evaluate(() => setTimeout(() => { document.getElementById('loginDiv').innerHTML = '<div id="card-header"></div>'; }, 300));
    assert.equal(await handleOtp(p, { ask: async () => { throw new Error('should not ask'); } }), 'logged-in');
  });
});
