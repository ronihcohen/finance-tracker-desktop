import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { openDb, getSetting } from '../src/db.js';
import { createApp } from '../src/server.js';
import { Vault } from '../src/vault.js';
import { DEVICE_ID } from '../src/start.js';
import { browserPath, setBrowserProvider } from '../src/browser-path.js';

const token = randomBytes(32).toString('base64url');

async function withApp(env, fn) {
  const db = openDb(':memory:');
  const srv = createApp(db, env, null, { desktop: { token } }).listen(0);
  try { await fn(`http://127.0.0.1:${srv.address().port}`, db); } finally { srv.close(); }
}

test('desktop: only the window holding the launch token gets in', async () => {
  await withApp({ COMPANIES: '' }, async (base) => {
    assert.equal((await fetch(`${base}/api/overview`)).status, 401, 'no cookie: shut out');
    assert.equal((await fetch(`${base}/api/overview`, { headers: { cookie: `ft_session=${randomBytes(32).toString('base64url')}` } })).status, 401, 'wrong token');
    const cookie = `ft_session=${token}`;
    assert.equal((await fetch(`${base}/api/overview`, { headers: { cookie } })).status, 200);
    const cfg = await (await fetch(`${base}/auth/config`, { headers: { cookie } })).json();
    assert.equal(cfg.desktop, true);
    assert.equal(cfg.signedIn, true);
  });
});

test('desktop: connections are picked in the app and saved', async () => {
  const env = { COMPANIES: '' };
  await withApp(env, async (base, db) => {
    const h = { cookie: `ft_session=${token}`, 'content-type': 'application/json' };
    const av = await (await fetch(`${base}/api/connections/available`, { headers: h })).json();
    assert.deepEqual(av.configured, []);
    assert.ok(av.available.some((a) => a.type === 'hapoalim'));
    assert.ok(!av.available.some((a) => a.type === 'oneZero'), 'One Zero needs a flow the app lacks');
    const put = (companies) => fetch(`${base}/api/connections`, { method: 'PUT', headers: h, body: JSON.stringify({ companies }) });
    assert.equal((await put(['hapoalim', 'isracard', 'hapoalim'])).status, 200);
    assert.equal(env.COMPANIES, 'hapoalim,isracard');
    assert.deepEqual(getSetting(db, 'companies'), ['hapoalim', 'isracard']);
    const sync = await (await fetch(`${base}/api/sync`, { headers: h })).json();
    assert.deepEqual(sync.companies.map((c) => c.company), ['hapoalim', 'isracard']);
    assert.deepEqual(sync.companies[1].fields.map((f) => f.key), ['ISRACARD_ID', 'ISRACARD_CARD6DIGITS', 'ISRACARD_PASSWORD']);
    assert.equal((await put(['nope'])).status, 400);
    assert.equal((await put(['visaCal@a@b'])).status, 400);
    assert.equal((await put('hapoalim')).status, 400);
  });
});

test('desktop: the device key creates and reopens the vault, nothing else does', async () => {
  const path = `${mkdtempSync(`${tmpdir()}/vault-`)}/vault.json`;
  const key = randomBytes(32);
  const v = new Vault(path);
  v.createWithPrf(DEVICE_ID, key, {});
  v.update({ HAPOALIM_USERCODE: 'someone' });
  const again = new Vault(path);
  assert.throws(() => again.unlockWithPrf(DEVICE_ID, randomBytes(32)));
  again.unlockWithPrf(DEVICE_ID, key);
  assert.equal(again.secrets().HAPOALIM_USERCODE, 'someone');
});

test('browser path: a provider (desktop) wins over the env default', async () => {
  setBrowserProvider(async () => '/opt/some/chrome');
  assert.equal(await browserPath(), '/opt/some/chrome');
  setBrowserProvider(null);
});
