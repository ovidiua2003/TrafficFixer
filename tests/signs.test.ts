import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bearingOf, classifyTurn, formatSigns, parseSigns, signsAt, withArmSigns } from '../src/game/signs';

test('sign tags round-trip and stay tidy', () => {
  const arms = parseSigns('0:gw,nl|90:st,gw|bad|180:zz');
  assert.deepEqual(arms, [
    { bearing: 0, signs: ['gw', 'nl'] },
    { bearing: 90, signs: ['st'] },
  ]);
  assert.equal(formatSigns(arms), '0:gw,nl|90:st');
  assert.deepEqual(signsAt(arms, 355), ['gw', 'nl'], 'nearby bearing matches');
  assert.deepEqual(signsAt(arms, 45), []);
  const changed = withArmSigns(arms, 92, ['nu']);
  assert.equal(formatSigns(changed), '0:gw,nl|92:nu');
  assert.equal(formatSigns(withArmSigns(changed, 0, [])), '92:nu');
  assert.equal(formatSigns([]), null);
});

test('bearings and turns in the local frame (+x east, +z south)', () => {
  assert.equal(bearingOf(0, -1), 0);
  assert.equal(bearingOf(1, 0), 90);
  assert.equal(bearingOf(0, 1), 180);
  assert.equal(bearingOf(-1, 0), 270);
  // Heading north (0, -1):
  assert.equal(classifyTurn(0, -1, 1, 0), 'right');
  assert.equal(classifyTurn(0, -1, -1, 0), 'left');
  assert.equal(classifyTurn(0, -1, 0.1, -1), 'straight');
  assert.equal(classifyTurn(0, -1, 0, 1), 'uturn');
});
