// Which Chromium the scrapers launch. A server install sets PUPPETEER_EXECUTABLE_PATH (or has
// /usr/bin/chromium); the desktop app sets a provider that finds one, or downloads it first.
let provider = null;
export const setBrowserProvider = (fn) => { provider = fn; };
export const browserPath = async () => (provider ? provider() : process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium');
