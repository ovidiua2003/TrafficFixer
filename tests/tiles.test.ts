import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createProjection } from '../src/geo/projection';
import { decodeTile } from '../src/services/mvt';
import { buildRoadGraph, findPathAStar } from '../src/services/roadGraph';
import { buildMapFromTiles, clipPolyline, lonLatToTile, tileToLonLat, tilesForBbox } from '../src/services/tileSource';
import type { DirectedGraph } from '../src/types/graph';
import type { MapData } from '../src/types/osm';
import { encodeLayer, encodeTile, PUCIOASA } from './helpers';

test('decoder reads layers, properties and geometry', () => {
  const bytes = encodeTile([
    encodeLayer('transportation', [
      { type: 2, props: { class: 'primary', oneway: 1, layer: 1, brunnel: 'bridge' }, geom: [[[10, 20], [300, 20], [300, -40]]] },
    ]),
    encodeLayer('building', [{ type: 3, props: { render_height: 12.5 }, geom: [[[100, 100], [200, 100], [200, 200], [100, 200]]], close: true }]),
    encodeLayer('water', []),
  ]);
  const layers = decodeTile(bytes);
  const road = layers.get('transportation');
  assert.equal(road?.extent, 4096);
  assert.deepEqual(road?.features[0].properties, { class: 'primary', oneway: 1, layer: 1, brunnel: 'bridge' });
  assert.deepEqual(road?.features[0].geometry, [[{ x: 10, y: 20 }, { x: 300, y: 20 }, { x: 300, y: -40 }]]);
  assert.equal(layers.get('building')?.features[0].properties.render_height, 12.5);
  assert.equal(decodeTile(bytes, new Set(['building'])).size, 1);
  assert.equal(decodeTile(new Uint8Array(0)).size, 0);
});

test('tile maths round-trips', () => {
  const p = lonLatToTile(25.435, 45.075, 14);
  const back = tileToLonLat(p.x, p.y, 14);
  assert.ok(Math.abs(back.lon - 25.435) < 1e-9 && Math.abs(back.lat - 45.075) < 1e-9);
  assert.equal(tilesForBbox(PUCIOASA).length, 4);
});

test('clipping splits a line that leaves and re-enters', () => {
  const pieces = clipPolyline(
    [{ x: -10, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 20 }, { x: -10, z: 20 }],
    { minX: -5, maxX: 5, minZ: -5, maxZ: 25 },
  );
  assert.equal(pieces.length, 2);
});

// Two adjacent tiles with roads that need stitching, a T-junction gap, a bridge and a duplicated building.
function twoTileTown(): { map: MapData; graph: DirectedGraph; at: (tile: number, x: number, y: number) => number; tx: number } {
  const p = lonLatToTile(25.435, 45.075, 14);
  const tx = Math.floor(p.x);
  const ty = Math.floor(p.y);
  const nw = tileToLonLat(tx, ty, 14);
  const se = tileToLonLat(tx + 2, ty + 1, 14);
  const bbox = { minLat: se.lat, maxLat: nw.lat, minLon: nw.lon, maxLon: se.lon };
  const a = encodeTile([
    encodeLayer('transportation', [
      { type: 2, props: { class: 'primary' }, geom: [[[1000, 2048], [4096 + 64, 2048]]] },
      { type: 2, props: { class: 'minor' }, geom: [[[3000, 500], [3000, 2046]]] },
      { type: 2, props: { class: 'minor', brunnel: 'bridge' }, geom: [[[2000, 1000], [2000, 3000]]] },
      { type: 2, props: { class: 'minor' }, geom: [[[1000, 1000], [1000, 2048]]] },
      { type: 2, props: { class: 'rail' }, geom: [[[0, 0], [100, 100]]] },
    ]),
    encodeLayer('building', [
      { type: 3, props: { render_height: 9 }, geom: [[[3500, 2200], [3600, 2200], [3600, 2300], [3500, 2300]]], close: true },
      { type: 3, props: { render_height: 9 }, geom: [[[4090, 2200], [4140, 2200], [4140, 2300], [4090, 2300]]], close: true },
    ]),
  ]);
  const b = encodeTile([
    encodeLayer('transportation', [
      { type: 2, props: { class: 'primary' }, geom: [[[-64, 2048], [3000, 2048]]] },
      { type: 2, props: { class: 'minor', oneway: -1 }, geom: [[[3000, 2048], [3000, 100]]] },
    ]),
    encodeLayer('building', [{ type: 3, props: { render_height: 9 }, geom: [[[-6, 2200], [44, 2200], [44, 2300], [-6, 2300]]], close: true }]),
  ]);
  const map = buildMapFromTiles(bbox, [
    { tile: { x: tx, y: ty }, layers: decodeTile(a) },
    { tile: { x: tx + 1, y: ty }, layers: decodeTile(b) },
  ], 14);
  const graph = buildRoadGraph(map.ways, map.nodes, map.bbox);
  const projection = createProjection(map.bbox);
  const at = (tile: number, x: number, y: number): number => {
    const ll = tileToLonLat(tile + x / 4096, ty + y / 4096, 14);
    const target = projection.toLocal(ll.lat, ll.lon);
    let best = graph.nodes[0].id;
    let bestD = Infinity;
    for (const n of graph.nodes) {
      const q = projection.toLocal(n.lat, n.lon);
      const d = Math.hypot(q.x - target.x, q.z - target.z);
      if (d < bestD) [best, bestD] = [n.id, d];
    }
    return best;
  };
  return { map, graph, at, tx };
}

test('tiles become a connected road network', () => {
  const { map, graph, at, tx } = twoTileTown();
  assert.ok(!map.ways.some((w) => w.tags?.highway === 'rail'), 'rail skipped');
  assert.equal(map.ways.filter((w) => w.tags?.building).length, 2, 'buildings kept once across tiles');
  const primStart = at(tx, 1000, 2048);
  const primEnd = at(tx + 1, 3000, 2048);
  assert.ok(findPathAStar(graph, primStart, primEnd), 'road continues across the tile edge');
  const tTop = at(tx, 3000, 500);
  assert.ok(findPathAStar(graph, tTop, primEnd) && findPathAStar(graph, primStart, tTop), 'T-junction gap repaired');
  assert.equal(findPathAStar(graph, at(tx, 2000, 1000), primStart), null, 'bridge does not join the road below');
  const owTop = at(tx + 1, 3000, 100);
  const owBottom = at(tx + 1, 3000, 2048);
  assert.ok(findPathAStar(graph, owTop, owBottom) && !findPathAStar(graph, owBottom, owTop), 'oneway=-1 honoured');
  assert.ok(findPathAStar(graph, at(tx, 1000, 1000), primEnd), 'shared end vertex joins roads');
});

test('straight roads crossing on the same level become a junction', () => {
  const p = lonLatToTile(25.435, 45.075, 14);
  const tx = Math.floor(p.x);
  const ty = Math.floor(p.y);
  const nw = tileToLonLat(tx, ty, 14);
  const se = tileToLonLat(tx + 1, ty + 1, 14);
  const bbox = { minLat: se.lat, maxLat: nw.lat, minLon: nw.lon, maxLon: se.lon };
  const tile = encodeTile([
    encodeLayer('transportation', [
      { type: 2, props: { class: 'minor' }, geom: [[[500, 1000], [1500, 1000]]] },
      { type: 2, props: { class: 'minor' }, geom: [[[1000, 500], [1000, 1500]]] },
      { type: 2, props: { class: 'minor', brunnel: 'bridge' }, geom: [[[1200, 500], [1200, 1500]]] },
    ]),
  ]);
  const map = buildMapFromTiles(bbox, [{ tile: { x: tx, y: ty }, layers: decodeTile(tile) }], 14);
  const graph = buildRoadGraph(map.ways, map.nodes, map.bbox);
  const projection = createProjection(map.bbox);
  const at = (x: number, y: number): number => {
    const ll = tileToLonLat(tx + x / 4096, ty + y / 4096, 14);
    const t = projection.toLocal(ll.lat, ll.lon);
    return graph.nodes.reduce((best, n) => {
      const q = projection.toLocal(n.lat, n.lon);
      const b = projection.toLocal(best.lat, best.lon);
      return Math.hypot(q.x - t.x, q.z - t.z) < Math.hypot(b.x - t.x, b.z - t.z) ? n : best;
    }).id;
  };
  assert.ok(findPathAStar(graph, at(500, 1000), at(1000, 500)), 'crossing is a junction');
  assert.equal(findPathAStar(graph, at(500, 1000), at(1200, 500)), null, 'bridge crossing is not');
});
