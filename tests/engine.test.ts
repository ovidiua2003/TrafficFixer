import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildRoadGraph } from '../src/services/roadGraph';
import { deleteWay } from '../src/services/roadEditing';
import { createSampleMap } from '../src/services/sampleMap';
import { placesFromMap } from '../src/sim/places';
import { createStressMap } from '../src/dev/stressMap';
import { combineMetrics } from '../src/sim/metrics';
import { evaluateNetwork, SIM_DT, SNAPSHOT_STRIDE, suggestedWarmupS, TrafficEngine } from '../src/sim/trafficEngine';

const map = createSampleMap(45.075, 25.435);
const graph = buildRoadGraph(map.ways, map.nodes, map.bbox);
const places = placesFromMap(map);
const quick = { warmupS: 60, measureS: 180 };

test('scoring is deterministic for the same seed and places', () => {
  const a = evaluateNetwork(graph, { seed: 7, vehicleCount: 150, places, ...quick });
  const b = evaluateNetwork(graph, { seed: 7, vehicleCount: 150, places, ...quick });
  assert.deepEqual(a, b);
  assert.ok(a.score > 0 && a.score <= 100);
  assert.ok(a.completedTrips > 0);
});

test('more cars means a lower score', () => {
  const light = evaluateNetwork(graph, { seed: 3, vehicleCount: 50, places, ...quick });
  const heavy = evaluateNetwork(graph, { seed: 3, vehicleCount: 600, places, ...quick });
  assert.ok(heavy.score < light.score, `${heavy.score} < ${light.score}`);
});

test('editing the network changes the score', () => {
  const main = map.ways.find((w) => w.tags?.highway === 'primary' || w.tags?.highway === 'secondary');
  assert.ok(main);
  const edited = deleteWay(map, main.id);
  const g2 = buildRoadGraph(edited.ways, edited.nodes, edited.bbox);
  const before = evaluateNetwork(graph, { seed: 5, vehicleCount: 300, places, ...quick });
  const after = evaluateNetwork(g2, { seed: 5, vehicleCount: 300, places, ...quick });
  assert.notEqual(before.score, after.score);
});

test('cars in a lane never overlap', () => {
  const engine = new TrafficEngine(graph, { seed: 11, vehicleCount: 600, places });
  const snap = new Float32Array(600 * SNAPSHOT_STRIDE);
  for (let i = 0; i < 1500; i += 1) engine.step(SIM_DT);
  const n = engine.writeSnapshot(snap);
  assert.ok(n > 100);
  let tooClose = 0;
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const dx = snap[i * SNAPSHOT_STRIDE] - snap[j * SNAPSHOT_STRIDE];
      const dz = snap[i * SNAPSHOT_STRIDE + 1] - snap[j * SNAPSHOT_STRIDE + 1];
      const sameHeading = Math.cos(snap[i * SNAPSHOT_STRIDE + 2] - snap[j * SNAPSHOT_STRIDE + 2]) > 0.95;
      if (sameHeading && dx * dx + dz * dz < 1) tooClose += 1;
    }
  }
  // Cars crossing a junction may briefly sit on top of each other's lane ends; allow a tiny share.
  assert.ok(tooClose <= n * 0.01, `${tooClose} overlapping pairs`);
});

test('an updated network keeps the cars already driving', () => {
  const engine = new TrafficEngine(graph, { seed: 2, vehicleCount: 150, places });
  for (let i = 0; i < 600; i += 1) engine.step(SIM_DT);
  const before = engine.activeVehicles;
  const next = new TrafficEngine(graph, { seed: 2, vehicleCount: 150, places });
  next.adoptFrom(engine);
  assert.ok(next.activeVehicles >= before * 0.9);
  for (let i = 0; i < 100; i += 1) next.step(SIM_DT);
});

test('traffic lights go where important roads cross', () => {
  const engine = new TrafficEngine(graph, { seed: 1, vehicleCount: 10 });
  assert.ok(engine.signalCount >= 1 && engine.signalCount <= 6, `${engine.signalCount} signals`);
  const approaches = engine.signalApproaches();
  const states = engine.signalStates(approaches);
  assert.equal(states.length, approaches.length);
  assert.ok(states.some((s) => s === 2), 'some approach is green');
});

test('split scoring runs combine into one result', () => {
  const parts = [0, 1, 2].map((i) => evaluateNetwork(graph, { seed: 40 + i, vehicleCount: 150, places, warmupS: 60, measureS: 60 }));
  const combined = combineMetrics(parts);
  assert.equal(combined.completedTrips, parts.reduce((n, p) => n + p.completedTrips, 0));
  assert.equal(Math.round(combined.durationS), 180);
  const scores = parts.map((p) => p.score);
  assert.ok(combined.score >= Math.min(...scores) && combined.score <= Math.max(...scores));
});

test('warm-up grows with town size', () => {
  const small = suggestedWarmupS(graph, places);
  const big = createStressMap(45.075, 25.435);
  const bigGraph = buildRoadGraph(big.ways, big.nodes, big.bbox);
  const large = suggestedWarmupS(bigGraph, placesFromMap(big));
  assert.ok(small >= 150 && large <= 600 && large > small, `${small} < ${large}`);
  assert.equal(suggestedWarmupS(graph, places), small, 'deterministic');
});

function withJunction(control: 'priority' | 'stop' | 'signals' | 'roundabout', green?: number) {
  const engine = new TrafficEngine(graph, { seed: 1, vehicleCount: 10 });
  const pairs = engine.junctionControls();
  const ids: number[] = [];
  for (let i = 0; i < pairs.length; i += 2) ids.push(pairs[i]);
  const tagged = {
    ...map,
    nodes: map.nodes.map((n) =>
      ids.includes(n.id) ? { ...n, tags: { 'trafficfixer:control': control, ...(green ? { 'trafficfixer:green': String(green) } : {}) } } : n,
    ),
  };
  return buildRoadGraph(tagged.ways, tagged.nodes, tagged.bbox);
}

test('player junction rules override the automatic ones', () => {
  const auto = new TrafficEngine(graph, { seed: 1, vehicleCount: 10 }).junctionControls();
  const count = (pairs: Float64Array, control: number) => pairs.filter((v, i) => i % 2 === 1 && v === control).length;
  const junctions = auto.length / 2;
  assert.ok(junctions > 10);
  const stops = new TrafficEngine(withJunction('stop'), { seed: 1, vehicleCount: 10 });
  assert.equal(count(stops.junctionControls(), 3), junctions);
  assert.ok(stops.signalStates(stops.signalApproaches()).every((s) => s === 3));
  assert.equal(count(new TrafficEngine(withJunction('signals'), { seed: 1, vehicleCount: 10 }).junctionControls(), 2), junctions);
  assert.equal(count(new TrafficEngine(withJunction('priority'), { seed: 1, vehicleCount: 10 }).junctionControls(), 2), 0);
});

test('all-way stops everywhere slow traffic down; green split changes the result', () => {
  const base = evaluateNetwork(graph, { seed: 4, vehicleCount: 150, places, ...quick });
  const stops = evaluateNetwork(withJunction('stop'), { seed: 4, vehicleCount: 150, places, ...quick });
  assert.ok(stops.avgDelayS > base.avgDelayS, `${stops.avgDelayS} > ${base.avgDelayS}`);
  const even = evaluateNetwork(withJunction('signals', 0.5), { seed: 4, vehicleCount: 150, places, ...quick });
  const skewed = evaluateNetwork(withJunction('signals', 0.8), { seed: 4, vehicleCount: 150, places, ...quick });
  assert.notEqual(even.avgDelayS, skewed.avgDelayS);
});

test('trips record distance and residential share', () => {
  const m = evaluateNetwork(graph, { seed: 6, vehicleCount: 150, places, ...quick });
  assert.ok(m.sums && m.sums.tripMeters > m.completedTrips * 50);
  assert.ok(m.sums.residentialMeters > 0 && m.sums.residentialMeters < m.sums.tripMeters);
});

test('roundabouts keep traffic moving better than all-way stops', () => {
  const stops = evaluateNetwork(withJunction('stop'), { seed: 4, vehicleCount: 300, places, ...quick });
  const roundabouts = evaluateNetwork(withJunction('roundabout'), { seed: 4, vehicleCount: 300, places, ...quick });
  const engine = new TrafficEngine(withJunction('roundabout'), { seed: 1, vehicleCount: 10 });
  assert.ok(engine.junctionControls().every((v, i) => i % 2 === 0 || v === 4));
  assert.ok(roundabouts.avgDelayS < stops.avgDelayS, `${roundabouts.avgDelayS} < ${stops.avgDelayS}`);
});

test('a second lane carries more traffic, and cars in it never overlap or pass', () => {
  const wide = { ...map, ways: map.ways.map((w) => (w.tags?.highway ? { ...w, tags: { ...w.tags, lanes: w.tags.oneway === 'yes' ? '2' : '4' } } : w)) };
  const wideGraph = buildRoadGraph(wide.ways, wide.nodes, wide.bbox);
  assert.ok(Object.values(wideGraph.adjacency).flat().every((e) => e.lanes === 2));
  const narrow = evaluateNetwork(graph, { seed: 8, vehicleCount: 600, places, ...quick });
  const twoLanes = evaluateNetwork(wideGraph, { seed: 8, vehicleCount: 600, places, ...quick });
  assert.ok(twoLanes.avgDelayS < narrow.avgDelayS, `${twoLanes.avgDelayS} < ${narrow.avgDelayS}`);

  const engine = new TrafficEngine(wideGraph, { seed: 3, vehicleCount: 600, places });
  const snap = new Float32Array(600 * SNAPSHOT_STRIDE);
  for (let step = 0; step < 1500; step += 1) {
    engine.step(SIM_DT);
    // Queues stay ordered front to back (the engine relies on it).
    for (const queue of (engine as unknown as { queues: { pos: number }[][] }).queues) {
      for (let i = 1; i < queue.length; i += 1) assert.ok(queue[i].pos <= queue[i - 1].pos + 1e-9, 'queue order');
    }
  }
  const n = engine.writeSnapshot(snap);
  let tooClose = 0;
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const d = Math.hypot(snap[i * SNAPSHOT_STRIDE] - snap[j * SNAPSHOT_STRIDE], snap[i * SNAPSHOT_STRIDE + 1] - snap[j * SNAPSHOT_STRIDE + 1]);
      if (d < 1 && Math.cos(snap[i * SNAPSHOT_STRIDE + 2] - snap[j * SNAPSHOT_STRIDE + 2]) > 0.95) tooClose += 1;
    }
  }
  assert.ok(tooClose <= n * 0.01, `${tooClose} overlapping pairs`);
});

/** The sample map with the same signs on every arm of every junction. */
function withSigns(codes: string) {
  const engine = new TrafficEngine(graph, { seed: 1, vehicleCount: 10 });
  const pairs = engine.junctionControls();
  const ids = new Set<number>();
  for (let i = 0; i < pairs.length; i += 2) ids.add(pairs[i]);
  const tag = [0, 90, 180, 270].map((b) => `${b}:${codes}`).join('|');
  const tagged = { ...map, nodes: map.nodes.map((n) => (ids.has(n.id) ? { ...n, tags: { 'trafficfixer:signs': tag } } : n)) };
  return buildRoadGraph(tagged.ways, tagged.nodes, tagged.bbox);
}

type Internals = {
  vehicles: { active: boolean; route: number[] }[];
  edgeDirX: Float64Array;
  edgeDirZ: Float64Array;
  edgeTo: Int32Array;
  edgeFrom: Int32Array;
  edgePriority: Uint8Array;
  nodeIn: number[][];
  nodeJunction: Uint8Array;
  edgeNoEntry: Uint8Array;
};

test('no left turns: no car route turns left at a signed junction', () => {
  const engine = new TrafficEngine(withSigns('nl'), { seed: 5, vehicleCount: 300, places });
  for (let i = 0; i < 1200; i += 1) engine.step(SIM_DT);
  const x = engine as unknown as Internals;
  let turns = 0;
  for (const v of x.vehicles) {
    for (let k = 1; k < v.route.length; k += 1) {
      const [e, f] = [v.route[k - 1], v.route[k]];
      if (!x.nodeJunction[x.edgeTo[e]]) continue;
      turns += 1;
      const cross = x.edgeDirX[e] * x.edgeDirZ[f] - x.edgeDirZ[e] * x.edgeDirX[f];
      const dot = x.edgeDirX[e] * x.edgeDirX[f] + x.edgeDirZ[e] * x.edgeDirZ[f];
      const angle = (Math.atan2(cross, dot) * 180) / Math.PI;
      assert.ok(!(angle < -35 && angle > -155), `left turn at node ${x.edgeTo[e]}`);
    }
  }
  assert.ok(turns > 100, 'routes do pass junctions');
  assert.ok(engine.metrics(0).completedTrips > 50, 'traffic still flows');
});

test('no entry: nobody drives into a no-entry road', () => {
  const engine = new TrafficEngine(withSigns('ne'), { seed: 5, vehicleCount: 200, places });
  const x = engine as unknown as Internals;
  assert.ok(x.edgeNoEntry.some((v) => v === 1));
  for (let i = 0; i < 600; i += 1) engine.step(SIM_DT);
  for (const v of x.vehicles) for (const e of v.route.slice(1)) assert.equal(x.edgeNoEntry[e], 0);
});

test('give way signs override road types; stop signs cost more time than give way', () => {
  const signed = new TrafficEngine(withSigns('gw'), { seed: 1, vehicleCount: 10 });
  const x = signed as unknown as Internals;
  // Every road signed: nobody has priority anywhere.
  assert.ok(x.edgePriority.every((p) => p === 0));
  assert.equal(signed.signalCount, 0, 'signs replace the guessed lights');
  const gw = evaluateNetwork(withSigns('gw'), { seed: 4, vehicleCount: 150, places, ...quick });
  const st = evaluateNetwork(withSigns('st'), { seed: 4, vehicleCount: 150, places, ...quick });
  assert.ok(st.avgDelayS > gw.avgDelayS, `${st.avgDelayS} > ${gw.avgDelayS}`);
});
