// SCRAPER=fake: walks through the real progress stages with delays, for trying the sync UI
// without touching a bank. beinleumi fails the way a changed login page does; others succeed.
import { writeFileSync } from 'node:fs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// 1x1 grey PNG stands in for the bank screenshot.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

export async function fakeScrape(company, creds, startDate, { onProgress = () => {}, screenshotPath, debug = {}, ask } = {}) {
  const step = Number(process.env.FAKE_STEP_MS ?? 1500);
  onProgress('browser'); await wait(step);
  onProgress('login'); await wait(step * 2);
  if (company === 'beinleumi' && process.env.FAKE_OTP && ask) {
    onProgress('otp');
    for (let attempt = 1; ; attempt++) {
      const code = await ask({ type: 'code', phone: '******4567', attempt });
      if (code === '123456') break;
      if (attempt === 3) return { success: false, errorType: 'GENERIC', errorMessage: 'FIBI rejected the code 3 times' };
    }
  } else if (company === 'beinleumi') {
    if (screenshotPath) writeFileSync(screenshotPath, PNG);
    debug.pages = ['online.fibi.co.il/MatafLoginService/MatafLoginServlet', 'online.fibi.co.il/wps/myportal/FibiMenu/Home'];
    debug.text = 'אימות דו-שלבי · קוד חד פעמי נשלח לטלפון שלך · הזן את הקוד';
    return { success: false, errorType: 'GENERIC', errorMessage: 'Waiting for selector `#card-header` failed' };
  }
  onProgress('fetch'); await wait(step * 2);
  onProgress('save');
  const d = new Date(Date.now() - 3 * 86_400_000).toISOString();
  return { success: true, accounts: [{ accountNumber: '1111', txns: [{ type: 'normal', identifier: `fake-${Date.now()}`, date: d, processedDate: d, originalAmount: -42, originalCurrency: 'ILS', chargedAmount: -42, description: 'ארומה', status: 'completed' }] }] };
}
