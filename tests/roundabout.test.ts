import assert from 'node:assert/strict';
import { test } from 'node:test';

import { applyEdit, buildingFootprints } from '../src/game/edits';
import { detectRoundabouts, findRoundabout, ROUNDABOUT_RADIUS, roundabouts } from '../src/game/roundabout';
import { createProjection } from '../src/geo/projection';
import { addRoad, buildRoadIndex, findNearestRoad } from '../src/services/roadEditing';
import { buildRoadGraph, findPathAStar, isDrivableWay } from '../src/services/roadGraph';
import { createSampleMap } from '../src/services/sampleMap';
import { placesFromMap } from '../src/sim/places';
import { SIM_DT, TrafficEngine } from '../src/sim/trafficEngine';
import type { MapData } from '../src/types/osm';
import { bearingOf, parseSigns, signsAt } from '../src/game/signs';

const map = createSampleMap(45.075, 25.435);
const projection = createProjection(map.bbox);
const ctx = (data: MapData) => ({ projection, index: buildRoadIndex(data, projection), buildings: buildingFootprints(data) });
const at: [number, number] = [-60, 60];

test('a roundabout is a one-way ring the cars drive round', () => {
  const result = applyEdit(map, { t: 'junction', at, from: 1, to: 4 }, ctx(map));
  const data = result.data;
  const found = findRoundabout(data, projection, { x: at[0], z: at[1] });
  assert.ok(found, 'ring built');
  assert.equal(found.way.tags?.oneway, 'yes');
  assert.ok(Math.hypot(found.centre.x - at[0], found.centre.z - at[1]) < 1);
  const ring = found.way.nodes;
  assert.equal(ring[0], ring[ring.length - 1], 'closed ring');
  // Anticlockwise seen from above (north up): the angle grows along the ring.
  const nodes = new Map(data.nodes.map((n) => [n.id, n]));
  const angle = (id: number) => {
    const p = projection.toLocal(nodes.get(id)!.lat, nodes.get(id)!.lon);
    return Math.atan2(-(p.z - at[1]), p.x - at[0]);
  };
  let turn = 0;
  for (let i = 1; i < ring.length; i += 1) {
    let d = angle(ring[i]) - angle(ring[i - 1]);
    d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2;
    turn += d;
  }
  assert.ok(Math.abs(turn - Math.PI * 2) < 0.01, 'one full anticlockwise turn');
  // The four roads now join the ring, and nothing reaches the old centre.
  const attachments = ring.slice(0, -1).filter((id) => data.ways.some((w) => w.id !== found.way.id && isDrivableWay(w) && w.nodes.includes(id)));
  assert.equal(attachments.length, 4);
  for (const id of attachments) {
    const p = projection.toLocal(nodes.get(id)!.lat, nodes.get(id)!.lon);
    assert.ok(Math.abs(Math.hypot(p.x - at[0], p.z - at[1]) - ROUNDABOUT_RADIUS) < 0.5);
    assert.match(nodes.get(id)!.tags?.['trafficfixer:signs'] ?? '', /gw,nu/);
  }

  // Still possible to drive from everywhere to everywhere.
  const before = buildRoadGraph(map.ways, map.nodes, map.bbox);
  const after = buildRoadGraph(data.ways, data.nodes, data.bbox);
  const sample = after.nodes.filter((n) => (after.adjacency[String(n.id)] ?? []).length > 0).filter((_, i) => i % 7 === 0);
  for (const a of sample) for (const b of sample.slice(0, 6)) if (a.id !== b.id) assert.ok(findPathAStar(after, a.id, b.id), `${a.id} -> ${b.id}`);
  assert.ok(before.nodes.length > 0);

  // Cars use the ring, and entries give way to it.
  const engine = new TrafficEngine(after, { seed: 3, vehicleCount: 300, places: placesFromMap(map) });
  for (let i = 0; i < 1500; i += 1) engine.step(SIM_DT);
  const x = engine as unknown as { vehicles: { route: number[] }[]; edgeTo: Int32Array; edgeFrom: Int32Array; nodeIds: number[]; edgePriority: Uint8Array };
  const ringSet = new Set(ring);
  const onRing = (e: number) => ringSet.has(x.nodeIds[x.edgeFrom[e]]) && ringSet.has(x.nodeIds[x.edgeTo[e]]);
  assert.ok(x.vehicles.some((v) => v.route.filter(onRing).length >= 2), 'some routes go round the ring');
  for (let e = 0; e < x.edgeTo.length; e += 1) {
    if (!ringSet.has(x.nodeIds[x.edgeTo[e]]) || !attachments.includes(x.nodeIds[x.edgeTo[e]])) continue;
    assert.equal(x.edgePriority[e], onRing(e) ? 1 : 0, 'ring has priority over entries');
  }
  assert.ok(engine.metrics(0).completedTrips > 50);
});

test('switching a roundabout back joins the roads in the middle again', () => {
  const round = applyEdit(map, { t: 'junction', at, from: 1, to: 4 }, ctx(map)).data;
  const back = applyEdit(round, { t: 'junction', at, from: 4, to: 2 }, ctx(round));
  assert.equal(findRoundabout(back.data, projection, { x: at[0], z: at[1] }), null);
  const g = buildRoadGraph(back.data.ways, back.data.nodes, back.data.bbox);
  const centre = g.nodes.find((n) => n.control === 'signals');
  assert.ok(centre, 'lights at the new centre');
  assert.equal(new Set(g.adjacency[String(centre.id)].map((e) => e.to)).size, 4, 'four roads meet there');
  assert.equal(back.cost, 20_000);
});

test('no room for a roundabout: a clear message, nothing changed', () => {
  // Two junctions 5 m apart.
  const tight: MapData = JSON.parse(JSON.stringify(map));
  const centre = tight.nodes.find((n) => {
    const p = projection.toLocal(n.lat, n.lon);
    return Math.hypot(p.x - at[0], p.z - at[1]) < 0.5;
  })!;
  const geo = projection.toGeo(at[0] + 5, at[1] + 30);
  const near = projection.toGeo(at[0] + 5, at[1]);
  tight.nodes.push({ type: 'node', id: 900, lat: near.lat, lon: near.lon }, { type: 'node', id: 901, lat: geo.lat, lon: geo.lon });
  const row = tight.ways.find((w) => w.tags?.highway && w.nodes.includes(centre.id) && w.tags.name?.startsWith('Row'))!;
  const k = row.nodes.indexOf(centre.id);
  row.nodes.splice(k + 1, 0, 900);
  tight.ways.push({ type: 'way', id: 902, nodes: [900, 901], tags: { highway: 'residential' } });
  assert.throws(() => applyEdit(tight, { t: 'junction', at, from: 1, to: 4 }, ctx(tight)), /too close/);
});

/** A town crossing with a roundabout mapped the way the tiles deliver it: eight short one-way pieces. */
function tileStyleRoundabout(radius: number): MapData {
  const bbox = { minLat: 45.07, maxLat: 45.08, minLon: 25.43, maxLon: 25.44 };
  const pr = createProjection(bbox);
  const nodes: MapData['nodes'] = [];
  let id = 1;
  const node = (x: number, z: number) => {
    const g = pr.toGeo(x, z);
    nodes.push({ type: 'node', id, lat: g.lat, lon: g.lon });
    return id++;
  };
  const ways: MapData['ways'] = [];
  // Ring points every 45 degrees, anticlockwise (angle grows), starting east.
  const ring = Array.from({ length: 8 }, (_, i) => node(Math.cos((i * Math.PI) / 4) * radius, -Math.sin((i * Math.PI) / 4) * radius));
  for (let i = 0; i < 8; i += 1) ways.push({ type: 'way', id: 100 + i, nodes: [ring[i], ring[(i + 1) % 8]], tags: { highway: 'secondary', oneway: 'yes' } });
  // Four roads, east/north/west/south, from 200 m out to the ring.
  [0, 2, 4, 6].forEach((k, j) => {
    const a = (k * Math.PI) / 4;
    const far = node(Math.cos(a) * 200, -Math.sin(a) * 200);
    ways.push({ type: 'way', id: 200 + j, nodes: [far, ring[k]], tags: { highway: 'secondary', name: `Road ${j}` } });
  });
  return { bbox, nodes, ways, rawElements: [...nodes, ...ways] };
}

test('roundabouts drawn as one-way pieces become one proper roundabout', () => {
  const raw = tileStyleRoundabout(9);
  const pr = createProjection(raw.bbox);
  const data = detectRoundabouts(raw, pr);
  const rings = roundabouts(data, pr);
  assert.equal(rings.length, 1);
  assert.ok(Math.abs(rings[0].radius - 9) < 0.5);
  assert.ok(!data.ways.some((w) => w.id >= 100 && w.id < 108), 'the pieces are gone');
  assert.equal(data.nodes.filter((n) => /gw/.test(n.tags?.['trafficfixer:signs'] ?? '')).length, 4, 'entries give way');
  // Traffic flows through it.
  const g = buildRoadGraph(data.ways, data.nodes, data.bbox);
  // The four far ends of the roads, 200 m out.
  const ends = g.nodes.filter((n) => Math.hypot(pr.toLocal(n.lat, n.lon).x, pr.toLocal(n.lat, n.lon).z) > 150).map((n) => n.id);
  assert.equal(ends.length, 4);
  for (const a of ends) for (const b of ends) if (a !== b) assert.ok(findPathAStar(g, a, b));
  // And it can be taken out like one the player built.
  const back = applyEdit(data, { t: 'junction', at: [0, 0], from: 4, to: 1 }, { projection: pr, index: buildRoadIndex(data, pr), buildings: [] });
  const g2 = buildRoadGraph(back.data.ways, back.data.nodes, back.data.bbox);
  assert.equal(roundabouts(back.data, pr).length, 0);
  assert.ok(g2.nodes.some((n) => new Set((g2.adjacency[String(n.id)] ?? []).map((e) => e.to)).size === 4), 'four roads meet in the middle');
  // A straight one-way street is not a roundabout.
  assert.equal(roundabouts(detectRoundabouts(map, projection), projection).length, 0);
});

test('after deleting a map roundabout, a new crossing there can become a roundabout', () => {
  const raw = tileStyleRoundabout(9);
  const pr = createProjection(raw.bbox);
  let data = detectRoundabouts(raw, pr);
  // Delete the ring: the four roads now end 9 m from the middle.
  const ring = roundabouts(data, pr)[0].way;
  data = { ...data, ways: data.ways.filter((w) => w.id !== ring.id) };
  // Draw two roads across, east to west and north to south, snapped to the road ends.
  const road = (from: [number, number], to: [number, number]) => {
    const index = buildRoadIndex(data, pr);
    const a = findNearestRoad(index, { x: from[0], z: from[1] }, 3)!;
    const b = findNearestRoad(index, { x: to[0], z: to[1] }, 3)!;
    data = addRoad(data, pr, [a.point, b.point], { kind: 'road', hit: a }, { kind: 'road', hit: b }).data;
  };
  road([9, 0], [-9, 0]);
  road([0, -9], [0, 9]);
  const result = applyEdit(data, { t: 'junction', at: [0, 0], from: 1, to: 4 }, { projection: pr, index: buildRoadIndex(data, pr), buildings: [] });
  assert.equal(roundabouts(result.data, pr).length, 1);
  const g = buildRoadGraph(result.data.ways, result.data.nodes, result.data.bbox);
  // The four far ends of the roads, 200 m out.
  const ends = g.nodes.filter((n) => Math.hypot(pr.toLocal(n.lat, n.lon).x, pr.toLocal(n.lat, n.lon).z) > 150).map((n) => n.id);
  assert.equal(ends.length, 4);
  const deadEnds = g.nodes.filter((n) => Math.hypot(pr.toLocal(n.lat, n.lon).x, pr.toLocal(n.lat, n.lon).z) < 150 && new Set([...(g.adjacency[String(n.id)] ?? []).map((e) => e.to), ...Object.entries(g.adjacency).filter(([, es]) => es.some((e) => e.to === n.id)).map(([k]) => Number(k))]).size === 1);
  assert.equal(deadEnds.length, 0, 'no leftover stubs near the roundabout');
  for (const a of ends) for (const b of ends) if (a !== b) assert.ok(findPathAStar(g, a, b), `${a} -> ${b}`);
});

test('a short dead-end stub inside the ring does not stop a roundabout', () => {
  const stub: MapData = JSON.parse(JSON.stringify(map));
  const centre = stub.nodes.find((n) => {
    const p = projection.toLocal(n.lat, n.lon);
    return Math.hypot(p.x - at[0], p.z - at[1]) < 0.5;
  })!;
  const end = projection.toGeo(at[0] + 4, at[1] + 5);
  stub.nodes.push({ type: 'node', id: 910, lat: end.lat, lon: end.lon });
  stub.ways.push({ type: 'way', id: 911, nodes: [centre.id, 910], tags: { highway: 'service' } });
  const result = applyEdit(stub, { t: 'junction', at, from: 1, to: 4 }, ctx(stub));
  assert.ok(!result.data.ways.some((w) => w.id === 911), 'stub removed');
  assert.equal(roundabouts(result.data, projection).length, 1);
});

test('junctions the player created by drawing roads can be edited', () => {
  // Player-made nodes have negative ids; finding them by position must still work.
  const free = (x: number, z: number) => ({ kind: 'free' as const, point: { x, z } });
  const drawn = addRoad(map, projection, [{ x: -250, z: -250 }, { x: 250, z: 230 }], free(-250, -250), free(250, 230)).data;
  const crossing = drawn.nodes.find((n) => n.id < 0 && drawn.ways.filter((w) => w.nodes.includes(n.id)).length >= 2)!;
  const p = projection.toLocal(crossing.lat, crossing.lon);
  const result = applyEdit(drawn, { t: 'junction', at: [p.x, p.z], from: 1, to: 2 }, ctx(drawn));
  assert.equal(result.data.nodes.find((n) => n.id === crossing.id)?.tags?.['trafficfixer:control'], 'signals');
});

test('a roundabout can be made bigger and smaller, keeping its direction', () => {
  const round = applyEdit(map, { t: 'junction', at, from: 1, to: 4 }, ctx(map)).data;
  // A bigger ring through the town's buildings knocks them down (and costs it).
  const through = applyEdit(round, { t: 'rsize', at, radius: 20 }, ctx(round));
  assert.ok(through.demolished.length > 0 && through.cost > 50_000, 'buildings in the way');
  const big = applyEdit(round, { t: 'rsize', at, radius: 20 }, { ...ctx(round), buildings: [] });
  const grown = roundabouts(big.data, projection);
  assert.equal(grown.length, 1);
  assert.ok(Math.abs(grown[0].radius - 20) < 1, `radius ${grown[0].radius}`);
  // Works plus about 50 m of extra ring at 300 a metre.
  assert.ok(big.cost > 3_000 + 2 * Math.PI * 7 * 300 && big.cost < 3_000 + 2 * Math.PI * 9 * 300 + 1, `cost ${big.cost}`);
  const g = buildRoadGraph(big.data.ways, big.data.nodes, big.data.bbox);
  const ids = g.nodes.filter((n) => (g.adjacency[String(n.id)] ?? []).length > 0).filter((_, i) => i % 9 === 0);
  for (const a of ids.slice(0, 8)) for (const b of ids.slice(0, 8)) if (a.id !== b.id) assert.ok(findPathAStar(g, a.id, b.id), `${a.id} -> ${b.id}`);

  // Entries still give way to the ring after it grew.
  const ringNodes = new Set(grown[0].way.nodes);
  const byId = new Map(big.data.nodes.map((n) => [n.id, n]));
  const pos = (id: number) => projection.toLocal(byId.get(id)!.lat, byId.get(id)!.lon);
  let entries = 0;
  for (const way of big.data.ways) {
    if (way.id === grown[0].way.id || !isDrivableWay(way)) continue;
    way.nodes.forEach((id, k) => {
      if (!ringNodes.has(id)) return;
      const next = way.nodes[k === 0 ? 1 : k - 1];
      const p = pos(id);
      const q = pos(next);
      const arms = parseSigns(byId.get(id)!.tags?.['trafficfixer:signs']);
      assert.ok(signsAt(arms, bearingOf(q.x - p.x, q.z - p.z)).includes('gw'), 'give way kept on the entry');
      entries += 1;
    });
  }
  assert.equal(entries, 4);

  const small = applyEdit(big.data, { t: 'rsize', at, radius: 9 }, ctx(big.data));
  assert.ok(Math.abs(roundabouts(small.data, projection)[0].radius - 9) < 1);
  assert.equal(small.cost, 3_000, 'making it smaller is only the works');
  // Same size again: nothing to pay.
  assert.equal(applyEdit(small.data, { t: 'rsize', at, radius: 9 }, ctx(small.data)).cost, 0);
});

test('a mapped clockwise roundabout stays clockwise when resized', () => {
  const round = applyEdit(map, { t: 'junction', at, from: 1, to: 4 }, ctx(map)).data;
  // Flip it to clockwise, as in a left-hand-traffic town.
  const flipped = { ...round, ways: round.ways.map((w) => (w.tags?.['trafficfixer:roundabout'] === 'yes' ? { ...w, nodes: [...w.nodes].reverse() } : w)) };
  const resized = applyEdit(flipped, { t: 'rsize', at, radius: 16 }, ctx(flipped)).data;
  const ring = roundabouts(resized, projection)[0];
  const nodes = new Map(resized.nodes.map((n) => [n.id, n]));
  let sum = 0;
  const pts = ring.way.nodes.map((id) => projection.toLocal(nodes.get(id)!.lat, nodes.get(id)!.lon));
  for (let i = 1; i < pts.length; i += 1) sum += pts[i - 1].x * pts[i].z - pts[i].x * pts[i - 1].z;
  assert.ok(sum > 0, 'clockwise on the map');
});

test('a mapped roundabout with split entries can be resized', () => {
  // A ring of one-way pieces (as map tiles deliver it) with a split entry/exit pair on one side.
  const round = applyEdit(map, { t: 'junction', at, from: 1, to: 4 }, ctx(map)).data;
  const ring = roundabouts(round, projection)[0];
  const ids = ring.way.nodes.slice(0, -1);
  const byId = new Map(round.nodes.map((n) => [n.id, n]));
  // Two extra one-way legs joining neighbouring ring points and meeting 30 m out.
  const pos = (id: number) => projection.toLocal(byId.get(id)!.lat, byId.get(id)!.lon);
  const free = ids.filter((id) => !round.ways.some((w) => w.id !== ring.way.id && w.nodes.includes(id)));
  const [p1, p2] = [free[0], free[1]];
  const mid = { x: (pos(p1).x + pos(p2).x) / 2, z: (pos(p1).z + pos(p2).z) / 2 };
  const d = Math.hypot(mid.x - ring.centre.x, mid.z - ring.centre.z);
  const outer = { x: ring.centre.x + ((mid.x - ring.centre.x) / d) * 30, z: ring.centre.z + ((mid.z - ring.centre.z) / d) * 30 };
  const g = projection.toGeo(outer.x, outer.z);
  const split: MapData = {
    ...round,
    nodes: [...round.nodes, { type: 'node', id: -900001, lat: g.lat, lon: g.lon }],
    ways: [
      ...round.ways,
      { type: 'way', id: -900002, nodes: [-900001, p1], tags: { highway: 'residential', oneway: 'yes' } },
      { type: 'way', id: -900003, nodes: [p2, -900001], tags: { highway: 'residential', oneway: 'yes' } },
    ],
  };
  // The split legs meet 30 m out: a ring that big would swallow that point.
  assert.throws(() => applyEdit(split, { t: 'rsize', at, radius: 28 }, { ...ctx(split), buildings: [] }), /Try it smaller/);
  const bigger = applyEdit(split, { t: 'rsize', at, radius: 16 }, { ...ctx(split), buildings: [] }).data;
  assert.ok(Math.abs(roundabouts(bigger, projection)[0].radius - 16) < 1);
  const smaller = applyEdit(bigger, { t: 'rsize', at, radius: 8 }, { ...ctx(bigger), buildings: [] }).data;
  assert.ok(Math.abs(roundabouts(smaller, projection)[0].radius - 8) < 1);
  const gr = buildRoadGraph(smaller.ways, smaller.nodes, smaller.bbox);
  assert.ok(findPathAStar(gr, -900001, gr.nodes.find((n) => n.id !== -900001 && (gr.adjacency[String(n.id)] ?? []).length > 0)!.id), 'still connected');
});
