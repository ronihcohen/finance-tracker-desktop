import test from 'node:test';
import assert from 'node:assert/strict';
import { spendVsMax } from '../public/spend-max.js';

test('the spending slider line: over, under, or at the max — from the spend now on the slider', () => {
  assert.deepEqual(spendVsMax(44_000, 22_648), { state: 'over', gap: 21_352, target: 22_648 }); // dragged far above: over, with the button
  assert.equal(spendVsMax(22_600, 22_648).state, 'at'); // within ₪50 of it still counts
  assert.equal(spendVsMax(22_648, 22_648).state, 'at');
  assert.equal(spendVsMax(22_649, 22_648).state, 'over'); // even ₪1 above isn't the max
  assert.deepEqual(spendVsMax(15_000, 22_648), { state: 'under', gap: 7_648, target: 22_648 });
});
