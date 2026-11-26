/**
 * Every change a player makes, as a small serialisable operation located by
 * world position (not by ids, which differ between map downloads). The live
 * game and shared-link replays both go through applyEdit, so a replayed fix
 * costs and scores exactly what it did for the player who made it.
 */
import * as turf from '@turf/turf';

import type { LocalPoint, Projection } from '../geo/projection';
import {
  addRoad,
  buildRoadIndex,
  deleteWay,
  findNearestRoad,
  isolateSection,
  setNodeTags,
  setWayTags,
  type RoadHit,
  type RoadIndex,
} from '../services/roadEditing';
import { isDrivableWay, lanesTagFor, wayDirection, wayLanesPerDirection, wayspeedKmh, type Direction } from '../services/roadGraph';
import { CONTROL_TAG, GREEN_TAG } from '../types/graph';
import type { MapData } from '../types/osm';
import { COSTS, junctionChangeCost, type ControlCode } from './rules';
import { circlePoints, findRoundabout, makeRoundabout, removeRoundabout, resizeRoundabout, roundabouts } from './roundabout';
import { CROSSING_TAG, formatSigns, PARKING_TAG, parseSigns, SIGNS_TAG, signsAt, withArmSigns, type CrossingKind, type ParkingRule, type SignCode } from './signs';
import { ROUNDABOUT_TAG } from './roundabout';
import type { RawNode } from '../types/osm';

type XZ = [number, number];

export type EditOp =
  | { t: 'road'; path: XZ[] }
  | { t: 'dir'; at: XZ; dir: Direction }
  | { t: 'speed'; at: XZ; kmh: number }
  | { t: 'close'; at: XZ }
  | { t: 'lanes'; at: XZ; lanes: 1 | 2 }
  | { t: 'junction'; at: XZ; from: ControlCode; to: ControlCode; green?: number }
  /** The signs on one road into a junction (replaces what was there). */
  | { t: 'signs'; at: XZ; bearing: number; signs: SignCode[] }
  /** A roundabout made bigger or smaller (ring radius in metres). */
  | { t: 'rsize'; at: XZ; radius: number }
  /** Parking on a road section: allowed, no parking, or no stopping. */
  | { t: 'parking'; at: XZ; rule: ParkingRule }
  /** A pedestrian crossing at a point on a road: added, changed, or taken away ('none'). */
  | { t: 'crossing'; at: XZ; kind: CrossingKind | 'none' };

export interface BuildingFootprint {
  id: number;
  polygon: { type: 'Polygon'; coordinates: number[][][] };
}

export interface EditContext {
  projection: Projection;
  index: RoadIndex;
  buildings: BuildingFootprint[];
}

export interface EditResult {
  data: MapData;
  cost: number;
  demolished: number[];
  junctionsCreated: number;
  /** The way that now holds an edited section, so it can stay selected. */
  wayId?: number;
}

/** Positions are kept to the centimetre: plenty to find the road again, and short in a link. */
export const xz = (p: LocalPoint): XZ => [Math.round(p.x * 100) / 100, Math.round(p.z * 100) / 100];
const point = (p: XZ): LocalPoint => ({ x: p[0], z: p[1] });

/** Where on a road a section edit applies: the middle of the clicked segment. */
export function sectionPoint(hit: RoadHit): XZ {
  return xz({ x: (hit.segment.a.x + hit.segment.b.x) / 2, z: (hit.segment.a.z + hit.segment.b.z) / 2 });
}

/** Buildings a new road would go through (4 m either side) and what knocking them down costs. */
export function buildingsAlong(path: LocalPoint[], projection: Projection, buildings: BuildingFootprint[]): { ids: number[]; cost: number } {
  const ids: number[] = [];
  let cost = 0;
  if (path.length < 2) return { ids, cost };
  const line = turf.lineString(
    path.map((p) => {
      const geo = projection.toGeo(p.x, p.z);
      return [geo.lon, geo.lat];
    }),
  );
  const corridor = turf.buffer(line, 4, { units: 'meters' });
  if (!corridor) return { ids, cost };
  for (const entry of buildings) {
    try {
      const polygon = turf.polygon(entry.polygon.coordinates);
      if (turf.booleanIntersects(corridor, polygon)) {
        ids.push(entry.id);
        cost += turf.area(polygon) * COSTS.demolitionPerM2;
      }
    } catch {
      // Malformed footprint: leave it standing.
    }
  }
  return { ids, cost };
}

export function pathLength(points: LocalPoint[]): number {
  let total = 0;
  for (let i = 0; i < points.length - 1; i += 1) total += Math.hypot(points[i + 1].x - points[i].x, points[i + 1].z - points[i].z);
  return total;
}

/** What a road op would cost before it is built (for the confirmation). */
export function roadQuote(op: Extract<EditOp, { t: 'road' }>, ctx: EditContext): { cost: number; roadCost: number; demolition: { ids: number[]; cost: number } } {
  const path = op.path.map(point);
  const demolition = buildingsAlong(path, ctx.projection, ctx.buildings);
  const roadCost = pathLength(path) * COSTS.roadPerMeter;
  return {
    cost: Math.round(roadCost) + Math.round(demolition.cost),
    roadCost: Math.round(roadCost),
    demolition: { ids: demolition.ids, cost: Math.round(demolition.cost) },
  };
}

/**
 * What resizing a roundabout would cost before it is done: the works, extra
 * ring road when it grows, and any buildings the bigger ring runs through.
 */
export function resizeQuote(
  data: MapData,
  op: Extract<EditOp, { t: 'rsize' }>,
  ctx: EditContext,
): { cost: number; works: number; demolition: { ids: number[]; cost: number }; oldRadius: number } {
  const found = findRoundabout(data, ctx.projection, point(op.at));
  if (!found) throw new Error('That roundabout is no longer there.');
  const oldRadius = roundabouts(data, ctx.projection).find((r) => r.way.id === found.way.id)?.radius ?? op.radius;
  const growth = Math.max(0, op.radius - oldRadius) * Math.PI * 2;
  const works = COSTS.resizeRoundabout + growth * COSTS.roadPerMeter;
  const demolition = op.radius > oldRadius + 0.5 ? buildingsAlong(circlePoints(found.centre, op.radius), ctx.projection, ctx.buildings) : { ids: [], cost: 0 };
  return {
    cost: Math.round(works) + Math.round(demolition.cost),
    works: Math.round(works),
    demolition: { ids: demolition.ids, cost: Math.round(demolition.cost) },
    oldRadius,
  };
}

function sectionAt(data: MapData, ctx: EditContext, at: XZ) {
  const hit = findNearestRoad(ctx.index, point(at), 1.5);
  if (!hit) throw new Error('That road is no longer there.');
  return isolateSection(data, ctx.projection, hit.segment.wayId, hit.segment.segIndex);
}

function wayPoints(data: MapData, ctx: EditContext, ids: number[]): LocalPoint[] {
  const nodes = new Map(data.nodes.map((n) => [n.id, n]));
  return ids.flatMap((id) => {
    const node = nodes.get(id);
    return node ? [ctx.projection.toLocal(node.lat, node.lon)] : [];
  });
}

/** Nearest node on a drivable road within 1.5 m. */
function junctionNodeAt(data: MapData, ctx: EditContext, at: XZ): number {
  const onRoads = new Set<number>();
  for (const way of data.ways) if (isDrivableWay(way)) for (const id of way.nodes) onRoads.add(id);
  // Not -1 for "none": nodes the player creates have negative ids.
  let best: number | null = null;
  let bestD = 1.5;
  for (const node of data.nodes) {
    if (!onRoads.has(node.id)) continue;
    const p = ctx.projection.toLocal(node.lat, node.lon);
    const d = Math.hypot(p.x - at[0], p.z - at[1]);
    if (d < bestD) [best, bestD] = [node.id, d];
  }
  if (best === null) throw new Error('That junction is no longer there.');
  return best;
}

/**
 * Apply one edit. `hits` lets the live game pass the exact roads the player
 * clicked; replays find them again from the op's positions. Throws when the
 * op no longer fits the map.
 */
export function applyEdit(data: MapData, op: EditOp, ctx: EditContext, hits?: { start: RoadHit; end: RoadHit }): EditResult {
  const result = applyEditExact(data, op, ctx, hits);
  // Whole money only: per-metre prices would otherwise leave fractions in the budget.
  return { ...result, cost: Math.round(result.cost) };
}

function applyEditExact(data: MapData, op: EditOp, ctx: EditContext, hits?: { start: RoadHit; end: RoadHit }): EditResult {
  switch (op.t) {
    case 'road': {
      const path = op.path.map(point);
      const start = hits?.start ?? findNearestRoad(ctx.index, path[0], 1.5);
      const end = hits?.end ?? findNearestRoad(ctx.index, path[path.length - 1], 1.5);
      if (!start || !end) throw new Error('The new road must start and end on existing roads.');
      const quote = roadQuote(op, ctx);
      let base = data;
      if (quote.demolition.ids.length) {
        const removed = new Set(quote.demolition.ids);
        base = { ...data, ways: data.ways.filter((way) => !removed.has(way.id)) };
      }
      const result = addRoad(base, ctx.projection, path, { kind: 'road', hit: start }, { kind: 'road', hit: end });
      return { data: result.data, cost: quote.cost, demolished: quote.demolition.ids, junctionsCreated: result.junctionsCreated, wayId: result.wayId };
    }
    case 'dir': {
      const section = sectionAt(data, ctx, op.at);
      const way = section.data.ways.find((w) => w.id === section.wayId);
      const changed = !way || wayDirection(way) !== op.dir;
      const oneway = op.dir === 'both' ? 'no' : op.dir === 'forward' ? 'yes' : '-1';
      return { data: setWayTags(section.data, section.wayId, { oneway }), cost: changed ? COSTS.oneWay : 0, demolished: [], junctionsCreated: 0, wayId: section.wayId };
    }
    case 'speed': {
      const section = sectionAt(data, ctx, op.at);
      const way = section.data.ways.find((w) => w.id === section.wayId);
      const changed = !way || Math.abs(wayspeedKmh(way) - op.kmh) >= 1;
      return {
        data: setWayTags(section.data, section.wayId, { maxspeed: String(op.kmh) }),
        cost: changed ? COSTS.speedLimit : 0,
        demolished: [],
        junctionsCreated: 0,
        wayId: section.wayId,
      };
    }
    case 'lanes': {
      const section = sectionAt(data, ctx, op.at);
      const way = section.data.ways.find((w) => w.id === section.wayId);
      if (!way) throw new Error('That road is no longer there.');
      const current = wayLanesPerDirection(way);
      const length = pathLength(wayPoints(section.data, ctx, way.nodes));
      const cost = op.lanes === current ? 0 : op.lanes > current ? length * COSTS.lanePerMeter : COSTS.removeLane;
      return {
        data: setWayTags(section.data, section.wayId, { lanes: lanesTagFor(way, op.lanes) }),
        cost,
        demolished: [],
        junctionsCreated: 0,
        wayId: section.wayId,
      };
    }
    case 'close': {
      const section = sectionAt(data, ctx, op.at);
      return { data: deleteWay(section.data, section.wayId), cost: COSTS.closeRoad, demolished: [], junctionsCreated: 0 };
    }
    case 'signs': {
      const id = junctionNodeAt(data, ctx, op.at);
      const node = data.nodes.find((n) => n.id === id);
      const arms = parseSigns(node?.tags?.[SIGNS_TAG]);
      const before = new Set(signsAt(arms, op.bearing));
      const after = withArmSigns(arms, op.bearing, op.signs);
      const now = new Set(signsAt(after, op.bearing));
      const added = [...now].filter((c) => !before.has(c)).length;
      const removed = [...before].filter((c) => !now.has(c)).length;
      return {
        data: setNodeTags(data, id, { [SIGNS_TAG]: formatSigns(after) }),
        cost: added * COSTS.sign + removed * COSTS.removeSign,
        demolished: [],
        junctionsCreated: 0,
      };
    }
    case 'parking': {
      const section = sectionAt(data, ctx, op.at);
      const way = section.data.ways.find((w) => w.id === section.wayId);
      if (!way) throw new Error('That road is no longer there.');
      const tag = way.tags?.[PARKING_TAG];
      const current: ParkingRule = tag === 'no' || tag === 'nostop' ? tag : 'yes';
      if (current === op.rule) return { data, cost: 0, demolished: [], junctionsCreated: 0, wayId: section.wayId };
      // A sign at each end of the section.
      const cost = (current !== 'yes' ? 2 * COSTS.removeSign : 0) + (op.rule !== 'yes' ? 2 * COSTS.sign : 0);
      return {
        data: setWayTags(section.data, section.wayId, { [PARKING_TAG]: op.rule === 'yes' ? null : op.rule }),
        cost,
        demolished: [],
        junctionsCreated: 0,
        wayId: section.wayId,
      };
    }
    case 'crossing':
      return applyCrossing(data, op, ctx);
    case 'rsize': {
      const quote = resizeQuote(data, op, ctx);
      if (Math.abs(op.radius - quote.oldRadius) < 0.5) return { data, cost: 0, demolished: [], junctionsCreated: 0 };
      let base = data;
      if (quote.demolition.ids.length) {
        const removed = new Set(quote.demolition.ids);
        base = { ...data, ways: data.ways.filter((way) => !removed.has(way.id)) };
      }
      const resized = resizeRoundabout(base, ctx.projection, point(op.at), op.radius);
      return { data: resized.data, cost: quote.cost, demolished: quote.demolition.ids, junctionsCreated: 0 };
    }
    case 'junction': {
      const cost = junctionChangeCost(op.from, op.to);
      let base = data;
      let id: number;
      // Out of a roundabout: take the ring away and meet in the middle again.
      const removed = op.from === 4 ? removeRoundabout(data, ctx.projection, point(op.at)) : null;
      if (removed) {
        base = removed.data;
        id = removed.centreId;
      } else {
        id = junctionNodeAt(data, ctx, op.at);
      }
      if (op.to === 4) {
        const cleared = setNodeTags(base, id, { [CONTROL_TAG]: null, [GREEN_TAG]: null, [SIGNS_TAG]: null });
        return { data: makeRoundabout(cleared, ctx.projection, id), cost, demolished: [], junctionsCreated: 0 };
      }
      const tags =
        op.to === 2
          ? { [CONTROL_TAG]: 'signals', [GREEN_TAG]: (op.green ?? 0.5).toFixed(2) }
          : { [CONTROL_TAG]: op.to === 3 ? 'stop' : 'priority', [GREEN_TAG]: null };
      return { data: setNodeTags(base, id, tags), cost, demolished: [], junctionsCreated: 0 };
    }
  }
}

/** A crossing no closer than this (m) to a junction, or to another crossing. */
const CROSSING_JUNCTION_GAP_M = 8;
const CROSSING_GAP_M = 15;

/** Pedestrian crossing nodes within `radius` of a point, nearest first. */
export function crossingAt(data: MapData, projection: Projection, at: LocalPoint, radius = 4): RawNode | null {
  let best: RawNode | null = null;
  let bestD = radius;
  for (const node of data.nodes) {
    const kind = node.tags?.[CROSSING_TAG];
    if (kind !== 'zebra' && kind !== 'signals') continue;
    const p = projection.toLocal(node.lat, node.lon);
    const d = Math.hypot(p.x - at.x, p.z - at.z);
    if (d < bestD) [best, bestD] = [node, d];
  }
  return best;
}

function applyCrossing(data: MapData, op: Extract<EditOp, { t: 'crossing' }>, ctx: EditContext): EditResult {
  const at = point(op.at);
  const hit = findNearestRoad(ctx.index, at, 1.5);
  // A crossing here on this very road. (The other half of a divided road, a few metres away, is another road.)
  const onRoad = hit ? data.ways.find((w) => w.id === hit.segment.wayId) : undefined;
  const near = crossingAt(data, ctx.projection, at);
  const existing = near && (!onRoad || onRoad.nodes.includes(near.id)) ? near : null;
  const none = { demolished: [] as number[], junctionsCreated: 0 };
  if (existing) {
    const kind = existing.tags?.[CROSSING_TAG] as CrossingKind;
    if (kind === op.kind) return { data, cost: 0, ...none };
    if (op.kind === 'none') {
      const cost = COSTS.removeCrossing + (kind === 'signals' ? COSTS.removeCrossingLights : 0);
      return { data: setNodeTags(data, existing.id, { [CROSSING_TAG]: null }), cost, ...none };
    }
    const cost = op.kind === 'signals' ? COSTS.crossingLights : COSTS.removeCrossingLights;
    return { data: setNodeTags(data, existing.id, { [CROSSING_TAG]: op.kind }), cost, ...none };
  }
  if (op.kind === 'none') throw new Error('That crossing is no longer there.');

  if (!hit) throw new Error('Put the crossing on a road.');
  const way = onRoad;
  if (!way) throw new Error('That road is no longer there.');
  if (way.tags?.[ROUNDABOUT_TAG] === 'yes' || way.tags?.junction === 'roundabout') throw new Error('Crossings go on the roads into a roundabout, not on the ring.');
  if (['motorway', 'motorway_link', 'trunk', 'trunk_link'].includes(way.tags?.highway ?? '')) throw new Error('People can\'t cross a road this fast on foot.');

  // Junctions: nodes where roads meet (an inner node counts twice, a road end once).
  const uses = new Map<number, number>();
  for (const w of data.ways) {
    if (!isDrivableWay(w)) continue;
    w.nodes.forEach((id, i) => uses.set(id, (uses.get(id) ?? 0) + (i === 0 || i === w.nodes.length - 1 ? 1 : 2)));
  }
  const p = hit.point;
  for (const node of data.nodes) {
    const u = uses.get(node.id) ?? 0;
    const crossing = node.tags?.[CROSSING_TAG];
    if (u < 3 && !crossing) continue;
    const q = ctx.projection.toLocal(node.lat, node.lon);
    const d = Math.hypot(q.x - p.x, q.z - p.z);
    if (u >= 3 && d < CROSSING_JUNCTION_GAP_M) throw new Error('Too close to the junction: put the crossing a few metres along the road.');
    // Only crossings on the same road count: a divided road gets one crossing on each half.
    if (crossing && d < CROSSING_GAP_M && way.nodes.includes(node.id)) throw new Error('There is already a crossing right here.');
  }
  const cost = COSTS.crossing + (op.kind === 'signals' ? COSTS.crossingLights : 0);
  const tags = { [CROSSING_TAG]: op.kind };
  // On an existing bend of the road, or a new point in it.
  if (hit.nodeId !== null && (uses.get(hit.nodeId) ?? 0) === 2) {
    return { data: setNodeTags(data, hit.nodeId, tags), cost, ...none };
  }
  let min = 0;
  for (const n of data.nodes) min = Math.min(min, n.id);
  for (const w of data.ways) min = Math.min(min, w.id);
  const { lat, lon } = ctx.projection.toGeo(p.x, p.z);
  const node: RawNode = { type: 'node', id: min - 1, lat, lon, tags };
  const { aId, bId } = hit.segment;
  const ways = data.ways.map((w) => {
    if (!isDrivableWay(w)) return w;
    // Every road running along this stretch gets the new point (normally just the one).
    for (let i = 0; i < w.nodes.length - 1; i += 1) {
      if ((w.nodes[i] === aId && w.nodes[i + 1] === bId) || (w.nodes[i] === bId && w.nodes[i + 1] === aId)) {
        return { ...w, nodes: [...w.nodes.slice(0, i + 1), node.id, ...w.nodes.slice(i + 1)] };
      }
    }
    return w;
  });
  const nodes = [...data.nodes, node];
  return { data: { ...data, nodes, ways, rawElements: [...nodes, ...ways] }, cost, ...none };
}

/** Footprints for demolition checks, without building any 3D geometry. */
export function buildingFootprints(data: MapData): BuildingFootprint[] {
  const nodes = new Map(data.nodes.map((n) => [n.id, n]));
  const out: BuildingFootprint[] = [];
  for (const way of data.ways) {
    if (!way.tags?.building || way.nodes.length < 4) continue;
    const coords: number[][] = [];
    for (const id of way.nodes) {
      const node = nodes.get(id);
      if (node) coords.push([node.lon, node.lat]);
    }
    if (coords.length < 4) continue;
    const [first, last] = [coords[0], coords[coords.length - 1]];
    if (first[0] !== last[0] || first[1] !== last[1]) coords.push([...first]);
    out.push({ id: way.id, polygon: { type: 'Polygon', coordinates: [coords] } });
  }
  return out;
}

export interface ReplayResult {
  data: MapData;
  spent: number;
  demolished: number;
  applied: number;
  failed: number;
}

/** Re-apply a list of edits to a freshly downloaded map (shared links). */
/** `costScale` is the difficulty's price multiplier (each edit's price rounded, as in the game). */
export function replayEdits(data: MapData, ops: EditOp[], projection: Projection, costScale = 1): ReplayResult {
  let current = data;
  let buildings = buildingFootprints(data);
  let spent = 0;
  let demolished = 0;
  let applied = 0;
  let failed = 0;
  for (const op of ops) {
    try {
      const result = applyEdit(current, op, { projection, index: buildRoadIndex(current, projection), buildings });
      current = result.data;
      spent += Math.round(result.cost * costScale);
      if (result.demolished.length) {
        const gone = new Set(result.demolished);
        buildings = buildings.filter((b) => !gone.has(b.id));
        demolished += result.demolished.length;
      }
      applied += 1;
    } catch {
      failed += 1;
    }
  }
  return { data: current, spent, demolished, applied, failed };
}
