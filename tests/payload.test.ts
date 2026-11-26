import assert from 'node:assert/strict';
import { test } from 'node:test';

import { packRoads, unpackRoads } from '../src/services/roadPayload';
import { buildRoadGraph, isDrivableWay } from '../src/services/roadGraph';
import { createSampleMap } from '../src/services/sampleMap';

test('packed roads round-trip to the same road graph', () => {
  const map = createSampleMap(45.075, 25.435);
  map.nodes[0].tags = { highway: 'traffic_signals' };
  const packed = packRoads(map);
  const back = unpackRoads(structuredClone(packed));
  assert.deepEqual(back.ways, map.ways.filter(isDrivableWay));
  const a = buildRoadGraph(map.ways, map.nodes, map.bbox);
  const b = buildRoadGraph(back.ways, back.nodes, map.bbox);
  assert.deepEqual(b.adjacency, a.adjacency);
  const tagged = back.nodes.find((n) => n.id === map.nodes[0].id);
  if (map.ways.some((w) => isDrivableWay(w) && w.nodes.includes(map.nodes[0].id))) assert.deepEqual(tagged?.tags, { highway: 'traffic_signals' });
});
