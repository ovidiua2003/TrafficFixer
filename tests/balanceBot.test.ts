import assert from 'node:assert/strict';
import { test } from 'node:test';

import { playTown, type Evaluator } from '../src/dev/balanceBot';
import { START_BUDGET } from '../src/game/rules';
import { buildRoadGraph } from '../src/services/roadGraph';
import { createSampleMap } from '../src/services/sampleMap';
import { placesFromMap } from '../src/sim/places';
import { evaluateNetwork } from '../src/sim/trafficEngine';

test('the balance bot finds fixes that help, within budget', async () => {
  const map = createSampleMap(45.075, 25.435);
  const places = placesFromMap(map);
  const evaluate: Evaluator = async (data, request) =>
    evaluateNetwork(buildRoadGraph(data.ways, data.nodes, data.bbox), {
      seed: 11,
      vehicleCount: 600,
      places,
      warmupS: 120,
      measureS: request.kind === 'full' ? 300 : 150,
      hotspots: request.hotspots,
    });
  const report = await playTown(map, evaluate);
  assert.ok(report.steps.length >= 1, 'found at least one fix');
  assert.ok(report.final >= report.baseline, `${report.final} >= ${report.baseline}`);
  assert.ok(report.spent <= START_BUDGET);
  assert.equal(report.targets.length, 3);
});
