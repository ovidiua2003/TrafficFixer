import type { LocalPoint, Projection } from '../geo/projection';
import type { MapData, RawNode, RawWay, TagMap } from '../types/osm';
import { isDrivableWay } from './roadGraph';

/**
 * Pure road-network editing on OSM-shaped data. No Three.js here, so it runs
 * in tests and can later move into the worker unchanged.
 *
 * Every edit returns a new MapData; inputs are never mutated.
 */

/** Tag set on roads the player built (split pieces of OSM roads keep their tags but get new ids). */
export const PLAYER_BUILT_TAG = 'trafficfixer:built';

/** Distance under which a point is treated as an existing node rather than a new one. */
const NODE_MERGE_M = 3;

export interface RoadSegment {
  wayId: number;
  segIndex: number;
  aId: number;
  bId: number;
  a: LocalPoint;
  b: LocalPoint;
}

export interface RoadIndex {
  segments: RoadSegment[];
  positions: Map<number, LocalPoint>;
}

export interface RoadHit {
  segment: RoadSegment;
  /** 0 at segment.a, 1 at segment.b */
  t: number;
  point: LocalPoint;
  distance: number;
  /** Set when the hit is close enough to an existing node to reuse it. */
  nodeId: number | null;
}

/** Where a new road starts or ends: on an existing road (snapped) or free. */
export type RoadAnchor = { kind: 'free'; point: LocalPoint } | { kind: 'road'; hit: RoadHit };

export function buildRoadIndex(data: MapData, projection: Projection): RoadIndex {
  const positions = new Map<number, LocalPoint>();
  for (const node of data.nodes) {
    positions.set(node.id, projection.toLocal(node.lat, node.lon));
  }

  const segments: RoadSegment[] = [];
  for (const way of data.ways) {
    if (!isDrivableWay(way)) {
      continue;
    }
    for (let i = 0; i < way.nodes.length - 1; i += 1) {
      const a = positions.get(way.nodes[i]);
      const b = positions.get(way.nodes[i + 1]);
      if (a && b) {
        segments.push({ wayId: way.id, segIndex: i, aId: way.nodes[i], bId: way.nodes[i + 1], a, b });
      }
    }
  }
  return { segments, positions };
}

function closestOnSegment(p: LocalPoint, a: LocalPoint, b: LocalPoint): { t: number; point: LocalPoint; distance: number } {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const lengthSq = dx * dx + dz * dz;
  const t = lengthSq > 0 ? Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.z - a.z) * dz) / lengthSq)) : 0;
  const point = { x: a.x + dx * t, z: a.z + dz * t };
  return { t, point, distance: Math.hypot(p.x - point.x, p.z - point.z) };
}

export function findNearestRoad(index: RoadIndex, p: LocalPoint, maxDistance: number): RoadHit | null {
  let best: RoadHit | null = null;
  for (const segment of index.segments) {
    const c = closestOnSegment(p, segment.a, segment.b);
    if (c.distance <= maxDistance && (!best || c.distance < best.distance)) {
      best = { segment, t: c.t, point: c.point, distance: c.distance, nodeId: null };
    }
  }
  if (!best) {
    return null;
  }

  // Prefer an existing node when the hit lands near one.
  const { segment } = best;
  const toA = Math.hypot(best.point.x - segment.a.x, best.point.z - segment.a.z);
  const toB = Math.hypot(best.point.x - segment.b.x, best.point.z - segment.b.z);
  if (Math.min(toA, toB) <= Math.max(NODE_MERGE_M, maxDistance * 0.4)) {
    const useA = toA <= toB;
    best.nodeId = useA ? segment.aId : segment.bId;
    best.point = useA ? { ...segment.a } : { ...segment.b };
    best.t = useA ? 0 : 1;
  }
  return best;
}

// ------------------------------------------------------------ ids and mutation helpers

class EditSession {
  nodes: RawNode[];
  ways: RawWay[];
  private nextId: number;

  constructor(
    private readonly data: MapData,
    private readonly projection: Projection,
  ) {
    this.nodes = [...data.nodes];
    this.ways = data.ways.map((way) => ({ ...way, nodes: [...way.nodes], tags: { ...way.tags } }));
    let minId = 0;
    for (const node of data.nodes) minId = Math.min(minId, node.id);
    for (const way of data.ways) minId = Math.min(minId, way.id);
    // Generated ids are negative so they never collide with OSM ids.
    this.nextId = minId - 1;
  }

  newId(): number {
    const id = this.nextId;
    this.nextId -= 1;
    return id;
  }

  addNode(p: LocalPoint): number {
    const { lat, lon } = this.projection.toGeo(p.x, p.z);
    const id = this.newId();
    this.nodes.push({ type: 'node', id, lat, lon });
    return id;
  }

  way(wayId: number): RawWay | undefined {
    return this.ways.find((way) => way.id === wayId);
  }

  /**
   * Insert nodes between the adjacent pair (aId, bId) of every way that has
   * that pair, in order from a to b. Adjacency is matched in either direction.
   */
  insertBetween(aId: number, bId: number, orderedFromA: number[]): void {
    if (orderedFromA.length === 0) {
      return;
    }
    for (const way of this.ways) {
      for (let i = 0; i < way.nodes.length - 1; i += 1) {
        const u = way.nodes[i];
        const v = way.nodes[i + 1];
        if (u === aId && v === bId) {
          way.nodes.splice(i + 1, 0, ...orderedFromA);
          i += orderedFromA.length;
        } else if (u === bId && v === aId) {
          way.nodes.splice(i + 1, 0, ...[...orderedFromA].reverse());
          i += orderedFromA.length;
        }
      }
    }
  }

  result(): MapData {
    const ways = this.ways;
    const nodes = this.nodes;
    return { ...this.data, nodes, ways, rawElements: [...nodes, ...ways] };
  }
}

/** Node id for an anchor, splitting the road under it when needed. */
function resolveAnchor(session: EditSession, anchor: RoadAnchor): number {
  if (anchor.kind === 'free') {
    return session.addNode(anchor.point);
  }
  const { hit } = anchor;
  if (hit.nodeId !== null) {
    return hit.nodeId;
  }
  const id = session.addNode(hit.point);
  session.insertBetween(hit.segment.aId, hit.segment.bId, [id]);
  return id;
}

function segmentIntersection(
  p1: LocalPoint,
  p2: LocalPoint,
  q1: LocalPoint,
  q2: LocalPoint,
): { t: number; u: number; point: LocalPoint } | null {
  const rX = p2.x - p1.x;
  const rZ = p2.z - p1.z;
  const sX = q2.x - q1.x;
  const sZ = q2.z - q1.z;
  const denom = rX * sZ - rZ * sX;
  if (Math.abs(denom) < 1e-9) {
    return null; // parallel
  }
  const qpX = q1.x - p1.x;
  const qpZ = q1.z - p1.z;
  const t = (qpX * sZ - qpZ * sX) / denom;
  const u = (qpX * rZ - qpZ * rX) / denom;
  if (t < 0 || t > 1 || u < 0 || u > 1) {
    return null;
  }
  return { t, u, point: { x: p1.x + rX * t, z: p1.z + rZ * t } };
}

export interface AddRoadResult {
  data: MapData;
  wayId: number;
  junctionsCreated: number;
}

/**
 * Add a road along `path` (already smoothed, local meters). The ends attach to
 * the given anchors; wherever the path crosses an existing drivable road a
 * shared junction node is created in both roads.
 */
export function addRoad(
  data: MapData,
  projection: Projection,
  path: LocalPoint[],
  start: RoadAnchor,
  end: RoadAnchor,
  tags: TagMap = { highway: 'residential' },
): AddRoadResult {
  if (path.length < 2) {
    throw new Error('A road needs at least two points.');
  }
  const index = buildRoadIndex(data, projection);
  const session = new EditSession(data, projection);

  const startId = resolveAnchor(session, start);
  const endId = resolveAnchor(session, end);
  const anchoredSegments = new Set<RoadSegment>();
  for (const anchor of [start, end]) {
    if (anchor.kind === 'road') {
      anchoredSegments.add(anchor.hit.segment);
    }
  }
  const anchorPoints = [path[0], path[path.length - 1]];

  // Crossings with existing roads, grouped per existing segment.
  interface Crossing {
    newSeg: number;
    t: number;
    nodeId: number;
  }
  const crossings: Crossing[] = [];
  const insertsBySegment = new Map<RoadSegment, { u: number; nodeId: number }[]>();

  for (let i = 0; i < path.length - 1; i += 1) {
    for (const segment of index.segments) {
      const hit = segmentIntersection(path[i], path[i + 1], segment.a, segment.b);
      if (!hit) {
        continue;
      }
      // Ignore the crossings that are just our own end anchors.
      if (anchorPoints.some((p) => Math.hypot(p.x - hit.point.x, p.z - hit.point.z) < NODE_MERGE_M * 2)) {
        continue;
      }
      // A segment we attach to was already split by its anchor, so its (a, b)
      // pair no longer exists; crossing it again would need a second split.
      if (anchoredSegments.has(segment)) {
        continue;
      }

      let nodeId: number;
      const nearA = Math.hypot(hit.point.x - segment.a.x, hit.point.z - segment.a.z) < NODE_MERGE_M;
      const nearB = Math.hypot(hit.point.x - segment.b.x, hit.point.z - segment.b.z) < NODE_MERGE_M;
      if (nearA || nearB) {
        nodeId = nearA ? segment.aId : segment.bId; // cross exactly at an existing node
      } else {
        nodeId = session.addNode(hit.point);
        const list = insertsBySegment.get(segment) ?? [];
        list.push({ u: hit.u, nodeId });
        insertsBySegment.set(segment, list);
      }
      if (!crossings.some((c) => c.nodeId === nodeId)) {
        crossings.push({ newSeg: i, t: hit.t, nodeId });
      }
    }
  }

  for (const [segment, inserts] of insertsBySegment) {
    inserts.sort((x, y) => x.u - y.u);
    session.insertBetween(
      segment.aId,
      segment.bId,
      inserts.map((insert) => insert.nodeId),
    );
  }

  // Assemble the new road's node list: start, interior points and crossings in order, end.
  crossings.sort((x, y) => x.newSeg - y.newSeg || x.t - y.t);
  const nodeIds: number[] = [startId];
  let c = 0;
  for (let i = 0; i < path.length - 1; i += 1) {
    while (c < crossings.length && crossings[c].newSeg === i) {
      nodeIds.push(crossings[c].nodeId);
      c += 1;
    }
    if (i + 1 < path.length - 1) {
      nodeIds.push(session.addNode(path[i + 1]));
    }
  }
  nodeIds.push(endId);

  // Drop consecutive duplicates (e.g. a crossing exactly on an interior point).
  const cleaned = nodeIds.filter((id, i) => i === 0 || id !== nodeIds[i - 1]);
  const wayId = session.newId();
  session.ways.push({ type: 'way', id: wayId, nodes: cleaned, tags: { ...tags, [PLAYER_BUILT_TAG]: 'yes' } });

  return { data: session.result(), wayId, junctionsCreated: crossings.length };
}

// ------------------------------------------------------------ sections: junction to junction

const junctionCache = new WeakMap<RawWay[], Set<number>>();
const nodeLookupCache = new WeakMap<RawNode[], Map<number, RawNode>>();

/** Node lookup for a map version (cached: hover runs this on every pointer move). */
function nodeLookup(nodes: RawNode[]): Map<number, RawNode> {
  let lookup = nodeLookupCache.get(nodes);
  if (!lookup) {
    lookup = new Map(nodes.map((node) => [node.id, node] as const));
    nodeLookupCache.set(nodes, lookup);
  }
  return lookup;
}

/** Nodes shared by two or more drivable ways (or used twice by one way) are junctions. Cached per map version. */
function junctionNodes(ways: RawWay[]): Set<number> {
  const cached = junctionCache.get(ways);
  if (cached) return cached;
  const result = computeJunctionNodes(ways);
  junctionCache.set(ways, result);
  return result;
}

function computeJunctionNodes(ways: RawWay[]): Set<number> {
  const counts = new Map<number, number>();
  for (const way of ways) {
    if (!isDrivableWay(way)) {
      continue;
    }
    way.nodes.forEach((id, i) => {
      const isEnd = i === 0 || i === way.nodes.length - 1;
      counts.set(id, (counts.get(id) ?? 0) + (isEnd ? 1 : 2));
    });
  }
  const junctions = new Set<number>();
  for (const [id, count] of counts) {
    if (count >= 3) {
      junctions.add(id);
    }
  }
  return junctions;
}

export interface SectionResult {
  data: MapData;
  /** Way that now covers exactly the junction-to-junction section. */
  wayId: number;
}

/** Index range [lo, hi] of the junction-to-junction section of a way that contains segment `segIndex`. */
export function sectionNodeRange(data: MapData, wayId: number, segIndex: number): { lo: number; hi: number } | null {
  const way = data.ways.find((candidate) => candidate.id === wayId);
  if (!way) {
    return null;
  }
  const junctions = junctionNodes(data.ways);
  const last = way.nodes.length - 1;
  let lo = Math.min(segIndex, last - 1);
  while (lo > 0 && !junctions.has(way.nodes[lo])) lo -= 1;
  let hi = Math.min(segIndex + 1, last);
  while (hi < last && !junctions.has(way.nodes[hi])) hi += 1;
  return { lo, hi };
}

/**
 * Split a way so the stretch between the junctions around `segIndex` becomes
 * its own way. Deleting or editing a section then leaves the rest of the
 * street untouched.
 */
export function isolateSection(data: MapData, projection: Projection, wayId: number, segIndex: number): SectionResult {
  const range = sectionNodeRange(data, wayId, segIndex);
  if (!range) {
    throw new Error(`Way ${wayId} not found.`);
  }
  const session = new EditSession(data, projection);
  const way = session.way(wayId) as RawWay;
  const { lo, hi } = range;
  const last = way.nodes.length - 1;
  if (lo === 0 && hi === last) {
    return { data, wayId };
  }

  const tags = way.tags ?? {};
  const pieces: number[][] = [];
  if (lo > 0) pieces.push(way.nodes.slice(0, lo + 1));
  const section = way.nodes.slice(lo, hi + 1);
  if (hi < last) pieces.push(way.nodes.slice(hi));

  // The section keeps the original id; the remainders get new ids.
  way.nodes = section;
  for (const nodes of pieces) {
    session.ways.push({ type: 'way', id: session.newId(), nodes, tags: { ...tags } });
  }
  return { data: session.result(), wayId };
}

export function deleteWay(data: MapData, wayId: number): MapData {
  const ways = data.ways.filter((way) => way.id !== wayId);
  // Drop nodes no longer used by any way.
  const used = new Set<number>();
  for (const way of ways) way.nodes.forEach((id) => used.add(id));
  const nodes = data.nodes.filter((node) => used.has(node.id));
  return { ...data, nodes, ways, rawElements: [...nodes, ...ways] };
}

/** Set or clear (null) tags on one node, e.g. a junction's control. */
export function setNodeTags(data: MapData, nodeId: number, patch: Record<string, string | null>): MapData {
  const nodes = data.nodes.map((node) => {
    if (node.id !== nodeId) return node;
    const tags: TagMap = { ...node.tags };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete tags[key];
      else tags[key] = value;
    }
    const next = { ...node };
    if (Object.keys(tags).length) next.tags = tags;
    else delete next.tags;
    return next;
  });
  return { ...data, nodes, rawElements: [...nodes, ...data.ways] };
}

export function setWayTags(data: MapData, wayId: number, patch: Record<string, string | null>): MapData {
  const ways = data.ways.map((way) => {
    if (way.id !== wayId) {
      return way;
    }
    const tags: TagMap = { ...way.tags };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) {
        delete tags[key];
      } else {
        tags[key] = value;
      }
    }
    return { ...way, tags };
  });
  return { ...data, ways, rawElements: [...data.nodes, ...ways] };
}

/** Polyline (local meters) of a way, for highlighting. */
export function wayPolyline(data: MapData, projection: Projection, wayId: number): LocalPoint[] {
  const way = data.ways.find((candidate) => candidate.id === wayId);
  if (!way) {
    return [];
  }
  const byId = nodeLookup(data.nodes);
  return way.nodes
    .map((id) => byId.get(id))
    .filter((node): node is RawNode => Boolean(node))
    .map((node) => projection.toLocal(node.lat, node.lon));
}
