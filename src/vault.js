// Encrypted store for bank logins, unlockable with a passphrase or a passkey.
//
// Envelope encryption: a random 256-bit data key encrypts the logins (AES-256-GCM). The data key
// is itself stored encrypted ("wrapped") once per way of unlocking:
//   - passphrase: key-encryption key from scrypt(passphrase)
//   - each passkey: key-encryption key from HKDF(WebAuthn PRF output). The PRF output is a
//     secret only that authenticator can compute (it never leaves the device except to unlock).
// Nothing that can decrypt the file is ever written to disk. GCM makes a wrong key or a
// tampered file fail loudly.
//
// File (v2): { v: 2, data: box, wraps: { passphrase?: { kdf, ...box }, passkeys: { [credId]: box } } }
// The passphrase is optional: a vault can be unlockable by passkeys only.
// where box = { iv, tag, ct } in base64. v1 files (passphrase key used directly) are upgraded on unlock.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scrypt as scryptCb } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
const KDF = { N: 2 ** 16, r: 8, p: 1 }; // 64 MiB, ~0.3 s on a Pi 5
const MIN_PASSPHRASE = 10;

/** The PRF input. It needn't be secret: the output is keyed by a secret inside each passkey. */
export const PRF_SALT = createHash('sha256').update('finance-tracker vault prf v1').digest();

export class Vault {
  #dk = null; // data key
  #secrets = null;
  #failures = 0;
  #lockedUntil = 0;
  #onUnlock = [];
  /** Why it's locked: 'start' (the app started, nobody unlocked yet) or 'manual' (Lock now), and since when. */
  lockedBy = 'start';
  lockedAt = new Date().toISOString();

  constructor(path) {
    this.path = path;
  }

  exists() { return existsSync(this.path); }
  isUnlocked() { return this.#secrets !== null; }
  /** Call fn each time the vault goes from locked to unlocked (e.g. to catch up on missed syncs). */
  onUnlock(fn) { this.#onUnlock.push(fn); }
  #unlocked() { for (const fn of this.#onUnlock) queueMicrotask(() => { try { fn(); } catch (e) { console.error('[vault] onUnlock', e); } }); }
  keys() { return this.#secrets ? Object.keys(this.#secrets).filter((k) => this.#secrets[k]) : []; }
  secrets() { return this.#secrets ? { ...this.#secrets } : {}; }
  /** Credential ids of passkeys that can unlock the vault. */
  passkeyIds() {
    if (!this.exists()) return [];
    const f = this.#read();
    return f.v === 2 ? Object.keys(f.wraps.passkeys ?? {}) : [];
  }

  hasPassphrase() {
    if (!this.exists()) return false;
    const f = this.#read();
    return f.v === 1 || Boolean(f.wraps?.passphrase);
  }

  /** Create a vault that a passkey unlocks (no passphrase). */
  createWithPrf(credId, prfOutput, secrets = {}) {
    if (this.exists()) throw new VaultError('A vault already exists');
    this.#dk = randomBytes(32);
    this.#secrets = clean(secrets);
    this.#write({ v: 2, data: null, wraps: { passkeys: { [credId]: seal(this.#dk, prfKek(prfOutput)) } } });
  }

  /** Add or replace the backup passphrase. Needs the vault unlocked. */
  async setPassphrase(next) {
    checkPassphrase(next);
    this.#needUnlocked();
    const file = this.#read();
    file.wraps.passphrase = await passphraseWrap(next, this.#dk);
    this.#write(file);
  }

  /** Forget everything: for when every way to unlock is lost. */
  reset() {
    this.lock();
    if (this.exists()) unlinkSync(this.path);
  }

  async create(passphrase, secrets = {}) {
    if (this.exists()) throw new VaultError('A vault already exists');
    checkPassphrase(passphrase);
    this.#dk = randomBytes(32);
    this.#secrets = clean(secrets);
    const file = { v: 2, data: null, wraps: { passphrase: await passphraseWrap(passphrase, this.#dk), passkeys: {} } };
    this.#write(file);
  }

  async unlock(passphrase) {
    this.#guard();
    const file = this.#read();
    const pass = String(passphrase ?? '');
    if (file.v === 1) return this.#unlockV1(file, pass);
    const w = file.wraps.passphrase;
    if (!w) throw new VaultError('No backup passphrase is set. Unlock with a passkey', 400);
    const kek = await derive(pass, Buffer.from(w.kdf.salt, 'base64'), w.kdf);
    this.#open(file, () => openBox(w, kek), 'Wrong passphrase');
  }

  /** Unlock with the PRF output a passkey returned for PRF_SALT. */
  unlockWithPrf(credId, prfOutput) {
    this.#guard();
    const file = this.#read();
    const w = file.v === 2 && file.wraps.passkeys?.[credId];
    if (!w) throw new VaultError('This passkey isn’t set up to unlock the logins', 400);
    this.#open(file, () => openBox(w, prfKek(prfOutput)), 'Passkey could not unlock the logins');
  }

  /** Let a passkey unlock the vault from now on. Needs the vault unlocked. */
  addPasskey(credId, prfOutput) {
    this.#needUnlocked();
    const file = this.#read();
    file.wraps.passkeys = { ...file.wraps.passkeys, [credId]: seal(this.#dk, prfKek(prfOutput)) };
    this.#write(file);
  }

  removePasskey(credId) {
    if (!this.exists()) return;
    const file = this.#read();
    if (file.v !== 2 || !file.wraps.passkeys?.[credId]) return;
    if (!file.wraps.passphrase && Object.keys(file.wraps.passkeys).length === 1) {
      throw new VaultError('This is the only passkey that can unlock the bank logins. Add another one or a backup passphrase first', 409);
    }
    delete file.wraps.passkeys[credId];
    writeAtomic(this.path, file);
  }

  lock() {
    if (this.isUnlocked()) { this.lockedBy = 'manual'; this.lockedAt = new Date().toISOString(); }
    this.#dk?.fill(0);
    this.#dk = null;
    this.#secrets = null;
  }

  /** Merge in new values; an empty string deletes a key, undefined leaves it alone. */
  update(changes) {
    this.#needUnlocked();
    for (const [k, v] of Object.entries(changes)) {
      if (v === undefined || v === null) continue;
      if (v === '') delete this.#secrets[k];
      else this.#secrets[k] = String(v);
    }
    this.#write(this.#read());
  }

  async changePassphrase(current, next) {
    checkPassphrase(next);
    await this.unlock(current);
    const file = this.#read();
    file.wraps.passphrase = await passphraseWrap(next, this.#dk);
    this.#write(file);
  }

  // --- internals ---
  #guard() {
    if (!this.exists()) throw new VaultError('No vault yet');
    if (Date.now() < this.#lockedUntil) throw new VaultError(`Too many failed attempts. Try again in ${Math.ceil((this.#lockedUntil - Date.now()) / 1000)} s`, 429);
  }
  #needUnlocked() { if (!this.isUnlocked()) throw new VaultError('Vault is locked', 423); }
  #fail(message) {
    this.#failures++;
    if (this.#failures >= 5) this.#lockedUntil = Date.now() + 60_000 * 2 ** Math.min(6, this.#failures - 5);
    throw new VaultError(message, 403);
  }
  #open(file, getDk, failMessage) {
    let dk;
    try { dk = getDk(); } catch { this.#fail(failMessage); }
    this.#failures = 0;
    this.#dk = dk;
    const was = this.isUnlocked();
    this.#secrets = JSON.parse(openBox(file.data, dk).toString('utf8'));
    if (!was) this.#unlocked();
  }
  async #unlockV1(file, pass) {
    const key = await derive(pass, Buffer.from(file.kdf.salt, 'base64'), file.kdf);
    let plain;
    try { plain = openBox(file, key); } catch { this.#fail('Wrong passphrase'); }
    this.#failures = 0;
    const was = this.isUnlocked();
    this.#secrets = JSON.parse(plain.toString('utf8'));
    if (!was) this.#unlocked();
    this.#dk = randomBytes(32);
    this.#write({ v: 2, data: null, wraps: { passphrase: await passphraseWrap(pass, this.#dk), passkeys: {} } });
  }
  #read() { return JSON.parse(readFileSync(this.path, 'utf8')); }
  #write(file) {
    file.data = seal(Buffer.from(JSON.stringify(this.#secrets), 'utf8'), this.#dk);
    writeAtomic(this.path, file);
  }
}

export class VaultError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function seal(plain, key) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}

function openBox(box, key) {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  d.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(box.ct, 'base64')), d.final()]);
}

async function passphraseWrap(passphrase, dk) {
  const salt = randomBytes(16);
  const kek = await derive(passphrase, salt, KDF);
  return { kdf: { ...KDF, salt: salt.toString('base64') }, ...seal(dk, kek) };
}

function prfKek(prfOutput) {
  const ikm = Buffer.from(prfOutput);
  if (ikm.length < 32) throw new VaultError('Bad PRF output');
  return Buffer.from(hkdfSync('sha256', ikm, Buffer.alloc(0), 'finance-tracker vault kek', 32));
}

function writeAtomic(path, file) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(file, null, 1), { mode: 0o600 });
  renameSync(tmp, path);
}

function checkPassphrase(p) {
  if (typeof p !== 'string' || p.length < MIN_PASSPHRASE) throw new VaultError(`Passphrase must be at least ${MIN_PASSPHRASE} characters`);
}

function derive(passphrase, salt, { N, r, p }) {
  return scrypt(passphrase.normalize('NFC'), salt, 32, { N, r, p, maxmem: 256 * N * r });
}

const clean = (o) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)]));
