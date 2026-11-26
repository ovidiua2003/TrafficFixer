import assert from 'node:assert/strict';
import { test } from 'node:test';

import { asDifficulty, COSTS, formatMoney, goalsMet, priceIn, junctionChangeCost, residentMood, starsFor, starTargets } from '../src/game/rules';
import { metricsFromSums } from '../src/sim/metrics';

const sums = (o: Partial<Parameters<typeof metricsFromSums>[0]> = {}) =>
  metricsFromSums({
    actual: 1000,
    free: 600,
    completed: 10,
    abandoned: 0,
    stoppedTime: 10,
    totalTime: 100,
    duration: 600,
    tripMeters: 10_000,
    residentialMeters: 4000,
    ...o,
  });

test('star targets close a share of the gap to 95', () => {
  assert.deepEqual(starTargets(45), [50, 58, 68]);
  assert.deepEqual(starTargets(85), [87, 89, 91], 'at least 2, 4 and 6 points');
  const [a, b, c] = starTargets(94);
  assert.ok(a > 94 && b > a && c > b && c <= 100);
  assert.equal(starsFor(57, 45), 1);
  assert.equal(starsFor(68, 45), 3);
});

test('money format', () => {
  assert.deepEqual([500, 4000, 2500, 20_000, 129_500, 150_000].map(formatMoney), ['500', '4k', '2.5k', '20k', '129.5k', '150k']);
});

test('junction prices', () => {
  assert.equal(junctionChangeCost(1, 2), COSTS.lights);
  assert.equal(junctionChangeCost(2, 1), COSTS.priority + COSTS.removeLights);
  assert.equal(junctionChangeCost(2, 2), COSTS.retimeLights);
  assert.equal(junctionChangeCost(3, 3), 0);
});

test('residents dislike rat runs and detours', () => {
  const base = sums();
  assert.equal(residentMood(base, base), 70);
  assert.ok((residentMood(sums({ residentialMeters: 2000 }), base) ?? 0) > 70, 'less traffic on side streets');
  assert.ok((residentMood(sums({ residentialMeters: 6000 }), base) ?? 100) < 70, 'more traffic on side streets');
  assert.ok((residentMood(sums({ tripMeters: 13_000, residentialMeters: 5200 }), base) ?? 100) < 70, 'detours');
});

test('bonus goals', () => {
  const base = sums({ abandoned: 3 });
  const better = sums({ actual: 800, free: 600, residentialMeters: 2500 });
  assert.deepEqual(goalsMet(better, base, 0).sort(), ['delay', 'no-demolition', 'no-give-up', 'residents']);
  assert.ok(!goalsMet(better, base, 2).includes('no-demolition'));
  assert.deepEqual(goalsMet(base, base, 0), []);
});

test('difficulty changes prices and how far the stars are', () => {
  const base = 60;
  const [easy, normal, hard] = (['easy', 'normal', 'hard'] as const).map((d) => starTargets(base, d));
  assert.ok(easy[0] < normal[0] && normal[0] < hard[0]);
  assert.ok(easy[2] < normal[2] && normal[2] < hard[2]);
  assert.equal(priceIn('easy', COSTS.lights), 10_000);
  assert.equal(priceIn('hard', COSTS.lights), 30_000);
  assert.equal(priceIn('sandbox', COSTS.lights), 0);
  assert.equal(starsFor(100, base, 'sandbox'), 0, 'no stars in the sandbox');
  assert.equal(asDifficulty('nonsense'), 'normal');
});
