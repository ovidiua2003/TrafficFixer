import assert from 'node:assert/strict';
import { test } from 'node:test';

import { daylightAt } from '../src/scene/daylight';

test('day is bright, night is dark but readable, and the sun moves east to west', () => {
  const noon = daylightAt(12);
  const night = daylightAt(2);
  assert.equal(noon.night, 0);
  assert.equal(night.night, 1);
  assert.ok(noon.sunIntensity > night.sunIntensity && night.hemiIntensity >= 0.9);
  assert.ok(daylightAt(8).sun[0] > 0 && daylightAt(16).sun[0] < 0, 'east in the morning, west in the afternoon');
  for (let h = 0; h < 24; h += 0.25) {
    const d = daylightAt(h);
    assert.ok(d.sun[1] > 0.2, `light comes from above at ${h}`);
    assert.ok(Math.abs(Math.hypot(...d.sun) - 1) < 1e-9);
  }
  assert.deepEqual(daylightAt(31), daylightAt(7));
});
