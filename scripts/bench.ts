// Performance benchmark on a generated 2 x 2 km town. Run: npm run bench
import { createStressMap } from '../src/dev/stressMap';
import { buildRoadGraph } from '../src/services/roadGraph';
import { TrafficEngine, evaluateNetwork, SIM_DT, SNAPSHOT_STRIDE, suggestedWarmupS } from '../src/sim/trafficEngine';
import { placesFromMap } from '../src/sim/places';
import { createProjection } from '../src/geo/projection';
import { buildRoadIndex, findNearestRoad, isolateSection, setWayTags, sectionNodeRange, wayPolyline, addRoad } from '../src/services/roadEditing';
import { createEnvironmentFromData, replaceRoads, disposeEnvironment } from '../src/services/environment';
import { isDrivableWay } from '../src/services/roadGraph';

const t = (label: string, fn: () => unknown, reps = 1): unknown => {
  let r: unknown; const s = performance.now(); for (let i = 0; i < reps; i++) r = fn(); const ms = (performance.now() - s) / reps;
  console.log(`${label.padEnd(46)} ${ms < 1 ? ms.toFixed(3) : ms.toFixed(1)} ms`); return r;
};
const map = t('generate stress town', () => createStressMap(45.075, 25.435)) as ReturnType<typeof createStressMap>;
const buildings = map.ways.filter(w => w.tags?.building).length;
console.log(`  nodes ${map.nodes.length}, ways ${map.ways.length}, buildings ${buildings}, road ways ${map.ways.filter(isDrivableWay).length}`);
const payload = { nodes: map.nodes, ways: map.ways, bbox: map.bbox };
console.log(`  worker payload (JSON size proxy): ${(JSON.stringify(payload).length / 1e6).toFixed(1)} MB`);
t('structuredClone(full map) [worker post]', () => structuredClone(payload), 3);
const graph = t('buildRoadGraph', () => buildRoadGraph(map.ways, map.nodes, map.bbox)) as ReturnType<typeof buildRoadGraph>;
console.log(`  graph nodes ${graph.nodes.length}`);
const places = t('placesFromMap', () => placesFromMap(map)) as Float32Array;
for (const n of [150, 600]) {
  const eng = t(`TrafficEngine construct (${n} cars)`, () => new TrafficEngine(graph, { seed: 1, vehicleCount: n, places })) as TrafficEngine;
  for (let i = 0; i < 600; i++) eng.step(SIM_DT);
  t(`  engine.step avg (${n} cars, ${eng.edgeCount} edges)`, () => eng.step(SIM_DT), 300);
  const out = new Float32Array(n * SNAPSHOT_STRIDE);
  t(`  writeSnapshot`, () => eng.writeSnapshot(out), 100);
  t(`  congestion() + metrics()`, () => { eng.congestion(); eng.metrics(); }, 20);
  const s16 = 16 * 0.033 / SIM_DT;
  console.log(`  => at 16x the worker needs ~${s16.toFixed(1)} steps per 33 ms tick`);
}
// A test runs up to 4 of these in parallel workers (each measures 150 s after the warm-up), so one run is the wait.
const warmup = suggestedWarmupS(graph, places);
t(`scoring run, 150 cars (${warmup} s warm-up + 150 s)`, () => evaluateNetwork(graph, { seed: 1, vehicleCount: 150, places, measureS: 150 }));
t(`scoring run, 600 cars (${warmup} s warm-up + 150 s)`, () => evaluateNetwork(graph, { seed: 1, vehicleCount: 600, places, measureS: 150 }));
const proj = createProjection(map.bbox);
const idx = t('buildRoadIndex', () => buildRoadIndex(map, proj)) as ReturnType<typeof buildRoadIndex>;
console.log(`  segments ${idx.segments.length}`);
let k = 0; const pts = Array.from({ length: 200 }, (_, i) => ({ x: Math.sin(i) * 900, z: Math.cos(i * 1.3) * 900 }));
t('findNearestRoad (per pointer move)', () => findNearestRoad(idx, pts[k++ % 200], 20), 200);
const hit = findNearestRoad(idx, { x: 10, z: 35 }, 40)!;
t('hover highlight (sectionNodeRange+wayPolyline)', () => { const r = sectionNodeRange(map, hit.segment.wayId, hit.segment.segIndex)!; wayPolyline(map, proj, hit.segment.wayId).slice(r.lo, r.hi + 1); }, 20);
t('edit: isolateSection + setWayTags', () => setWayTags(isolateSection(map, proj, hit.segment.wayId, hit.segment.segIndex).data, hit.segment.wayId, { oneway: 'yes' }), 5);
const a = findNearestRoad(idx, { x: 5, z: -35 }, 40)!, b = findNearestRoad(idx, { x: 5, z: 105 }, 40)!;
t('edit: addRoad (crossing 1 road)', () => addRoad(map, proj, [a.point, { x: 30, z: 35 }, b.point], { kind: 'road', hit: a }, { kind: 'road', hit: b }), 5);
const env = t('createEnvironmentFromData (buildings+edges+roads)', () => createEnvironmentFromData(map)) as ReturnType<typeof createEnvironmentFromData>;
const pos = env.buildings.geometry.getAttribute('position');
console.log(`  building triangles ${(pos.count / 3).toLocaleString()}, edge segments ${(env.edges.geometry.getAttribute('position').count / 2).toLocaleString()}, road triangles ${(env.roads.geometry.getAttribute('position').count / 3).toLocaleString()}`);
t('replaceRoads (every road edit)', () => replaceRoads(env, map), 3);
disposeEnvironment(env);
