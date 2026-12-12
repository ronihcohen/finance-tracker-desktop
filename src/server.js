import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { api } from './api.js';
import { auth } from './auth.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export function createApp(db, env = process.env, vault = null, { desktop = null } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback'); // tailscale serve on this host
  app.use((req, res, next) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use(auth(db, env, vault, { desktop })); // sign-in routes, then the session gate for everything below
  app.use(express.json({ limit: '1mb' }));
  app.use('/api', api(db, env, vault));
  app.get('/vendor/chart.js', (req, res) => res.sendFile(join(root, 'node_modules/chart.js/dist/chart.umd.min.js'), { maxAge: '7d' }));
  app.use(express.static(join(root, 'public')));
  app.use((err, req, res, _next) => {
    if (!err.status) console.error(err);
    res.status(err.status ?? 500).json({ error: err.status ? err.message : 'internal error' });
  });
  return app;
}
