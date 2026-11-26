import assert from 'node:assert/strict';
import { test } from 'node:test';

import { dailyChallenge, DAILY_TOWNS } from '../src/game/daily';
import { applyEdit, buildingFootprints, replayEdits, sectionPoint, xz, type EditOp } from '../src/game/edits';
import { COSTS } from '../src/game/rules';
import { decodeShare, encodeShare } from '../src/game/share';
import { createProjection } from '../src/geo/projection';
import { buildRoadIndex, findNearestRoad } from '../src/services/roadEditing';
import { buildRoadGraph } from '../src/services/roadGraph';
import { createSampleMap } from '../src/services/sampleMap';

const original = createSampleMap(45.075, 25.435);
const projection = createProjection(original.bbox);

function playSession(): { ops: EditOp[]; data: typeof original; spent: number } {
  let data = original;
  let buildings = buildingFootprints(data);
  let spent = 0;
  const ops: EditOp[] = [];
  const run = (op: EditOp) => {
    const result = applyEdit(data, op, { projection, index: buildRoadIndex(data, projection), buildings });
    data = result.data;
    spent += result.cost;
    const gone = new Set(result.demolished);
    buildings = buildings.filter((b) => !gone.has(b.id));
    ops.push(op);
  };
  const hit = (x: number, z: number) => findNearestRoad(buildRoadIndex(data, projection), { x, z }, 10)!;
  run({ t: 'speed', at: sectionPoint(hit(0, -180)), kmh: 30 });
  run({ t: 'dir', at: sectionPoint(hit(120, -60)), dir: 'forward' });
  // A diagonal road straight through a block, knocking buildings down.
  const a = hit(-60, -100).point;
  const b = hit(60, 40).point;
  run({ t: 'road', path: [xz(a), xz({ x: 0, z: -30 }), xz(b)] });
  run({ t: 'close', at: sectionPoint(hit(-180, 100)) });
  run({ t: 'junction', at: xz({ x: 60, z: 60 }), from: 1, to: 2, green: 0.6 });
  run({ t: 'junction', at: xz({ x: -60, z: 180 }), from: 1, to: 4 });
  run({ t: 'lanes', at: sectionPoint(hit(180, 120)), lanes: 2 });
  run({ t: 'signs', at: xz({ x: -60, z: -60 }), bearing: 0, signs: ['gw', 'nl'] });
  run({ t: 'signs', at: xz({ x: -60, z: -60 }), bearing: 0, signs: ['st', 'nl'] });
  return { ops, data, spent };
}

test('replaying recorded edits rebuilds the same network at the same cost', () => {
  const live = playSession();
  assert.ok(live.spent > COSTS.lights + COSTS.roundabout + 100 * COSTS.lanePerMeter + 3 * COSTS.sign);
  const replay = replayEdits(original, live.ops, projection);
  assert.equal(replay.failed, 0);
  assert.equal(replay.spent, live.spent);
  assert.ok(replay.demolished > 0, 'the road went through buildings');
  const g1 = buildRoadGraph(live.data.ways, live.data.nodes, live.data.bbox);
  const g2 = buildRoadGraph(replay.data.ways, replay.data.nodes, replay.data.bbox);
  const shape = (g: typeof g1) => g.nodes.map((n) => [n.lat.toFixed(7), n.lon.toFixed(7), n.control ?? '', n.signs ?? '', (g.adjacency[String(n.id)] ?? []).length]);
  assert.ok(g1.nodes.some((n) => n.signs === '0:st,nl'), 'stop replaced give way, the ban stayed');
  assert.deepEqual(shape(g2), shape(g1));
});

test('share links round-trip and stay short', async () => {
  const { ops } = playSession();
  const fix = { v: 1 as const, loc: { name: 'Pucioasa', lat: 45.075, lon: 25.435, sizeM: 1500 }, cars: 300, seed: 7, runs: 3, ops, score: 71 };
  const text = await encodeShare(fix);
  assert.match(text, /^[A-Za-z0-9_-]+$/);
  assert.ok(text.length < 1500, `${text.length} characters`);
  assert.deepEqual(await decodeShare(text), fix);
  await assert.rejects(decodeShare('not-a-link'));
});

test('daily challenge is the same all day and changes between days', () => {
  const a = dailyChallenge(new Date('2026-11-24T01:00:00Z'));
  const b = dailyChallenge(new Date('2026-11-24T23:00:00Z'));
  assert.deepEqual(a, b);
  const week = new Set(Array.from({ length: 7 }, (_, i) => dailyChallenge(new Date(Date.UTC(2026, 10, 24 + i))).seed));
  assert.equal(week.size, 7);
  assert.ok(DAILY_TOWNS.includes(a.location));
});

test('a shared fix replays at the difficulty it was made in', () => {
  const { ops, spent } = playSession();
  assert.equal(replayEdits(original, ops, projection, 0).spent, 0, 'sandbox: free');
  const easy = replayEdits(original, ops, projection, 0.5).spent;
  assert.ok(Math.abs(easy - spent / 2) <= ops.length, `${easy} is about half of ${spent}`);
});
