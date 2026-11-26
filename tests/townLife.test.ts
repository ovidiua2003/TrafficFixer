import assert from 'node:assert/strict';
import { test } from 'node:test';

import { applyEdit, buildingFootprints } from '../src/game/edits';
import { turnPermitted, SIGN_BITS } from '../src/game/signs';
import { createProjection } from '../src/geo/projection';
import { buildRoadIndex } from '../src/services/roadEditing';
import { buildRoadGraph, isDrivableWay } from '../src/services/roadGraph';
import { createSampleMap } from '../src/services/sampleMap';
import { placesFromMap } from '../src/sim/places';
import { SIM_DT, TrafficEngine } from '../src/sim/trafficEngine';
import type { TownLife } from '../src/types/graph';
import type { MapData } from '../src/types/osm';

const map = createSampleMap(45.075, 25.435);
const projection = createProjection(map.bbox);
const ctx = (data: MapData) => ({ projection, index: buildRoadIndex(data, projection), buildings: buildingFootprints(data) });
const places = placesFromMap(map);

function run(data: MapData, life: TownLife, seconds: number, seed = 7) {
  const graph = buildRoadGraph(data.ways, data.nodes, data.bbox);
  const engine = new TrafficEngine(graph, { seed, vehicleCount: 250, places, life });
  for (let i = 0; i < seconds / SIM_DT; i += 1) engine.step(SIM_DT);
  return engine;
}

test('blue signs allow only their turns', () => {
  const os = SIGN_BITS.os;
  assert.ok(turnPermitted(os, 'straight'));
  assert.ok(!turnPermitted(os, 'left') && !turnPermitted(os, 'right') && !turnPermitted(os, 'uturn'));
  for (const code of ['or', 'ra'] as const) {
    assert.ok(turnPermitted(SIGN_BITS[code], 'right'));
    assert.ok(!turnPermitted(SIGN_BITS[code], 'straight') && !turnPermitted(SIGN_BITS[code], 'left'));
  }
  assert.ok(turnPermitted(SIGN_BITS.sr, 'straight') && turnPermitted(SIGN_BITS.sr, 'right') && !turnPermitted(SIGN_BITS.sr, 'left'));
  // A ban still wins over a blue sign.
  assert.ok(!turnPermitted(SIGN_BITS.sr | SIGN_BITS.nr, 'right'));
  assert.ok(turnPermitted(0, 'left'));
});

test('cars obey a "turn right" sign', () => {
  // Every road into the main crossing (Row 4 / Column 4 of the sample town, at 60, 60) must turn right.
  const centre = map.nodes.find((n) => {
    const p = projection.toLocal(n.lat, n.lon);
    return Math.hypot(p.x - 60, p.z - 60) < 1;
  });
  assert.ok(centre, 'sample town has a node at the centre');
  const signed = { ...map, nodes: map.nodes.map((n) => (n.id === centre.id ? { ...n, tags: { ...n.tags, 'trafficfixer:signs': '0:or|90:or|180:or|270:or' } } : n)) };
  const engine = run(signed, {}, 400);
  const x = engine as unknown as { vehicles: { route: number[]; ri: number }[]; edgeTo: Int32Array; edgeFrom: Int32Array; nodeIds: number[]; edgeDirX: Float64Array; edgeDirZ: Float64Array };
  const c = x.nodeIds.indexOf(centre.id);
  let turns = 0;
  for (const v of x.vehicles) {
    for (let k = 0; k + 1 < v.route.length; k += 1) {
      const e = v.route[k];
      const f = v.route[k + 1];
      if (x.edgeTo[e] !== c) continue;
      const cross = x.edgeDirX[e] * x.edgeDirZ[f] - x.edgeDirZ[e] * x.edgeDirX[f];
      assert.ok(cross > 0.5, 'only right turns through the centre');
      turns += 1;
    }
  }
  assert.ok(turns > 0, 'some cars still use it');
});

test('parked cars: manoeuvres hold traffic up on side streets; no stopping clears them', () => {
  const off = run(map, {}, 900);
  const on = run(map, { parking: true }, 900);
  const x = on as unknown as { parkEdges: Int32Array; edgeNarrow: Float32Array };
  assert.ok(x.parkEdges.length > 10, 'side streets have parking');
  assert.ok([...x.edgeNarrow].some((f) => f < 1), 'parked cars narrow two-way side streets');
  assert.ok(on.metrics(300).avgDelayS > off.metrics(300).avgDelayS, 'slower with parking');

  // Every side street: no stopping.
  const cleared = { ...map, ways: map.ways.map((w) => (isDrivableWay(w) && w.tags?.highway === 'residential' ? { ...w, tags: { ...w.tags, 'trafficfixer:parking': 'nostop' } } : w)) };
  const none = run(cleared, { parking: true }, 60) as unknown as { parkEdges: Int32Array; edgeNarrow: Float32Array };
  assert.equal(none.parkEdges.length, 0);
  assert.ok([...none.edgeNarrow].every((f) => f === 1));

  // Same seed, same street life.
  assert.deepEqual(run(map, { parking: true }, 300).metrics(0), run(map, { parking: true }, 300).metrics(0));
});

test('pedestrians cross; a zebra gathers them and cars stop for them without hitting anyone', () => {
  const plain = run(map, { pedestrians: true }, 900);
  const before = plain.metrics(0);
  assert.ok((before.sums?.pedCrossings ?? 0) > 20, 'people cross roads');
  assert.equal(before.jaywalkShare, 1, 'no crossings yet: everyone crosses where they are');

  // A zebra on the main road, between two junctions.
  const at: [number, number] = [0, 60]; // the main road (Row 4), between two junctions
  const edited = applyEdit(map, { t: 'crossing', at, kind: 'zebra' }, ctx(map));
  assert.equal(edited.cost, 3_000);
  const engine = new TrafficEngine(buildRoadGraph(edited.data.ways, edited.data.nodes, edited.data.bbox), { seed: 7, vehicleCount: 250, places, life: { pedestrians: true } });
  const x = engine as unknown as {
    crossings: { inEdges: number[]; closed: number; crossers: unknown[] }[];
    queues: { pos: number; v: number }[][];
    edgeLen: Float64Array;
    activeEvents: { kind: string; edge: number; rev: number; pos: number }[];
    edgeBlockPos: Float64Array;
  };
  assert.equal(x.crossings.length, 1);
  let closedSteps = 0;
  const prev = new Map<object, number>();
  for (let i = 0; i < 900 / SIM_DT; i += 1) {
    engine.step(SIM_DT);
    const c = x.crossings[0];
    if (c.closed === 2) closedSteps += 1;
    // Nobody drives through a closed crossing or through someone crossing elsewhere.
    for (const e of c.inEdges) {
      const line = x.edgeLen[e] - 1.5;
      for (const v of x.queues[e]) {
        const was = prev.get(v);
        if (c.closed === 2 && c.crossers.length && was !== undefined) assert.ok(!(was < line - 0.3 && v.pos >= line), 'car ran the zebra');
      }
    }
    for (const ev of x.activeEvents) {
      if (ev.kind !== 'pedestrian') continue;
      for (const v of x.queues[ev.edge]) {
        const was = prev.get(v);
        if (was !== undefined) assert.ok(!(was < ev.pos - 0.3 && v.pos >= ev.pos), 'car ran into a pedestrian');
      }
    }
    prev.clear();
    for (const q of x.queues) for (const v of q) prev.set(v, v.pos);
  }
  const after = engine.metrics(0);
  assert.ok(closedSteps > 0, 'cars stopped for people at the zebra');
  assert.ok((after.jaywalkShare ?? 1) < (before.jaywalkShare ?? 1), 'fewer people cross away from a crossing');

  // Lights for it, and removing it.
  const lit = applyEdit(edited.data, { t: 'crossing', at, kind: 'signals' }, ctx(edited.data));
  assert.equal(lit.cost, 8_000);
  const gone = applyEdit(lit.data, { t: 'crossing', at, kind: 'none' }, ctx(lit.data));
  assert.equal(gone.cost, 3_000);
  assert.throws(() => applyEdit(map, { t: 'crossing', at: [-56, 60], kind: 'zebra' }, ctx(map)), /Too close to the junction/);
});

test('pedestrian lights stop cars only when someone is waiting', () => {
  const at: [number, number] = [60, 0]; // Column 4
  const lit = applyEdit(map, { t: 'crossing', at, kind: 'signals' }, ctx(map));
  const engine = new TrafficEngine(buildRoadGraph(lit.data.ways, lit.data.nodes, lit.data.bbox), { seed: 3, vehicleCount: 250, places, life: { pedestrians: true } });
  const x = engine as unknown as { crossings: { stage: number; waiting: unknown[] }[] };
  const stages = new Set<number>();
  for (let i = 0; i < 900 / SIM_DT; i += 1) {
    engine.step(SIM_DT);
    stages.add(x.crossings[0].stage);
  }
  assert.deepEqual([...stages].sort(), [0, 1, 2], 'green, amber and walk phases happen');
  const approaches = engine.signalApproaches();
  assert.ok(approaches.length >= 2, 'its car lights show on the map');
});

test('parking rule edits cost a sign at each end', () => {
  const at: [number, number] = [-60, 0]; // Column 3, residential
  const way = applyEdit(map, { t: 'parking', at, rule: 'no' }, ctx(map));
  assert.equal(way.cost, 2_000);
  const swap = applyEdit(way.data, { t: 'parking', at, rule: 'nostop' }, ctx(way.data));
  assert.equal(swap.cost, 3_000);
  const back = applyEdit(swap.data, { t: 'parking', at, rule: 'yes' }, ctx(swap.data));
  assert.equal(back.cost, 1_000);
  assert.equal(applyEdit(back.data, { t: 'parking', at, rule: 'yes' }, ctx(back.data)).cost, 0);
});

test('a divided road gets a crossing on each half', () => {
  // Two one-way roads 8 m apart (a dual carriageway), joined at both ends by cross streets.
  const pr = createProjection(map.bbox);
  const geo = (x: number, z: number) => pr.toGeo(x, z);
  const node = (id: number, x: number, z: number) => ({ type: 'node' as const, id, ...geo(x, z) });
  const nodes = [node(1, -100, -4), node(2, 100, -4), node(3, 100, 4), node(4, -100, 4), node(5, -100, -60), node(6, 100, -60)];
  const ways = [
    { type: 'way' as const, id: 10, nodes: [1, 2], tags: { highway: 'primary', oneway: 'yes' } },
    { type: 'way' as const, id: 11, nodes: [3, 4], tags: { highway: 'primary', oneway: 'yes' } },
    { type: 'way' as const, id: 12, nodes: [5, 1, 4], tags: { highway: 'residential' } },
    { type: 'way' as const, id: 13, nodes: [6, 2, 3], tags: { highway: 'residential' } },
  ];
  const divided: MapData = { bbox: map.bbox, nodes, ways, rawElements: [...nodes, ...ways] };
  const one = applyEdit(divided, { t: 'crossing', at: [0, -4], kind: 'zebra' }, ctx(divided));
  const two = applyEdit(one.data, { t: 'crossing', at: [0, 4], kind: 'zebra' }, ctx(one.data));
  assert.equal(two.cost, 3_000, 'the second half gets its own crossing');
  assert.equal(two.data.nodes.filter((n) => n.tags?.['trafficfixer:crossing']).length, 2);
  // Still one crossing per half.
  assert.throws(() => applyEdit(two.data, { t: 'crossing', at: [10, 4], kind: 'zebra' }, ctx(two.data)), /already a crossing/);
  // Changing one leaves the other alone.
  const lit = applyEdit(two.data, { t: 'crossing', at: [0, 4], kind: 'signals' }, ctx(two.data));
  assert.deepEqual(lit.data.nodes.filter((n) => n.tags?.['trafficfixer:crossing']).map((n) => n.tags?.['trafficfixer:crossing']).sort(), ['signals', 'zebra']);
});
