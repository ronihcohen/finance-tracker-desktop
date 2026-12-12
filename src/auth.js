// Sign-in: passkeys (WebAuthn), with APP_PASSWORD as an optional fallback. Sessions live in
// memory, so a restart signs everyone out, and the next passkey sign-in also unlocks the vault.
import express, { Router } from 'express';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Challenges, b64u, fromB64u, verifyAssertion, verifyRegistration } from './webauthn.js';
import { PRF_SALT } from './vault.js';
import { pickLogins } from './logins.js';

const SESSION_DAYS = 30;
const PUBLIC = new Set(['/login.html', '/login.js', '/webauthn-client.js', '/style.css', '/login', '/manifest.webmanifest', '/icon-180.png', '/icon-512.png', '/icon-maskable-512.png']);

export function auth(db, env, vault, { desktop = null } = {}) {
  const origin = env.PUBLIC_ORIGIN || `http://localhost:${env.PORT ?? 8095}`;
  const rpId = new URL(origin).hostname;
  const secure = origin.startsWith('https:');
  const password = env.APP_PASSWORD || null;
  const challenges = new Challenges();
  const sessions = new Map(); // sha256(token) -> expires
  const rp = { rpId, origin, challenges };
  // Desktop app: its window gets this per-launch token as a cookie; nothing else on the machine
  // (another program, a web page) has it, so the local port isn't open to them.
  if (desktop?.token) sessions.set(createHash('sha256').update(desktop.token).digest('hex'), Infinity);

  const passkeyCount = () => db.prepare('SELECT count(*) n FROM passkeys').get().n;
  const required = () => Boolean(desktop?.token) || Boolean(password) || passkeyCount() > 0;
  const hash = (t) => createHash('sha256').update(t).digest('hex');
  const tokenOf = (req) => /(?:^|;\s*)ft_session=([A-Za-z0-9_-]{43})/.exec(req.headers.cookie ?? '')?.[1];
  const signedIn = (req) => {
    const t = tokenOf(req);
    const exp = t && sessions.get(hash(t));
    if (!exp) return false;
    if (exp < Date.now()) { sessions.delete(hash(t)); return false; }
    return true;
  };
  const startSession = (res) => {
    const token = b64u(randomBytes(32));
    sessions.set(hash(token), Date.now() + SESSION_DAYS * 86_400_000);
    res.setHeader('Set-Cookie', `ft_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86_400}${secure ? '; Secure' : ''}`);
  };
  const wrong = (res, msg, status = 400) => res.status(status).json({ error: msg });

  const r = Router();
  r.use(express.json({ limit: '64kb' }));

  // ---- public ----
  r.get('/auth/config', (req, res) => res.json({ desktop: Boolean(desktop), password: Boolean(password), passkeys: passkeyCount(), required: required(), signedIn: !required() || signedIn(req), rpId, origin }));

  // Listing the credentials (rather than an empty list for discoverable ones) is what makes every
  // browser return the PRF output. The ids are random handles, useless without the device.
  r.post('/auth/login/options', (req, res) => res.json({
    challenge: challenges.issue('webauthn.get'), rpId, prfSalt: b64u(PRF_SALT), timeout: 120_000,
    allowCredentials: db.prepare('SELECT id, transports FROM passkeys').all().map((p) => ({ id: p.id, transports: p.transports ? p.transports.split(',') : undefined })),
  }));

  r.post('/auth/login', (req, res) => {
    const c = req.body?.credential ?? {};
    const cred = db.prepare('SELECT * FROM passkeys WHERE id = ?').get(String(c.id ?? ''));
    if (!cred) return wrong(res, 'Unknown passkey. Was it removed?', 403);
    let count;
    try { count = verifyAssertion(c, { publicKey: cred.public_key, alg: cred.alg, sign_count: cred.sign_count }, rp); } catch (e) { return wrong(res, `Passkey rejected: ${e.message}`, 403); }
    db.prepare("UPDATE passkeys SET sign_count = ?, last_used = datetime('now') WHERE id = ?").run(count, cred.id);
    startSession(res);
    let vaultUnlocked = vault?.isUnlocked() ?? false;
    let vaultError = null;
    if (vault?.exists() && !vaultUnlocked && req.body?.prf && vault.passkeyIds().includes(cred.id)) {
      try { vault.unlockWithPrf(cred.id, fromB64u(req.body.prf)); vaultUnlocked = true; } catch (e) { vaultError = e.message; }
    }
    res.json({ ok: true, vaultUnlocked, vaultError });
  });

  r.post('/login', express.urlencoded({ extended: false }), (req, res) => {
    const given = Buffer.from(String(req.body?.password ?? ''));
    const want = Buffer.from(password ?? '');
    if (password && given.length === want.length && timingSafeEqual(given, want)) {
      startSession(res);
      return res.redirect('/');
    }
    res.redirect('/login.html?bad=1');
  });

  r.post('/auth/logout', (req, res) => {
    const t = tokenOf(req);
    if (t) sessions.delete(hash(t));
    res.setHeader('Set-Cookie', `ft_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`);
    res.json({ ok: true });
  });

  // ---- everything below needs a session (once any sign-in method exists) ----
  r.use((req, res, next) => {
    if (PUBLIC.has(req.path) || !required() || signedIn(req)) return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'login required' });
    res.redirect('/login.html');
  });

  r.get('/api/passkeys', (req, res) => {
    const unlocks = new Set(vault?.passkeyIds() ?? []);
    res.json({
      rpId, origin, password: Boolean(password),
      passkeys: db.prepare('SELECT id, name, alg, created_at, last_used FROM passkeys ORDER BY created_at').all().map((p) => ({ ...p, unlocksVault: unlocks.has(p.id) })),
    });
  });

  r.post('/api/passkeys/register/options', (req, res) => {
    res.json({
      challenge: challenges.issue('webauthn.create'),
      rp: { id: rpId, name: 'Finance' },
      user: { id: b64u(createHash('sha256').update(`finance-owner@${rpId}`).digest().subarray(0, 16)), name: 'owner', displayName: 'Finance' },
      excludeCredentials: db.prepare('SELECT id FROM passkeys').all().map((p) => p.id),
      prfSalt: b64u(PRF_SALT),
      timeout: 120_000,
    });
  });

  r.post('/api/passkeys/register', (req, res) => {
    let v;
    try { v = verifyRegistration(req.body?.credential ?? {}, rp); } catch (e) { return wrong(res, `Registration rejected: ${e.message}`); }
    const name = String(req.body?.name ?? '').trim().slice(0, 60) || 'Passkey';
    const transports = Array.isArray(req.body?.credential?.transports) ? req.body.credential.transports.join(',') : null;
    db.prepare('INSERT INTO passkeys (id, public_key, alg, sign_count, name, transports) VALUES (?, ?, ?, ?, ?, ?)').run(v.credId, v.publicKey, v.alg, v.signCount, name, transports);
    // The first passkey turns sign-in on; keep whoever just registered it signed in.
    if (!signedIn(req)) startSession(res);
    res.status(201).json({ id: v.credId });
  });

  // Let a passkey unlock the vault: an assertion with PRF from that passkey, vault unlocked.
  r.post('/api/passkeys/:id/vault', (req, res) => {
    const cred = db.prepare('SELECT * FROM passkeys WHERE id = ?').get(req.params.id);
    if (!cred) return wrong(res, 'unknown passkey', 404);
    if (!vault?.isUnlocked()) return wrong(res, 'Unlock the logins with your passphrase first', 423);
    const c = req.body?.credential ?? {};
    if (c.id !== cred.id) return wrong(res, 'That was a different passkey. Pick the one you are setting up');
    let count;
    try { count = verifyAssertion(c, { publicKey: cred.public_key, alg: cred.alg, sign_count: cred.sign_count }, rp); } catch (e) { return wrong(res, `Passkey rejected: ${e.message}`, 403); }
    if (!req.body?.prf) return wrong(res, 'This passkey can’t unlock the logins: its provider doesn’t support the PRF extension. iCloud Keychain (iOS 18+), Google Password Manager and 1Password do');
    db.prepare("UPDATE passkeys SET sign_count = ?, last_used = datetime('now') WHERE id = ?").run(count, cred.id);
    vault.addPasskey(cred.id, fromB64u(req.body.prf));
    res.json({ ok: true });
  });

  // Create the encrypted vault, unlockable by this passkey (no passphrase needed).
  r.post('/api/vault/setup-passkey', (req, res) => {
    if (!vault) return wrong(res, 'vault not configured');
    if (vault.exists()) return wrong(res, 'The encrypted logins are already set up', 409);
    const c = req.body?.credential ?? {};
    const cred = db.prepare('SELECT * FROM passkeys WHERE id = ?').get(String(c.id ?? ''));
    if (!cred) return wrong(res, 'Unknown passkey', 403);
    let count;
    try { count = verifyAssertion(c, { publicKey: cred.public_key, alg: cred.alg, sign_count: cred.sign_count }, rp); } catch (e) { return wrong(res, `Passkey rejected: ${e.message}`, 403); }
    if (!req.body?.prf) return wrong(res, 'This passkey can’t encrypt the logins: its provider doesn’t support the PRF extension. Use iCloud Keychain (iOS 18+), Google Password Manager or 1Password, or set up with a passphrase');
    db.prepare("UPDATE passkeys SET sign_count = ?, last_used = datetime('now') WHERE id = ?").run(count, cred.id);
    vault.createWithPrf(cred.id, fromB64u(req.body.prf), pickLogins(env, req.body?.logins, { includeEnv: true }));
    res.status(201).json({ ok: true });
  });

  r.patch('/api/passkeys/:id', (req, res) => {
    const name = String(req.body?.name ?? '').trim().slice(0, 60);
    if (!name) return wrong(res, 'name is required');
    db.prepare('UPDATE passkeys SET name = ? WHERE id = ?').run(name, req.params.id).changes ? res.json({ ok: true }) : wrong(res, 'not found', 404);
  });

  r.delete('/api/passkeys/:id', (req, res) => {
    if (!password && passkeyCount() <= 1) return wrong(res, 'This is your only way to sign in. Add another passkey (or set APP_PASSWORD) before removing it', 409);
    if (!db.prepare('SELECT 1 FROM passkeys WHERE id = ?').get(req.params.id)) return wrong(res, 'not found', 404);
    try { vault?.removePasskey(req.params.id); } catch (e) { return wrong(res, e.message, 409); }
    db.prepare('DELETE FROM passkeys WHERE id = ?').run(req.params.id);
    res.status(204).end();
  });

  return r;
}
