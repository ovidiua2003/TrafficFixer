import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createMeshBuffers, pushArrows, pushDisc, pushRibbon } from '../src/geo/ribbon';
import { createEnvironmentFromData, removeBuildings } from '../src/services/environment';
import { createSampleMap } from '../src/services/sampleMap';

function upwardShare(positions: ArrayLike<number>): number {
  let up = 0;
  let total = 0;
  for (let i = 0; i + 8 < positions.length; i += 9) {
    const ux = positions[i + 3] - positions[i];
    const uz = positions[i + 5] - positions[i + 2];
    const vx = positions[i + 6] - positions[i];
    const vz = positions[i + 8] - positions[i + 2];
    if (uz * vx - ux * vz > 0) up += 1;
    total += 1;
  }
  return up / total;
}

test('road ribbons, caps and arrows face up', () => {
  const pts = [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: -10 }];
  for (const fill of [
    (o: ReturnType<typeof createMeshBuffers>) => pushRibbon(o, pts, 4, 0, [1, 1, 1]),
    (o: ReturnType<typeof createMeshBuffers>) => pushDisc(o, { x: 0, z: 0 }, 2, 0, [1, 1, 1]),
    (o: ReturnType<typeof createMeshBuffers>) => pushArrows(o, pts, -1, 0, 3, 4, [1, 1, 1]),
  ]) {
    const out = createMeshBuffers();
    fill(out);
    assert.equal(upwardShare(out.positions), 1);
  }
});

test('buildings are wound to match their normals', () => {
  const env = createEnvironmentFromData(createSampleMap(45.075, 25.435));
  const p = env.buildings.geometry.getAttribute('position');
  const n = env.buildings.geometry.getAttribute('normal');
  let wrong = 0;
  for (let t = 0; t < p.count; t += 3) {
    const [ax, ay, az] = [p.getX(t), p.getY(t), p.getZ(t)];
    const [ux, uy, uz] = [p.getX(t + 1) - ax, p.getY(t + 1) - ay, p.getZ(t + 1) - az];
    const [vx, vy, vz] = [p.getX(t + 2) - ax, p.getY(t + 2) - ay, p.getZ(t + 2) - az];
    const dot = (uy * vz - uz * vy) * n.getX(t) + (uz * vx - ux * vz) * n.getY(t) + (ux * vy - uy * vx) * n.getZ(t);
    if (dot <= 0) wrong += 1;
  }
  assert.equal(wrong, 0);
  assert.equal(env.buildingEntries.length, 80);
});

test('demolished buildings are removed in place', () => {
  const env = createEnvironmentFromData(createSampleMap(45.075, 25.435));
  const [first, second] = env.buildingEntries.map((e) => e.id);
  const range = env.buildingRanges.get(first);
  assert.ok(range && range.count > 0);
  const positions = env.buildings.geometry.getAttribute('position');
  const before = positions.count;
  assert.equal(removeBuildings(env, [first, 999_999]), 1);
  assert.equal(positions.count, before, 'buffer size unchanged');
  for (let v = range.start; v < range.start + range.count; v += 1) assert.equal(positions.getY(v), 0);
  assert.ok(env.buildingRanges.has(second) && !env.buildingRanges.has(first));
  assert.ok(!env.buildingEntries.some((e) => e.id === first));
});
