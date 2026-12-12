// Run the real app on the playground's fake household, to try every page with made-up data.
//
//   npm run demo:serve                 # http://<this machine>:8196
//   PORT=8300 npm run demo:serve -- --fresh
//
// The data lives in data/demo-household.db (made on the first run; --fresh makes it again), with its
// own logins vault, a fake bank scraper and no scheduled syncs, so nothing touches your real data.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { seedHousehold } from './fake-household.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dbFile = join(root, 'data', 'demo-household.db');
const port = process.env.PORT ?? '8196';
mkdirSync(join(root, 'data'), { recursive: true });
if (process.argv.includes('--fresh')) for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) rmSync(f, { force: true });
if (!existsSync(dbFile)) {
  console.log('Making the fake household (needs the network once, for share prices)…');
  const db = openDb(dbFile);
  await seedHousehold(db);
  db.close();
}
// Only what it needs: not your .env (NO_ENV_FILE), and its own folders, so no real login can reach it.
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TZ: process.env.TZ ?? 'Asia/Jerusalem', NO_ENV_FILE: '1', DB_PATH: dbFile, VAULT_PATH: join(root, 'data', 'demo-vault.json'), SHOTS_DIR: join(root, 'data', 'demo-shots'), BROWSER_PROFILES: join(root, 'data', 'demo-profiles'), DISCOVERY_DIR: join(root, 'data', 'demo-discovery'),
  SCRAPER: 'fake', SYNC_CRON: 'off', PORT: port, APP_PASSWORD: '', PUBLIC_ORIGIN: `http://localhost:${port}`, COMPANIES: 'beinleumi,visaCal', ...(process.env.HOST && { HOST: process.env.HOST }) };
console.log(`Demo with made-up data on port ${port}`);
spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'src', 'main.js')], { env, stdio: 'inherit' }).on('exit', (c) => process.exit(c ?? 0));
