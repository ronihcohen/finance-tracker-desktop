// Browser side of passkeys: base64url <-> ArrayBuffer and the two ceremonies.
export const toB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

export const passkeysSupported = () => Boolean(window.PublicKeyCredential && navigator.credentials && window.isSecureContext);

async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

/** Ask for a passkey (any of yours, or `credId`), with the PRF extension. Returns { credential, prf }. */
export async function getAssertion(opts, credId) {
  const cred = await navigator.credentials.get({
    publicKey: {
      challenge: fromB64u(opts.challenge),
      rpId: opts.rpId,
      timeout: opts.timeout,
      userVerification: 'required',
      allowCredentials: (credId ? [{ id: credId }] : opts.allowCredentials ?? []).map((c) => ({ type: 'public-key', id: fromB64u(c.id), ...(c.transports ? { transports: c.transports } : {}) })),
      extensions: { prf: { eval: { first: fromB64u(opts.prfSalt) } } },
    },
  });
  const r = cred.response;
  const prf = cred.getClientExtensionResults?.().prf?.results?.first;
  return {
    credential: { id: toB64u(cred.rawId), clientDataJSON: toB64u(r.clientDataJSON), authenticatorData: toB64u(r.authenticatorData), signature: toB64u(r.signature) },
    prf: prf ? toB64u(prf) : null,
  };
}

/** Sign in (and unlock the vault when this passkey can). */
export async function signIn() {
  const opts = await post('/auth/login/options');
  return post('/auth/login', await getAssertion(opts));
}

/** Register a new passkey, then try to let it unlock the vault. Returns { id, vault: 'added'|'unsupported'|'locked'|error }. */
export async function register(name, { enrollVault = true } = {}) {
  const o = await post('/api/passkeys/register/options');
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: fromB64u(o.challenge),
      rp: o.rp,
      user: { ...o.user, id: fromB64u(o.user.id) },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      attestation: 'none',
      timeout: o.timeout,
      excludeCredentials: o.excludeCredentials.map((id) => ({ type: 'public-key', id: fromB64u(id) })),
      extensions: { prf: {} },
    },
  });
  const r = cred.response;
  const { id } = await post('/api/passkeys/register', {
    name,
    credential: {
      id: toB64u(cred.rawId), clientDataJSON: toB64u(r.clientDataJSON), authenticatorData: toB64u(r.getAuthenticatorData()),
      publicKey: toB64u(r.getPublicKey()), publicKeyAlgorithm: r.getPublicKeyAlgorithm(), transports: r.getTransports?.() ?? [],
    },
  });
  const prfEnabled = cred.getClientExtensionResults?.().prf?.enabled;
  if (!enrollVault) return { id, vault: 'skipped' };
  if (prfEnabled === false) return { id, vault: 'unsupported' };
  return { id, vault: await enrollVaultUnlock(id) };
}

/** One more Face ID: get this passkey's PRF output so it can unlock the vault. */
export async function enrollVaultUnlock(id) {
  try {
    const opts = await post('/auth/login/options');
    const a = await getAssertion(opts, id);
    if (!a.prf) return 'unsupported';
    await post(`/api/passkeys/${encodeURIComponent(id)}/vault`, a);
    return 'added';
  } catch (e) {
    return e.message;
  }
}
