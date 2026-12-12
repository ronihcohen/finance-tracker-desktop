import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { parseBalances, splitPhone, meitavScrape } from '../src/meitav.js';
import { openDb } from '../src/db.js';
import { ingest } from '../src/ingest.js';
import { netWorth } from '../src/reports.js';
import { noBrowser } from './browser.js';

test('meitav: phone split, balances read from the personal area text', () => {
  assert.deepEqual(splitPhone('054-123-4567'), { prefix: '054', rest: '1234567' });
  assert.deepEqual(splitPhone('+972541234567'), { prefix: '054', rest: '1234567' });
  assert.throws(() => splitPhone('123'), /10 digits/);
  const text = 'שלום ישראל\nקרן פנסיה מיטב דש מקיפה\nיתרה נכון ל-31/10/2026\n₪ 412,345.67\nקרן השתלמות מיטב דש\nצבירה\n98,765 ₪\n';
  assert.deepEqual(parseBalances(text).map((p) => [p.kind, p.balance]), [['pension', 412345.67], ['hishtalmut', 98765]]);
});

test('meitav: pension is kept out of net worth, shown alongside', () => {
  const db = openDb(':memory:');
  ingest(db, 'meitav', [
    { accountNumber: 'pension', balance: 400000, txns: [], name: 'Meitav pension', kind: 'investment', pension: true },
    { accountNumber: 'hishtalmut', balance: 100000, txns: [], name: 'Meitav keren hishtalmut', kind: 'investment' },
  ]);
  const n = netWorth(db);
  assert.deepEqual([n.netWorth, n.pension, n.withPension], [100000, 400000, 500000]);
});

// Mock of the login (same field names as Meitav's page); the area after login is made up.
const LOGIN = `<input id="id-identity-input" name="identity" maxlength="9"><select name="prefixPhone"><option>050</option><option>054</option></select>
<input name="phoneNumber" maxlength="7"><button id="ok">אישור</button><div id="err" class="error"></div>
<script>
document.getElementById('ok').onclick = () => {
  window.sent = [document.querySelector('#id-identity-input').value, document.querySelector('[name=prefixPhone]').value, document.querySelector('[name=phoneNumber]').value];
  setTimeout(() => {
    document.body.innerHTML = '<input name="otp" maxlength="6"><button id="go">אישור</button><div id="e2" class="error"></div>';
    document.getElementById('go').onclick = () => { if (document.querySelector('[name=otp]').value === '123456') location.href = '/home'; else document.getElementById('e2').textContent = 'קוד שגוי'; };
  }, 300);
};
</script>`;
// Like Meitav's lobby: amounts in read-only inputs, filled in a moment after the page loads.
const item = (name, v, cls = '') => `<div class="mainInfoItem ${cls}"><div class="productName"><span>${name}</span></div><div class="productSum"><span><input class="NumberFormat" readonly type="text" value="" data-v="${v}"></span></div><div class="productDate"><span>נכון ליום <br><span>31/10/2026</span></span></div></div>`;
const HOME = `<h1>שלום</h1><div class="Kupot">${item('סה"כ חיסכון בגמל ופנסיה', '₪510,000', 'totalItem')}${item('קרנות השתלמות', '₪98,765')}${item('קרנות פנסיה', '₪412,345')}</div>
<script>setTimeout(() => document.querySelectorAll('input[data-v]').forEach((i) => { i.value = i.dataset.v; }), 800);</script>`;

test('meitav: login with ID + phone, SMS code (one wrong), reads the balances', { skip: noBrowser, timeout: 60_000 }, async () => {
  const srv = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(req.url === '/home' ? HOME : LOGIN); }).listen(0);
  try {
    const codes = ['000000', '123456'];
    const asked = [];
    const r = await meitavScrape({ id: '123456782', phone: '0541234567' }, {
      loginUrl: `http://127.0.0.1:${srv.address().port}/login`, ask: async (q) => { asked.push(q.attempt); return codes.shift(); },
    });
    assert.equal(r.success, true, r.errorMessage);
    assert.deepEqual(asked, [1, 2]);
    assert.deepEqual(r.accounts.map((a) => [a.name, a.balance, Boolean(a.pension), a.balanceDate]),
      [['Meitav keren hishtalmut', 98765, false, '2026-10-31'], ['Meitav pension', 412345, true, '2026-10-31']], 'the total is left out');
  } finally {
    srv.close();
  }
});
