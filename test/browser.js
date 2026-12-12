// The Chromium the browser tests drive, and a skip reason when there's none on this machine.
import { existsSync } from 'node:fs';
export const CHROME = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium';
export const noBrowser = !existsSync(CHROME) && `no browser at ${CHROME} (set PUPPETEER_EXECUTABLE_PATH)`;
