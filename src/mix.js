// Stocks vs bonds vs cash: what your savings are in (before tax; the pension and property apart),
// and a cash goal — a number of months of spending kept in cash or cash equivalents.
import { CASH_LIKE, potsFrom } from './drawdown.js';
import { averages, netWorth } from './reports.js';

const getSetting = (db, k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value ?? null;
const setSetting = (db, k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));

/** A keren hishtalmut (or any fund with tracks) by its track: how much is stocks, bonds, cash. */
export const TRACKS = {
  stocks: { label: 'Stocks track (מניות)', split: { stocks: 1 } },
  general: { label: 'General track (כללי, ~half stocks)', split: { stocks: 0.5, bonds: 0.5 } },
  bonds: { label: 'Bonds track (אג"ח)', split: { bonds: 1 } },
  cash: { label: 'Cash track (כספי / שקלי)', split: { cash: 1 } },
};
export const GROUPS = [['stocks', 'Stocks'], ['bonds', 'Bonds'], ['cash', 'Cash & equivalents']];

export function assetMix(db, { now = new Date(), goalMonths, track } = {}) {
  if (goalMonths != null && Number(goalMonths) >= 1 && Number(goalMonths) <= 120) setSetting(db, 'mix:goalMonths', Math.round(Number(goalMonths)));
  if (track?.id && TRACKS[track.value]) setSetting(db, `mix:${track.id}`, track.value);
  const pots = potsFrom(db, netWorth(db)).filter((p) => p.value > 0);
  const groups = Object.fromEntries(GROUPS.map(([k]) => [k, []]));
  const tracks = [];
  for (const p of pots) {
    let split;
    if (p.kind === 'cash' || CASH_LIKE.test(`${p.name} ${p.symbol ?? ''}`)) split = { cash: 1 };
    else if (p.kind === 'free') {
      // A keren hishtalmut: its track decides (the provider only gives a balance).
      const t = TRACKS[getSetting(db, `mix:${p.id}`)] ? getSetting(db, `mix:${p.id}`) : 'stocks';
      tracks.push({ id: p.id, name: p.name, track: t, chosen: getSetting(db, `mix:${p.id}`) != null });
      split = TRACKS[t].split;
    } else if (p.asset === 'bond') split = { bonds: 1 };
    else split = { stocks: 1 }; // single stocks, broad funds, RSUs, and accounts with no breakdown
    for (const [g, f] of Object.entries(split)) {
      groups[g].push({ id: p.id, name: p.short ?? p.name, where: p.where ?? null, value: Math.round(p.value * f), part: f < 1 ? f : null });
    }
  }
  const total = Object.values(groups).flat().reduce((t, x) => t + x.value, 0);
  // A month's worth: the most you can spend, from the Retire plan (at Israeli prices); before
  // that's been worked out, what you spend now. Cash and bonds both count towards the goal.
  const avg = averages(db, now, 12);
  let last = null;
  try { last = JSON.parse(getSetting(db, 'retire:lastMax') ?? 'null'); } catch { /* none */ }
  const fromRetire = last?.monthly > 0;
  const monthly = fromRetire ? last.monthly : Math.round(avg?.expenses ?? 0);
  const months = Number(getSetting(db, 'mix:goalMonths')) || 24;
  const cash = groups.cash.reduce((t, x) => t + x.value, 0) + groups.bonds.reduce((t, x) => t + x.value, 0);
  const target = monthly * months;
  return {
    total,
    groups: GROUPS.map(([key, label]) => {
      const value = groups[key].reduce((t, x) => t + x.value, 0);
      return { key, label, value, pct: total ? Math.round((value / total) * 1000) / 10 : 0, items: groups[key].sort((a, b) => b.value - a.value) };
    }),
    tracks,
    trackOptions: Object.entries(TRACKS).map(([value, t]) => ({ value, label: t.label })),
    goal: { months, monthly, target, cash, gap: Math.max(0, target - cash), pct: target ? Math.min(100, Math.round((cash / target) * 1000) / 10) : 0, spendMonths: avg?.months ?? 0,
      basis: fromRetire ? 'retire' : 'spending', basisAt: fromRetire ? last.at : null },
  };
}
