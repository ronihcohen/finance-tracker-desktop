// Entry point for a server install: node src/main.js (pm2 runs this). The desktop app uses electron/main.mjs.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { start } from './start.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// NO_ENV_FILE=1 (the demo) runs without your .env, so no real login or token is ever loaded.
if (!process.env.NO_ENV_FILE && existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));

await start({ dataDir: join(root, 'data') });
