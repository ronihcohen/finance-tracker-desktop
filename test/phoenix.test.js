import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { contactFor, phoenixScrape, savingsToProducts } from '../src/phoenix.js';
import { noBrowser } from './browser.js';

test('phoenix: mobile or email for the code', () => {
  assert.equal(contactFor('054-123-4567'), '0541234567');
  assert.equal(contactFor('+972541234567'), '0541234567');
  assert.equal(contactFor('someone@example.com'), 'someone@example.com');
  assert.throws(() => contactFor('123'), /10 digits/);
});

// The shape of the personal area's savings/active data; numbers made up.
const SAVINGS = { message: '', status: 200, response: { savingList: [
  { policyId: '111', sum: { value: 321000, currency: '₪' }, status: 'פעילה', tarNehunut: '02.12.2026', productDescription: 'הפניקס פנסיה משלימה', policyType: 'pension' },
  { policyId: '222', sum: { value: 45600, currency: '₪' }, status: 'פעילה', tarNehunut: '01.12.2026', productDescription: 'הפניקס השתלמות כללי', policyType: 'hishtalmut' },
  { policyId: '333', sum: { value: 0, currency: '₪' }, status: 'פעילה', tarNehunut: '01.12.2026', productDescription: 'הפניקס גמל', policyType: 'gemel' },
] } };

test('phoenix: savings data -> products (empty ones left out)', () => {
  assert.deepEqual(savingsToProducts(SAVINGS), [
    { name: 'הפניקס פנסיה משלימה', kind: 'pension', balance: 321000, asOf: '2026-12-02' },
    { name: 'הפניקס השתלמות כללי', kind: 'hishtalmut', balance: 45600, asOf: '2026-12-01' },
  ]);
  assert.deepEqual(savingsToProducts({}), []);
});

// Mock of the login (placeholders as on auth.fnx.co.il; the button is disabled until both are
// filled), a code in 6 one-digit boxes, then a made-up personal area on another host. Like the
// real site, the personal area's address loads first and then sends a stranger to the login.
const LOGIN = (home) => `<input placeholder="מספר ת.ז*" maxlength="9"><input placeholder="טלפון נייד או כתובת מייל*">
<button id="send" disabled>שלחו לי קוד כניסה</button><div id="err" class="error"></div>
<script>
const [idIn, ph] = document.querySelectorAll('input');
const check = () => { document.getElementById('send').disabled = !(idIn.value.length === 9 && ph.value.length >= 10); };
idIn.oninput = check; ph.oninput = check;
let sent = 0;
document.getElementById('send').onclick = () => setTimeout(() => {
  // Like the real page: the code comes up in a popup and the login form stays behind it.
  if (++sent > 1) { document.getElementById('err').textContent = 'a second code was sent'; return; }
  const pop = document.createElement('div');
  pop.innerHTML = [0,1,2,3,4,5].map(() => '<input maxlength="1" inputmode="numeric">').join('') + '<button id="go">כניסה</button><div id="e2" class="error"></div>';
  document.body.append(pop);
  const boxes = [...pop.querySelectorAll('input')];
  boxes.forEach((b, i) => { b.oninput = () => { if (b.value && boxes[i + 1]) boxes[i + 1].focus(); }; });
  document.getElementById('go').onclick = () => { if (boxes.map((b) => b.value).join('') === '123456') location.href = '${home}'; else document.getElementById('e2').textContent = 'קוד שגוי'; };
}, 300);
</script>`;
// The personal area fetches its savings data after loading (the page text is not what's read).
const HOME = `<h1>שלום</h1><script>setTimeout(() => fetch('/api/v1/info/policy/savings/active'), 800);</script>`;

test('phoenix: ID + mobile, code in boxes (one wrong), reads the balances', { skip: noBrowser, timeout: 60_000 }, async () => {
  const srv = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const port = srv.address().port;
    if (req.url === '/api/v1/info/policy/savings/active') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify(SAVINGS)); }
    if (req.url === '/start') return res.end(`<p>טוען…</p><script>setTimeout(() => { location.href = 'http://127.0.0.1:${port}/login'; }, 1500);</script>`);
    res.end(req.url === '/home' ? HOME : LOGIN(`http://localhost:${port}/home`));
  }).listen(0);
  try {
    const codes = ['000000', '123456'];
    const asked = [];
    const r = await phoenixScrape({ id: '123456782', phone: '0541234567' }, {
      loginUrl: `http://localhost:${srv.address().port}/start`, homeHost: /^localhost$/, ask: async (q) => { asked.push(q.attempt); return codes.shift(); },
    });
    assert.equal(r.success, true, r.errorMessage);
    assert.deepEqual(asked, [1, 2]);
    assert.deepEqual(r.accounts.map((a) => [a.name, a.balance, Boolean(a.pension), a.balanceDate]),
      [['Phoenix pension', 321000, true, '2026-12-02'], ['Phoenix keren hishtalmut', 45600, false, '2026-12-01']]);
  } finally {
    srv.close();
  }
});
