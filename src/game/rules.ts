/**
 * Game rules: budget, prices, stars, bonus goals and how residents feel.
 * Pure functions so they are easy to test and tune.
 */
import type { TrafficMetrics } from '../types/graph';

export const START_BUDGET = 150_000;

/**
 * Prices. Signs and paint are cheap; new asphalt is expensive; knocking
 * buildings down is very expensive, because the game is about fixing traffic
 * with the streets the town already has.
 */
export const COSTS = {
  roadPerMeter: 300,
  demolitionPerM2: 150,
  lights: 20_000,
  removeLights: 5_000,
  retimeLights: 500,
  stop: 4_000,
  priority: 2_000,
  roundabout: 12_000,
  /** Resizing a roundabout: the works, plus roadPerMeter for any extra ring. */
  resizeRoundabout: 3_000,
  /** A traffic sign put up, or taken down. */
  sign: 1_000,
  removeSign: 500,
  /** Widening to two lanes each way, per metre of road. */
  lanePerMeter: 250,
  /** Back to one lane: repainting only. */
  removeLane: 1_000,
  oneWay: 3_000,
  speedLimit: 1_000,
  closeRoad: 2_000,
  /** Pedestrian crossing: paint and signs; lights for it; taking them away. */
  crossing: 3_000,
  crossingLights: 8_000,
  removeCrossing: 1_000,
  removeCrossingLights: 2_000,
} as const;

/** Junction control as the engine reports it: 1 priority, 2 lights, 3 all-way stop, 4 roundabout. */
export type ControlCode = 1 | 2 | 3 | 4;

export function junctionChangeCost(from: ControlCode, to: ControlCode): number {
  if (from === to) return to === 2 ? COSTS.retimeLights : 0;
  const install = to === 2 ? COSTS.lights : to === 3 ? COSTS.stop : to === 4 ? COSTS.roundabout : COSTS.priority;
  return install + (from === 2 ? COSTS.removeLights : 0);
}

export function formatMoney(amount: number): string {
  const rounded = Math.round(amount);
  if (Math.abs(rounded) < 1000) return String(rounded);
  // 4k, 2.5k, 129.5k: one style everywhere, so prices compare at a glance.
  return `${Number((rounded / 1000).toFixed(1))}k`;
}

export type Difficulty = 'easy' | 'normal' | 'hard' | 'sandbox';

export interface DifficultyRules {
  label: string;
  help: string;
  /** Multiplies every price (0 = free). */
  costScale: number;
  /** Share of the gap between the start and 95 that each star closes... */
  starShares: [number, number, number];
  /** ...but at least this many points for each star. */
  minSteps: [number, number, number];
  /** Stars, bonus goals, achievements and the budget only count outside the sandbox. */
  scored: boolean;
}

/**
 * Normal was tuned on 16 real towns (Nov 2026, two bot runs): a simple bot
 * that only tries lights, roundabouts and a second lane earns the first star
 * in about a third of the towns and misses by 1-2 points in most others.
 */
export const DIFFICULTIES: Record<Difficulty, DifficultyRules> = {
  easy: {
    label: 'Easy',
    help: 'Everything costs half, and stars are closer.',
    costScale: 0.5,
    starShares: [0.04, 0.12, 0.25],
    minSteps: [1, 2, 3],
    scored: true,
  },
  normal: {
    label: 'Normal',
    help: 'The intended game. The daily challenge is always Normal.',
    costScale: 1,
    starShares: [0.1, 0.25, 0.45],
    minSteps: [2, 4, 6],
    scored: true,
  },
  hard: {
    label: 'Hard',
    help: 'Prices half again as high, and stars need bigger improvements.',
    costScale: 1.5,
    starShares: [0.15, 0.35, 0.6],
    minSteps: [3, 6, 9],
    scored: true,
  },
  sandbox: {
    label: 'Sandbox',
    help: 'Everything is free and every tool is open. Test still shows the score; no stars or goals.',
    costScale: 0,
    starShares: [0.1, 0.25, 0.45],
    minSteps: [2, 4, 6],
    scored: false,
  },
};

export const DIFFICULTY_ORDER: Difficulty[] = ['easy', 'normal', 'hard', 'sandbox'];

export function asDifficulty(value: unknown): Difficulty {
  return typeof value === 'string' && value in DIFFICULTIES ? (value as Difficulty) : 'normal';
}

/** A base price in this difficulty, whole money only. */
export function priceIn(difficulty: Difficulty, base: number): number {
  return Math.round(base * DIFFICULTIES[difficulty].costScale);
}

/**
 * Scores needed for one, two and three stars. They close a fixed share of the
 * gap between the starting score and a near-perfect 95 (with a minimum per star), so a town that starts
 * badly jammed and one that starts almost fine are equally hard to master.
 */
export function starTargets(baseline: number, difficulty: Difficulty = 'normal'): [number, number, number] {
  const { starShares, minSteps } = DIFFICULTIES[difficulty];
  const gap = Math.max(0, 95 - baseline);
  // Rounded to the nearest point: rounding up made Easy's first star the same as Normal's in busy-free towns.
  const targets = starShares.map((share, i) => Math.min(100, Math.max(baseline + minSteps[i], Math.round(baseline + gap * share))));
  return targets as [number, number, number];
}

export function starsFor(score: number, baseline: number, difficulty: Difficulty = 'normal'): number {
  if (!DIFFICULTIES[difficulty].scored) return 0;
  return starTargets(baseline, difficulty).filter((target) => score >= target).length;
}

/** How residents feel at the start of every game. */
export const BASE_MOOD = 70;

/**
 * Resident satisfaction, 0-100, for a test compared with the start (which is
 * 70). Residents dislike through traffic on their streets and longer trips,
 * and like jams going away.
 */
export function residentMood(test: TrafficMetrics, baseline: TrafficMetrics): number | null {
  const t = test.sums;
  const b = baseline.sums;
  if (!t || !b || !t.tripMeters || !b.tripMeters || !t.completed || !b.completed) return null;
  const shareChange = t.residentialMeters / t.tripMeters - b.residentialMeters / b.tripMeters;
  const detour = t.tripMeters / t.completed / (b.tripMeters / b.completed) - 1;
  let mood = BASE_MOOD - 150 * shareChange - 120 * Math.max(0, detour) + 0.4 * (test.score - baseline.score);
  // With pedestrians: people feel safer using crossings, and dislike waiting long to cross.
  if (test.jaywalkShare !== undefined && baseline.jaywalkShare !== undefined) {
    mood += Math.max(-12, Math.min(12, 25 * (baseline.jaywalkShare - test.jaywalkShare)));
    mood += Math.max(-10, Math.min(10, 0.5 * ((baseline.pedAvgWaitS ?? 0) - (test.pedAvgWaitS ?? 0))));
  }
  return Math.round(Math.min(100, Math.max(0, mood)));
}

export type GoalId = 'no-give-up' | 'delay' | 'residents' | 'no-demolition';

export interface Goal {
  id: GoalId;
  label: string;
  hint: string;
}

export const GOALS: Goal[] = [
  { id: 'no-give-up', label: 'Nobody gives up', hint: 'Earn a star with a test where no driver abandons their trip in a jam.' },
  { id: 'delay', label: 'Cut delays by 30%', hint: 'Average lateness per trip at most 70% of what it was at the start.' },
  { id: 'residents', label: 'Happier residents', hint: 'Resident mood of 75 or more: quieter side streets, no long detours.' },
  { id: 'no-demolition', label: 'Nothing knocked down', hint: 'Earn a star without demolishing a single building.' },
];

/** Goals a test result achieves. Once achieved, a goal stays achieved for the game. */
export function goalsMet(test: TrafficMetrics, baseline: TrafficMetrics, buildingsDemolished: number, difficulty: Difficulty = 'normal'): GoalId[] {
  const met: GoalId[] = [];
  if (!DIFFICULTIES[difficulty].scored) return met;
  const star = starsFor(test.score, baseline.score, difficulty) >= 1;
  if (star && test.completedTrips > 0 && test.abandonedTrips === 0) met.push('no-give-up');
  if (baseline.avgDelayS > 0 && test.avgDelayS <= baseline.avgDelayS * 0.7) met.push('delay');
  const mood = residentMood(test, baseline);
  if (mood !== null && mood >= 75) met.push('residents');
  if (star && buildingsDemolished === 0) met.push('no-demolition');
  return met;
}
