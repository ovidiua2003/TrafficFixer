import { createProjection } from '../geo/projection';
import { PED_STRIDE, type DirectedGraph, type Hotspot, type TownLife } from '../types/graph';
export { PED_STRIDE };
import { bearingOf, classifyTurn, MANDATORY_BITS, parseSigns, SIGN_BITS, signsAt, turnPermitted } from '../game/signs';
import { metricsFromSums } from './metrics';
import type { MetricSums } from './metrics';

export { combineMetrics, metricsFromSums } from './metrics';

/**
 * Microscopic traffic simulation.
 *
 * - Each directed road edge is one lane holding an ordered queue of cars.
 * - Cars follow the Intelligent Driver Model (IDM), looking for the car ahead
 *   across edge boundaries.
 * - Junctions are uncontrolled (plain road bends), priority (minor roads
 *   yield to major ones; equal roads are first-come-first-served) or traffic
 *   lights (two phases by approach direction).
 * - Cars only enter a junction when there is room on the far side, so queues
 *   form instead of cars overlapping.
 * - Demand is a fixed fleet; each car's trips come from its own seeded random
 *   stream over fixed "places" (building centres), so the same seed produces
 *   the same demand on an edited network. That's what makes scores comparable.
 */

// ------------------------------------------------------------ parameters

const IDM_ACCEL = 1.5; // m/s²
const IDM_DECEL = 2.0; // comfortable braking, m/s²
const IDM_MIN_GAP = 2.0; // m
const IDM_HEADWAY = 1.2; // s
const MAX_BRAKE = 9; // m/s²
const VEHICLE_LENGTH = 4.5; // m
/** How far a front car looks for the car ahead: further at speed (beyond this the IDM term is ~0). */
const LOOKAHEAD_MIN_M = 40;
const LOOKAHEAD_MAX_M = 150;
const CONTROL_DISTANCE_M = 80;
const JUNCTION_CLEARANCE_S = 1.6;
const YIELD_TIME_S = 4;
const GIVE_UP_AFTER_S = 120;
const LANE_OFFSET_M = 1.6;
/** Distance between lane centres on a two-lane road. */
const LANE_WIDTH_M = 3.2;
/** Roundabouts: entry speed, and the gap an entering car needs after the last car went in. */
const ROUNDABOUT_SPEED = 7;
const ROUNDABOUT_GAP_S = 1.1;
const SIGNAL_GREEN_S = 22;
const SIGNAL_AMBER_S = 3;
const SIGNAL_ALL_RED_S = 2;
/** Traffic lights react to cars: shortest green, and how close (m) a car must be to count as coming or waiting. */
const SIGNAL_MIN_GREEN_S = 12;
/** The game guesses lights where roads of at least this rank (secondary) cross from both directions. */
const GUESS_LIGHTS_RANK = 3;
const SIGNAL_DETECT_M = 30;
const LIVE_WINDOW_S = 300;

// ---- town life (optional per game): parked cars and pedestrians
/** Each building near a side street: a car pulls in or out of a kerbside space this often (s). */
const PARKING_MANOEUVRE_EVERY_S = 1200;
/** How long (s) a car pulling in or out blocks the lane; where parking is banned, a delivery or drop-off stop. */
const PARKING_BLOCK_S: [number, number] = [5, 10];
const STOPPING_BLOCK_S: [number, number] = [12, 25];
/** Where parking is banned, cars still stop briefly, this much less often. */
const NO_PARKING_STOP_SHARE = 0.25;
/** Parked cars narrow a two-way side street: drivers go this much slower. */
const PARKED_STREET_SPEED = 0.85;
/** Buildings this close (m) to a side street park on it. */
const PARKING_REACH_M = 40;
/** A parking manoeuvre that can't find a gap in the traffic for this long (s) is given up. */
const PARKING_PATIENCE_S = 30;
/** Each building sends someone across a road this often (s). */
const PED_CROSS_EVERY_S = 3600;
/** Buildings this close (m) to a road have people crossing it. */
const PED_REACH_M = 60;
/** People walk this far (m) to use a crossing rather than cross where they are. */
const PED_DETOUR_M = 90;
const PED_SPEED = 1.3;
/** The braking a pedestrian leaves drivers: at a crossing (comfortable), or crossing anywhere else (hard). */
const CROSSING_DECEL = 3;
const JAYWALK_DECEL = 4.5;
/** Someone waiting this long (s) for a gap to cross away from a crossing gives up and walks on. */
const JAYWALK_PATIENCE_S = 90;
/** Pedestrian lights: cars keep green at least this long between pedestrian phases, with amber before red. */
const PED_MIN_CAR_GREEN_S = 20;
const PED_AMBER_S = 3;
const MAX_PEDS_WAITING = 12;
const MAX_STREET_EVENTS = 256;

/** Something briefly in the road: a car pulling into or out of a parking space, or a pedestrian crossing away from a crossing. */
interface StreetEvent {
  kind: 'parking' | 'pedestrian';
  edge: number;
  /** The opposite direction of a two-way road (pedestrians block both), or -1. */
  rev: number;
  pos: number;
  created: number;
  /** When it started blocking the road (-1 while waiting for a gap). */
  start: number;
  duration: number;
  /** Stable id for drawing (pulling-out cars) and which kerb a pedestrian starts from. */
  slot: number;
  side: number;
  look: number;
}

interface Crossing {
  node: number;
  signals: boolean;
  inEdges: number[];
  outEdges: number[];
  /** Kerb to kerb, m. */
  width: number;
  dirX: number;
  dirZ: number;
  waiting: { since: number; side: number; look: number }[];
  crossers: { start: number; side: number; look: number }[];
  /** Cars' view: 0 free to go, 1 amber (stop if you can), 2 stop. */
  closed: number;
  /** Pedestrian lights: 0 cars green, 1 amber, 2 pedestrians walk. */
  stage: number;
  since: number;
  walkEnd: number;
  lastWalkEnd: number;
}

export const SIM_DT = 0.1;
/** Floats per vehicle in snapshots: x, z, yaw, state (0 moving, 1 slow, 2 stopped), stable vehicle id. */
export const SNAPSHOT_STRIDE = 5;

export interface EngineOptions {
  seed: number;
  vehicleCount: number;
  /** Trip origins and destinations as x, z pairs in local meters (usually building centres). */
  places?: Float32Array;
  /**
   * New cars leave home spread over this many seconds. Short for the live view
   * so the town fills quickly; scoring runs use a long spread so there is no
   * artificial start-up jam to wait out.
   */
  departureSpreadS?: number;
  /** Parked cars and pedestrians (both optional per game). */
  life?: TownLife;
}

/** Departure spread for scoring runs. */
export const SCORING_DEPARTURE_SPREAD_S = 180;

export interface Metrics {
  /** 0-100: free-flow time / actual time of finished trips, times the share of trips not abandoned. */
  score: number;
  completedTrips: number;
  abandonedTrips: number;
  /** Average extra time per finished trip compared with empty roads, seconds. */
  avgDelayS: number;
  /** Share of car-seconds spent (almost) stopped, 0-1. */
  stoppedShare: number;
  /** Simulated seconds measured. */
  durationS: number;
  sums?: MetricSums;
  hotspots?: Hotspot[];
}

type Control = 0 | 1 | 2 | 3 | 4; // none, priority, signal, all-way stop, roundabout

interface Vehicle {
  active: boolean;
  /** Acceleration computed for the current step. */
  acc: number;
  /** Route found while waiting for room to pull out, reused instead of searching again every second. */
  pendingRoute: number[] | null;
  route: number[]; // edge ids
  ri: number;
  edge: number;
  pos: number;
  v: number;
  speedFactor: number;
  rng: () => number;
  dwellUntil: number;
  departTime: number;
  freeTime: number;
  /** 0 or 1 on a two-lane road. */
  lane: number;
  /** Distance driven this trip, and the part on residential streets. */
  tripMeters: number;
  resMeters: number;
  edgeEnterTime: number;
  stuckTime: number;
  committedNode: number;
  /** Current destination place index (stays the same after a network edit). */
  destPlace: number;
  homePlace: number;
}

/** Stable value in [0, 1) from an integer. */
function hashUnit(value: number): number {
  let h = Math.imul((value | 0) ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class MinHeap {
  ids: number[] = [];
  keys: number[] = [];
  clear(): void {
    this.ids.length = 0;
    this.keys.length = 0;
  }
  push(id: number, key: number): void {
    const { ids, keys } = this;
    ids.push(id);
    keys.push(key);
    let i = ids.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= keys[i]) break;
      [ids[p], ids[i]] = [ids[i], ids[p]];
      [keys[p], keys[i]] = [keys[i], keys[p]];
      i = p;
    }
  }
  pop(): number {
    const { ids, keys } = this;
    const top = ids[0];
    const lastId = ids.pop() as number;
    const lastKey = keys.pop() as number;
    if (ids.length) {
      ids[0] = lastId;
      keys[0] = lastKey;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < ids.length && keys[l] < keys[m]) m = l;
        if (r < ids.length && keys[r] < keys[m]) m = r;
        if (m === i) break;
        [ids[m], ids[i]] = [ids[i], ids[m]];
        [keys[m], keys[i]] = [keys[i], keys[m]];
        i = m;
      }
    }
    return top;
  }
}

export class TrafficEngine {
  time = 0;

  // ---- network (indices are dense; OSM ids map to node indices)
  readonly nodeIds: number[] = [];
  private readonly nodeIndex = new Map<number, number>();
  private nodeX: Float64Array;
  private nodeZ: Float64Array;
  private nodeOut: number[][] = [];
  private nodeIn: number[][] = [];
  private nodeControl: Uint8Array;
  /** Green seconds for signal group 0 (main road) and group 1. */
  private nodeGreen: Float32Array;
  private nodeGreenOther: Float32Array;
  /** 1 where three or more roads meet. */
  private nodeJunction: Uint8Array;
  private nodeOffset: Float64Array;
  /** Per signal node: which direction group has the lights (0/1), its stage (0 green, 1 amber, 2 all red), since when. */
  private sigGroup: Uint8Array;
  private sigStage: Uint8Array;
  private sigSince: Float64Array;
  private signalNodes: number[] = [];
  private nodeLastEntryTime: Float64Array;
  private nodeLastEntryEdge: Int32Array;

  readonly edgeCount: number;
  private edgeFrom: Int32Array;
  private edgeTo: Int32Array;
  private edgeLen: Float64Array;
  private edgeSpeed: Float64Array;
  private edgeFreeTime: Float64Array;
  private edgeObservedTime: Float64Array;
  private edgePriority: Uint8Array;
  /** 1 for residential and smaller streets (resident satisfaction). */
  private edgeResidential: Uint8Array;
  /** Per incoming edge: signs on its approach to the junction ahead (SIGN_BITS). */
  private edgeSigns: Uint16Array;
  /** Seconds cars have spent stopped on each edge (for finding hotspots). */
  private edgeWaited: Float64Array;
  /** 1 where a "no entry" sign forbids driving into this edge. */
  private edgeNoEntry: Uint8Array;
  /** Lanes in the edge's direction (1 or 2). */
  private edgeLanes: Uint8Array;
  /** 1 when the road also carries traffic the other way (lanes sit right of the centre line). */
  private edgeTwoWay: Uint8Array;
  private edgeSignalGroup: Int8Array;
  private edgeDirX: Float64Array;
  private edgeDirZ: Float64Array;
  private edgeOffX: Float64Array;
  private edgeOffZ: Float64Array;
  private edgeCongestion: Float32Array;
  private readonly edgeKeyIndex = new Map<string, number>();
  /** Plain road bends: exactly two neighbours, no junction control, traffic both in and out. */
  private nodeSimple: Uint8Array;
  /** Routing runs on junction-to-junction links (chains of edges through bends): ~10x fewer nodes. */
  private linkEdges: number[][] = [];
  private linkTo: number[] = [];
  private nodeLinksOut: number[][] = [];
  private nodeLinksIn: Uint32Array;
  private queues: Vehicle[][];
  private maxSpeed = 1;

  // ---- town life
  private readonly life: TownLife;
  /** Parking on each edge's road: 0 allowed, 1 no parking, 2 no stopping, 3 not a side street. */
  private edgeParking: Uint8Array;
  /** The same road the other way, or -1. */
  private edgeReverse: Int32Array;
  /** Speed factor from parked cars narrowing the street. */
  private edgeNarrow: Float32Array;
  /** Where something blocks the lane (m from the edge start), or -1. */
  private edgeBlockPos: Float64Array;
  /** A pedestrian crossing at the edge's end: 0 open, 1 amber, 2 closed to cars. */
  private edgeStopEnd: Uint8Array;
  private blocksActive = 0;
  private streetRng: () => number = () => 0;
  private pendingEvents: StreetEvent[] = [];
  private activeEvents: StreetEvent[] = [];
  private freeSlots: number[] = [];
  private crossings: Crossing[] = [];
  private edgeCrossing: Int32Array;
  /** Pedestrian demand: cumulative weights over targets (>= 0 a crossing, < 0 the edge -(t + 1) crossed anywhere). */
  private pedWeights: Float64Array = new Float64Array(0);
  private pedTargets: Int32Array = new Int32Array(0);
  private nextPedTime = Infinity;
  /** Parking demand: cumulative weights over edges. */
  private parkWeights: Float64Array = new Float64Array(0);
  private parkEdges: Int32Array = new Int32Array(0);
  private nextParkTime = Infinity;
  private pedRecords: { t: number; wait: number; jay: number }[] = [];

  // ---- demand
  private vehicles: Vehicle[] = [];
  private placeNodesOut: Int32Array;
  private placeNodesIn: Int32Array;
  private readonly seed: number;

  // ---- metrics
  private trips: { t: number; actual: number; free: number; meters: number; res: number }[] = [];
  private abandoned: number[] = [];
  private stoppedSamples: { t: number; stopped: number; total: number }[] = [];
  private stopAccStopped = 0;
  private stopAccTotal = 0;
  private stopAccSince = 0;

  // ---- routing scratch
  private readonly heap = new MinHeap();
  private gScore: Float64Array;
  private cameFrom: Int32Array;
  private visitStamp: Int32Array;
  private closedStamp: Int32Array;
  private stamp = 0;
  // ---- per-step scratch: which edges have cars
  private occupiedStamp: Int32Array;
  private occupied: number[] = [];
  private stepCount = 0;

  private readonly departureSpreadS: number;

  constructor(graph: DirectedGraph, options: EngineOptions) {
    this.departureSpreadS = options.departureSpreadS ?? 20;
    this.seed = options.seed;
    const projection = graph.bbox ? createProjection(graph.bbox) : null;

    // Nodes
    const n = graph.nodes.length;
    this.nodeX = new Float64Array(n);
    this.nodeZ = new Float64Array(n);
    graph.nodes.forEach((node, i) => {
      this.nodeIds.push(node.id);
      this.nodeIndex.set(node.id, i);
      const p = projection ? projection.toLocal(node.lat, node.lon) : { x: 0, z: 0 };
      this.nodeX[i] = p.x;
      this.nodeZ[i] = p.z;
      this.nodeOut.push([]);
      this.nodeIn.push([]);
    });

    // Edges
    const from: number[] = [];
    const to: number[] = [];
    const speed: number[] = [];
    const rank: number[] = [];
    const lanes: number[] = [];
    const parkingRule: number[] = [];
    for (const node of graph.nodes) {
      for (const edge of graph.adjacency[String(node.id)] ?? []) {
        const a = this.nodeIndex.get(node.id);
        const b = this.nodeIndex.get(edge.to);
        if (a === undefined || b === undefined || a === b) continue;
        from.push(a);
        to.push(b);
        speed.push(edge.speed);
        rank.push(edge.rank ?? 1);
        lanes.push(edge.lanes === 2 ? 2 : 1);
        parkingRule.push(edge.parking ?? 3);
      }
    }
    const m = from.length;
    this.edgeCount = m;
    this.edgeFrom = Int32Array.from(from);
    this.edgeTo = Int32Array.from(to);
    this.edgeSpeed = Float64Array.from(speed);
    this.edgeLen = new Float64Array(m);
    this.edgeFreeTime = new Float64Array(m);
    this.edgeObservedTime = new Float64Array(m);
    this.edgeDirX = new Float64Array(m);
    this.edgeDirZ = new Float64Array(m);
    this.edgeOffX = new Float64Array(m);
    this.edgeOffZ = new Float64Array(m);
    this.edgePriority = new Uint8Array(m);
    this.edgeResidential = Uint8Array.from(rank, (k) => (k <= 1 ? 1 : 0));
    this.edgeLanes = Uint8Array.from(lanes);
    this.edgeTwoWay = new Uint8Array(m);
    this.edgeSigns = new Uint16Array(m);
    this.edgeNoEntry = new Uint8Array(m);
    this.edgeWaited = new Float64Array(m);
    this.edgeSignalGroup = new Int8Array(m).fill(-1);
    this.edgeCongestion = new Float32Array(m).fill(1);
    this.queues = Array.from({ length: m }, () => []);
    this.life = options.life ?? {};
    this.edgeParking = new Uint8Array(m).fill(3);
    this.edgeReverse = new Int32Array(m).fill(-1);
    this.edgeNarrow = new Float32Array(m).fill(1);
    this.edgeBlockPos = new Float64Array(m).fill(-1);
    this.edgeStopEnd = new Uint8Array(m);
    this.edgeCrossing = new Int32Array(m).fill(-1);

    for (let e = 0; e < m; e += 1) {
      const a = this.edgeFrom[e];
      const b = this.edgeTo[e];
      const dx = this.nodeX[b] - this.nodeX[a];
      const dz = this.nodeZ[b] - this.nodeZ[a];
      const len = Math.max(Math.hypot(dx, dz), 0.5);
      this.edgeLen[e] = len;
      this.edgeDirX[e] = dx / len;
      this.edgeDirZ[e] = dz / len;
      this.edgeFreeTime[e] = len / this.edgeSpeed[e];
      this.edgeObservedTime[e] = this.edgeFreeTime[e];
      this.nodeOut[a].push(e);
      this.nodeIn[b].push(e);
      this.edgeKeyIndex.set(`${this.nodeIds[a]}>${this.nodeIds[b]}`, e);
      this.maxSpeed = Math.max(this.maxSpeed, this.edgeSpeed[e]);
    }
    for (let e = 0; e < m; e += 1) {
      if (this.life.parking) this.edgeParking[e] = parkingRule[e];
      // Right-hand traffic: two-way roads put each direction on its own side.
      const reverse = this.edgeKeyIndex.get(`${this.nodeIds[this.edgeTo[e]]}>${this.nodeIds[this.edgeFrom[e]]}`);
      if (reverse !== undefined) this.edgeReverse[e] = reverse;
      if (reverse !== undefined) {
        this.edgeTwoWay[e] = 1;
        this.edgeOffX[e] = -this.edgeDirZ[e] * LANE_OFFSET_M;
        this.edgeOffZ[e] = this.edgeDirX[e] * LANE_OFFSET_M;
      }
    }

    // Signs on each road into a junction (player-placed or imported), by compass bearing of the road.
    for (let i = 0; i < n; i += 1) {
      const arms = parseSigns(graph.nodes[i].signs);
      if (!arms.length) continue;
      for (const e of this.nodeIn[i]) {
        const from = this.edgeFrom[e];
        let bits = 0;
        for (const code of signsAt(arms, bearingOf(this.nodeX[from] - this.nodeX[i], this.nodeZ[from] - this.nodeZ[i]))) bits |= SIGN_BITS[code];
        this.edgeSigns[e] = bits;
      }
      for (const f of this.nodeOut[i]) {
        const to = this.edgeTo[f];
        if (signsAt(arms, bearingOf(this.nodeX[to] - this.nodeX[i], this.nodeZ[to] - this.nodeZ[i])).includes('ne')) this.edgeNoEntry[f] = 1;
      }
    }

    // Junction control: automatic from road types, then the player's choices on top.
    this.nodeControl = new Uint8Array(n);
    this.nodeOffset = new Float64Array(n);
    this.sigGroup = new Uint8Array(n);
    this.sigStage = new Uint8Array(n);
    this.sigSince = new Float64Array(n);
    this.nodeGreen = new Float32Array(n).fill(SIGNAL_GREEN_S);
    this.nodeGreenOther = new Float32Array(n).fill(SIGNAL_GREEN_S);
    this.nodeLastEntryTime = new Float64Array(n).fill(-1e9);
    this.nodeLastEntryEdge = new Int32Array(n).fill(-1);
    this.nodeJunction = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) {
      const neighbours = new Set<number>();
      for (const e of this.nodeOut[i]) neighbours.add(this.edgeTo[e]);
      for (const e of this.nodeIn[i]) neighbours.add(this.edgeFrom[e]);
      const incoming = this.nodeIn[i];
      if (neighbours.size <= 2 || incoming.length === 0) continue; // a bend, not a junction
      this.nodeJunction[i] = 1;

      const ranks = incoming.map((e) => rank[e]);
      // Secondary roads and bigger: quieter crossings work better without lights at game traffic levels.
      const importantApproaches = ranks.filter((r) => r >= GUESS_LIGHTS_RANK).length;
      const choice = graph.nodes[i].control;
      if (choice === 'signals') {
        this.makeSignals(i, rank, graph.nodes[i].green ?? 0.5);
        continue;
      }
      if (choice === 'stop') {
        this.nodeControl[i] = 3;
        continue;
      }
      if (choice === 'roundabout') {
        this.nodeControl[i] = 4;
        continue;
      }
      // Give way / stop signs decide who goes first, instead of road types (and instead of guessed lights).
      if (incoming.some((e) => this.edgeSigns[e] & (SIGN_BITS.gw | SIGN_BITS.st))) {
        this.nodeControl[i] = 1;
        for (const e of incoming) {
          this.edgeSignalGroup[e] = -1;
          this.edgePriority[e] = this.edgeSigns[e] & (SIGN_BITS.gw | SIGN_BITS.st) ? 0 : 1;
        }
        // (Signs on every road: nobody has priority, first come first served.)
        continue;
      }
      // Busy crossing where important roads meet from both directions: lights.
      // A main road crossing small side streets stays a priority junction.
      if (choice === undefined && neighbours.size >= 4 && importantApproaches >= 2) {
        const groups = this.makeSignals(i, rank, 0.5);
        const importantGroups = new Set<number>();
        for (const e of incoming) if (rank[e] >= GUESS_LIGHTS_RANK) importantGroups.add(groups.get(e) as number);
        if (importantGroups.size === 2) continue;
        for (const e of incoming) this.edgeSignalGroup[e] = -1;
      }
      this.makePriority(i, rank);
    }

    // Junction-to-junction links for routing.
    this.nodeSimple = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) {
      const neighbours = new Set<number>();
      for (const e of this.nodeOut[i]) neighbours.add(this.edgeTo[e]);
      for (const e of this.nodeIn[i]) neighbours.add(this.edgeFrom[e]);
      this.nodeSimple[i] =
        this.nodeControl[i] === 0 && neighbours.size === 2 && this.nodeOut[i].length > 0 && this.nodeIn[i].length > 0 ? 1 : 0;
    }
    this.nodeLinksIn = new Uint32Array(n);
    for (let i = 0; i < n; i += 1) {
      this.nodeLinksOut.push([]);
      if (this.nodeSimple[i]) continue;
      for (const first of this.nodeOut[i]) {
        const edges = [first];
        let prev = i;
        let cur = this.edgeTo[first];
        while (this.nodeSimple[cur] && cur !== i && edges.length < 100_000) {
          const onward = this.nodeOut[cur].find((f) => this.edgeTo[f] !== prev);
          if (onward === undefined) break;
          edges.push(onward);
          prev = cur;
          cur = this.edgeTo[onward];
        }
        const link = this.linkEdges.length;
        this.linkEdges.push(edges);
        this.linkTo.push(cur);
        this.nodeLinksOut[i].push(link);
        this.nodeLinksIn[cur] += 1;
      }
    }

    // Places -> nearest usable origin/destination nodes
    const places = options.places && options.places.length >= 4 ? options.places : this.nodePlaces();
    const placeCount = places.length / 2;
    this.placeNodesOut = new Int32Array(placeCount).fill(-1);
    this.placeNodesIn = new Int32Array(placeCount).fill(-1);
    this.assignPlaces(places);
    if (this.life.parking || this.life.pedestrians) this.setUpTownLife(graph, places);

    // Route search state is per link (the road a car arrives on), see route().
    const links = this.linkEdges.length;
    this.gScore = new Float64Array(links);
    this.cameFrom = new Int32Array(links);
    this.visitStamp = new Int32Array(links);
    this.closedStamp = new Int32Array(links);
    this.occupiedStamp = new Int32Array(m).fill(-1);

    this.setVehicleCount(options.vehicleCount);
  }

  // ------------------------------------------------------------ setup helpers

  private nodePlaces(): Float32Array {
    const out = new Float32Array(this.nodeIds.length * 2);
    for (let i = 0; i < this.nodeIds.length; i += 1) {
      out[i * 2] = this.nodeX[i];
      out[i * 2 + 1] = this.nodeZ[i];
    }
    return out;
  }

  private assignPlaces(places: Float32Array): void {
    const cell = 60;
    const grid = new Map<string, number[]>();
    for (let i = 0; i < this.nodeIds.length; i += 1) {
      if (this.nodeOut[i].length === 0 && this.nodeIn[i].length === 0) continue;
      const key = `${Math.floor(this.nodeX[i] / cell)},${Math.floor(this.nodeZ[i] / cell)}`;
      const list = grid.get(key);
      if (list) list.push(i);
      else grid.set(key, [i]);
    }
    const nearest = (x: number, z: number, needOut: boolean): number => {
      const cx = Math.floor(x / cell);
      const cz = Math.floor(z / cell);
      for (let r = 0; r <= 8; r += 1) {
        let best = -1;
        let bestD = Infinity;
        for (let dx = -r; dx <= r; dx += 1) {
          for (let dz = -r; dz <= r; dz += 1) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
            for (const i of grid.get(`${cx + dx},${cz + dz}`) ?? []) {
              if (needOut ? this.nodeLinksOut[i].length === 0 : this.nodeLinksIn[i] === 0) continue;
              const d = Math.hypot(this.nodeX[i] - x, this.nodeZ[i] - z);
              if (d < bestD) {
                bestD = d;
                best = i;
              }
            }
          }
        }
        if (best >= 0) return best;
      }
      return -1;
    };
    for (let p = 0; p < places.length / 2; p += 1) {
      this.placeNodesOut[p] = nearest(places[p * 2], places[p * 2 + 1], true);
      this.placeNodesIn[p] = nearest(places[p * 2], places[p * 2 + 1], false);
    }
  }

  setVehicleCount(count: number): void {
    while (this.vehicles.length < count) {
      const j = this.vehicles.length;
      const rng = mulberry32((this.seed ^ Math.imul(j + 1, 0x9e3779b9)) >>> 0);
      const placeCount = this.placeNodesOut.length;
      this.vehicles.push({
        active: false,
        acc: 0,
        pendingRoute: null,
        route: [],
        ri: 0,
        edge: -1,
        pos: 0,
        v: 0,
        speedFactor: 0.9 + rng() * 0.2,
        rng,
        dwellUntil: this.time + rng() * this.departureSpreadS,
        departTime: 0,
        lane: 0,
        tripMeters: 0,
        resMeters: 0,
        freeTime: 0,
        edgeEnterTime: 0,
        stuckTime: 0,
        committedNode: -1,
        homePlace: Math.floor(rng() * placeCount),
        destPlace: -1,
      });
    }
    while (this.vehicles.length > count) {
      const vehicle = this.vehicles.pop() as Vehicle;
      if (vehicle.active) this.removeFromQueue(vehicle);
    }
  }

  // ------------------------------------------------------------ routing

  /** Travel time of a link right now: free-flow or observed, whichever is slower, per edge. */
  private linkCost(link: number): number {
    let cost = 0;
    for (const e of this.linkEdges[link]) cost += Math.max(this.edgeFreeTime[e], this.edgeObservedTime[e]);
    return cost;
  }

  /** May a car arriving on edge e continue onto edge f? (turn bans and no-entry signs) */
  private turnAllowed(e: number, f: number): boolean {
    if (this.edgeNoEntry[f]) return false;
    if (e < 0) return true;
    const signs = this.edgeSigns[e];
    if (!(signs & (SIGN_BITS.nl | SIGN_BITS.nr | SIGN_BITS.ns | SIGN_BITS.nu | MANDATORY_BITS))) return true;
    const turn = classifyTurn(this.edgeDirX[e], this.edgeDirZ[e], this.edgeDirX[f], this.edgeDirZ[f]);
    return turnPermitted(signs, turn);
  }

  /**
   * Fastest path (edge ids) from node a to node b using observed travel
   * times. A* over junction-to-junction links; a and b must be link ends
   * (junctions or road ends), which places and routeFrom() guarantee.
   * The search state is the link a car arrives on, so turn bans can be
   * honoured; `arrivedOn` is the edge the car is on now (-1 when departing).
   */
  private route(a: number, b: number, arrivedOn = -1): number[] | null {
    if (a === b) return null;
    this.stamp += 1;
    const { heap, gScore, cameFrom, visitStamp, stamp } = this;
    heap.clear();
    const bx = this.nodeX[b];
    const bz = this.nodeZ[b];
    const h = (i: number): number => Math.hypot(this.nodeX[i] - bx, this.nodeZ[i] - bz) / this.maxSpeed;
    const closed = this.closedStamp;
    for (const link of this.nodeLinksOut[a]) {
      const first = this.linkEdges[link][0];
      if (arrivedOn >= 0 ? !this.turnAllowed(arrivedOn, first) : this.edgeNoEntry[first]) continue;
      const cost = this.linkCost(link);
      visitStamp[link] = stamp;
      gScore[link] = cost;
      cameFrom[link] = -1;
      heap.push(link, cost + h(this.linkTo[link]));
    }
    while (heap.ids.length) {
      const cur = heap.pop();
      if (closed[cur] === stamp) continue; // stale heap entry
      closed[cur] = stamp;
      const node = this.linkTo[cur];
      if (node === b) {
        const links: number[] = [];
        for (let link = cur; link >= 0; link = cameFrom[link]) links.push(link);
        const path: number[] = [];
        for (let k = links.length - 1; k >= 0; k -= 1) for (const e of this.linkEdges[links[k]]) path.push(e);
        return path;
      }
      const curEdges = this.linkEdges[cur];
      const last = curEdges[curEdges.length - 1];
      for (const link of this.nodeLinksOut[node]) {
        if (!this.turnAllowed(last, this.linkEdges[link][0])) continue;
        const cost = gScore[cur] + this.linkCost(link);
        if (visitStamp[link] !== stamp || cost < gScore[link]) {
          visitStamp[link] = stamp;
          gScore[link] = cost;
          cameFrom[link] = cur;
          heap.push(link, cost + h(this.linkTo[link]));
        }
      }
    }
    return null;
  }

  /**
   * Route from the end of edge `e` (which may be a plain bend) to node b:
   * drive on through the bends to the next junction, then route normally.
   */
  private routeFrom(e: number, b: number): number[] | null {
    const prefix: number[] = [];
    let prev = this.edgeFrom[e];
    let cur = this.edgeTo[e];
    while (this.nodeSimple[cur] && cur !== b && prefix.length < 100_000) {
      const onward = this.nodeOut[cur].find((f) => this.edgeTo[f] !== prev);
      if (onward === undefined) return null;
      prefix.push(onward);
      prev = cur;
      cur = this.edgeTo[onward];
    }
    if (cur === b) return prefix;
    const rest = this.route(cur, b, prefix.length ? prefix[prefix.length - 1] : e);
    return rest ? [...prefix, ...rest] : null;
  }

  private pickPlace(vehicle: Vehicle, not: number): number {
    const count = this.placeNodesOut.length;
    let p = Math.floor(vehicle.rng() * count);
    if (p === not) p = (p + 1) % count;
    return p;
  }

  /** Try to start a trip from the vehicle's current place. */
  private tryDepart(vehicle: Vehicle): void {
    if (vehicle.destPlace < 0) vehicle.destPlace = this.pickPlace(vehicle, vehicle.homePlace);
    const origin = this.placeNodesOut[vehicle.homePlace];
    const dest = this.placeNodesIn[vehicle.destPlace];
    const path = vehicle.pendingRoute ?? (origin >= 0 && dest >= 0 ? this.route(origin, dest) : null);
    vehicle.pendingRoute = null;
    if (!path || path.length === 0) {
      // Unreachable from here: pick another destination next time.
      vehicle.destPlace = -1;
      if (origin < 0 || this.nodeOut[origin].length === 0) vehicle.homePlace = this.pickPlace(vehicle, -1);
      vehicle.dwellUntil = this.time + 2;
      return;
    }
    const first = path[0];
    const queue = this.queues[first];
    const tail = this.entryTail(first);
    if (tail && tail.pos - VEHICLE_LENGTH < IDM_MIN_GAP + 1) {
      vehicle.dwellUntil = this.time + 1; // no room to pull out yet
      vehicle.pendingRoute = path;
      return;
    }
    vehicle.active = true;
    vehicle.route = path;
    vehicle.ri = 0;
    vehicle.edge = first;
    vehicle.pos = 0;
    vehicle.v = Math.min(this.edgeSpeed[first] * 0.4, tail ? tail.v : 99);
    vehicle.departTime = this.time;
    vehicle.tripMeters = 0;
    vehicle.resMeters = 0;
    vehicle.edgeEnterTime = this.time;
    vehicle.stuckTime = 0;
    vehicle.committedNode = -1;
    vehicle.freeTime = path.reduce((sum, e) => sum + this.edgeFreeTime[e], 0);
    vehicle.lane = this.entryLane(first);
    queue.push(vehicle);
  }

  private removeFromQueue(vehicle: Vehicle): void {
    const queue = this.queues[vehicle.edge];
    const i = queue.indexOf(vehicle);
    if (i >= 0) queue.splice(i, 1);
    vehicle.active = false;
  }

  private addDriven(vehicle: Vehicle, e: number): void {
    vehicle.tripMeters += this.edgeLen[e];
    if (this.edgeResidential[e]) vehicle.resMeters += this.edgeLen[e];
  }

  private finishTrip(vehicle: Vehicle, abandoned: boolean): void {
    this.removeFromQueue(vehicle);
    if (abandoned) {
      this.abandoned.push(this.time);
    } else {
      this.addDriven(vehicle, vehicle.edge);
      this.trips.push({
        t: this.time,
        actual: this.time - vehicle.departTime,
        free: vehicle.freeTime,
        meters: vehicle.tripMeters,
        res: vehicle.resMeters,
      });
      vehicle.homePlace = vehicle.destPlace;
    }
    vehicle.destPlace = -1;
    vehicle.dwellUntil = this.time + 5 + vehicle.rng() * 25;
  }

  // ------------------------------------------------------------ junction rules

/** Traffic lights at node i: approaches split into two direction groups; `share` of green goes to the main road's group. */
  private makeSignals(i: number, rank: number[], share: number): Map<number, number> {
    const incoming = this.nodeIn[i];
    const ranks = incoming.map((e) => rank[e]);
    const ref = incoming[ranks.indexOf(Math.max(...ranks))];
    const refAngle = Math.atan2(this.edgeDirZ[ref], this.edgeDirX[ref]);
    const groups = new Map<number, number>();
    for (const e of incoming) {
      const angle = Math.atan2(this.edgeDirZ[e], this.edgeDirX[e]);
      let diff = Math.abs(angle - refAngle) % Math.PI;
      if (diff > Math.PI / 2) diff = Math.PI - diff;
      const group = diff < Math.PI / 4 ? 0 : 1;
      this.edgeSignalGroup[e] = group;
      this.edgePriority[e] = 0;
      groups.set(e, group);
    }
    this.nodeControl[i] = 2;
    const totalGreen = 2 * SIGNAL_GREEN_S;
    this.nodeGreen[i] = totalGreen * share;
    this.nodeGreenOther[i] = totalGreen * (1 - share);
    // Fixed per junction (not drawn from a shared random stream), so changing one junction leaves the others' timing alone.
    this.nodeOffset[i] = hashUnit(this.nodeIds[i] ^ this.seed) * this.signalCycle(i);
    // Start part-way into a green, so the town's lights don't all change together.
    this.sigGroup[i] = this.nodeOffset[i] > this.signalCycle(i) / 2 ? 1 : 0;
    this.sigStage[i] = 0;
    this.sigSince[i] = -(this.nodeOffset[i] % SIGNAL_GREEN_S);
    if (!this.signalNodes.includes(i)) this.signalNodes.push(i);
    return groups;
  }

  /** Priority junction: the highest-ranked roads go first, others give way. Equal roads: first come, first served. */
  private makePriority(i: number, rank: number[]): void {
    const incoming = this.nodeIn[i];
    this.nodeControl[i] = 1;
    const ranks = incoming.map((e) => rank[e]);
    const maxRank = Math.max(...ranks);
    for (const e of incoming) {
      this.edgeSignalGroup[e] = -1;
      this.edgePriority[e] = !ranks.every((r) => r === maxRank) && rank[e] === maxRank ? 1 : 0;
    }
  }

  private signalCycle(node: number): number {
    return this.nodeGreen[node] + this.nodeGreenOther[node] + 2 * (SIGNAL_AMBER_S + SIGNAL_ALL_RED_S);
  }

  /** Lights as seen from an approach in direction group `group`: 0 red, 1 amber, 2 green. */
  private signalState(node: number, group: number): 0 | 1 | 2 {
    if (this.sigGroup[node] !== group) return 0;
    return this.sigStage[node] === 0 ? 2 : this.sigStage[node] === 1 ? 1 : 0;
  }

  /** Is a car on one of the node's approaches in this direction group within detection range? */
  private signalDemand(node: number, group: number): boolean {
    for (const e of this.nodeIn[node]) {
      if (this.edgeSignalGroup[e] !== group) continue;
      const front = this.queues[e][0];
      if (front && front.pos > this.edgeLen[e] - SIGNAL_DETECT_M) return true;
    }
    return false;
  }

  /**
   * Traffic-actuated lights: a green lasts at least SIGNAL_MIN_GREEN_S, ends
   * early once nobody is coming on the green roads and someone waits on the
   * others, and never runs past its maximum (the green split). With nobody
   * waiting on the other roads it simply stays green.
   */
  private updateSignals(): void {
    const t = this.time;
    for (const node of this.signalNodes) {
      if (this.nodeControl[node] !== 2) continue;
      const since = t - this.sigSince[node];
      const stage = this.sigStage[node];
      if (stage === 1 && since >= SIGNAL_AMBER_S) {
        this.sigStage[node] = 2;
        this.sigSince[node] = t;
      } else if (stage === 2 && since >= SIGNAL_ALL_RED_S) {
        this.sigGroup[node] = 1 - this.sigGroup[node];
        this.sigStage[node] = 0;
        this.sigSince[node] = t;
      } else if (stage === 0 && since >= SIGNAL_MIN_GREEN_S) {
        const group = this.sigGroup[node];
        const maxGreen = group === 0 ? this.nodeGreen[node] : this.nodeGreenOther[node];
        if (!this.signalDemand(node, 1 - group)) continue;
        if (since >= maxGreen || !this.signalDemand(node, group)) {
          this.sigStage[node] = 1;
          this.sigSince[node] = t;
        }
      }
    }
  }

  /**
   * The car a newcomer to edge `e` would end up behind: the last car of the
   * lane with the most room, or undefined when a lane is empty. One-lane
   * roads: simply the last car.
   */
  private entryTail(e: number): Vehicle | undefined {
    const queue = this.queues[e];
    if (this.edgeLanes[e] === 1 || queue.length === 0) return queue[queue.length - 1];
    let last0: Vehicle | undefined;
    let last1: Vehicle | undefined;
    for (let i = queue.length - 1; i >= 0 && !(last0 && last1); i -= 1) {
      const v = queue[i];
      if (v.lane === 0) last0 ??= v;
      else last1 ??= v;
    }
    if (!last0 || !last1) return undefined;
    return last0.pos >= last1.pos ? last0 : last1;
  }

  /** Lane for a car joining edge `e`: the one with more room. */
  private entryLane(e: number): number {
    if (this.edgeLanes[e] === 1) return 0;
    const queue = this.queues[e];
    let last0: Vehicle | undefined;
    let last1: Vehicle | undefined;
    for (let i = queue.length - 1; i >= 0 && !(last0 && last1); i -= 1) {
      const v = queue[i];
      if (v.lane === 0) last0 ??= v;
      else last1 ??= v;
    }
    if (!last0) return 0;
    if (!last1) return 1;
    return last0.pos >= last1.pos ? 0 : 1;
  }

  /** Room (m) on the road beyond `ri`'s next edge, before the next car's tail. */
  private roomBeyond(vehicle: Vehicle): number {
    let room = 0;
    for (let k = vehicle.ri + 1; k < vehicle.route.length && room < 30; k += 1) {
      const tail = this.entryTail(vehicle.route[k]);
      if (tail) return room + tail.pos - VEHICLE_LENGTH;
      room += this.edgeLen[vehicle.route[k]];
    }
    return Infinity;
  }

  private mayEnter(vehicle: Vehicle, node: number, distToEnd: number): boolean {
    const control = this.nodeControl[node] as Control;
    if (control === 0) return true;
    if (vehicle.committedNode === node) return true;

    const e = vehicle.edge;
    // Don't block the junction: only go if there's room on the other side.
    if (this.roomBeyond(vehicle) < VEHICLE_LENGTH + IDM_MIN_GAP) return false;

    let allowed: boolean;
    if (control === 2) {
      const state = this.signalState(node, this.edgeSignalGroup[e]);
      const stoppingDistance = (vehicle.v * vehicle.v) / (2 * IDM_DECEL * 1.5);
      allowed = state === 2 || (state === 1 && distToEnd < stoppingDistance);
    } else if (control === 4) {
      // Roundabout: no stop; slow down and merge into a gap after the last car that went in.
      const sinceLast = this.time - this.nodeLastEntryTime[node];
      allowed = sinceLast >= ROUNDABOUT_GAP_S || this.nodeLastEntryEdge[node] === e;
    } else if (control === 3) {
      // All-way stop: come to a halt at the line, then go unless someone else just went.
      const stopped = vehicle.v < 0.6 && distToEnd < 6;
      const recent = this.time - this.nodeLastEntryTime[node] < JUNCTION_CLEARANCE_S + 0.8;
      allowed = stopped && !(recent && this.nodeLastEntryEdge[node] !== e);
    } else if (this.edgeSigns[e] & SIGN_BITS.st && !(vehicle.v < 0.6 && distToEnd < 6)) {
      allowed = false; // stop sign: come to a halt at the line first
    } else {
      const recent = this.time - this.nodeLastEntryTime[node] < JUNCTION_CLEARANCE_S;
      const lastEdge = this.nodeLastEntryEdge[node];
      const isPriority = this.edgePriority[e] === 1;
      if (recent && lastEdge !== e && !(isPriority && this.edgePriority[lastEdge] === 1)) {
        allowed = false; // someone from another direction is crossing
      } else if (isPriority) {
        allowed = true;
      } else {
        allowed = true;
        // Yield to cars arriving on priority roads.
        for (const f of this.nodeIn[node]) {
          if (f === e || this.edgePriority[f] !== 1) continue;
          const front = this.queues[f][0];
          if (!front) continue;
          const dist = this.edgeLen[f] - front.pos;
          const eta = dist / Math.max(front.v, 0.1);
          if ((front.v > 1 && eta < YIELD_TIME_S) || dist < 6) {
            allowed = false;
            break;
          }
        }
      }
    }

    if (allowed) {
      const stoppingDistance = (vehicle.v * vehicle.v) / (2 * IDM_DECEL);
      if (distToEnd < Math.max(stoppingDistance, 4)) vehicle.committedNode = node;
    }
    return allowed;
  }

  private turnSpeed(e: number, next: number): number {
    const cos = this.edgeDirX[e] * this.edgeDirX[next] + this.edgeDirZ[e] * this.edgeDirZ[next];
    if (cos > 0.95) return Infinity;
    if (cos > 0.5) return 9;
    return 5.5;
  }

  // ------------------------------------------------------------ stepping

  private acceleration(vehicle: Vehicle, qi: number): number {
    const e = vehicle.edge;
    const len = this.edgeLen[e];
    const distToEnd = len - vehicle.pos;
    let v0 = this.edgeSpeed[e] * vehicle.speedFactor * this.edgeNarrow[e];
    const next = vehicle.route[vehicle.ri + 1];

    if (next !== undefined && distToEnd < 40) {
      const vTurn = this.nodeControl[this.edgeTo[e]] === 4 ? ROUNDABOUT_SPEED : this.turnSpeed(e, next);
      if (vTurn < v0) v0 = Math.min(v0, Math.sqrt(vTurn * vTurn + 2 * IDM_DECEL * distToEnd));
    }

    // Car ahead (same edge, or further along the route).
    let gap = Infinity;
    let leaderV = 0;
    // On a two-lane road the car ahead is the nearest one in the same lane.
    let leader: Vehicle | undefined;
    if (qi > 0) {
      const queue = this.queues[e];
      if (this.edgeLanes[e] === 1) leader = queue[qi - 1];
      else for (let i = qi - 1; i >= 0 && !leader; i -= 1) if (queue[i].lane === vehicle.lane) leader = queue[i];
    }
    if (leader) {
      gap = leader.pos - VEHICLE_LENGTH - vehicle.pos;
      leaderV = leader.v;
    } else {
      let ahead = distToEnd;
      const lookahead = Math.min(LOOKAHEAD_MAX_M, LOOKAHEAD_MIN_M + 7 * vehicle.v);
      for (let k = vehicle.ri + 1; k < vehicle.route.length && ahead < lookahead; k += 1) {
        const tail = this.entryTail(vehicle.route[k]);
        if (tail) {
          gap = ahead + tail.pos - VEHICLE_LENGTH;
          leaderV = tail.v;
          break;
        }
        ahead += this.edgeLen[vehicle.route[k]];
      }
      // Stop line at a controlled junction.
      if (next !== undefined && distToEnd < CONTROL_DISTANCE_M) {
        const node = this.edgeTo[e];
        if (!this.mayEnter(vehicle, node, distToEnd)) {
          const stopGap = Math.max(distToEnd - 1, 0.05);
          if (stopGap < gap) {
            gap = stopGap;
            leaderV = 0;
          }
        }
      }
    }

    // Something in the road ahead: a parking car, a pedestrian, a closed crossing.
    if (this.blocksActive > 0) {
      const blockGap = this.blockGap(vehicle);
      if (blockGap < gap) {
        gap = blockGap;
        leaderV = 0;
      }
    }

    const v = vehicle.v;
    const free = 1 - Math.pow(v / Math.max(v0, 0.1), 4);
    if (gap === Infinity) return Math.max(-MAX_BRAKE, IDM_ACCEL * free);
    const dv = v - leaderV;
    const sStar = IDM_MIN_GAP + Math.max(0, v * IDM_HEADWAY + (v * dv) / (2 * Math.sqrt(IDM_ACCEL * IDM_DECEL)));
    const interaction = (sStar / Math.max(gap, 0.05)) ** 2;
    return Math.max(-MAX_BRAKE, IDM_ACCEL * (free - interaction));
  }

  step(dt = SIM_DT): void {
    this.updateSignals();
    if (this.life.parking || this.life.pedestrians) this.updateTownLife();
    // Departures
    for (const vehicle of this.vehicles) {
      if (!vehicle.active && vehicle.dwellUntil <= this.time) this.tryDepart(vehicle);
    }

    // Only edges with cars matter; on a real town that's a few hundred of ~20,000.
    this.stepCount += 1;
    const stamp = this.stepCount;
    const occupied = this.occupied;
    occupied.length = 0;
    for (const vehicle of this.vehicles) {
      if (vehicle.active && this.occupiedStamp[vehicle.edge] !== stamp) {
        this.occupiedStamp[vehicle.edge] = stamp;
        occupied.push(vehicle.edge);
      }
    }
    occupied.sort((x, y) => x - y); // fixed order keeps runs deterministic

    // 1. accelerations from the current state
    for (const e of occupied) {
      const queue = this.queues[e];
      for (let qi = 0; qi < queue.length; qi += 1) queue[qi].acc = this.acceleration(queue[qi], qi);
    }

    // 2. integrate
    let stopped = 0;
    let total = 0;
    for (const e of occupied) {
      const queue = this.queues[e];
      for (let qi = 0; qi < queue.length; qi += 1) {
        const vehicle = queue[qi];
        const a = vehicle.acc;
        // Ballistic update; a car that stops mid-step travels only its braking distance.
        const v = Math.max(0, vehicle.v + a * dt);
        const moved = v === 0 && a < 0 ? (vehicle.v * vehicle.v) / (-2 * a) : (vehicle.v + v) * 0.5 * dt;
        vehicle.pos += moved;
        vehicle.v = v;
        // Two lanes: cars may draw level but never pass, so the queue stays in order.
        if (qi > 0 && this.edgeLanes[e] === 2) {
          const ahead = queue[qi - 1];
          if (vehicle.pos > ahead.pos - 0.05) {
            vehicle.pos = ahead.pos - 0.05;
            vehicle.v = Math.min(vehicle.v, ahead.v);
          }
        }
        vehicle.stuckTime = v < 0.3 ? vehicle.stuckTime + dt : 0;
        total += 1;
        if (v < 0.5) {
          stopped += 1;
          this.edgeWaited[e] += dt;
        }
      }
    }
    this.stopAccStopped += stopped * dt;
    this.stopAccTotal += total * dt;

    // 3. edge transitions, front cars first so followers can move up
    for (const e of occupied) this.advanceQueue(e);

    // 4. gridlock: drivers stuck too long give up (counted against the score)
    for (const vehicle of this.vehicles) {
      if (vehicle.active && vehicle.stuckTime > GIVE_UP_AFTER_S) this.finishTrip(vehicle, true);
    }

    this.time += dt;

    // Once per simulated second: congestion and stopped-share samples
    if (this.time - this.stopAccSince >= 1) {
      this.stoppedSamples.push({ t: this.time, stopped: this.stopAccStopped, total: this.stopAccTotal });
      this.stopAccStopped = 0;
      this.stopAccTotal = 0;
      this.stopAccSince = this.time;
      for (let e = 0; e < this.edgeCount; e += 1) {
        const queue = this.queues[e];
        let ratio = 1;
        if (queue.length) {
          let sum = 0;
          for (const vehicle of queue) sum += vehicle.v;
          ratio = Math.min(1, sum / queue.length / this.edgeSpeed[e]);
          // A long-waiting front car marks its road as jammed for routing too.
          const front = queue[0];
          if (front.stuckTime > 5) {
            this.edgeObservedTime[e] = Math.max(this.edgeObservedTime[e], this.edgeFreeTime[e] + front.stuckTime);
          }
        }
        this.edgeCongestion[e] = 0.6 * this.edgeCongestion[e] + 0.4 * ratio;
      }
      this.pruneHistory();
    }
  }

  /** Move cars at the front of edge `e` onto their next edge while they have passed its end. */
  private advanceQueue(start: number): void {
    let e = start;
    const queue = this.queues[e];
    while (queue.length) {
      const vehicle = queue[0];
      if (vehicle.pos < this.edgeLen[e]) break;
      if (vehicle.ri >= vehicle.route.length - 1) {
        this.finishTrip(vehicle, false);
        continue;
      }
      // Follow one car across several very short edges in a single step.
      let current = vehicle;
      for (;;) {
        const next = current.route[current.ri + 1];
        const node = this.edgeTo[e];
        const overshoot = current.pos - this.edgeLen[e];
        const nextQueue = this.queues[next];
        const tail = this.entryTail(next);
        const room = tail ? tail.pos - VEHICLE_LENGTH - 0.3 : Infinity;
        const controlled = this.nodeControl[node] !== 0;
        if (room < 0 || (controlled && current.committedNode !== node && !this.mayEnter(current, node, 0))) {
          current.pos = this.edgeLen[e] - 0.01;
          current.v = 0;
          // A car level with it in the other lane is held back too, so the queue stays in order.
          const held = this.queues[e];
          for (let i = 1; i < held.length && held[i].pos > held[i - 1].pos - 0.05; i += 1) {
            held[i].pos = held[i - 1].pos - 0.05;
            held[i].v = 0;
          }
          return;
        }
        this.queues[e].shift();
        this.addDriven(current, e);
        // Observed travel time feeds congestion-aware routing.
        const travelled = this.time - current.edgeEnterTime;
        this.edgeObservedTime[e] = 0.85 * this.edgeObservedTime[e] + 0.15 * Math.max(travelled, this.edgeFreeTime[e]);
        current.ri += 1;
        current.edge = next;
        current.pos = Math.min(overshoot, Math.max(0, room));
        if (tail) current.v = Math.min(current.v, tail.v + Math.max(0, room) / 2);
        current.edgeEnterTime = this.time;
        current.committedNode = -1;
        current.lane = this.entryLane(next);
        // A car joining the emptier lane can be level with or ahead of the last car: keep the queue in order.
        let at = nextQueue.length;
        while (at > 0 && nextQueue[at - 1].pos < current.pos) at -= 1;
        nextQueue.splice(at, 0, current);
        if (controlled) {
          this.nodeLastEntryTime[node] = this.time;
          this.nodeLastEntryEdge[node] = e;
        }
        if (nextQueue[0] !== current || current.pos < this.edgeLen[next]) break;
        if (current.ri >= current.route.length - 1) {
          this.finishTrip(current, false);
          break;
        }
        e = next;
        current = nextQueue[0];
      }
      e = start;
    }
  }

  private pruneHistory(): void {
    const cutoff = this.time - LIVE_WINDOW_S * 4;
    if (this.trips.length && this.trips[0].t < cutoff) this.trips = this.trips.filter((t) => t.t >= cutoff);
    if (this.abandoned.length && this.abandoned[0] < cutoff) this.abandoned = this.abandoned.filter((t) => t >= cutoff);
    if (this.pedRecords.length && this.pedRecords[0].t < cutoff) this.pedRecords = this.pedRecords.filter((r) => r.t >= cutoff);
    if (this.stoppedSamples.length && this.stoppedSamples[0].t < cutoff) {
      this.stoppedSamples = this.stoppedSamples.filter((s) => s.t >= cutoff);
    }
  }

  // ------------------------------------------------------------ town life

  /** Road width kerb to kerb (m) at edge e, both directions. */
  private roadWidth(e: number): number {
    const r = this.edgeReverse[e];
    return (this.edgeLanes[e] + (r >= 0 ? this.edgeLanes[r] : 0)) * LANE_WIDTH_M + 1;
  }

  /**
   * Where parking manoeuvres and pedestrians happen. Every building near a
   * side street parks on it; every building near a road sends people across
   * it, at the nearest crossing if one is within a short walk, otherwise
   * wherever they are. Fixed for a network, so the same seed gives the same
   * street life.
   */
  private setUpTownLife(graph: DirectedGraph, places: Float32Array): void {
    this.streetRng = mulberry32((this.seed ^ 0x51ee7) >>> 0);
    for (let k = MAX_STREET_EVENTS - 1; k >= 0; k -= 1) this.freeSlots.push(k);
    const m = this.edgeCount;
    for (let e = 0; e < m; e += 1) {
      if (this.edgeParking[e] === 0 && this.edgeReverse[e] >= 0) this.edgeNarrow[e] = PARKED_STREET_SPEED;
    }

    // Roads as undirected segments in a coarse grid, for "nearest road to this building".
    const cell = 50;
    const grid = new Map<string, number[]>();
    for (let e = 0; e < m; e += 1) {
      const r = this.edgeReverse[e];
      if (r >= 0 && r < e) continue;
      const a = this.edgeFrom[e];
      const b = this.edgeTo[e];
      const reach = Math.max(PED_REACH_M, PARKING_REACH_M);
      const x0 = Math.floor((Math.min(this.nodeX[a], this.nodeX[b]) - reach) / cell);
      const x1 = Math.floor((Math.max(this.nodeX[a], this.nodeX[b]) + reach) / cell);
      const z0 = Math.floor((Math.min(this.nodeZ[a], this.nodeZ[b]) - reach) / cell);
      const z1 = Math.floor((Math.max(this.nodeZ[a], this.nodeZ[b]) + reach) / cell);
      for (let x = x0; x <= x1; x += 1) for (let z = z0; z <= z1; z += 1) (grid.get(`${x},${z}`) ?? grid.set(`${x},${z}`, []).get(`${x},${z}`)!).push(e);
    }
    const distanceTo = (e: number, px: number, pz: number): number => {
      const a = this.edgeFrom[e];
      const ax = this.nodeX[a];
      const az = this.nodeZ[a];
      const t = Math.max(0, Math.min(this.edgeLen[e], (px - ax) * this.edgeDirX[e] + (pz - az) * this.edgeDirZ[e]));
      return Math.hypot(ax + this.edgeDirX[e] * t - px, az + this.edgeDirZ[e] * t - pz);
    };
    const nearest = (px: number, pz: number, reach: number, accept: (e: number) => boolean): number => {
      let best = -1;
      let bestD = reach;
      for (const e of grid.get(`${Math.floor(px / cell)},${Math.floor(pz / cell)}`) ?? []) {
        if (!accept(e)) continue;
        const d = distanceTo(e, px, pz);
        if (d < bestD) [best, bestD] = [e, d];
      }
      return best;
    };

    // Crossings (pedestrians only).
    if (this.life.pedestrians) {
      graph.nodes.forEach((node, i) => {
        if (!node.crossing || this.nodeIn[i].length === 0) return;
        const first = this.nodeIn[i][0];
        const c: Crossing = {
          node: i,
          signals: node.crossing === 'signals',
          inEdges: [...this.nodeIn[i]],
          outEdges: [...this.nodeOut[i]],
          width: this.roadWidth(first),
          dirX: this.edgeDirX[first],
          dirZ: this.edgeDirZ[first],
          waiting: [],
          crossers: [],
          closed: 0,
          stage: 0,
          since: 0,
          walkEnd: 0,
          lastWalkEnd: -1e9,
        };
        for (const e of c.inEdges) this.edgeCrossing[e] = this.crossings.length;
        this.crossings.push(c);
      });
    }

    const pedBySegment = new Map<number, number>();
    const parkByEdge = new Map<number, number>();
    for (let p = 0; p < places.length / 2; p += 1) {
      const px = places[p * 2];
      const pz = places[p * 2 + 1];
      if (this.life.pedestrians) {
        // Nobody crosses motorways or trunk roads on foot.
        const e = nearest(px, pz, PED_REACH_M, (f) => this.spotRange(f) !== null && this.edgeSpeed[f] < 70 / 3.6);
        if (e >= 0) pedBySegment.set(e, (pedBySegment.get(e) ?? 0) + 1);
      }
      if (this.life.parking) {
        const e = nearest(px, pz, PARKING_REACH_M, (f) => this.edgeParking[f] < 2 && this.spotRange(f) !== null);
        if (e >= 0) parkByEdge.set(e, (parkByEdge.get(e) ?? 0) + 1);
      }
    }

    // People cross where they are, unless a crossing is a short walk away.
    const ped = new Map<number, number>();
    for (const [e, count] of pedBySegment) {
      const mx = (this.nodeX[this.edgeFrom[e]] + this.nodeX[this.edgeTo[e]]) / 2;
      const mz = (this.nodeZ[this.edgeFrom[e]] + this.nodeZ[this.edgeTo[e]]) / 2;
      let target = -(e + 1);
      let bestD = PED_DETOUR_M;
      this.crossings.forEach((c, k) => {
        const d = Math.hypot(this.nodeX[c.node] - mx, this.nodeZ[c.node] - mz);
        if (d < bestD) [target, bestD] = [k, d];
      });
      ped.set(target, (ped.get(target) ?? 0) + count);
    }
    const pedEntries = [...ped.entries()].sort((a, b) => a[0] - b[0]);
    this.pedTargets = Int32Array.from(pedEntries.map(([t]) => t));
    this.pedWeights = new Float64Array(pedEntries.length);
    let total = 0;
    pedEntries.forEach(([, w], k) => (this.pedWeights[k] = total += w));
    this.nextPedTime = total > 0 ? this.time + this.exponential(PED_CROSS_EVERY_S / total) : Infinity;

    // Parking: both directions of a street share its buildings; banned parking means far fewer stops.
    const park: [number, number][] = [];
    for (const [e, count] of parkByEdge) {
      const r = this.edgeReverse[e];
      const share = (f: number): number => (this.edgeParking[f] === 0 ? 1 : this.edgeParking[f] === 1 ? NO_PARKING_STOP_SHARE : 0);
      if (r >= 0) {
        park.push([e, (count / 2) * share(e)], [r, (count / 2) * share(r)]);
      } else {
        park.push([e, count * share(e)]);
      }
    }
    const parkEntries = park.filter(([, w]) => w > 0).sort((a, b) => a[0] - b[0]);
    this.parkEdges = Int32Array.from(parkEntries.map(([e]) => e));
    this.parkWeights = new Float64Array(parkEntries.length);
    total = 0;
    parkEntries.forEach(([, w], k) => (this.parkWeights[k] = total += w));
    this.nextParkTime = total > 0 ? this.time + this.exponential(PARKING_MANOEUVRE_EVERY_S / total) : Infinity;
  }

  /** Where on edge e something can happen: clear of junctions at either end (a plain bend needs no clearance). */
  private spotRange(e: number): [number, number] | null {
    const lo = this.nodeJunction[this.edgeFrom[e]] ? 6 : 1;
    const hi = this.edgeLen[e] - (this.nodeJunction[this.edgeTo[e]] ? 6 : 1);
    return hi - lo >= 0.5 ? [lo, hi] : null;
  }

  private exponential(mean: number): number {
    return -Math.log(1 - this.streetRng()) * mean;
  }

  private pick(weights: Float64Array): number {
    const x = this.streetRng() * weights[weights.length - 1];
    let lo = 0;
    let hi = weights.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (weights[mid] > x) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  /**
   * Could the road at `spot` on edge e be blocked now without anyone driving
   * into it? Every car before the spot must be able to stop braking at
   * `decel`, and nobody may be on the spot.
   */
  private canBlock(e: number, spot: number, decel: number): boolean {
    for (const v of this.queues[e]) {
      if (v.pos > spot + VEHICLE_LENGTH + 1) continue; // already past
      if (v.pos > spot - 0.3) return false; // on the spot
      if (v.v > 0.3 && spot - v.pos < (v.v * v.v) / (2 * decel) + 2) return false;
    }
    // Cars about to turn onto this road.
    for (const u of this.nodeIn[this.edgeFrom[e]]) {
      const front = this.queues[u][0];
      if (!front || front.route[front.ri + 1] !== e) continue;
      const dist = this.edgeLen[u] - front.pos + spot;
      if (front.v > 0.3 && dist < (front.v * front.v) / (2 * decel) + 2) return false;
    }
    return true;
  }

  private setBlock(e: number, pos: number): void {
    if (e < 0) return;
    if (this.edgeBlockPos[e] < 0 && pos >= 0) this.blocksActive += 1;
    if (this.edgeBlockPos[e] >= 0 && pos < 0) this.blocksActive -= 1;
    this.edgeBlockPos[e] = pos;
  }

  private setCrossingClosed(c: Crossing, state: number): void {
    if (c.closed === state) return;
    for (const e of c.inEdges) {
      if (this.edgeStopEnd[e] === 0 && state > 0) this.blocksActive += 1;
      if (this.edgeStopEnd[e] > 0 && state === 0) this.blocksActive -= 1;
      this.edgeStopEnd[e] = state;
    }
    c.closed = state;
  }

  /** Can people step out onto crossing c now: cars can stop for them and nobody is on it? */
  private crossingSafe(c: Crossing, decel: number): boolean {
    for (const e of c.inEdges) if (!this.canBlock(e, this.edgeLen[e] - 1.5, decel)) return false;
    for (const f of c.outEdges) for (const v of this.queues[f]) if (v.pos < VEHICLE_LENGTH + 1) return false;
    return true;
  }

  private recordCrossing(wait: number, jaywalk: boolean): void {
    this.pedRecords.push({ t: this.time, wait, jay: jaywalk ? 1 : 0 });
  }

  private updateTownLife(): void {
    const t = this.time;
    // New arrivals.
    while (t >= this.nextPedTime) {
      const total = this.pedWeights[this.pedWeights.length - 1];
      this.nextPedTime += this.exponential(PED_CROSS_EVERY_S / total);
      const target = this.pedTargets[this.pick(this.pedWeights)];
      const side = this.streetRng() < 0.5 ? 0 : 1;
      const look = this.streetRng();
      if (target >= 0) {
        const c = this.crossings[target];
        if (c.waiting.length < MAX_PEDS_WAITING) c.waiting.push({ since: t, side, look });
      } else {
        const e = -target - 1;
        const range = this.spotRange(e);
        if (this.freeSlots.length === 0 || !range) continue;
        const pos = range[0] + this.streetRng() * (range[1] - range[0]);
        this.pendingEvents.push({ kind: 'pedestrian', edge: e, rev: this.edgeReverse[e], pos, created: t, start: -1, duration: this.roadWidth(e) / PED_SPEED + 0.5, slot: this.freeSlots.pop() as number, side, look });
      }
    }
    while (t >= this.nextParkTime) {
      const total = this.parkWeights[this.parkWeights.length - 1];
      this.nextParkTime += this.exponential(PARKING_MANOEUVRE_EVERY_S / total);
      const e = this.parkEdges[this.pick(this.parkWeights)];
      if (this.freeSlots.length === 0) continue;
      const [lo, hi] = this.edgeParking[e] === 0 ? PARKING_BLOCK_S : STOPPING_BLOCK_S;
      const range = this.spotRange(e) as [number, number];
      const pos = range[0] + this.streetRng() * (range[1] - range[0]);
      this.pendingEvents.push({ kind: 'parking', edge: e, rev: -1, pos, created: t, start: -1, duration: lo + this.streetRng() * (hi - lo), slot: this.freeSlots.pop() as number, side: 0, look: this.streetRng() });
    }

    // Waiting events start once there's a safe gap (and the spot is free).
    if (this.pendingEvents.length) {
      const still: StreetEvent[] = [];
      for (const ev of this.pendingEvents) {
        const pedestrian = ev.kind === 'pedestrian';
        const free = this.edgeBlockPos[ev.edge] < 0 && (ev.rev < 0 || this.edgeBlockPos[ev.rev] < 0);
        const decel = pedestrian ? JAYWALK_DECEL : CROSSING_DECEL;
        const revSpot = ev.rev >= 0 ? this.edgeLen[ev.rev] - ev.pos : 0;
        if (free && this.canBlock(ev.edge, ev.pos, decel) && (ev.rev < 0 || this.canBlock(ev.rev, revSpot, decel))) {
          ev.start = t;
          this.setBlock(ev.edge, ev.pos);
          if (ev.rev >= 0) this.setBlock(ev.rev, revSpot);
          if (pedestrian) this.recordCrossing(t - ev.created, true);
          this.activeEvents.push(ev);
        } else if (t - ev.created > (pedestrian ? JAYWALK_PATIENCE_S : PARKING_PATIENCE_S)) {
          if (pedestrian) this.recordCrossing(t - ev.created, true);
          this.freeSlots.push(ev.slot);
        } else {
          still.push(ev);
        }
      }
      this.pendingEvents = still;
    }
    if (this.activeEvents.length) {
      this.activeEvents = this.activeEvents.filter((ev) => {
        if (t - ev.start < ev.duration) return true;
        this.setBlock(ev.edge, -1);
        if (ev.rev >= 0) this.setBlock(ev.rev, -1);
        this.freeSlots.push(ev.slot);
        return false;
      });
    }

    for (const c of this.crossings) {
      const crossTime = c.width / PED_SPEED;
      if (c.crossers.length) c.crossers = c.crossers.filter((p) => t - p.start < crossTime);
      const startAll = (): void => {
        for (const p of c.waiting) {
          this.recordCrossing(t - p.since, false);
          c.crossers.push({ start: t, side: p.side, look: p.look });
        }
        c.waiting = [];
      };
      if (!c.signals) {
        // Zebra: drivers give way to anyone waiting, as soon as they can stop.
        if (c.waiting.length && (c.closed === 2 || this.crossingSafe(c, CROSSING_DECEL))) {
          this.setCrossingClosed(c, 2);
          startAll();
        } else if (!c.waiting.length && !c.crossers.length) {
          this.setCrossingClosed(c, 0);
        }
        continue;
      }
      // Pedestrian lights: someone presses the button; cars get amber, then red while people cross.
      if (c.stage === 0) {
        if (c.waiting.length && t - c.lastWalkEnd >= PED_MIN_CAR_GREEN_S) {
          c.stage = 1;
          c.since = t;
          this.setCrossingClosed(c, 1);
        }
      } else if (c.stage === 1) {
        if (t - c.since >= PED_AMBER_S) {
          c.stage = 2;
          c.since = t;
          c.walkEnd = t + crossTime + 3;
          this.setCrossingClosed(c, 2);
          startAll();
        }
      } else {
        if (c.waiting.length && t + crossTime <= c.walkEnd) startAll();
        if (t >= c.walkEnd && !c.crossers.length) {
          c.stage = 0;
          c.lastWalkEnd = t;
          this.setCrossingClosed(c, 0);
        }
      }
    }
  }

  /** Gap (m) to the nearest thing blocking the road ahead on the car's route, or Infinity. */
  private blockGap(vehicle: Vehicle): number {
    let ahead = -vehicle.pos;
    let gap = Infinity;
    for (let k = vehicle.ri; k < vehicle.route.length && ahead < LOOKAHEAD_MAX_M; k += 1) {
      const e = vehicle.route[k];
      const bp = this.edgeBlockPos[e];
      if (bp >= 0) {
        const d = ahead + bp;
        if (d >= 0.3) gap = Math.min(gap, Math.max(d - 1, 0.05));
      }
      const stop = this.edgeStopEnd[e];
      if (stop && k < vehicle.route.length - 1) {
        const d = ahead + this.edgeLen[e] - 1.5;
        // Amber: stop only if there is room to.
        const canStop = stop === 2 || d >= (vehicle.v * vehicle.v) / (2 * IDM_DECEL * 1.5);
        if (d >= 0.3 && canStop) gap = Math.min(gap, Math.max(d - 1, 0.05));
      }
      if (gap < Infinity) return gap;
      ahead += this.edgeLen[e];
    }
    return gap;
  }

  /** Room needed for writeSnapshot: driving cars plus cars pulling in or out of parking spaces. */
  get snapshotCapacity(): number {
    return this.activeVehicles + this.activeEvents.length;
  }

  /** Pedestrians at a kerb or crossing right now. */
  get pedestrianCount(): number {
    let count = 0;
    for (const ev of this.pendingEvents) if (ev.kind === 'pedestrian') count += 1;
    for (const ev of this.activeEvents) if (ev.kind === 'pedestrian') count += 1;
    for (const c of this.crossings) count += c.waiting.length + c.crossers.length;
    return count;
  }

  /** x, z, heading, look per pedestrian waiting at a kerb or crossing a road. Returns the number written. */
  writePedestrians(out: Float32Array): number {
    let k = 0;
    const put = (x: number, z: number, heading: number, look: number): void => {
      if ((k + 1) * PED_STRIDE > out.length) return;
      out[k * PED_STRIDE] = x;
      out[k * PED_STRIDE + 1] = z;
      out[k * PED_STRIDE + 2] = heading;
      out[k * PED_STRIDE + 3] = look;
      k += 1;
    };
    // One person across the road at (cx, cz) with the road running (dx, dz): from kerb `side`, `progress` of the way over.
    const place = (cx: number, cz: number, dx: number, dz: number, half: number, side: number, progress: number, look: number, spread: number): void => {
      const sign = side ? 1 : -1;
      const px = -dz * sign;
      const pz = dx * sign;
      const along = (look - 0.5) * spread;
      const across = half - 2 * half * progress;
      put(cx + px * across + dx * along, cz + pz * across + dz * along, Math.atan2(-px, -pz), look);
    };
    for (const c of this.crossings) {
      const cx = this.nodeX[c.node];
      const cz = this.nodeZ[c.node];
      const half = c.width / 2 + 0.7;
      for (const p of c.waiting) place(cx, cz, c.dirX, c.dirZ, half, p.side, 0, p.look, 2.4);
      for (const p of c.crossers) place(cx, cz, c.dirX, c.dirZ, half, p.side, Math.min(1, ((this.time - p.start) * PED_SPEED) / (2 * half)), p.look, 2.4);
    }
    const events = [...this.pendingEvents, ...this.activeEvents];
    for (const ev of events) {
      if (ev.kind !== 'pedestrian') continue;
      const a = this.edgeFrom[ev.edge];
      const cx = this.nodeX[a] + this.edgeDirX[ev.edge] * ev.pos;
      const cz = this.nodeZ[a] + this.edgeDirZ[ev.edge] * ev.pos;
      const half = this.roadWidth(ev.edge) / 2 + 0.7;
      const progress = ev.start < 0 ? 0 : Math.min(1, ((this.time - ev.start) * PED_SPEED) / (2 * half));
      place(cx, cz, this.edgeDirX[ev.edge], this.edgeDirZ[ev.edge], half, ev.side, progress, ev.look, 0.5);
    }
    return k;
  }

  // ------------------------------------------------------------ outputs

  /** Metrics over trips finished since `since` (simulated seconds). Defaults to the last 5 minutes. */
  metrics(since = this.time - LIVE_WINDOW_S): Metrics {
    let actual = 0;
    let free = 0;
    let completed = 0;
    let tripMeters = 0;
    let residentialMeters = 0;
    for (const trip of this.trips) {
      if (trip.t < since) continue;
      actual += trip.actual;
      free += Math.min(trip.free, trip.actual);
      completed += 1;
      tripMeters += trip.meters;
      residentialMeters += trip.res;
    }
    const abandoned = this.abandoned.filter((t) => t >= since).length;
    let stoppedTime = 0;
    let totalTime = 0;
    for (const sample of this.stoppedSamples) {
      if (sample.t < since) continue;
      stoppedTime += sample.stopped;
      totalTime += sample.total;
    }
    let pedCrossings = 0;
    let pedWait = 0;
    let jaywalks = 0;
    for (const r of this.pedRecords) {
      if (r.t < since) continue;
      pedCrossings += 1;
      pedWait += r.wait;
      jaywalks += r.jay;
    }
    return metricsFromSums({
      actual,
      free,
      completed,
      abandoned,
      stoppedTime,
      totalTime,
      duration: Math.min(this.time - since, this.time),
      tripMeters,
      residentialMeters,
      ...(this.life.pedestrians ? { pedCrossings, pedWait, jaywalks } : {}),
    });
  }

  get activeVehicles(): number {
    let count = 0;
    for (const vehicle of this.vehicles) if (vehicle.active) count += 1;
    return count;
  }

  /** x, z, yaw, state, id per moving vehicle. Returns the number of vehicles written. */
  writeSnapshot(out: Float32Array): number {
    let k = 0;
    for (let id = 0; id < this.vehicles.length; id += 1) {
      const vehicle = this.vehicles[id];
      if (!vehicle.active || (k + 1) * SNAPSHOT_STRIDE > out.length) continue;
      const e = vehicle.edge;
      const a = this.edgeFrom[e];
      const pos = Math.min(vehicle.pos, this.edgeLen[e]);
      // Second lane: further right on a two-way road; the two lanes straddle the centre on a one-way road.
      const shift = this.edgeLanes[e] === 2 ? (this.edgeTwoWay[e] ? vehicle.lane : vehicle.lane - 0.5) * LANE_WIDTH_M : 0;
      out[k * SNAPSHOT_STRIDE] = this.nodeX[a] + this.edgeDirX[e] * pos + this.edgeOffX[e] - this.edgeDirZ[e] * shift;
      out[k * SNAPSHOT_STRIDE + 1] = this.nodeZ[a] + this.edgeDirZ[e] * pos + this.edgeOffZ[e] + this.edgeDirX[e] * shift;
      out[k * SNAPSHOT_STRIDE + 2] = Math.atan2(this.edgeDirX[e], this.edgeDirZ[e]);
      out[k * SNAPSHOT_STRIDE + 3] = vehicle.v < 0.5 ? 2 : vehicle.v < this.edgeSpeed[e] * 0.4 ? 1 : 0;
      out[k * SNAPSHOT_STRIDE + 4] = id;
      k += 1;
    }
    // Cars pulling into or out of a parking space, stopped half across the lane.
    for (const ev of this.activeEvents) {
      if (ev.kind !== 'parking' || (k + 1) * SNAPSHOT_STRIDE > out.length) continue;
      const e = ev.edge;
      const a = this.edgeFrom[e];
      const kerb = this.edgeTwoWay[e] ? 0.9 : 0.5 * LANE_WIDTH_M;
      out[k * SNAPSHOT_STRIDE] = this.nodeX[a] + this.edgeDirX[e] * ev.pos + this.edgeOffX[e] - this.edgeDirZ[e] * kerb;
      out[k * SNAPSHOT_STRIDE + 1] = this.nodeZ[a] + this.edgeDirZ[e] * ev.pos + this.edgeOffZ[e] + this.edgeDirX[e] * kerb;
      out[k * SNAPSHOT_STRIDE + 2] = Math.atan2(this.edgeDirX[e], this.edgeDirZ[e]) - 0.3;
      out[k * SNAPSHOT_STRIDE + 3] = 2;
      out[k * SNAPSHOT_STRIDE + 4] = this.vehicles.length + ev.slot;
      k += 1;
    }
    return k;
  }

  /** Per edge: x1, z1, x2, z2 of its lane centre line. */
  edgeGeometry(): Float32Array {
    const out = new Float32Array(this.edgeCount * 4);
    for (let e = 0; e < this.edgeCount; e += 1) {
      const a = this.edgeFrom[e];
      const b = this.edgeTo[e];
      out[e * 4] = this.nodeX[a] + this.edgeOffX[e];
      out[e * 4 + 1] = this.nodeZ[a] + this.edgeOffZ[e];
      out[e * 4 + 2] = this.nodeX[b] + this.edgeOffX[e];
      out[e * 4 + 3] = this.nodeZ[b] + this.edgeOffZ[e];
    }
    return out;
  }

  /** Per edge: smoothed speed / limit (1 = free flowing), and whether any car is on it (negative = empty). */
  congestion(): Float32Array {
    const out = new Float32Array(this.edgeCount);
    for (let e = 0; e < this.edgeCount; e += 1) {
      out[e] = this.queues[e].length ? this.edgeCongestion[e] : -1;
    }
    return out;
  }

  /** Signal approaches: edge ids that end at a traffic light or an all-way stop. */
  signalApproaches(): Int32Array {
    const out: number[] = [];
    for (let e = 0; e < this.edgeCount; e += 1) {
      const control = this.nodeControl[this.edgeTo[e]];
      if (control === 2 || control === 3) out.push(e);
      else if (this.edgeCrossing[e] >= 0 && this.crossings[this.edgeCrossing[e]].signals) out.push(e);
    }
    return Int32Array.from(out);
  }

  /** State (0 red, 1 amber, 2 green, 3 stop sign) for each approach from signalApproaches(). */
  signalStates(approaches: Int32Array): Uint8Array {
    const out = new Uint8Array(approaches.length);
    approaches.forEach((e, i) => {
      const node = this.edgeTo[e];
      const crossing = this.edgeCrossing[e];
      if (crossing >= 0 && this.nodeControl[node] !== 2 && this.nodeControl[node] !== 3) {
        const stage = this.crossings[crossing].stage;
        out[i] = stage === 0 ? 2 : stage === 1 ? 1 : 0;
        return;
      }
      out[i] = this.nodeControl[node] === 3 ? 3 : this.signalState(node, this.edgeSignalGroup[e]);
    });
    return out;
  }

  /**
   * The junctions where cars wait longest, worst first: queued time summed
   * over each road leading to the junction, plus the middle of the worst
   * road's last stretch (for widening it).
   */
  hotspots(count: number): Hotspot[] {
    const byNode = new Map<number, { waited: number; worst: number; worstLink: number }>();
    for (let link = 0; link < this.linkEdges.length; link += 1) {
      let waited = 0;
      for (const e of this.linkEdges[link]) waited += this.edgeWaited[e];
      if (waited <= 0) continue;
      const node = this.linkTo[link];
      if (!this.nodeJunction[node]) continue;
      const entry = byNode.get(node) ?? { waited: 0, worst: 0, worstLink: link };
      entry.waited += waited;
      if (waited > entry.worst) [entry.worst, entry.worstLink] = [waited, link];
      byNode.set(node, entry);
    }
    return [...byNode.entries()]
      .sort((a, b) => b[1].waited - a[1].waited)
      .slice(0, count)
      .map(([node, entry]) => {
        const edges = this.linkEdges[entry.worstLink];
        const e = edges[edges.length - 1];
        return {
          x: this.nodeX[node],
          z: this.nodeZ[node],
          control: this.nodeControl[node],
          waitedS: Math.round(entry.waited),
          approach: { x: (this.nodeX[this.edgeFrom[e]] + this.nodeX[node]) / 2, z: (this.nodeZ[this.edgeFrom[e]] + this.nodeZ[node]) / 2 },
        };
      });
  }

  /** Every junction as [node id, control] pairs: 1 priority, 2 lights, 3 all-way stop, 4 roundabout. */
  junctionControls(): Float64Array {
    const out: number[] = [];
    for (let i = 0; i < this.nodeJunction.length; i += 1) {
      if (this.nodeJunction[i]) out.push(this.nodeIds[i], this.nodeControl[i]);
    }
    return Float64Array.from(out);
  }

  get signalCount(): number {
    let count = 0;
    for (let i = 0; i < this.nodeControl.length; i += 1) if (this.nodeControl[i] === 2) count += 1;
    return count;
  }

  /**
   * Continue from another engine after a road edit: same clock, history and
   * fleet; cars whose road still exists keep driving from where they are.
   */
  adoptFrom(old: TrafficEngine): void {
    this.time = old.time;
    this.trips = old.trips;
    this.abandoned = old.abandoned;
    this.stoppedSamples = old.stoppedSamples;
    this.stopAccSince = old.stopAccSince;
    this.pedRecords = old.pedRecords;
    // Street life carries on from the new clock (its demand may have moved with the edit).
    if (this.nextPedTime < Infinity) this.nextPedTime += old.time;
    if (this.nextParkTime < Infinity) this.nextParkTime += old.time;
    for (let e = 0; e < this.edgeCount; e += 1) {
      const oldEdge = old.edgeKeyIndex.get(`${this.nodeIds[this.edgeFrom[e]]}>${this.nodeIds[this.edgeTo[e]]}`);
      if (oldEdge !== undefined) this.edgeObservedTime[e] = old.edgeObservedTime[oldEdge];
    }
    const placeCount = this.placeNodesOut.length;
    this.vehicles = [];
    for (const ov of old.vehicles) {
      const vehicle: Vehicle = { ...ov, route: [], active: false, edge: -1, pendingRoute: null };
      vehicle.homePlace = Math.min(vehicle.homePlace, placeCount - 1);
      vehicle.destPlace = vehicle.destPlace >= placeCount ? -1 : vehicle.destPlace;
      this.vehicles.push(vehicle);
      if (!ov.active) continue;
      const key = `${old.nodeIds[old.edgeFrom[ov.edge]]}>${old.nodeIds[old.edgeTo[ov.edge]]}`;
      const e = this.edgeKeyIndex.get(key);
      const dest = vehicle.destPlace >= 0 ? this.placeNodesIn[vehicle.destPlace] : -1;
      const rest = e !== undefined && dest >= 0 ? (this.edgeTo[e] === dest ? [] : this.routeFrom(e, dest)) : null;
      if (e === undefined || rest === null) {
        // Its road is gone or its destination unreachable: it reappears on a new trip.
        vehicle.dwellUntil = this.time + vehicle.rng() * 5;
        vehicle.destPlace = -1;
        continue;
      }
      vehicle.active = true;
      vehicle.edge = e;
      vehicle.route = [e, ...rest];
      vehicle.ri = 0;
      vehicle.pos = Math.min(ov.pos, this.edgeLen[e] - 0.01);
      vehicle.committedNode = -1;
      vehicle.lane = this.edgeLanes[e] === 2 ? ov.lane : 0;
      const queue = this.queues[e];
      let i = 0;
      while (i < queue.length && queue[i].pos > vehicle.pos) i += 1;
      queue.splice(i, 0, vehicle);
    }
  }
}

export interface EvaluationOptions {
  life?: TownLife;
  /** Also report this many of the worst junctions. */
  hotspots?: number;
  seed: number;
  vehicleCount: number;
  places?: Float32Array;
  warmupS?: number;
  measureS?: number;
  onProgress?: (fraction: number) => void;
}

/**
 * Headless, deterministic run used for scoring: warm up so traffic reaches a
 * steady state, then measure. Same seed + same places = same demand.
 */
/**
 * Warm-up long enough for traffic to settle: the first wave of drivers all
 * pick the same main roads, and it takes about four to five typical trips for
 * routing to spread them out. Typical trip time is estimated from the spread
 * of places (or road nodes), so it is the same for every run on one town.
 */
export function suggestedWarmupS(graph: DirectedGraph, places?: Float32Array): number {
  const xs: number[] = [];
  const zs: number[] = [];
  if (places && places.length >= 4) {
    for (let i = 0; i < places.length; i += 2) {
      xs.push(places[i]);
      zs.push(places[i + 1]);
    }
  } else if (graph.bbox) {
    const projection = createProjection(graph.bbox);
    for (const node of graph.nodes) {
      const p = projection.toLocal(node.lat, node.lon);
      xs.push(p.x);
      zs.push(p.z);
    }
  }
  const n = xs.length;
  if (n < 2) return 180;
  // Deterministic sample of pairs; mean straight-line distance, then a detour factor and a town speed.
  const samples = Math.min(400, n * 2);
  let total = 0;
  for (let k = 0; k < samples; k += 1) {
    const a = (k * 7919) % n;
    const b = (k * 104729 + 13) % n;
    total += Math.hypot(xs[a] - xs[b], zs[a] - zs[b]);
  }
  const typicalTripS = ((total / samples) * 1.3) / 10;
  return Math.round(Math.min(600, Math.max(150, typicalTripS * 4.5)));
}

export function evaluateNetwork(graph: DirectedGraph, options: EvaluationOptions): Metrics {
  const engine = new TrafficEngine(graph, {
    seed: options.seed,
    vehicleCount: options.vehicleCount,
    places: options.places,
    departureSpreadS: SCORING_DEPARTURE_SPREAD_S,
    life: options.life,
  });
  const warmup = options.warmupS ?? suggestedWarmupS(graph, options.places);
  const measure = options.measureS ?? 600;
  const totalSteps = Math.round((warmup + measure) / SIM_DT);
  let lastReport = -1;
  for (let i = 0; i < totalSteps; i += 1) {
    engine.step(SIM_DT);
    const fraction = i / totalSteps;
    if (options.onProgress && Math.floor(fraction * 20) !== lastReport) {
      lastReport = Math.floor(fraction * 20);
      options.onProgress(fraction);
    }
  }
  const metrics = engine.metrics(warmup);
  if (options.hotspots) metrics.hotspots = engine.hotspots(options.hotspots);
  return metrics;
}
