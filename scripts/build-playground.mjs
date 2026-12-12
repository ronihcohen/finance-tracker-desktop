// Build a static playground of the app with made-up data, for GitHub Pages.
//
//   node --disable-warning=ExperimentalWarning scripts/build-playground.mjs [outDir]
//
// It fills a throwaway database with a fake household (src/demo.js plus a pension, a brokerage
// account and RSUs), runs the real API against it and records its answers, then copies the page
// with a small stand-in (public/playground.js) that serves those answers in the browser. Nothing
// here comes from real accounts. Needs the network once, for share prices and country price levels.
import express from 'express';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { api } from '../src/api.js';
import { openDb } from '../src/db.js';
import { seedHousehold } from './fake-household.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[2] ?? join(root, 'playground');
const dbFile = join(tmpdir(), `playground-${process.pid}.db`);

// ---------- a fake household ----------
const db = openDb(dbFile);
await seedHousehold(db);

// ---------- record the API ----------
const env = { COMPANIES: 'beinleumi,visaCal', BEINLEUMI_USERNAME: 'demo', BEINLEUMI_PASSWORD: 'demo', VISACAL_ID: '000000018', VISACAL_LAST4: '0000', SYNC_CRON: '23 6,18 * * *', PUBLIC_ORIGIN: 'https://example.org' };
const app = express();
app.use(express.json());
app.use('/api', api(db, env, null));
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}/api`;
const rec = {};
const get = async (path) => {
  const r = await fetch(base + path);
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  rec[path] = await r.json();
  return rec[path];
};

const ov = await get('/overview');
const months = ov.months;
for (const m of months) {
  for (const avg of [3, 6, 12]) await get(`/overview?avg=${avg}&month=${m}`);
  await get(`/budgets?month=${m}`);
}
await get('/budgets');
await get('/transactions?month=&limit=1000');
for (const p of ['/goals', '/categories', '/accounts', '/rules', '/sync', '/vault', '/holdings', '/portfolios', '/settings/card-month', '/sync/live']) await get(p);
rec['/passkeys'] = { passkeys: [], origin: 'https://example.org', password: false, rpId: 'example.org' }; // sign-in lives outside the API; the playground has none
for (const r of ['3m', '1y', 'all']) await get(`/savings?range=${r}`);
for (let e = 0; e <= 5000; e += 100) await get(`/debts?extra=${e}`);
await get('/debts');
// The retire plan: the defaults, and each option changed on its own.
const retire = ['', 'avg=3', 'avg=6', 'pensionAge=62', 'pensionAge=64', 'pensionAge=67', 'until=90', 'until=100', 'ret=0.02', 'ret=0.04', 'ret=0.05', 'bl=0',
  'rsu=need', 'rsu=31', 'rsu=35', 'rsu=all', ...['PT', 'GR', 'ES', 'IT', 'CY', 'CZ', 'GE', 'TH', 'VN', 'MX', 'US', 'GB', 'DE', 'FR', 'JP', 'CA', 'AU', 'NL'].map((c) => `place=${c}`)];
for (const q of retire) await get(`/retire${q ? `?${q}` : ''}`);
for (const mode of ['bonds', 'keepIbkr']) { await get(`/retire?sellMode=${mode}`); rec[`/retire?sellMode=${mode}`].__sellMode = mode; }
await get('/retire?sellMode=tax'); // back to the default order
server.close();
rmSync(dbFile, { force: true });

// ---------- the static site ----------
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(root, 'public'), out, { recursive: true });
mkdirSync(join(out, 'vendor'), { recursive: true });
cpSync(join(root, 'node_modules/chart.js/dist/chart.umd.min.js'), join(out, 'vendor/chart.js'));
cpSync(join(root, 'scripts/playground.js'), join(out, 'playground.js'));
// Module imports by absolute path would miss under /<repo>/.
const appJs = readFileSync(join(out, 'app.js'), 'utf8').replace("from '/webauthn-client.js'", "from './webauthn-client.js'").replace("from '/spend-max.js'", "from './spend-max.js'");
if (appJs.includes("from '/")) throw new Error('app.js still imports by absolute path');
writeFileSync(join(out, 'app.js'), appJs);
writeFileSync(join(out, 'playground-data.js'), `window.__PLAYGROUND__ = ${JSON.stringify({ built: new Date().toISOString(), today: ov.month, rec })};\n`);
// Paths relative to wherever the site is served from (GitHub Pages serves it under /<repo>/).
let html = readFileSync(join(out, 'index.html'), 'utf8');
html = html.replace(/(href|src)="\/(?!\/)/g, '$1="./')
  .replace('<script src="./app.js" type="module"></script>', '<script src="./playground-data.js"></script>\n  <script src="./playground.js"></script>\n  <script src="./app.js" type="module"></script>');
if (!html.includes('playground.js')) throw new Error('could not add the playground scripts to index.html');
writeFileSync(join(out, 'index.html'), html);
const manifest = JSON.parse(readFileSync(join(out, 'manifest.webmanifest'), 'utf8'));
manifest.start_url = './';
manifest.scope = './';
manifest.name = `${manifest.name ?? 'Finance'} · playground`;
for (const i of manifest.icons ?? []) i.src = i.src.replace(/^\//, './');
writeFileSync(join(out, 'manifest.webmanifest'), JSON.stringify(manifest, null, 2));
rmSync(join(out, 'login.html'), { force: true });
rmSync(join(out, 'login.js'), { force: true });
writeFileSync(join(out, '.nojekyll'), '');
const size = readFileSync(join(out, 'playground-data.js')).length;
console.log(`playground: ${Object.keys(rec).length} recorded answers (${Math.round(size / 1024)} KB) → ${out}`);
