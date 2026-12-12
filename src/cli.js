import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb } from './db.js';
import { syncAll, configuredCompanies, credentialsFor } from './sync.js';
import { seedDemo } from './demo.js';
import { Vault } from './vault.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));

const [cmd, arg] = process.argv.slice(2);

if (cmd === 'sync') {
  const db = openDb(process.env.DB_PATH || join(root, 'data/finance.db'));
  const vault = new Vault(process.env.VAULT_PATH || join(root, 'data/vault.json'));
  if (vault.exists()) {
    if (!process.stdin.isTTY) { console.error('Logins are encrypted: run this in a terminal, or use Sync now in the web UI'); process.exit(1); }
    await vault.unlock(await askHidden('Vault passphrase: '));
  }
  // FIBI may text a one-time code: ask for it here.
  const ask = async (req) => {
    if (!process.stdin.isTTY) throw new Error('Nobody entered the SMS code in time');
    const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (req.type === 'choose') {
        req.phones.forEach((p, i) => console.log(`  ${i + 1}) ${p}`));
        return req.phones[Number(await rl.question('Send the SMS code to which phone? ')) - 1];
      }
      return (await rl.question(`${req.attempt > 1 ? 'Wrong code. ' : ''}SMS code sent to ${req.phone}: `)).trim();
    } finally { rl.close(); }
  };
  process.env.BROWSER_PROFILES ||= join(root, 'data/browser-profiles');
  const results = await syncAll(db, { only: arg, vault, ask });
  vault.lock();
  process.exit(results.every((r) => r.status === 'ok') ? 0 : 1);
} else if (cmd === 'demo') {
  const path = arg || join(root, 'data/demo.db');
  const db = openDb(path);
  const n = seedDemo(db);
  console.log(`Demo data: ${n} transactions in ${path}\nRun: DB_PATH=${path} SYNC_CRON=off npm start`);
} else if (cmd === 'check') {
  for (const c of configuredCompanies()) {
    const { missing, name } = credentialsFor(c);
    console.log(`${c} (${name}): ${missing.length ? 'missing ' + missing.join(', ') : 'credentials set'}`);
  }
} else {
  console.log('usage: node src/cli.js sync [company] | check | demo [db-path]');
  process.exit(cmd ? 1 : 0);
}

/** Read a line from the terminal without echoing it. */
function askHidden(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let out = '';
    const onData = (chunk) => { for (const ch of chunk) if (onChar(ch)) return; };
    const onChar = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.off('data', onData);
        process.stdout.write('\n');
        resolve(out);
        return true;
      } else if (ch === '\u0003') {
        process.exit(130);
      } else if (ch === '\u007f') {
        out = out.slice(0, -1);
      } else {
        out += ch;
      }
    };
    stdin.on('data', onData);
  });
}
