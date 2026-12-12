// Minimal WebAuthn (passkeys) relying party on node:crypto, for one user.
//
// Registration uses the browser's response.getPublicKey() (SPKI) instead of parsing the CBOR
// attestation object, and binds it to the signed-over authenticator data by checking that the
// key's raw coordinates appear in the attested credential data. Attestation itself is not
// verified ("none"), which is the norm for passkeys. Supports ES256, RS256 and EdDSA.
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;
const ALGS = { [-7]: 'ES256', [-257]: 'RS256', [-8]: 'EdDSA' };

export class WebAuthnError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

export const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const fromB64u = (s) => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new WebAuthnError('bad base64url');
  return Buffer.from(s, 'base64url');
};
const sha256 = (b) => createHash('sha256').update(b).digest();

export class Challenges {
  #m = new Map();
  issue(kind, ttlMs = 5 * 60_000) {
    const now = Date.now();
    for (const [k, v] of this.#m) if (v.expires < now) this.#m.delete(k);
    const c = b64u(randomBytes(32));
    this.#m.set(c, { kind, expires: now + ttlMs });
    return c;
  }
  /** Single use: a challenge is gone after its first check, right or wrong. */
  consume(c, kind) {
    const v = this.#m.get(c);
    this.#m.delete(c);
    return Boolean(v && v.kind === kind && v.expires >= Date.now());
  }
}

function checkClientData(clientDataJSON, { type, challenges, origin }) {
  let cd;
  try { cd = JSON.parse(clientDataJSON.toString('utf8')); } catch { throw new WebAuthnError('bad clientDataJSON'); }
  if (cd.type !== type) throw new WebAuthnError('wrong ceremony type');
  if (cd.origin !== origin) throw new WebAuthnError(`origin ${cd.origin} not allowed`);
  if (cd.crossOrigin === true) throw new WebAuthnError('cross-origin not allowed');
  if (!challenges.consume(cd.challenge, type)) throw new WebAuthnError('challenge expired or unknown');
}

function parseAuthData(ad, rpId) {
  if (ad.length < 37) throw new WebAuthnError('authenticator data too short');
  const rpIdHash = ad.subarray(0, 32);
  if (!timingSafeEqual(rpIdHash, sha256(Buffer.from(rpId)))) throw new WebAuthnError('wrong relying party');
  const flags = ad[32];
  if (!(flags & FLAG_UP)) throw new WebAuthnError('user not present');
  if (!(flags & FLAG_UV)) throw new WebAuthnError('user not verified (Face ID / PIN required)');
  return { flags, signCount: ad.readUInt32BE(33) };
}

/**
 * Verify a registration. `res` = { id, clientDataJSON, authenticatorData, publicKey, publicKeyAlgorithm }
 * (base64url strings). Returns { credId, publicKey (SPKI base64url), alg, signCount }.
 */
export function verifyRegistration(res, { rpId, origin, challenges }) {
  const alg = Number(res.publicKeyAlgorithm);
  if (!ALGS[alg]) throw new WebAuthnError(`unsupported key algorithm ${res.publicKeyAlgorithm}`);
  checkClientData(fromB64u(res.clientDataJSON), { type: 'webauthn.create', challenges, origin });
  const ad = fromB64u(res.authenticatorData);
  const { flags, signCount } = parseAuthData(ad, rpId);
  if (!(flags & FLAG_AT)) throw new WebAuthnError('no attested credential data');
  const idLen = ad.readUInt16BE(53);
  const credId = ad.subarray(55, 55 + idLen);
  if (!credId.equals(fromB64u(res.id))) throw new WebAuthnError('credential id mismatch');
  const coseKey = ad.subarray(55 + idLen);

  const spki = fromB64u(res.publicKey);
  let jwk;
  try { jwk = createPublicKey({ key: spki, format: 'der', type: 'spki' }).export({ format: 'jwk' }); } catch { throw new WebAuthnError('bad public key'); }
  const parts = alg === -7 ? [jwk.x, jwk.y] : alg === -257 ? [jwk.n] : [jwk.x];
  if (alg === -7 && jwk.crv !== 'P-256') throw new WebAuthnError('ES256 key must be P-256');
  for (const p of parts) if (!p || !coseKey.includes(Buffer.from(p, 'base64url'))) throw new WebAuthnError('public key does not match authenticator data');
  return { credId: b64u(credId), publicKey: b64u(spki), alg, signCount };
}

/**
 * Verify an assertion. `res` = { id, clientDataJSON, authenticatorData, signature } (base64url);
 * `cred` = { publicKey, alg, sign_count }. Returns the new sign count.
 */
export function verifyAssertion(res, cred, { rpId, origin, challenges }) {
  const cdj = fromB64u(res.clientDataJSON);
  checkClientData(cdj, { type: 'webauthn.get', challenges, origin });
  const ad = fromB64u(res.authenticatorData);
  const { signCount } = parseAuthData(ad, rpId);
  const key = createPublicKey({ key: fromB64u(cred.publicKey), format: 'der', type: 'spki' });
  const data = Buffer.concat([ad, sha256(cdj)]);
  const sig = fromB64u(res.signature);
  const ok = cred.alg === -7 ? verify('sha256', data, { key, dsaEncoding: 'der' }, sig)
    : cred.alg === -257 ? verify('sha256', data, key, sig)
      : verify(null, data, key, sig);
  if (!ok) throw new WebAuthnError('bad signature');
  // Synced passkeys (iCloud, Google) always report 0; otherwise the count must go up.
  if ((signCount !== 0 || cred.sign_count !== 0) && signCount <= cred.sign_count) throw new WebAuthnError('sign counter went backwards (cloned authenticator?)');
  return signCount;
}
