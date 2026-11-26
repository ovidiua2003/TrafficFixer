/** Score arithmetic shared by the engine (one run) and the main thread (combining parallel runs). */
import type { MetricSums, TrafficMetrics } from '../types/graph';

export type { MetricSums };

export function metricsFromSums(sums: MetricSums): TrafficMetrics {
  const flow = sums.actual > 0 ? sums.free / sums.actual : 0;
  const finished = sums.completed + sums.abandoned;
  const completion = finished > 0 ? sums.completed / finished : 0;
  return {
    score: Math.round(100 * flow * completion),
    completedTrips: sums.completed,
    abandonedTrips: sums.abandoned,
    avgDelayS: sums.completed ? (sums.actual - sums.free) / sums.completed : 0,
    stoppedShare: sums.totalTime > 0 ? sums.stoppedTime / sums.totalTime : 0,
    durationS: sums.duration,
    sums,
    ...(sums.pedCrossings !== undefined
      ? {
          pedAvgWaitS: sums.pedCrossings ? (sums.pedWait ?? 0) / sums.pedCrossings : 0,
          jaywalkShare: sums.pedCrossings ? (sums.jaywalks ?? 0) / sums.pedCrossings : 0,
        }
      : {}),
  };
}

/** Combine runs measured in parallel (different seeds, same network) into one result. */
export function combineMetrics(parts: TrafficMetrics[]): TrafficMetrics {
  const total: MetricSums = {
    actual: 0,
    free: 0,
    completed: 0,
    abandoned: 0,
    stoppedTime: 0,
    totalTime: 0,
    duration: 0,
    tripMeters: 0,
    residentialMeters: 0,
  };
  for (const part of parts) {
    const s = part.sums;
    if (!s) throw new Error('combineMetrics needs raw sums');
    total.actual += s.actual;
    total.free += s.free;
    total.completed += s.completed;
    total.abandoned += s.abandoned;
    total.stoppedTime += s.stoppedTime;
    total.totalTime += s.totalTime;
    total.duration += s.duration;
    total.tripMeters += s.tripMeters ?? 0;
    total.residentialMeters += s.residentialMeters ?? 0;
    if (s.pedCrossings !== undefined) {
      total.pedCrossings = (total.pedCrossings ?? 0) + s.pedCrossings;
      total.pedWait = (total.pedWait ?? 0) + (s.pedWait ?? 0);
      total.jaywalks = (total.jaywalks ?? 0) + (s.jaywalks ?? 0);
    }
  }
  return metricsFromSums(total);
}
