// Stands in for the server in the static playground: answers /api from answers recorded with
// made-up data (playground-data.js), and politely refuses anything that would save or sync.
(() => {
  const PG = window.__PLAYGROUND__;
  const rec = PG.rec;
  const realFetch = window.fetch.bind(window);
  const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

  // A small banner that says what this is, and a note when something can't be saved.
  const style = document.createElement('style');
  style.textContent = `#pg-bar{position:fixed;z-index:50;left:50%;transform:translateX(-50%);top:calc(8px + env(safe-area-inset-top,0px));
    background:#1e293b;color:#fff;font:600 12px system-ui,sans-serif;padding:6px 12px;border-radius:99px;box-shadow:0 4px 14px rgba(0,0,0,.2);
    display:flex;gap:10px;align-items:center;white-space:nowrap;max-width:calc(100vw - 24px);overflow:hidden;text-overflow:ellipsis}
    main::before{content:'';display:block;height:34px} #pg-bar a{color:#7dd3fc} #pg-note{position:fixed;z-index:51;left:50%;transform:translateX(-50%);bottom:calc(90px + env(safe-area-inset-bottom,0px));
    background:#0f766e;color:#fff;font:500 13px system-ui,sans-serif;padding:10px 14px;border-radius:12px;box-shadow:0 6px 20px rgba(0,0,0,.2);
    max-width:min(420px,calc(100vw - 32px));opacity:0;transition:opacity .2s;pointer-events:none} #pg-note.on{opacity:1}`;
  document.head.appendChild(style);
  addEventListener('DOMContentLoaded', () => {
    const bar = document.createElement('div');
    bar.id = 'pg-bar';
    bar.innerHTML = '🧪 Playground · made-up data · <a href="https://github.com/ronihcohen/israeli-finance-tracker" target="_blank" rel="noopener">get it on GitHub</a>';
    document.body.appendChild(bar);
  });
  // Links straight to the server (CSV export, sync screenshots) have nothing behind them here.
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href*="/api/"]');
    if (a) { e.preventDefault(); note('Not in the playground: there’s no server behind it. Run it yourself to export your own data.'); }
  }, true);
  let noteTimer;
  const note = (text) => {
    let n = document.getElementById('pg-note');
    if (!n) { n = document.createElement('div'); n.id = 'pg-note'; document.body.appendChild(n); }
    n.textContent = text;
    n.classList.add('on');
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => n.classList.remove('on'), 3200);
  };
  const READ_ONLY = 'This is a playground with made-up data: changes aren’t saved. Run it yourself to use your own accounts.';

  // ---------- transactions, filtered and sorted here like the server does ----------
  const allTx = rec['/transactions?month=&limit=1000'].rows;
  function transactions(q) {
    let rows = allTx.filter((t) => (!q.month || t.month === q.month)
      && (!q.category || (q.category === 'none' ? t.category_source === 'default' : String(t.eff_category_id) === q.category))
      && (!q.kind || t.category_kind === q.kind) && (!q.account || t.account_id === q.account)
      && (!q.q || [t.description, t.memo, t.note].some((x) => String(x ?? '').toLowerCase().includes(q.q.toLowerCase()))));
    const m = /^(-?)(\w+)$/.exec(q.sort ?? '');
    const key = { date: 'date', amount: 'amount', description: 'description', account: 'account_name', category: 'category' }[m?.[2]];
    const dir = key ? (m[1] ? -1 : 1) : -1;
    rows = [...rows].sort((a, b) => {
      const x = key ? a[key] : a.date; const y = key ? b[key] : b.date;
      const c = typeof x === 'number' ? x - y : String(x ?? '').localeCompare(String(y ?? ''), 'he');
      return c * dir || String(b.date).localeCompare(String(a.date));
    });
    const sum = (f) => Math.round(rows.filter(f).reduce((s, t) => s + t.amount, 0) * 100) / 100;
    const net = sum((t) => t.category_kind !== 'transfer');
    return { rows: rows.slice(0, Number(q.limit) || 200), count: rows.length, total: q.kind === 'transfer' ? sum(() => true) : net,
      income: sum((t) => t.category_kind === 'income'), spent: sum((t) => t.category_kind === 'expense' || t.category_kind == null),
      transfers: sum((t) => t.category_kind === 'transfer'), all: sum(() => true) };
  }

  // ---------- the retire plan: the defaults, or one option changed ----------
  const RETIRE_DEFAULTS = { avg: '12', monthly: '', pensionAge: '60', until: '95', ret: '0.03', bl: '1', place: 'IL', apt: 'rent', rsu: '' };
  const RETIRE_WRITES = ['birth', 'keysDate', 'lotteryDate', 'incomes', 'aptRent', 'aptPrice', 'aptUpkeep', 'aptSetup', 'sellIds'];
  function retire(q) {
    if (RETIRE_WRITES.some((k) => q[k] !== undefined)) { note(READ_ONLY); return rec['/retire']; }
    if (q.sellMode) return rec[`/retire?sellMode=${q.sellMode}`] ?? (note(READ_ONLY), rec['/retire']);
    const changed = Object.entries(q).filter(([k, v]) => k in RETIRE_DEFAULTS && String(v) !== RETIRE_DEFAULTS[k] && !(k === 'rsu' && v === ''));
    if (!changed.length) return rec['/retire'];
    if (changed.length === 1) {
      const hit = rec[`/retire?${changed[0][0]}=${changed[0][1]}`];
      if (hit) return hit;
    }
    note('The playground recalculates one option at a time, and a few countries. Run it yourself to try any mix.');
    const last = changed.at(-1);
    return rec[`/retire?${last[0]}=${last[1]}`] ?? rec['/retire'];
  }

  function answer(path, q) {
    if (path === '/transactions') return transactions(q);
    if (path === '/overview') {
      const month = q.month || PG.today;
      const avg = ['3', '6', '12'].includes(q.avg) ? q.avg : '3';
      return rec[`/overview?avg=${avg}&month=${month}`] ?? rec['/overview'];
    }
    if (path === '/budgets') return rec[`/budgets?month=${q.month}`] ?? rec['/budgets'];
    if (path === '/debts') {
      const e = Math.min(5000, Math.max(0, Math.round((Number(q.extra) || 0) / 100) * 100));
      return rec[`/debts?extra=${e}`] ?? rec['/debts'];
    }
    if (path === '/savings') return rec[`/savings?range=${q.range ?? '1y'}`] ?? rec['/savings?range=1y'];
    if (path === '/retire') return retire(q);
    return rec[path];
  }

  window.fetch = (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    const at = url.pathname.search(/\/(api|auth)\//);
    if (at === -1) return realFetch(input, init);
    const path = url.pathname.slice(at);
    const method = (init.method ?? 'GET').toUpperCase();
    if (path.startsWith('/auth/')) return path === '/auth/config' ? json({ required: false, passkeys: 0 }) : json({ ok: true });
    const apiPath = path.slice(4); // after /api
    if (method !== 'GET') {
      if (apiPath === '/sync') return json({ error: 'Syncing is off in the playground: it has no bank logins. Run it yourself to connect your banks.' }, 409);
      note(READ_ONLY);
      return json({ ok: true, moved: 0, recategorized: 0, mode: 'billing' });
    }
    const q = Object.fromEntries(url.searchParams);
    const body = answer(apiPath, q);
    if (body === undefined) { note(READ_ONLY); return json({ error: 'Not available in the playground' }, 404); }
    return json(structuredClone(body));
  };
})();
