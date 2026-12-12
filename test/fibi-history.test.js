import { test } from 'node:test';
import assert from 'node:assert/strict';
import { olderWindows } from '../src/fibi-history.js';

test('older history: year-long windows going back, no gaps or overlaps', () => {
  const d = (s) => new Date(`${s}T00:00:00+02:00`);
  const w = olderWindows(d('2025-11-16'), d('2023-11-20'));
  const iso = (x) => x.toISOString().slice(0, 10);
  // till of each window is the day before the next one's from; the last stops at `until`.
  assert.deepEqual(w.map((x) => [iso(x.from), iso(x.till)]), [
    ['2024-11-15', '2025-11-14'],
    ['2023-11-19', '2024-11-14'],
  ]);
  assert.deepEqual(olderWindows(d('2025-11-16'), d('2025-12-01')), [], 'nothing older wanted');
});
