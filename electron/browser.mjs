// A Chromium-family browser for the bank scrapers (Puppeteer). Prefer one already installed
// (Chrome, Edge, Chromium: Windows always has Edge); otherwise download Chrome for Testing once
// into the app's data folder (~150 MB), the build this Puppeteer version is tested with.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Browser, computeExecutablePath, detectBrowserPlatform, install } from '@puppeteer/browsers';
import { PUPPETEER_REVISIONS } from 'puppeteer-core/internal/revisions.js';

function installed() {
  const env = process.env;
  const list = {
    win32: [
      join(env.PROGRAMFILES ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      join(env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
      join(env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
      join(env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
      join(env.PROGRAMFILES ?? 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    ],
    darwin: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ],
    linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/snap/bin/chromium'],
  }[process.platform] ?? [];
  return list.find((p) => p && existsSync(p)) ?? null;
}

/** Path to a browser, downloading one if needed. onProgress(fraction) while downloading. */
export async function findBrowser(cacheDir, { onProgress = () => {} } = {}) {
  if (process.env.PUPPETEER_EXECUTABLE_PATH && existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)) return process.env.PUPPETEER_EXECUTABLE_PATH;
  const local = installed();
  if (local) return local;
  const platform = detectBrowserPlatform();
  if (!platform) throw new Error('No Chrome or Edge found, and Chrome for Testing has no build for this system. Install Google Chrome or Chromium.');
  const buildId = PUPPETEER_REVISIONS.chrome;
  const path = computeExecutablePath({ browser: Browser.CHROME, buildId, cacheDir, platform });
  if (existsSync(path)) return path;
  const got = await install({ browser: Browser.CHROME, buildId, cacheDir, platform, downloadProgressCallback: (done, total) => onProgress(total ? done / total : 0) });
  return got.executablePath;
}
