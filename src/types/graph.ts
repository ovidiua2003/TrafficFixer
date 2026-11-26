import type { PackedRoads } from '../services/roadPayload';
import type { BoundingBox } from './osm';

/** Junction rules a player can set (stored as node tags); anything else is decided automatically from road types. */
export type JunctionControl = 'priority' | 'stop' | 'signals' | 'roundabout';
/** Node tags holding the player's junction choice and, for lights, the main road's share of green (0.2-0.8). */
export const CONTROL_TAG = 'trafficfixer:control';
export const GREEN_TAG = 'trafficfixer:green';

export interface GraphNode {
  id: number;
  lat: number;
  lon: number;
  control?: JunctionControl;
  green?: number;
  /** Signs on the roads into this junction (see game/signs.ts). */
  signs?: string;
  /** A pedestrian crossing on the road here. */
  crossing?: 'zebra' | 'signals';
}

export interface GraphEdge {
  to: number;
  /** Free-flow travel time in seconds (routing cost). */
  weight: number;
  /** Meters. */
  distance: number;
  /** Speed limit in m/s. */
  speed: number;
  /** OSM way this edge came from. */
  wayId: number;
  /** Road importance for right of way: 0 service ... 6 motorway. */
  rank: number;
  /** Lanes in this direction: 1 or 2 (the simulation models at most two). */
  lanes?: number;
  /** Parking on this road: 0 allowed, 1 no parking, 2 no stopping, 3 not a side street (never). */
  parking?: number;
}

export type AdjacencyList = Record<string, GraphEdge[]>;

export interface DirectedGraph {
  nodes: GraphNode[];
  adjacency: AdjacencyList;
  bbox?: BoundingBox;
  /** Fastest speed limit in the graph, m/s (for the A* heuristic). */
  maxSpeed?: number;
}

export interface GraphBuildRequest {
  /** Drivable roads only, packed (see services/roadPayload). */
  roads: PackedRoads;
  bbox?: BoundingBox;
  vehicleCount?: number;
  /** Trip origins/destinations (x, z pairs); fixed for a game so demand stays the same. */
  places?: Float32Array;
  seed?: number;
  /** Town life options for this game: parked cars on side streets, and pedestrians. */
  life?: TownLife;
}

/** Floats per pedestrian in simulation snapshots: x, z, heading, look (0-1, for clothing colour). */
export const PED_STRIDE = 4;

/** Optional town life, chosen when a game starts (off by default). */
export interface TownLife {
  parking?: boolean;
  pedestrians?: boolean;
}

export interface PathResult {
  path: number[];
  cost: number;
}

export interface GraphSummary {
  nodeCount: number;
  edgeCount: number;
  vehicleCount: number;
  signalCount: number;
}

/** Same shape as the engine's Metrics (kept here so the main thread needn't import the engine). */
export interface TrafficMetrics {
  score: number;
  completedTrips: number;
  abandonedTrips: number;
  avgDelayS: number;
  stoppedShare: number;
  durationS: number;
  /** Raw totals, so runs split across workers can be combined exactly. */
  sums?: MetricSums;
  /** Worst junctions, when asked for. */
  hotspots?: Hotspot[];
  /** With pedestrians on: average wait to cross (s), and the share who crossed away from a crossing. */
  pedAvgWaitS?: number;
  jaywalkShare?: number;
}

/** A junction where cars wait a lot (from a scoring run). */
export interface Hotspot {
  x: number;
  z: number;
  /** 1 priority, 2 lights, 3 all-way stop, 4 roundabout. */
  control: number;
  waitedS: number;
  /** Middle of the last stretch of the road with the longest queue into it. */
  approach: { x: number; z: number };
}

export interface MetricSums {
  actual: number;
  free: number;
  completed: number;
  abandoned: number;
  stoppedTime: number;
  totalTime: number;
  duration: number;
  /** Distance of finished trips, and how much of it was on residential streets. */
  tripMeters: number;
  residentialMeters: number;
  /** Pedestrians who crossed a road, their total wait at the kerb (s), and how many crossed away from a crossing. */
  pedCrossings?: number;
  pedWait?: number;
  jaywalks?: number;
}

export interface LiveStats {
  /** Simulated seconds since the game's clock started. */
  time: number;
  metrics: TrafficMetrics;
  activeVehicles: number;
  /** Per edge, speed ratio 0..1, or negative when the edge is empty. */
  congestion: Float32Array;
  /** Per signal approach: 0 red, 1 amber, 2 green. */
  signalStates: Uint8Array;
}

export interface EvaluationRequest extends GraphBuildRequest {
  seed: number;
  vehicleCount: number;
  warmupS?: number;
  measureS?: number;
  /** Also report this many of the worst junctions. */
  hotspots?: number;
}

export type WorkerRequest =
  | { type: 'build-graph'; payload: GraphBuildRequest }
  /** Road edit: rebuild the network but keep cars driving where their road still exists. */
  | { type: 'update-graph'; payload: GraphBuildRequest }
  /** Simulation speed multiplier: 0 pauses, 1 is real time. */
  | { type: 'set-speed'; payload: number }
  /** Menu pause, independent of the player's speed choice. */
  | { type: 'set-paused'; payload: boolean }
  | { type: 'evaluate'; payload: EvaluationRequest }
  | { type: 'stop-simulation'; payload?: undefined };

export type WorkerResponse =
  | {
      type: 'graph-built';
      payload: GraphSummary & {
        /** x1, z1, x2, z2 per edge (lane centre lines). */
        edgeGeometry: Float32Array;
        /** Edge ids of the approaches that end at a traffic light. */
        signalApproaches: Int32Array;
        /** [node id, control] per junction: 1 priority, 2 lights, 3 all-way stop. */
        junctions: Float64Array;
      };
    }
  | {
      type: 'simulation-tick';
      payload: {
        positions: Float32Array;
        count: number;
        time: number;
        /** x, z, heading per pedestrian at the kerb or crossing (see PED_STRIDE). */
        pedestrians: Float32Array;
        pedCount: number;
      };
    }
  | { type: 'stats'; payload: LiveStats }
  | { type: 'evaluation-progress'; payload: number }
  | { type: 'evaluation-result'; payload: TrafficMetrics }
  | { type: 'error'; payload: string };
