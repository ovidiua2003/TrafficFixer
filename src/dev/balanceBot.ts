/**
 * A simple greedy "player" for balancing: it measures a town, then for a few
 * rounds tries the usual fixes at the worst junctions (roundabout, traffic
 * lights or retiming them, a second lane on the most queued road), keeps the
 * best one that helps and fits the budget, and stops when nothing helps.
 *
 * It answers one question: are the star targets reachable with the budget by
 * fixing what's there? A human can do better; if the bot can't reach one star
 * the town is probably too hard.
 */
import { createProjection } from '../geo/projection';
import { buildRoadIndex } from '../services/roadEditing';
import { applyEdit, buildingFootprints, type EditOp, xz } from '../game/edits';
import { formatMoney, START_BUDGET, starsFor, starTargets, type ControlCode } from '../game/rules';
import type { Hotspot, TrafficMetrics } from '../types/graph';
import type { MapData } from '../types/osm';

export interface ScoringRequest {
  /** Full scoring as the game does it, or a shorter run to compare candidates. */
  kind: 'full' | 'quick';
  /** Ask for this many of the worst junctions. */
  hotspots?: number;
}

export type Evaluator = (data: MapData, request: ScoringRequest) => Promise<TrafficMetrics>;

export interface BotStep {
  op: EditOp;
  label: string;
  cost: number;
  quickScore: number;
}

export interface BotReport {
  baseline: number;
  targets: [number, number, number];
  final: number;
  stars: number;
  spent: number;
  steps: BotStep[];
  /** Junction count, for context. */
  hotspotsSeen: number;
}

const ROUNDS = 6;
const HOTSPOTS_PER_ROUND = 4;

function candidates(h: Hotspot): { op: EditOp; label: string }[] {
  const at = xz(h);
  const from = (h.control >= 1 && h.control <= 4 ? h.control : 1) as ControlCode;
  const list: { op: EditOp; label: string }[] = [];
  if (from !== 4) list.push({ op: { t: 'junction', at, from, to: 4 }, label: 'roundabout' });
  if (from !== 2) list.push({ op: { t: 'junction', at, from, to: 2, green: 0.5 }, label: 'traffic lights' });
  else {
    list.push({ op: { t: 'junction', at, from: 2, to: 2, green: 0.65 }, label: 'lights, more green for the main road' });
    list.push({ op: { t: 'junction', at, from: 2, to: 1 }, label: 'remove lights' });
  }
  list.push({ op: { t: 'lanes', at: xz(h.approach), lanes: 2 }, label: 'second lane on the busiest road in' });
  return list;
}

export async function playTown(
  original: MapData,
  evaluate: Evaluator,
  onProgress: (message: string) => void = () => {},
  budget = START_BUDGET,
): Promise<BotReport> {
  const projection = createProjection(original.bbox);
  onProgress('measuring the start');
  const baseline = await evaluate(original, { kind: 'full' });
  let data = original;
  let buildings = buildingFootprints(original);
  let current = await evaluate(data, { kind: 'quick', hotspots: HOTSPOTS_PER_ROUND });
  let spent = 0;
  const steps: BotStep[] = [];
  let hotspotsSeen = current.hotspots?.length ?? 0;

  for (let round = 1; round <= ROUNDS; round += 1) {
    const tries: { op: EditOp; label: string; data: MapData; cost: number }[] = [];
    for (const h of current.hotspots ?? []) {
      for (const c of candidates(h)) {
        try {
          const result = applyEdit(data, c.op, { projection, index: buildRoadIndex(data, projection), buildings });
          if (result.cost > 0 && spent + result.cost <= budget) tries.push({ ...c, data: result.data, cost: result.cost });
        } catch {
          // Doesn't fit this map (e.g. no road at that point): skip.
        }
      }
    }
    if (!tries.length) break;
    onProgress(`round ${round}: trying ${tries.length} fixes`);
    const results = await Promise.all(tries.map((t) => evaluate(t.data, { kind: 'quick', hotspots: HOTSPOTS_PER_ROUND })));
    let best = -1;
    for (let i = 0; i < tries.length; i += 1) {
      // Prefer more improvement per money only as a tie-break; a clear gain wins.
      if (results[i].score > current.score && (best < 0 || results[i].score > results[best].score || (results[i].score === results[best].score && tries[i].cost < tries[best].cost))) best = i;
    }
    if (best < 0) break;
    const chosen = tries[best];
    data = chosen.data;
    buildings = buildingFootprints(data);
    spent += chosen.cost;
    current = results[best];
    hotspotsSeen = Math.max(hotspotsSeen, current.hotspots?.length ?? 0);
    steps.push({ op: chosen.op, label: chosen.label, cost: chosen.cost, quickScore: current.score });
    onProgress(`round ${round}: ${chosen.label} for ${formatMoney(chosen.cost)}, quick score ${current.score}`);
  }

  onProgress('measuring the result');
  const final = steps.length ? await evaluate(data, { kind: 'full' }) : baseline;
  return {
    baseline: baseline.score,
    targets: starTargets(baseline.score),
    final: final.score,
    stars: starsFor(final.score, baseline.score),
    spent,
    steps,
    hotspotsSeen,
  };
}
