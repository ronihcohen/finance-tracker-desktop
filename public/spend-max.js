// The line under the spending slider: how a monthly spend compares with the most you can spend.
// Pure, so the page can redraw it on every slider move (and tests can check it).

/** The spend "Set to max" picks: the max itself, to the shekel (rounded down, so it still lasts). */
export const maxTarget = (max) => Math.floor(max);

/**
 * { state: 'over' | 'under' | 'at', gap (₪/mo, ≥ 0), target }. Within ₪50 below the max counts as
 * at the max; anything above it is over.
 */
export function spendVsMax(spend, max) {
  const room = max - spend;
  const state = room < 0 ? 'over' : room < 50 ? 'at' : 'under';
  return { state, gap: Math.abs(room), target: maxTarget(max) };
}
