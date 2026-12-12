// Interactive Brokers through its Flex Web Service: IBKR's own read-only reporting API.
//
// In the IBKR portal you define a Flex Query (what to report) and generate a Flex Web Service
// token. The token can only download those reports — it can't trade, move money or log in — so
// no 2FA is needed per sync, and it can be limited to this machine's IP and set to expire.
//   1. SendRequest?t=<token>&q=<query id>&v=3  → a reference code
//   2. GetStatement?t=<token>&q=<reference>&v=3 → the report (XML), once IBKR has built it
// The report's Open Positions, Cash Report and Net Asset Value sections become one investment
// account with its holdings, like the FIBI securities portfolio.

const BASE = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService';
const UA = 'finance-tracker/1.0'; // the Flex service asks clients to send a User-Agent
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class IbkrError extends Error {}

// Flex Web Service error codes worth explaining (the rest are passed through).
const CODES = {
  1003: 'IBKR says the statement isn’t available yet — try again later',
  1012: 'The Flex token has expired — generate a new one in IBKR (Settings → Flex Web Service)',
  1013: 'IBKR refused this IP address — add this server’s IP to the token’s allowed IPs, or remove the restriction',
  1014: 'IBKR doesn’t know that Flex query ID',
  1015: 'IBKR rejected the Flex token — check it in the login settings',
  1018: 'Too many requests to IBKR — wait a few minutes',
  1020: 'IBKR found the request invalid (check the token and query ID)',
};

const tag = (xml, name) => xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim() ?? null;

/** Attributes of every <name .../> element: [{ attr: value }]. */
export function elements(xml, name) {
  const out = [];
  for (const m of String(xml).matchAll(new RegExp(`<${name}\\s([^>]*?)/?>`, 'g'))) {
    const attrs = {};
    for (const a of m[1].matchAll(/([\w:]+)=(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = (a[2] ?? a[3]).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'");
    out.push(attrs);
  }
  return out;
}

const num = (v) => (v === undefined || v === '' ? null : Number(v));

/** The parts of a Flex statement the app uses, in the account's base currency. */
export function parseFlex(xml) {
  const stmt = elements(xml, 'FlexStatement')[0] ?? {};
  const info = elements(xml, 'AccountInformation')[0] ?? {};
  // Positions can come per lot as well as per symbol: keep the summary rows when there are any.
  let pos = elements(xml, 'OpenPosition');
  if (pos.some((p) => p.levelOfDetail === 'SUMMARY')) pos = pos.filter((p) => p.levelOfDetail === 'SUMMARY');
  const positions = pos.filter((p) => num(p.position)).map((p) => {
    const fx = num(p.fxRateToBase) ?? 1;
    return {
      symbol: p.symbol, name: p.description || p.symbol, category: p.assetCategory ?? null, currency: p.currency ?? null,
      quantity: num(p.position), price: num(p.markPrice),
      value: (num(p.positionValue) ?? 0) * fx, cost: p.costBasisMoney != null ? num(p.costBasisMoney) * fx : null,
      gain: p.fifoPnlUnrealized != null ? num(p.fifoPnlUnrealized) * fx : null,
    };
  });
  const cashRow = elements(xml, 'CashReportCurrency').find((c) => c.currency === 'BASE_SUMMARY');
  const navRows = elements(xml, 'EquitySummaryByReportDateInBase').filter((r) => r.total != null && r.reportDate);
  const nav = navRows.at(-1);
  // With a longer period (e.g. last 365 days) IBKR lists the account's value for every day.
  const isoDate = (d) => (/^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : String(d).slice(0, 10));
  return {
    account: stmt.accountId ?? info.accountId ?? null, base: info.currency ?? nav?.currency ?? null,
    asOf: stmt.toDate ?? nav?.reportDate ?? null, generated: stmt.whenGenerated ?? null,
    positions, cash: cashRow ? num(cashRow.endingCash) : null, nav: nav ? num(nav.total) : null,
    history: navRows.map((r) => ({ date: isoDate(r.reportDate), total: num(r.total) })).filter((r) => Number.isFinite(r.total)),
  };
}

/** Into the app's portfolio shape (shekels): total, gain, cash and holdings. */
export function toPortfolio(f, ilsPerBase) {
  const k = ilsPerBase;
  const holdings = f.positions.map((p) => ({
    name: p.name, symbol: p.symbol, quantity: p.quantity, currency: p.currency, category: p.category, lastPrice: p.price == null ? null : `${p.price} ${p.currency ?? ''}`.trim(),
    value: Math.round(p.value * k * 100) / 100, gain: p.gain == null ? null : Math.round(p.gain * k), gainPct: p.cost ? Math.round((p.gain / p.cost) * 10000) / 100 : null,
  }));
  const invested = f.positions.reduce((s, p) => s + p.value, 0);
  const cost = f.positions.reduce((s, p) => s + (p.cost ?? 0), 0);
  const gain = f.positions.some((p) => p.gain != null) ? f.positions.reduce((s, p) => s + (p.gain ?? 0), 0) : null;
  const total = f.nav ?? invested + (f.cash ?? 0);
  return {
    total: Math.round(total * k * 100) / 100, gain: gain == null ? null : Math.round(gain * k * 100) / 100,
    gainPct: gain != null && cost ? Math.round((gain / cost) * 100000) / 1000 : null,
    cash: f.cash == null ? null : Math.round(f.cash * k * 100) / 100, asOf: f.asOf, base: f.base, fx: k, account: f.account, holdings,
    history: f.history ?? [], // daily value in the base currency, when the query covers more than a day
  };
}

/** Ask IBKR for the report and wait for it (it can take a few seconds to build). */
export async function fetchFlex(token, queryId, { fetchImpl = fetch, wait = sleep, tries = 12, log = () => {} } = {}) {
  const get = async (url) => {
    const res = await fetchImpl(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new IbkrError(`IBKR answered ${res.status}`);
    return res.text();
  };
  const fail = (xml) => {
    const code = Number(tag(xml, 'ErrorCode'));
    throw new IbkrError(CODES[code] ?? `IBKR: ${tag(xml, 'ErrorMessage') ?? 'request failed'}${code ? ` (${code})` : ''}`);
  };
  const sent = await get(`${BASE}/SendRequest?t=${encodeURIComponent(token)}&q=${encodeURIComponent(queryId)}&v=3`);
  if (tag(sent, 'Status') !== 'Success') fail(sent);
  const ref = tag(sent, 'ReferenceCode');
  const url = tag(sent, 'Url') || `${BASE}/GetStatement`;
  for (let i = 0; i < tries; i++) {
    await wait(i === 0 ? 2000 : Math.min(15_000, 2000 * 2 ** Math.min(i, 3)));
    const body = await get(`${url}?t=${encodeURIComponent(token)}&q=${encodeURIComponent(ref)}&v=3`);
    if (/<FlexQueryResponse/.test(body)) return body;
    const code = Number(tag(body, 'ErrorCode'));
    if (code === 1019 || code === 1009) { log('[ibkr] IBKR is still preparing the report…'); continue; } // being generated
    fail(body);
  }
  throw new IbkrError('IBKR took too long to prepare the report — try again in a few minutes');
}

/** The sync step: report → portfolio in shekels. `toIls(currency)` gives the rate. */
export async function ibkrScrape(creds, { toIls, fetchImpl = fetch, wait, log = () => {}, onProgress = () => {} } = {}) {
  try {
    const token = String(creds.token ?? '').trim();
    const queryId = String(creds.queryId ?? '').replace(/\D/g, '');
    if (!token) throw new IbkrError('Missing the IBKR Flex token');
    if (!queryId) throw new IbkrError('Missing the IBKR Flex query ID');
    onProgress('fetch');
    const xml = await fetchFlex(token, queryId, { fetchImpl, wait, log });
    const f = parseFlex(xml);
    if (!f.positions.length && f.nav == null && f.cash == null) {
      throw new IbkrError('The IBKR report has no positions, cash or net asset value — add those sections to the Flex query');
    }
    const k = f.base ? await toIls(f.base) : 1;
    const p = toPortfolio(f, k);
    log(`[ibkr] ${f.positions.length} position(s), total ${f.nav ?? '—'} ${f.base ?? ''} (₪${Math.round(p.total).toLocaleString('en-US')}) as of ${f.asOf ?? '?'}`);
    return { success: true, accounts: [], portfolio: p };
  } catch (e) {
    return { success: false, errorType: 'GENERIC', errorMessage: e.message };
  }
}
