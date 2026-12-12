import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.js';
import { createApp } from '../src/server.js';
import { Vault } from '../src/vault.js';
import { Challenges, verifyAssertion, verifyRegistration } from '../src/webauthn.js';

const ORIGIN = 'https://my-server.example.ts.net:10000';
const RP = 'my-server.example.ts.net';
const b64u = (b) => Buffer.from(b).toString('base64url');
const sha = (b) => createHash('sha256').update(b).digest();

/** A software passkey: P-256 key, user-verifying, with a per-credential PRF secret. */
function authenticator({ rpId = RP, origin = ORIGIN, uv = true } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const credId = randomBytes(16);
  const prfSecret = randomBytes(32);
  const jwk = publicKey.export({ format: 'jwk' });
  const flags = (at) => 0x01 | (uv ? 0x04 : 0) | (at ? 0x40 : 0);
  const cd = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin }));
  return {
    id: b64u(credId),
    prf: (salt) => b64u(createHash('sha256').update(prfSecret).update(Buffer.from(salt, 'base64url')).digest()),
    create(challenge) {
      // COSE EC2 key: {1:2, 3:-7, -1:1, -2:x, -3:y}
      const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), Buffer.from(jwk.x, 'base64url'), Buffer.from([0x22, 0x58, 0x20]), Buffer.from(jwk.y, 'base64url')]);
      const len = Buffer.alloc(2); len.writeUInt16BE(credId.length);
      const ad = Buffer.concat([sha(Buffer.from(rpId)), Buffer.from([flags(true), 0, 0, 0, 0]), Buffer.alloc(16), len, credId, cose]);
      return { id: b64u(credId), clientDataJSON: b64u(cd('webauthn.create', challenge)), authenticatorData: b64u(ad), publicKey: b64u(publicKey.export({ format: 'der', type: 'spki' })), publicKeyAlgorithm: -7 };
    },
    get(challenge, count = 0) {
      const c = Buffer.alloc(4); c.writeUInt32BE(count);
      const ad = Buffer.concat([sha(Buffer.from(rpId)), Buffer.from([flags(false)]), c]);
      const cdj = cd('webauthn.get', challenge);
      return { id: b64u(credId), clientDataJSON: b64u(cdj), authenticatorData: b64u(ad), signature: b64u(sign('sha256', Buffer.concat([ad, sha(cdj)]), privateKey)) };
    },
  };
}

test('webauthn: registration + assertion verify; tampering, wrong origin, no UV, replay rejected', () => {
  const challenges = new Challenges();
  const rp = { rpId: RP, origin: ORIGIN, challenges };
  const a = authenticator();
  const reg = verifyRegistration(a.create(challenges.issue('webauthn.create')), rp);
  assert.equal(reg.credId, a.id);
  const cred = { publicKey: reg.publicKey, alg: reg.alg, sign_count: 0 };

  const ch = challenges.issue('webauthn.get');
  const assertion = a.get(ch);
  assert.equal(verifyAssertion(assertion, cred, rp), 0);
  assert.throws(() => verifyAssertion(assertion, cred, rp), /challenge/, 'replay');

  const bad = a.get(challenges.issue('webauthn.get'));
  const sig = Buffer.from(bad.signature, 'base64url'); sig[sig.length - 1] ^= 1;
  assert.throws(() => verifyAssertion({ ...bad, signature: b64u(sig) }, cred, rp), /signature/);

  const evil = authenticator({ origin: 'https://evil.example' });
  assert.throws(() => verifyRegistration(evil.create(challenges.issue('webauthn.create')), rp), /origin/);
  const phish = authenticator({ rpId: 'evil.example' });
  assert.throws(() => verifyRegistration(phish.create(challenges.issue('webauthn.create')), rp), /relying party/);
  const noUv = authenticator({ uv: false });
  assert.throws(() => verifyRegistration(noUv.create(challenges.issue('webauthn.create')), rp), /not verified/);

  // A key that isn't the one in the signed authenticator data.
  const other = authenticator();
  const r = a.create(challenges.issue('webauthn.create'));
  assert.throws(() => verifyRegistration({ ...r, publicKey: other.create('x').publicKey }, rp), /does not match/);

  // Counter must go up for authenticators that use one.
  const counted = { ...cred, sign_count: 5 };
  assert.throws(() => verifyAssertion(a.get(challenges.issue('webauthn.get'), 5), counted, rp), /counter/);
  assert.equal(verifyAssertion(a.get(challenges.issue('webauthn.get'), 6), counted, rp), 6);
});

test('vault: passkey PRF unlocks; passphrase still works; v1 file upgrades', async () => {
  const dir = mkdtempSync(`${tmpdir()}/vault-`);
  const v = new Vault(`${dir}/v.json`);
  await v.create('a long passphrase', { BEINLEUMI_PASSWORD: 'topsecret' });
  const prf = randomBytes(32);
  v.addPasskey('cred1', prf);
  v.lock();
  assert.throws(() => v.unlockWithPrf('cred1', randomBytes(32)), /could not unlock/);
  assert.throws(() => v.unlockWithPrf('cred2', prf), /isn’t set up/);
  v.unlockWithPrf('cred1', prf);
  assert.equal(v.secrets().BEINLEUMI_PASSWORD, 'topsecret');
  v.update({ VISACAL_PASSWORD: 'x2' });
  v.lock();
  await v.unlock('a long passphrase');
  assert.equal(v.secrets().VISACAL_PASSWORD, 'x2');
  assert.ok(!readFileSync(`${dir}/v.json`, 'utf8').includes('topsecret'));
  v.removePasskey('cred1');
  assert.deepEqual(v.passkeyIds(), []);
});

test('http: register passkey, sign in with it, vault unlocks in the same step', async () => {
  const dir = mkdtempSync(`${tmpdir()}/vault-`);
  const db = openDb(':memory:');
  const vault = new Vault(`${dir}/v.json`);
  const env = { PUBLIC_ORIGIN: ORIGIN };
  const srv = createApp(db, env, vault).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const j = async (path, body, cookie) => {
    const res = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null), cookie: res.headers.get('set-cookie')?.split(';')[0] };
  };
  try {
    // Fresh install: no sign-in method yet, so it's open; set up vault and a passkey.
    assert.equal((await j('/api/overview')).status, 200);
    assert.equal((await j('/api/vault/setup', { passphrase: 'a long passphrase' })).status, 201);
    const a = authenticator();
    const ro = (await j('/api/passkeys/register/options', {})).body;
    assert.equal(ro.rp.id, RP);
    const reg = await j('/api/passkeys/register', { name: 'iPhone', credential: a.create(ro.challenge) });
    assert.equal(reg.status, 201);
    assert.ok(reg.cookie, 'registering the first passkey signs you in');
    // Enroll it for vault unlock (needs PRF from a fresh assertion).
    let lo = (await j('/auth/login/options', {})).body;
    assert.equal((await j(`/api/passkeys/${a.id}/vault`, { credential: a.get(lo.challenge), prf: a.prf(lo.prfSalt) }, reg.cookie)).body.ok, true);

    // Now sign-in is required.
    assert.equal((await j('/api/overview')).status, 401);
    vault.lock(); // like a restart
    lo = (await j('/auth/login/options', {})).body;
    const login = await j('/auth/login', { credential: a.get(lo.challenge), prf: a.prf(lo.prfSalt) });
    assert.equal(login.status, 200);
    assert.equal(login.body.vaultUnlocked, true);
    assert.equal(vault.isUnlocked(), true);
    assert.equal((await j('/api/overview', undefined, login.cookie)).status, 200);
    assert.equal((await j('/api/passkeys', undefined, login.cookie)).body.passkeys[0].unlocksVault, true);

    // Wrong passkey / forged session rejected; can't delete the only sign-in method.
    const stranger = authenticator();
    lo = (await j('/auth/login/options', {})).body;
    assert.equal((await j('/auth/login', { credential: stranger.get(lo.challenge) })).status, 403);
    assert.equal((await j('/api/overview', undefined, 'ft_session=' + 'A'.repeat(43))).status, 401);
    const del = await fetch(`${base}/api/passkeys/${a.id}`, { method: 'DELETE', headers: { cookie: login.cookie } });
    assert.equal(del.status, 409);

    // Logout ends the session.
    await j('/auth/logout', {}, login.cookie);
    assert.equal((await j('/api/overview', undefined, login.cookie)).status, 401);
  } finally {
    srv.close();
  }
});

test('vault: passkey-only (no passphrase), backup passphrase later, last-unlock guard, reset', async () => {
  const dir = mkdtempSync(`${tmpdir()}/vault-`);
  const v = new Vault(`${dir}/v.json`);
  const prf = randomBytes(32);
  v.createWithPrf('c1', prf, { VISACAL_PASSWORD: 'calpw' });
  assert.equal(v.hasPassphrase(), false);
  v.lock();
  await assert.rejects(v.unlock('anything at all'), /No backup passphrase/);
  assert.throws(() => v.removePasskey('c1'), /only passkey/);
  v.unlockWithPrf('c1', prf);
  await v.setPassphrase('backup passphrase!');
  v.removePasskey('c1'); // fine now: the passphrase can still unlock
  v.lock();
  await v.unlock('backup passphrase!');
  assert.equal(v.secrets().VISACAL_PASSWORD, 'calpw');
  v.reset();
  assert.equal(v.exists(), false);
  assert.equal(v.isUnlocked(), false);
});

test('http: encrypt logins with a passkey, no passphrase involved', async () => {
  const dir = mkdtempSync(`${tmpdir()}/vault-`);
  const db = openDb(':memory:');
  const vault = new Vault(`${dir}/v.json`);
  const srv = createApp(db, { PUBLIC_ORIGIN: ORIGIN, COMPANIES: 'beinleumi,visaCal' }, vault).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const j = async (path, body, cookie) => {
    const res = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null), cookie: res.headers.get('set-cookie')?.split(';')[0] };
  };
  try {
    const a = authenticator();
    const ro = (await j('/api/passkeys/register/options', {})).body;
    const { cookie } = await j('/api/passkeys/register', { name: 'iPhone', credential: a.create(ro.challenge) });
    let lo = (await j('/auth/login/options', {})).body;
    const setup = await j('/api/vault/setup-passkey', { credential: a.get(lo.challenge), prf: a.prf(lo.prfSalt), logins: { BEINLEUMI_USERNAME: 'someone', BEINLEUMI_PASSWORD: 'pw', EVIL_KEY: 'x' } }, cookie);
    assert.equal(setup.status, 201);
    const st = (await j('/api/vault', undefined, cookie)).body;
    assert.deepEqual([st.hasPassphrase, st.passkeys, st.keys.sort()], [false, 1, ['BEINLEUMI_PASSWORD', 'BEINLEUMI_USERNAME']], 'unknown keys dropped');
    vault.lock();
    lo = (await j('/auth/login/options', {})).body;
    assert.equal((await j('/auth/login', { credential: a.get(lo.challenge), prf: a.prf(lo.prfSalt) })).body.vaultUnlocked, true);
    // Can't remove the only passkey that unlocks the vault... (and it's the only sign-in too)
    assert.equal((await fetch(`${base}/api/passkeys/${a.id}`, { method: 'DELETE', headers: { cookie } })).status, 409);
    // Reset needs the explicit confirmation.
    assert.equal((await j('/api/vault/reset', {}, cookie)).status, 400);
    assert.equal((await j('/api/vault/reset', { confirm: 'RESET' }, cookie)).body.exists, false);
  } finally {
    srv.close();
  }
});
