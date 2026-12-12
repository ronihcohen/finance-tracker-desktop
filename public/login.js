import { passkeysSupported, signIn } from '/webauthn-client.js';

const $ = (s) => document.querySelector(s);
const status = (m, bad = false) => { $('#status').textContent = m; $('#status').className = `small ${bad ? 'bad' : 'muted'}`; };

const cfg = await fetch('/auth/config').then((r) => r.json());
if (cfg.signedIn) location.replace('/');
if (cfg.password) $('#pw').hidden = false;
if (cfg.password && cfg.passkeys > 0) { $('#or').hidden = false; $('#pw-btn').className = ''; $('#pw-btn').textContent = 'Sign in with password'; }
if (location.search.includes('bad')) $('#bad').hidden = false;

if (cfg.passkeys > 0) {
  if (!passkeysSupported()) {
    status(window.isSecureContext ? 'This browser has no passkey support.' : `Passkeys only work over HTTPS. Open ${cfg.origin}`, true);
  } else {
    const btn = $('#passkey');
    btn.hidden = false;
    const go = async () => {
      btn.disabled = true;
      status('Waiting for your passkey…');
      try {
        const r = await signIn();
        status(r.vaultUnlocked ? 'Signed in · bank logins unlocked' : 'Signed in');
        location.replace('/');
      } catch (e) {
        status(e.name === 'NotAllowedError' ? 'Cancelled.' : e.message, e.name !== 'NotAllowedError');
        btn.disabled = false;
      }
    };
    btn.addEventListener('click', go);
  }
} else if (!cfg.password) {
  location.replace('/');
}
