// Live-reload development: the demo app (made-up data, see demo-server.mjs) behind a small proxy
// that refreshes the browser by itself.
//
//   npm run dev                        # open http://localhost:8196
//   PORT=8300 npm run dev -- --fresh   # another port; --fresh remakes the fake household
//
// - public/*.css changes: the stylesheet is swapped in place, no reload.
// - Other public/ changes: the page reloads.
// - src/ changes: the server restarts, then the page reloads.
// No extra dependencies: Node's fs.watch and http only. The app itself runs unchanged on PORT+1
// (loopback only); this proxy adds one <script> to its HTML pages.
import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import http from 'node:http';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT ?? 8196);
const appPort = port + 1;
const passArgs = process.argv.slice(2); // e.g. --fresh, for the first start only

// --- the app -------------------------------------------------------------------------------------
let child = null;
let starting = null; // resolves once the app answers
function startApp(args = []) {
  // detached: its own process group, so stopping it also stops the server demo-server.mjs spawns.
  child = spawn(process.execPath, [join(root, 'scripts', 'demo-server.mjs'), ...args], {
    env: { ...process.env, PORT: String(appPort), HOST: '127.0.0.1' }, stdio: 'inherit', detached: true,
  });
  const me = child;
  me.on('exit', (code, signal) => { if (child === me && !signal) console.log(`[dev] app exited (${code}); fix the error and save to restart`); });
  starting = waitForApp();
  return starting;
}
function stopApp() {
  if (!child || child.exitCode !== null) return Promise.resolve();
  const c = child;
  return new Promise((done) => {
    c.once('exit', done);
    try { process.kill(-c.pid, 'SIGTERM'); } catch { done(); }
    setTimeout(() => { try { process.kill(-c.pid, 'SIGKILL'); } catch {} }, 3000).unref();
  });
}
async function waitForApp(ms = 60_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const ok = await new Promise((r) => http.get({ host: '127.0.0.1', port: appPort, path: '/auth/config' }, (res) => { res.resume(); r(true); }).on('error', () => r(false)));
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

// --- browser refresh (server-sent events) --------------------------------------------------------
const clients = new Set();
const send = (event, data = '') => { for (const res of clients) res.write(`event: ${event}\ndata: ${data}\n\n`); };
const CLIENT = `(() => {
  const es = new EventSource('/__dev/events');
  es.addEventListener('reload', () => location.reload());
  es.addEventListener('css', () => {
    for (const l of document.querySelectorAll('link[rel="stylesheet"]')) {
      const u = new URL(l.href); u.searchParams.set('dev', Date.now()); l.href = u.href;
    }
  });
})();`;
const TAG = '<script src="/__dev/reload.js"></script>';

// --- watching ------------------------------------------------------------------------------------
function watchDir(dir, onChange) {
  let timer = null; const changed = new Set();
  watch(join(root, dir), { recursive: true }, (_e, file) => {
    if (!file || /(^|[/\\])\.|~$|\.swp$/.test(file)) return; // editor temp files
    changed.add(file); clearTimeout(timer);
    timer = setTimeout(() => { const files = [...changed]; changed.clear(); onChange(files); }, 120);
  });
}
let restarting = Promise.resolve();
watchDir('src', (files) => {
  console.log(`[dev] ${files.join(', ')} changed: restarting the app`);
  restarting = restarting.then(async () => { await stopApp(); if (await startApp()) send('reload'); });
});
watchDir('public', (files) => {
  const cssOnly = files.every((f) => f.endsWith('.css'));
  console.log(`[dev] public/${files.join(', public/')} changed: ${cssOnly ? 'swapping CSS' : 'reloading'}`);
  send(cssOnly ? 'css' : 'reload');
});

// --- the proxy -----------------------------------------------------------------------------------
function proxy(req, res, retry = true) {
  const up = http.request({ host: '127.0.0.1', port: appPort, path: req.url, method: req.method, headers: req.headers }, (r) => {
    const html = /text\/html/.test(r.headers['content-type'] ?? '') && !r.headers['content-encoding'];
    if (!html) { res.writeHead(r.statusCode, r.headers); return r.pipe(res); }
    const chunks = [];
    r.on('data', (c) => chunks.push(c));
    r.on('end', () => {
      let body = Buffer.concat(chunks).toString('utf8');
      body = body.includes('</body>') ? body.replace('</body>', `${TAG}</body>`) : body + TAG;
      const headers = { ...r.headers, 'cache-control': 'no-store' };
      delete headers['content-length']; delete headers.etag; delete headers['last-modified'];
      res.writeHead(r.statusCode, headers); res.end(body);
    });
  });
  up.on('error', async () => {
    // The app is (re)starting: wait for it once, then try again. Only bodiless requests can be replayed.
    if (retry && ['GET', 'HEAD'].includes(req.method) && await starting) return proxy(req, res, false);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('The app is not running: see the terminal.');
  });
  req.pipe(up);
}
const server = http.createServer((req, res) => {
  if (req.url === '/__dev/reload.js') { res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' }); return res.end(CLIENT); }
  if (req.url === '/__dev/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 500\n\n'); clients.add(res); req.on('close', () => clients.delete(res));
    return;
  }
  proxy(req, res);
});

const shutdown = async () => { await stopApp(); process.exit(0); };
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);

await startApp(passArgs);
server.listen(port, '127.0.0.1', () => {
  console.log(`\n[dev] live reload on http://localhost:${port}  (watching ${relative(root, join(root, 'src'))}/ and public/)\n`);
});
