import { unpackRoads } from '../services/roadPayload';
import { buildRoadGraph } from '../services/roadGraph';
import { evaluateNetwork, PED_STRIDE, SIM_DT, SNAPSHOT_STRIDE, TrafficEngine } from '../sim/trafficEngine';
import type { GraphBuildRequest, WorkerRequest, WorkerResponse } from '../types/graph';

/**
 * Simulation worker. One instance runs the live traffic; a second, short-lived
 * instance is used for scoring runs ('evaluate') so the live view never stalls.
 */

const TICK_MS = 33;
const STATS_EVERY_MS = 1000;
const DEFAULT_SEED = 20261124;
const MAX_STEPS_PER_TICK = 40;

let engine: TrafficEngine | null = null;
let signalApproaches: Int32Array = new Int32Array(0);
let speed = 1;
let paused = false;
let pendingSteps = 0;
let lastStats = 0;
let tickTimer: ReturnType<typeof setInterval> | undefined;

function post(message: WorkerResponse, transfer: Transferable[] = []): void {
  // Typed against the DOM lib; at runtime this is DedicatedWorkerGlobalScope.postMessage.
  self.postMessage(message, { transfer });
}

function graphFrom(request: GraphBuildRequest) {
  const { nodes, ways } = unpackRoads(request.roads);
  return buildRoadGraph(ways, nodes, request.bbox);
}

function buildEngine(request: GraphBuildRequest): TrafficEngine {
  const graph = graphFrom(request);
  return new TrafficEngine(graph, {
    seed: request.seed ?? DEFAULT_SEED,
    vehicleCount: request.vehicleCount ?? 150,
    places: request.places,
    life: request.life,
  });
}

function announce(current: TrafficEngine): void {
  signalApproaches = current.signalApproaches();
  const edgeGeometry = current.edgeGeometry();
  const approaches = signalApproaches.slice();
  const junctions = current.junctionControls();
  post(
    {
      type: 'graph-built',
      payload: {
        nodeCount: current.nodeIds.length,
        edgeCount: current.edgeCount,
        vehicleCount: current.activeVehicles,
        signalCount: current.signalCount,
        edgeGeometry,
        signalApproaches: approaches,
        junctions,
      },
    },
    [edgeGeometry.buffer, approaches.buffer, junctions.buffer],
  );
}

function postStats(current: TrafficEngine): void {
  const congestion = current.congestion();
  const signalStates = current.signalStates(signalApproaches);
  post(
    {
      type: 'stats',
      payload: {
        time: current.time,
        metrics: current.metrics(),
        activeVehicles: current.activeVehicles,
        congestion,
        signalStates,
      },
    },
    [congestion.buffer, signalStates.buffer],
  );
}

/** Post a snapshot even without a step, e.g. right after the network changed. */
let snapshotDirty = true;

function tick(): void {
  if (!engine) return;
  let steps = 0;
  if (!paused && speed > 0) {
    pendingSteps += (speed * TICK_MS) / 1000 / SIM_DT;
    steps = Math.floor(pendingSteps);
    pendingSteps -= steps;
    steps = Math.min(steps, MAX_STEPS_PER_TICK); // never fall into a spiral when the CPU can't keep up
    for (let i = 0; i < steps; i += 1) engine.step(SIM_DT);
  }
  // Only new positions are worth sending; the main thread interpolates between them.
  if (steps > 0 || snapshotDirty) {
    snapshotDirty = false;
    const positions = new Float32Array(Math.max(1, engine.snapshotCapacity) * SNAPSHOT_STRIDE);
    const count = engine.writeSnapshot(positions);
    const pedestrians = new Float32Array(Math.max(1, engine.pedestrianCount) * PED_STRIDE);
    const pedCount = engine.writePedestrians(pedestrians);
    post({ type: 'simulation-tick', payload: { positions, count, time: engine.time, pedestrians, pedCount } }, [positions.buffer, pedestrians.buffer]);
  }

  const now = performance.now();
  if (now - lastStats >= STATS_EVERY_MS) {
    lastStats = now;
    postStats(engine);
  }
}

function ensureTicking(): void {
  tickTimer ??= setInterval(tick, TICK_MS);
}

self.onmessage = (event: MessageEvent<WorkerRequest>): void => {
  try {
    const request = event.data;
    switch (request.type) {
      case 'build-graph': {
        engine = buildEngine(request.payload);
        snapshotDirty = true;
        announce(engine);
        ensureTicking();
        return;
      }
      case 'update-graph': {
        const next = buildEngine(request.payload);
        if (engine) next.adoptFrom(engine);
        next.setVehicleCount(request.payload.vehicleCount ?? 150);
        engine = next;
        snapshotDirty = true;
        announce(engine);
        postStats(engine);
        ensureTicking();
        return;
      }
      case 'set-speed':
        speed = request.payload;
        return;
      case 'set-paused':
        paused = request.payload;
        return;
      case 'evaluate': {
        const { seed, vehicleCount, places, warmupS, measureS, hotspots, life } = request.payload;
        const graph = graphFrom(request.payload);
        const result = evaluateNetwork(graph, {
          seed,
          vehicleCount,
          places,
          warmupS,
          measureS,
          hotspots,
          life,
          onProgress: (fraction) => post({ type: 'evaluation-progress', payload: fraction }),
        });
        post({ type: 'evaluation-result', payload: result });
        return;
      }
      case 'stop-simulation':
        if (tickTimer !== undefined) clearInterval(tickTimer);
        tickTimer = undefined;
        return;
      default: {
        const unknown = request as { type?: string };
        post({ type: 'error', payload: `Unknown worker message type: ${String(unknown.type)}` });
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Simulation failed';
    post({ type: 'error', payload: message });
  }
};
