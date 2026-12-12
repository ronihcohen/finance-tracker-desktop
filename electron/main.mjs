// Desktop app: runs the finance-tracker server inside Electron and shows it in a window.
// Data (the SQLite file, encrypted logins, browser profiles) lives in the OS app-data folder:
//   Windows %APPDATA%\Finance Tracker, macOS ~/Library/Application Support/Finance Tracker,
//   Linux ~/.config/Finance Tracker
import { app, BrowserWindow, dialog, safeStorage, session, shell } from 'electron';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findBrowser } from './browser.mjs';

process.env.TZ ||= 'Asia/Jerusalem'; // the app's months and sync times are Israeli
if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('window-all-closed', () => app.quit());

/**
 * The key that encrypts the bank logins, stored encrypted by the OS (Windows DPAPI, macOS
 * Keychain, Linux Secret Service). Only this user on this computer can read it. A Linux desktop
 * without a keyring gets a file readable only by this user (device-key.txt) instead.
 */
async function deviceKey(dir) {
  const sealed = join(dir, 'device-key.bin');
  const plain = join(dir, 'device-key.txt');
  if (existsSync(plain)) return Buffer.from(readFileSync(plain, 'utf8').trim(), 'base64');
  const timeout = (ms) => new Promise((_, rej) => setTimeout(() => rej(new Error('the system keychain didn’t answer')), ms));
  const keychain = await Promise.race([safeStorage.isAsyncEncryptionAvailable(), timeout(20_000)]).catch(() => false);
  if (existsSync(sealed)) {
    if (!keychain) throw new Error('The system keychain is unavailable, so the saved bank logins can’t be opened. Unlock your keychain and start the app again.');
    const { result } = await Promise.race([safeStorage.decryptStringAsync(readFileSync(sealed)), timeout(60_000)]);
    return Buffer.from(result, 'base64');
  }
  const key = randomBytes(32);
  if (keychain && !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    writeFileSync(sealed, await safeStorage.encryptStringAsync(key.toString('base64')), { mode: 0o600 });
  } else if (process.platform === 'linux') {
    writeFileSync(plain, key.toString('base64'), { mode: 0o600 });
    console.warn('no keyring: the logins key is in device-key.txt, readable only by this user');
  } else {
    throw new Error('The system keychain is not available, so the bank logins can’t be stored safely.');
  }
  return key;
}

async function main() {
  await app.whenReady();
  const dataDir = join(app.getPath('userData'), 'data');
  const { start } = await import('../src/start.js');
  const { setBrowserProvider } = await import('../src/browser-path.js');
  // A browser for the scrapers: found now, or downloaded in the background; a sync waits for it.
  let browser = null;
  const getBrowser = () => (browser ??= findBrowser(join(app.getPath('userData'), 'chrome'), { onProgress: (f) => win?.setProgressBar(f >= 1 ? -1 : f) })
    .then((p) => { win?.setProgressBar(-1); console.log(`scrapers use ${p}`); return p; })
    .catch((e) => {
      browser = null; win?.setProgressBar(-1);
      dialog.showErrorBox('No browser for syncing', `${e.message}\n\nThe app works, but syncing with banks needs Google Chrome.`);
      throw e;
    }));
  setBrowserProvider(getBrowser);
  const token = randomBytes(32).toString('base64url');
  let port;
  try {
    ({ port } = await start({ dataDir, desktop: { token, deviceKey: await deviceKey(app.getPath('userData')) } }));
  } catch (e) {
    dialog.showErrorBox('Finance Tracker couldn’t start', String(e?.stack ?? e));
    return app.quit();
  }
  getBrowser().catch(() => {});

  const url = `http://127.0.0.1:${port}`;
  console.log(`window → ${url}`);
  await session.defaultSession.cookies.set({ url, name: 'ft_session', value: token, httpOnly: true, sameSite: 'strict' });
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 380, title: 'Finance Tracker', backgroundColor: '#ffffff',
    icon: join(import.meta.dirname, '..', 'public', 'icon-512.png'),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  // Links to anywhere else open in the normal browser, never inside the app window.
  win.webContents.setWindowOpenHandler(({ url: to }) => { if (/^https?:/.test(to)) shell.openExternal(to); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, to) => { if (!to.startsWith(url)) { e.preventDefault(); if (/^https?:/.test(to)) shell.openExternal(to); } });
  win.on('closed', () => { win = null; });
  await win.loadURL(url);
}

main();
