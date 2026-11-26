import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createProjection } from '../src/geo/projection';
import {
  addRoad,
  buildRoadIndex,
  deleteWay,
  findNearestRoad,
  isolateSection,
  setWayTags,
} from '../src/services/roadEditing';
import { buildRoadGraph, findPathAStar } from '../src/services/roadGraph';
import { createSampleMap } from '../src/services/sampleMap';
import { SIM_DT, TrafficEngine } from '../src/sim/trafficEngine';

// Sample town: grid lines at -300, -180, -60, 60, 180, 300 m.
const base = createSampleMap(45.075, 25.435);
const projection = createProjection(base.bbox);

test('a new road snaps onto existing roads and is reachable both ways', () => {
  const index = buildRoadIndex(base, projection);
  const start = findNearestRoad(index, { x: 2, z: -58 }, 15);
  const end = findNearestRoad(index, { x: 1, z: 61 }, 15);
  assert.ok(start && end);
  assert.equal(start.nodeId, null, 'mid-segment snap');
  const result = addRoad(base, projection, [start.point, { x: 0, z: 0 }, end.point], { kind: 'road', hit: start }, { kind: 'road', hit: end });
  const graph = buildRoadGraph(result.data.ways, result.data.nodes, result.data.bbox);
  const way = result.data.ways.find((w) => w.id === result.wayId);
  assert.ok(way);
  const first = way.nodes[0];
  assert.equal(result.data.ways.filter((w) => w.id !== result.wayId && w.nodes.includes(first)).length, 1, 'start node inserted into the existing road');
  const far = graph.nodes[0].id;
  assert.ok(findPathAStar(graph, first, far) && findPathAStar(graph, far, way.nodes[way.nodes.length - 1]));

  // Cars must not get trapped on it.
  const engine = new TrafficEngine(graph, { seed: 1, vehicleCount: 150 });
  for (let i = 0; i < 1200; i += 1) engine.step(SIM_DT);
  assert.ok(engine.metrics(0).completedTrips > 50);
});

test('roads crossing a new road get junctions', () => {
  const free = (x: number, z: number) => ({ kind: 'free' as const, point: { x, z } });
  const result = addRoad(base, projection, [{ x: -250, z: -250 }, { x: 250, z: 230 }], free(-250, -250), free(250, 230));
  assert.ok(result.junctionsCreated >= 6);
  const graph = buildRoadGraph(result.data.ways, result.data.nodes, result.data.bbox);
  const diagonal = result.data.ways.find((w) => w.id === result.wayId);
  assert.ok(diagonal && findPathAStar(graph, diagonal.nodes[0], graph.nodes[5].id));
});

test('a section between junctions can be deleted or made one-way', () => {
  const index = buildRoadIndex(base, projection);
  const hit = findNearestRoad(index, { x: 0, z: -180 }, 10);
  assert.ok(hit);
  const isolated = isolateSection(base, projection, hit.segment.wayId, hit.segment.segIndex);
  const section = isolated.data.ways.find((w) => w.id === isolated.wayId);
  assert.equal(section?.nodes.length, 2);
  const deleted = deleteWay(isolated.data, isolated.wayId);
  const g1 = buildRoadGraph(deleted.ways, deleted.nodes, deleted.bbox);
  assert.ok(!(g1.adjacency[String(section.nodes[0])] ?? []).some((e) => e.to === section.nodes[1]));
  assert.equal(deleted.ways.filter((w) => w.tags?.name === 'Row 2').length, 2, 'rest of the street remains');

  const oneWay = setWayTags(isolated.data, isolated.wayId, { oneway: '-1' });
  const g2 = buildRoadGraph(oneWay.ways, oneWay.nodes, oneWay.bbox);
  assert.ok(!g2.adjacency[String(section.nodes[0])].some((e) => e.to === section.nodes[1]));
  assert.ok(g2.adjacency[String(section.nodes[1])].some((e) => e.to === section.nodes[0]));
});
