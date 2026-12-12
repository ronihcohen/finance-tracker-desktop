import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchFlex, ibkrScrape, parseFlex, toPortfolio } from '../src/ibkr.js';

const REPORT = `<FlexQueryResponse queryName="finance" type="AF">
<FlexStatements count="1">
<FlexStatement accountId="U1234567" fromDate="2026-11-20" toDate="2026-11-20" period="LastBusinessDay" whenGenerated="2026-11-21;101500">
<AccountInformation accountId="U1234567" currency="USD" name="Someone" />
<EquitySummaryInBase>
<EquitySummaryByReportDateInBase accountId="U1234567" currency="USD" reportDate="2026-11-19" total="19000" />
<EquitySummaryByReportDateInBase accountId="U1234567" currency="USD" reportDate="2026-11-20" total="20500.5" />
</EquitySummaryInBase>
<CashReport>
<CashReportCurrency accountId="U1234567" currency="BASE_SUMMARY" endingCash="500.5" />
<CashReportCurrency accountId="U1234567" currency="USD" endingCash="500.5" />
</CashReport>
<OpenPositions>
<OpenPosition accountId="U1234567" currency="USD" fxRateToBase="1" assetCategory="STK" symbol="VOO" description="VANGUARD S&amp;P 500 ETF" position="20" markPrice="550" positionValue="11000" costBasisMoney="9000" fifoPnlUnrealized="2000" levelOfDetail="SUMMARY" />
<OpenPosition accountId="U1234567" currency="USD" fxRateToBase="1" assetCategory="STK" symbol="VOO" description="VANGUARD S&amp;P 500 ETF" position="20" markPrice="550" positionValue="11000" costBasisMoney="9000" fifoPnlUnrealized="2000" levelOfDetail="LOT" />
<OpenPosition accountId="U1234567" currency="EUR" fxRateToBase="1.1" assetCategory="STK" symbol="CSPX" description="ISHARES CORE S&amp;P 500" position="10" markPrice="818.18" positionValue="8181.8" costBasisMoney="7272.7" fifoPnlUnrealized="909.1" levelOfDetail="SUMMARY" />
</OpenPositions>
</FlexStatement>
</FlexStatements>
</FlexQueryResponse>`;

test('ibkr: a Flex report into positions (summary rows only), cash and net asset value', () => {
  const f = parseFlex(REPORT);
  assert.equal(f.account, 'U1234567');
  assert.equal(f.base, 'USD');
  assert.equal(f.asOf, '2026-11-20');
  assert.equal(f.nav, 20500.5); // the last day
  assert.equal(f.cash, 500.5);
  assert.deepEqual(f.positions.map((p) => [p.symbol, p.name, p.quantity, Math.round(p.value), Math.round(p.gain)]), [['VOO', 'VANGUARD S&P 500 ETF', 20, 11000, 2000], ['CSPX', 'ISHARES CORE S&P 500', 10, 9000, 1000]]);
  const p = toPortfolio(f, 3.5);
  assert.equal(p.total, 71751.75);
  assert.equal(Math.round(p.gain), 10500);
  assert.equal(p.cash, 1751.75);
  assert.equal(p.holdings[0].value, 38500);
});

function fakeIbkr(steps) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url.replace(/t=[^&]+/, 't=***'));
    const body = steps.shift();
    return { ok: true, text: async () => body };
  };
  fn.calls = calls;
  return fn;
}
const sent = '<FlexStatementResponse timestamp="x"><Status>Success</Status><ReferenceCode>987654</ReferenceCode><Url>https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/GetStatement</Url></FlexStatementResponse>';
const pending = '<FlexStatementResponse><Status>Warn</Status><ErrorCode>1019</ErrorCode><ErrorMessage>Statement generation in progress. Please try again shortly.</ErrorMessage></FlexStatementResponse>';

test('ibkr: asks for the report, waits while IBKR prepares it, then reads it', async () => {
  const f = fakeIbkr([sent, pending, REPORT]);
  const xml = await fetchFlex('secret-token', '123456', { fetchImpl: f, wait: async () => {} });
  assert.match(xml, /FlexQueryResponse/);
  assert.match(f.calls[0], /SendRequest\?t=\*\*\*&q=123456&v=3/);
  assert.match(f.calls[1], /GetStatement\?t=\*\*\*&q=987654&v=3/);
  assert.equal(f.calls.length, 3);
});

test('ibkr: IBKR errors explained, and the token never shows in the message', async () => {
  const bad = '<FlexStatementResponse><Status>Fail</Status><ErrorCode>1015</ErrorCode><ErrorMessage>Token is invalid.</ErrorMessage></FlexStatementResponse>';
  const r = await ibkrScrape({ token: 'secret-token', queryId: '123456' }, { toIls: async () => 3.5, fetchImpl: fakeIbkr([bad]), wait: async () => {} });
  assert.equal(r.success, false);
  assert.match(r.errorMessage, /rejected the Flex token/);
  assert.doesNotMatch(r.errorMessage, /secret-token/);
  const ok = await ibkrScrape({ token: 't', queryId: '123456' }, { toIls: async (c) => (c === 'USD' ? 3.5 : 1), fetchImpl: fakeIbkr([sent, REPORT]), wait: async () => {} });
  assert.equal(ok.success, true);
  assert.equal(ok.portfolio.total, 71751.75);
  assert.equal(ok.portfolio.base, 'USD');
});

test('ibkr: daily values from a longer report go into the history in shekels at each day’s rate', async () => {
  const { openDb } = await import('../src/db.js');
  const { saveDailyValues } = await import('../src/savings.js');
  const f = parseFlex(REPORT.replace('reportDate="2026-11-19"', 'reportDate="20261119"'));
  assert.deepEqual(f.history, [{ date: '2026-11-19', total: 19000 }, { date: '2026-11-20', total: 20500.5 }]);
  const db = openDb(':memory:');
  db.prepare("INSERT INTO accounts (id, company, account_number, name, kind, currency) VALUES ('ibkr:portfolio', 'ibkr', 'portfolio', 'IBKR', 'investment', 'ILS')").run();
  db.prepare("INSERT INTO balance_history (account_id, date, balance) VALUES ('ibkr:portfolio', '2026-11-20', 70000)").run(); // a reading already there
  const day = (d) => Date.parse(`${d}T20:00:00Z`) / 1000;
  const fetchImpl = async () => ({ ok: true, json: async () => ({ chart: { result: [{ timestamp: [day('2026-11-18'), day('2026-11-19')], indicators: { quote: [{ close: [3.4, 3.5] }] } }] } }) });
  const n = await saveDailyValues(db, 'ibkr:portfolio', f.history, 'USD', { fetchImpl, now: Date.parse('2026-11-22T12:00:00Z') });
  assert.equal(n, 1);
  assert.deepEqual(db.prepare("SELECT date, balance FROM balance_history WHERE account_id = 'ibkr:portfolio' ORDER BY date").all().map((r) => [r.date, r.balance]), [['2026-11-19', 66500], ['2026-11-20', 70000]]);
});
