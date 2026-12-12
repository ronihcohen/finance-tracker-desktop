import { configuredCompanies, keyFor, loginFieldsFor } from './sync.js';

/** Env-style login keys for configured companies, e.g. BEINLEUMI_USERNAME. */
export const loginKeys = (env) => new Set(configuredCompanies(env).flatMap((c) => loginFieldsFor(c, env).map((f) => keyFor(c, f))));

/** Keep only known login keys with non-empty string values; also take any still in .env. */
export function pickLogins(env, given, { includeEnv = false } = {}) {
  const allowed = loginKeys(env);
  const out = {};
  if (includeEnv) for (const k of allowed) if (env[k]) out[k] = env[k];
  for (const [k, v] of Object.entries(given ?? {})) if (allowed.has(k) && typeof v === 'string' && v.trim()) out[k] = v.trim();
  return out;
}
