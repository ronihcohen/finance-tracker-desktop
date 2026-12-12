// Starts the app: database, web server, scheduled syncs. Used by main.js (server / Pi) and by
// the desktop app (electron/main.mjs), which passes `desktop` to sign in and unlock without a
// passkey: a per-launch session token, and a device key kept in the OS keychain.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Cron } from 'croner';
import { openDb, getSetting } from './db.js';
import { recategorizeAll } from './categorize.js';
import { applyCardMonths, cardMonthMode } from './card-month.js';
import { createApp } from './server.js';
import { catchUp, syncAll } from './sync.js';
import { Vault } from './vault.js';
import { refreshHoldings } from './holdings.js';

/** Credential id the desktop app's device key is stored under in the vault. */
export const DEVICE_ID = 'device';

/**
 * @param {object} o
 * @param {string} o.dataDir  where finance.db, vault.json and browser profiles live
 * @param {object} [o.env]
 * @param {{ token: string, deviceKey: Buffer }} [o.desktop]
 * @returns {Promise<{ port: number, server: import('node:http').Server, db: any }>}
 */
export function start({ dataDir, env = process.env, desktop = null }) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  env.SHOTS_DIR ||= join(dataDir, 'sync-shots');
  env.BROWSER_PROFILES ||= join(dataDir, 'browser-profiles');
  env.DISCOVERY_DIR ||= join(dataDir, 'discovery');
  const db = openDb(env.DB_PATH || join(dataDir, 'finance.db'));
  // Connections chosen in the app (Accounts → Add connection) win over COMPANIES in .env.
  const saved = getSetting(db, 'companies');
  if (Array.isArray(saved)) env.COMPANIES = saved.join(',');
  else if (desktop) env.COMPANIES ??= '';
  { const moved = applyCardMonths(db); if (moved) console.log(`card purchases: ${moved} moved to their ${cardMonthMode(db)} month`); }
  if (db.needsRecategorize) console.log(`built-in rules changed: re-categorized ${recategorizeAll(db)} transactions`);

  const vault = new Vault(env.VAULT_PATH || join(dataDir, 'vault.json'));
  const cron = env.SYNC_CRON ?? '23 6,18 * * *';
  // After a restart the logins are locked until someone unlocks them; then run what was missed.
  if (cron !== 'off') vault.onUnlock(() => catchUp(db, { vault }).catch((e) => console.error('[sync] catch-up', e)));
  if (desktop) {
    // The desktop app has no passkeys: the OS keychain holds the key, so opening the app unlocks.
    if (!vault.exists()) vault.createWithPrf(DEVICE_ID, desktop.deviceKey, {});
    else vault.unlockWithPrf(DEVICE_ID, desktop.deviceKey);
  } else if (vault.exists()) console.log('bank logins are encrypted: unlock them on the Accounts page after each restart');

  // Stock prices for tracked holdings: at start and every 4 hours (no bank login involved).
  refreshHoldings(db, { log: console.log }).catch(() => {});
  new Cron('7 */4 * * *', { timezone: 'Asia/Jerusalem', protect: true }, () => refreshHoldings(db, { log: console.log }));
  if (cron !== 'off') {
    new Cron(cron, { timezone: 'Asia/Jerusalem', protect: true }, () => syncAll(db, { vault, scheduled: true }));
    console.log(`auto-sync: "${cron}" Asia/Jerusalem`);
    // A desktop app is closed most of the time: on opening, catch up if the last sync is old.
    if (desktop) {
      const last = db.prepare("SELECT max(started_at) t FROM sync_runs").get()?.t;
      if (last && Date.now() - Date.parse(last) > 11 * 3_600_000) syncAll(db, { vault, scheduled: true }).catch((e) => console.error('[sync] on open', e));
    }
  }

  const port = Number(env.PORT ?? (desktop ? 0 : 8095));
  const host = env.HOST ?? (desktop ? '127.0.0.1' : '0.0.0.0');
  return new Promise((resolve, reject) => {
    const server = createApp(db, env, vault, { desktop }).listen(port, host, () => {
      const actual = server.address().port;
      console.log(`finance-tracker on http://${host}:${actual}`);
      if (!desktop && !env.APP_PASSWORD) console.warn('APP_PASSWORD is not set: anyone who can reach this port can see your finances');
      resolve({ port: actual, server, db });
    });
    server.on('error', reject);
  });
}
