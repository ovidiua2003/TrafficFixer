import type { BoundingBox, RawNode, RawWay } from '../types/osm';
import { CROSSING_TAG, PARKING_TAG, SIGNS_TAG } from '../game/signs';
import { CONTROL_TAG, GREEN_TAG, type AdjacencyList, type DirectedGraph, type GraphEdge, type GraphNode, type PathResult } from '../types/graph';

const NON_DRIVABLE_HIGHWAYS = new Set([
  'footway',
  'path',
  'cycleway',
  'steps',
  'pedestrian',
  'bridleway',
  'corridor',
  'construction',
  'proposed',
  'platform',
  'elevator',
  'track',
  'busway',
]);

export function isDrivableWay(way: RawWay): boolean {
  const highway = way.tags?.highway;
  return Boolean(highway) && !NON_DRIVABLE_HIGHWAYS.has(highway as string) && way.tags?.access !== 'no';
}

/** Default urban limits (km/h) when a road has no maxspeed tag. */
const DEFAULT_SPEED_KMH: Record<string, number> = {
  motorway: 100,
  motorway_link: 60,
  trunk: 80,
  trunk_link: 50,
  primary: 50,
  primary_link: 40,
  secondary: 50,
  secondary_link: 40,
  tertiary: 50,
  tertiary_link: 40,
  unclassified: 40,
  residential: 30,
  living_street: 10,
  service: 20,
};

const ROAD_RANK: Record<string, number> = {
  motorway: 6,
  motorway_link: 5,
  trunk: 5,
  trunk_link: 4,
  primary: 4,
  primary_link: 3,
  secondary: 3,
  secondary_link: 2,
  tertiary: 2,
  tertiary_link: 1,
  unclassified: 1,
  residential: 1,
};

/** Streets where cars park at the kerb (when the game has parking on). */
export const PARKING_STREETS = new Set(['tertiary', 'unclassified', 'residential']);

/** Right-of-way rank of a road: higher ranks get priority at junctions. */
export function wayRank(way: RawWay): number {
  return ROAD_RANK[way.tags?.highway ?? ''] ?? 0;
}

export const SPEED_PRESETS_KMH = [20, 30, 50, 70] as const;

/** Speed limit of a way in km/h: maxspeed tag ("50", "30 mph") or a default by road type. */
export function wayspeedKmh(way: RawWay): number {
  const raw = way.tags?.maxspeed ?? '';
  const value = Number.parseFloat(raw);
  if (Number.isFinite(value) && value > 0) {
    return raw.includes('mph') ? value * 1.609 : value;
  }
  return DEFAULT_SPEED_KMH[way.tags?.highway ?? ''] ?? 40;
}

/**
 * Lanes per direction, 1 or 2, from the OSM `lanes` tag (the total for both
 * directions on a two-way road). Untagged roads have one lane each way.
 */
export function wayLanesPerDirection(way: RawWay): number {
  const total = Number.parseInt(way.tags?.lanes ?? '', 10);
  if (!Number.isFinite(total) || total < 1) return 1;
  const perDirection = wayDirection(way) === 'both' ? Math.floor(total / 2) : total;
  return perDirection >= 2 ? 2 : 1;
}

/** The `lanes` tag value giving `perDirection` lanes each way. */
export function lanesTagFor(way: RawWay, perDirection: number): string {
  return String(wayDirection(way) === 'both' ? perDirection * 2 : perDirection);
}

/** 'both' | 'forward' (along node order) | 'backward' (against it). */
export type Direction = 'both' | 'forward' | 'backward';

export function wayDirection(way: RawWay): Direction {
  const oneway = (way.tags?.oneway ?? '').toLowerCase();
  if (oneway === '-1' || oneway === 'reverse') {
    return 'backward';
  }
  if (oneway === 'yes' || oneway === 'true' || oneway === '1') {
    return 'forward';
  }
  // Roundabouts and motorways are one-way by definition in OSM.
  if (way.tags?.junction === 'roundabout' || way.tags?.highway === 'motorway') {
    return oneway === 'no' ? 'both' : 'forward';
  }
  return 'both';
}

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const earthRadiusMeters = 6_371_000;
  const deltaLat = ((lat2 - lat1) * Math.PI) / 180;
  const deltaLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(deltaLon / 2) ** 2;
  return 2 * earthRadiusMeters * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function buildRoadGraph(ways: RawWay[], nodes: RawNode[], bbox?: BoundingBox): DirectedGraph {
  // Only nodes on drivable roads belong in the graph; building corners and
  // footpath nodes would become unreachable spawn points.
  const drivableWays = ways.filter(isDrivableWay);
  const roadNodeIds = new Set<number>();
  for (const way of drivableWays) {
    way.nodes.forEach((id) => roadNodeIds.add(id));
  }

  const graphNodes = new Map<number, GraphNode>();
  for (const node of nodes) {
    if (roadNodeIds.has(node.id)) {
      const graphNode: GraphNode = { id: node.id, lat: node.lat, lon: node.lon };
      const control = node.tags?.[CONTROL_TAG];
      if (control === 'priority' || control === 'stop' || control === 'signals' || control === 'roundabout') {
        graphNode.control = control;
        const green = Number.parseFloat(node.tags?.[GREEN_TAG] ?? '');
        if (Number.isFinite(green)) graphNode.green = Math.min(0.8, Math.max(0.2, green));
      }
      const signs = node.tags?.[SIGNS_TAG];
      if (signs) graphNode.signs = signs;
      const crossing = node.tags?.[CROSSING_TAG];
      if (crossing === 'zebra' || crossing === 'signals') graphNode.crossing = crossing;
      graphNodes.set(node.id, graphNode);
    }
  }

  const adjacency: AdjacencyList = {};
  const addEdge = (from: number, edge: GraphEdge): void => {
    const list = (adjacency[String(from)] ??= []);
    // Keep the fastest edge when two ways overlap.
    const existing = list.find((candidate) => candidate.to === edge.to);
    if (!existing) {
      list.push(edge);
    } else if (edge.weight < existing.weight) {
      Object.assign(existing, edge);
    }
  };

  let maxSpeed = 1;
  for (const way of drivableWays) {
    const roadNodes = way.nodes
      .map((id) => graphNodes.get(id))
      .filter((node): node is GraphNode => Boolean(node));
    const speed = wayspeedKmh(way) / 3.6;
    const rank = wayRank(way);
    const lanes = wayLanesPerDirection(way);
    maxSpeed = Math.max(maxSpeed, speed);
    const direction = wayDirection(way);
    const parkingTag = way.tags?.[PARKING_TAG];
    // Cars park on side streets only: not on main roads, slip roads or roundabouts.
    const sideStreet = PARKING_STREETS.has(way.tags?.highway ?? '') && way.tags?.junction !== 'roundabout';
    const parking = !sideStreet ? 3 : parkingTag === 'nostop' ? 2 : parkingTag === 'no' ? 1 : 0;

    for (let i = 0; i < roadNodes.length - 1; i += 1) {
      const from = roadNodes[i];
      const to = roadNodes[i + 1];
      if (from.id === to.id) {
        continue;
      }
      const distance = haversineMeters(from.lat, from.lon, to.lat, to.lon);
      // Weight = free-flow travel time, so speed edits change routing.
      const weight = distance / speed;
      if (direction !== 'backward') {
        addEdge(from.id, { to: to.id, weight, distance, speed, wayId: way.id, rank, lanes, parking });
      }
      if (direction !== 'forward') {
        addEdge(to.id, { to: from.id, weight, distance, speed, wayId: way.id, rank, lanes, parking });
      }
    }
  }

  const orderedNodes = Array.from(graphNodes.values()).sort((a, b) => a.id - b.id);
  for (const node of orderedNodes) {
    adjacency[String(node.id)] ??= [];
  }

  return { nodes: orderedNodes, adjacency, bbox, maxSpeed };
}

// ------------------------------------------------------------ A* with a binary heap

class MinHeap {
  private ids: number[] = [];
  private keys: number[] = [];

  get size(): number {
    return this.ids.length;
  }

  push(id: number, key: number): void {
    this.ids.push(id);
    this.keys.push(key);
    let i = this.ids.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.keys[parent] <= this.keys[i]) break;
      this.swap(i, parent);
      i = parent;
    }
  }

  pop(): number {
    const top = this.ids[0];
    const lastId = this.ids.pop() as number;
    const lastKey = this.keys.pop() as number;
    if (this.ids.length > 0) {
      this.ids[0] = lastId;
      this.keys[0] = lastKey;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < this.ids.length && this.keys[l] < this.keys[m]) m = l;
        if (r < this.ids.length && this.keys[r] < this.keys[m]) m = r;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
    return top;
  }

  private swap(a: number, b: number): void {
    [this.ids[a], this.ids[b]] = [this.ids[b], this.ids[a]];
    [this.keys[a], this.keys[b]] = [this.keys[b], this.keys[a]];
  }
}

const nodeLookups = new WeakMap<DirectedGraph, Map<number, GraphNode>>();

function nodesById(graph: DirectedGraph): Map<number, GraphNode> {
  let lookup = nodeLookups.get(graph);
  if (!lookup) {
    lookup = new Map(graph.nodes.map((node) => [node.id, node] as const));
    nodeLookups.set(graph, lookup);
  }
  return lookup;
}

export function findPathAStar(graph: DirectedGraph, startNodeId: number, endNodeId: number): PathResult | null {
  const lookup = nodesById(graph);
  const goal = lookup.get(endNodeId);
  if (!lookup.has(startNodeId) || !goal) {
    return null;
  }
  if (startNodeId === endNodeId) {
    return { path: [startNodeId], cost: 0 };
  }

  // Admissible heuristic: straight-line distance at the fastest speed in the graph.
  const maxSpeed = graph.maxSpeed ?? 30;
  const heuristic = (id: number): number => {
    const node = lookup.get(id);
    return node ? haversineMeters(node.lat, node.lon, goal.lat, goal.lon) / maxSpeed : 0;
  };

  const gScore = new Map<number, number>([[startNodeId, 0]]);
  const cameFrom = new Map<number, number>();
  const closed = new Set<number>();
  const open = new MinHeap();
  open.push(startNodeId, heuristic(startNodeId));

  while (open.size > 0) {
    const current = open.pop();
    if (current === endNodeId) {
      const path = [current];
      let step = current;
      while (cameFrom.has(step)) {
        step = cameFrom.get(step) as number;
        path.push(step);
      }
      path.reverse();
      return { path, cost: gScore.get(current) ?? 0 };
    }
    if (closed.has(current)) {
      continue; // stale heap entry
    }
    closed.add(current);

    const base = gScore.get(current) ?? Number.POSITIVE_INFINITY;
    for (const edge of graph.adjacency[String(current)] ?? []) {
      const tentative = base + edge.weight;
      if (tentative < (gScore.get(edge.to) ?? Number.POSITIVE_INFINITY)) {
        gScore.set(edge.to, tentative);
        cameFrom.set(edge.to, current);
        open.push(edge.to, tentative + heuristic(edge.to));
      }
    }
  }
  return null;
}
