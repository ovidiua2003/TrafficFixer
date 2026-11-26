/**
 * Roundabouts as real roads: a one-way ring around the junction, with each
 * road cut where it meets the ring. Cars drive round the island; entering
 * cars give way to those already on the ring (signs on every entry). Taking
 * a roundabout out reconnects the roads at the centre again.
 *
 * Roundabouts already in the town arrive from the map tiles as a loop of
 * short one-way road pieces with nothing saying "roundabout";
 * detectRoundabouts() finds those loops and turns them into the same kind
 * of ring, so they look and behave like the ones the player builds.
 */
import type { LocalPoint, Projection } from '../geo/projection';
import { isDrivableWay, wayDirection, wayRank } from '../services/roadGraph';
import type { MapData, RawNode, RawWay } from '../types/osm';
import { bearingDiff, bearingOf, formatSigns, parseSigns, SIGNS_TAG, signsAt, withArmSigns, type SignCode } from './signs';

export const ROUNDABOUT_TAG = 'trafficfixer:roundabout';
/** Ring radius (m) of a roundabout the player builds: the middle of the circulating lane. */
export const ROUNDABOUT_RADIUS = 12;
/** Sizes a player can resize a roundabout to (ring radius, m). */
export const MIN_ROUNDABOUT_RADIUS = 8;
export const MAX_ROUNDABOUT_RADIUS = 40;
/** Roads may not meet the ring closer together than this (degrees). */
const MIN_ARM_GAP_DEG = 25;
/** Most degrees between ring nodes, so the ring is drawn and driven smoothly. */
const MAX_RING_STEP_DEG = 15;

interface Ids {
  next: number;
}

function newIds(data: MapData): Ids {
  let min = 0;
  for (const n of data.nodes) min = Math.min(min, n.id);
  for (const w of data.ways) min = Math.min(min, w.id);
  return { next: min - 1 };
}

const take = (ids: Ids): number => ids.next--;

/** Angle in the usual maths sense with x east and y north (the local frame has z south). */
const angleOf = (dx: number, dz: number): number => Math.atan2(-dz, dx);

/** Drivable road neighbours of every node (both directions; one-way or not). */
function roadNeighbours(data: MapData): Map<number, Set<number>> {
  const around = new Map<number, Set<number>>();
  const link = (a: number, b: number): void => {
    if (a === b) return;
    (around.get(a) ?? around.set(a, new Set()).get(a)!).add(b);
    (around.get(b) ?? around.set(b, new Set()).get(b)!).add(a);
  };
  for (const way of data.ways) {
    if (!isDrivableWay(way)) continue;
    for (let i = 1; i < way.nodes.length; i += 1) link(way.nodes[i - 1], way.nodes[i]);
  }
  return around;
}

/**
 * Rebuild the ways without the `dropped` nodes. Where a road loses a node
 * that it reached through `entry` (keyed "dropped>kept"), the new node given
 * there takes its place, so the road ends on the ring. Pieces shorter than
 * two nodes disappear; a way split in two keeps its id on the first piece.
 */
function cutWays(ways: RawWay[], dropped: Set<number>, entry: Map<string, number>, ids: Ids): RawWay[] {
  const out: RawWay[] = [];
  for (const way of ways) {
    if (!way.nodes.some((id) => dropped.has(id))) {
      out.push(way);
      continue;
    }
    const pieces: number[][] = [];
    let run: number[] = [];
    way.nodes.forEach((id, i) => {
      if (dropped.has(id)) {
        const before = way.nodes[i - 1];
        if (run.length && before !== undefined) {
          const attach = entry.get(`${id}>${before}`);
          if (attach !== undefined) run.push(attach);
        }
        if (run.length >= 2) pieces.push(run);
        run = [];
        return;
      }
      if (!run.length && i > 0 && dropped.has(way.nodes[i - 1])) {
        const attach = entry.get(`${way.nodes[i - 1]}>${id}`);
        if (attach !== undefined) run.push(attach);
      }
      run.push(id);
    });
    if (run.length >= 2) pieces.push(run);
    pieces.forEach((nodes, k) => out.push({ ...way, id: k === 0 ? way.id : take(ids), nodes, tags: { ...way.tags } }));
  }
  return out;
}

function withNodes(data: MapData, ways: RawWay[], added: RawNode[], dropped: Set<number>): MapData {
  const used = new Set(ways.flatMap((w) => w.nodes));
  const nodes = [...data.nodes.filter((n) => !(dropped.has(n.id) && !used.has(n.id))), ...added];
  return { ...data, nodes, ways, rawElements: [...nodes, ...ways] };
}

/** Put `codes` on the arm of junction `node` that leads towards `towards`. */
function signArm(node: RawNode, nodeAt: LocalPoint, towardsAt: LocalPoint, codes: SignCode[]): void {
  const bearing = bearingOf(towardsAt.x - nodeAt.x, towardsAt.z - nodeAt.z);
  const arms = parseSigns(node.tags?.[SIGNS_TAG]);
  const next = withArmSigns(arms, bearing, [...new Set([...signsAt(arms, bearing), ...codes])]);
  node.tags = { ...node.tags, [SIGNS_TAG]: formatSigns(next) as string };
}

/**
 * Turn the junction at node `centreId` into a roundabout. Roads are followed
 * out from the centre (through places where one road piece simply continues
 * into the next) until they leave the ring, and cut there. Dead-end stubs
 * inside the ring are removed. Throws, with a message for the player, when
 * another junction is inside the ring or the roads don't fit one.
 */
export function makeRoundabout(
  data: MapData,
  projection: Projection,
  centreId: number,
  options: { radius?: number; clockwise?: boolean } = {},
): MapData {
  const radius = options.radius ?? ROUNDABOUT_RADIUS;
  const nodes = new Map(data.nodes.map((n) => [n.id, { ...n }]));
  const centre = nodes.get(centreId);
  if (!centre) throw new Error('That junction is no longer there.');
  const local = (id: number): LocalPoint => {
    const n = nodes.get(id) as RawNode;
    return projection.toLocal(n.lat, n.lon);
  };
  const c = local(centreId);
  const inside = (id: number): boolean => {
    const p = local(id);
    return Math.hypot(p.x - c.x, p.z - c.z) < radius;
  };
  const around = roadNeighbours(data);
  const ids = newIds(data);
  const added: RawNode[] = [];
  const addNode = (p: LocalPoint): number => {
    const { lat, lon } = projection.toGeo(p.x, p.z);
    const id = take(ids);
    const node: RawNode = { type: 'node', id, lat, lon };
    added.push(node);
    nodes.set(id, node);
    return id;
  };

  interface Arm {
    angle: number;
    attach: number;
    outside: number;
  }
  const arms: Arm[] = [];
  const dropped = new Set<number>([centreId]);
  const entry = new Map<string, number>();

  for (const first of around.get(centreId) ?? []) {
    // Follow this road out until it leaves the ring.
    const path: number[] = [];
    let prev = centreId;
    let cur = first;
    let dead = false;
    while (inside(cur)) {
      const next = [...(around.get(cur) ?? [])].filter((n) => n !== prev);
      if (cur === centreId) {
        dead = true; // looped straight back
        break;
      }
      if (next.length === 0) {
        path.push(cur);
        dead = true; // a stub ending inside the ring: it goes
        break;
      }
      if (next.length > 1) throw new Error(radius > ROUNDABOUT_RADIUS ? 'Another road joins inside that size of roundabout. Try it smaller.' : 'Another road joins too close to this junction for a roundabout.');
      path.push(cur);
      prev = cur;
      cur = next[0];
    }
    for (const id of path) dropped.add(id);
    if (dead) continue;
    // Where the road crosses the ring, between the last point inside and the first outside.
    const a = local(prev);
    const b = local(cur);
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const fx = a.x - c.x;
    const fz = a.z - c.z;
    const qa = dx * dx + dz * dz;
    const qb = 2 * (fx * dx + fz * dz);
    const qc = fx * fx + fz * fz - radius * radius;
    const t = Math.min(1, Math.max(0, (-qb + Math.sqrt(Math.max(0, qb * qb - 4 * qa * qc))) / (2 * qa || 1)));
    const p = { x: a.x + dx * t, z: a.z + dz * t };
    const attach = addNode(p);
    entry.set(`${prev}>${cur}`, attach);
    arms.push({ angle: angleOf(p.x - c.x, p.z - c.z), attach, outside: cur });
  }

  if (arms.length < 3) throw new Error('A roundabout needs at least three roads meeting.');
  arms.sort((p, q) => p.angle - q.angle);
  for (let i = 0; i < arms.length; i += 1) {
    const gap = (((arms[(i + 1) % arms.length].angle - arms[i].angle) * 180) / Math.PI + 360) % 360;
    if (gap < MIN_ARM_GAP_DEG) throw new Error('Two roads meet at too narrow an angle for a roundabout here.');
  }

  // The ring, anticlockwise seen from above (traffic drives on the right).
  const ring: number[] = [];
  for (let i = 0; i < arms.length; i += 1) {
    const from = arms[i].angle;
    let to = arms[(i + 1) % arms.length].angle;
    if (to <= from) to += Math.PI * 2;
    ring.push(arms[i].attach);
    const steps = Math.ceil(((to - from) * 180) / Math.PI / MAX_RING_STEP_DEG);
    for (let s = 1; s < steps; s += 1) {
      const angle = from + ((to - from) * s) / steps;
      ring.push(addNode({ x: c.x + Math.cos(angle) * radius, z: c.z - Math.sin(angle) * radius }));
    }
  }
  ring.push(ring[0]);
  // Left-hand-traffic towns drive round the other way (kept when a mapped roundabout is resized).
  if (options.clockwise) ring.reverse();

  const ways = cutWays(data.ways, dropped, entry, ids);
  // The ring is as important as the biggest road joining it.
  const attachments = new Set(arms.map((arm) => arm.attach));
  let top = 'residential';
  for (const way of ways) {
    if (!isDrivableWay(way) || !way.nodes.some((id) => attachments.has(id))) continue;
    if (wayRank(way) > wayRank({ type: 'way', id: 0, nodes: [], tags: { highway: top } })) top = way.tags?.highway ?? top;
  }
  ways.push({
    type: 'way',
    id: take(ids),
    nodes: ring,
    tags: { highway: top, junction: 'roundabout', oneway: 'yes', maxspeed: '25', name: 'Roundabout', [ROUNDABOUT_TAG]: 'yes' },
  });

  // Entering traffic gives way to the ring and doesn't U-turn at the entry.
  for (const arm of arms) signArm(nodes.get(arm.attach) as RawNode, local(arm.attach), local(arm.outside), ['gw', 'nu']);

  return withNodes({ ...data, nodes: [...nodes.values()].filter((n) => !added.includes(n)) }, ways, added, dropped);
}

/** Centre and mean radius of a ring road. */
function ringShape(way: RawWay, nodes: Map<number, RawNode>, projection: Projection): { centre: LocalPoint; radius: number } {
  const ring = (way.nodes[0] === way.nodes[way.nodes.length - 1] ? way.nodes.slice(0, -1) : way.nodes).flatMap((id) => {
    const n = nodes.get(id);
    return n ? [projection.toLocal(n.lat, n.lon)] : [];
  });
  const centre = { x: ring.reduce((t, p) => t + p.x, 0) / ring.length, z: ring.reduce((t, p) => t + p.z, 0) / ring.length };
  const radius = ring.reduce((t, p) => t + Math.hypot(p.x - centre.x, p.z - centre.z), 0) / ring.length;
  return { centre, radius };
}

/** Whether a ring road runs clockwise seen from above (shoelace sum in x east, z south). */
function ringClockwise(way: RawWay, nodes: Map<number, RawNode>, projection: Projection): boolean {
  let sum = 0;
  const pts = way.nodes.flatMap((id) => {
    const n = nodes.get(id);
    return n ? [projection.toLocal(n.lat, n.lon)] : [];
  });
  for (let i = 1; i < pts.length; i += 1) sum += pts[i - 1].x * pts[i].z - pts[i].x * pts[i - 1].z;
  // With z pointing south a positive sum is clockwise on the map.
  return sum > 0;
}

/** Every roundabout ring on the map, with its centre and radius. */
export function roundabouts(data: MapData, projection: Projection): { way: RawWay; centre: LocalPoint; radius: number }[] {
  const nodes = new Map(data.nodes.map((n) => [n.id, n]));
  return data.ways.filter((w) => w.tags?.[ROUNDABOUT_TAG] === 'yes').map((way) => ({ way, ...ringShape(way, nodes, projection) }));
}

/** The roundabout whose centre is nearest `at`, within its ring. */
export function findRoundabout(data: MapData, projection: Projection, at: LocalPoint): { way: RawWay; centre: LocalPoint } | null {
  let best: { way: RawWay; centre: LocalPoint; d: number } | null = null;
  for (const r of roundabouts(data, projection)) {
    const d = Math.hypot(r.centre.x - at.x, r.centre.z - at.z);
    if (d <= Math.max(ROUNDABOUT_RADIUS, r.radius) && (!best || d < best.d)) best = { way: r.way, centre: r.centre, d };
  }
  return best ? { way: best.way, centre: best.centre } : null;
}

/** Take a roundabout out: the roads meet at one junction in the middle again. */
export function removeRoundabout(data: MapData, projection: Projection, at: LocalPoint): { data: MapData; centreId: number } | null {
  const found = findRoundabout(data, projection, at);
  if (!found) return null;
  const ids = newIds(data);
  const { lat, lon } = projection.toGeo(found.centre.x, found.centre.z);
  const centreId = take(ids);
  const centre: RawNode = { type: 'node', id: centreId, lat, lon };
  const ringNodes = new Set(found.way.nodes);
  const ways = data.ways
    .filter((w) => w.id !== found.way.id)
    .flatMap((w) => {
      if (!w.nodes.some((id) => ringNodes.has(id))) return [w];
      // Every point on the ring becomes the centre; a road that ran along the ring collapses there.
      const nodes: number[] = [];
      for (const id of w.nodes) {
        const next = ringNodes.has(id) ? centreId : id;
        if (nodes[nodes.length - 1] !== next) nodes.push(next);
      }
      return nodes.length >= 2 ? [{ ...w, nodes }] : [];
    });
  const used = new Set(ways.flatMap((w) => w.nodes));
  const nodes = [...data.nodes.filter((n) => !ringNodes.has(n.id) || used.has(n.id)), centre];
  return { data: { ...data, nodes, ways, rawElements: [...nodes, ...ways] }, centreId };
}

/**
 * Resize the roundabout at `at` to a ring of `radius` metres. The ring's own
 * points slide in or out from its centre, so it keeps its roads, its driving
 * direction and the signs where roads join (this also works for mapped
 * roundabouts with split entries). Growing it fails, with a message for the
 * player, when another road reaches inside the new size.
 */
export function resizeRoundabout(
  data: MapData,
  projection: Projection,
  at: LocalPoint,
  radius: number,
): { data: MapData; oldRadius: number; radius: number; centre: LocalPoint } {
  const found = findRoundabout(data, projection, at);
  if (!found) throw new Error('That roundabout is no longer there.');
  const byId = new Map(data.nodes.map((n) => [n.id, n]));
  const { centre, radius: oldRadius } = ringShape(found.way, byId, projection);
  const size = Math.min(MAX_ROUNDABOUT_RADIUS, Math.max(MIN_ROUNDABOUT_RADIUS, radius));
  const ring = new Set(found.way.nodes);
  const local = (id: number): LocalPoint => {
    const n = byId.get(id) as RawNode;
    return projection.toLocal(n.lat, n.lon);
  };
  const around = roadNeighbours(data);

  // Where every ring point goes.
  const moved = new Map<number, LocalPoint>();
  for (const id of ring) {
    if (!byId.has(id)) continue;
    const p = local(id);
    const d = Math.hypot(p.x - centre.x, p.z - centre.z);
    if (d < 0.01) throw new Error('This roundabout is too oddly shaped to resize.');
    moved.set(id, { x: centre.x + ((p.x - centre.x) / d) * size, z: centre.z + ((p.z - centre.z) / d) * size });
  }

  if (size > oldRadius) {
    // Nothing else on the roads may end up inside the bigger ring (the next bend or junction along a joining road).
    for (const id of ring) {
      for (const next of around.get(id) ?? []) {
        if (ring.has(next) || !byId.has(next)) continue;
        const p = local(next);
        if (Math.hypot(p.x - centre.x, p.z - centre.z) < size + 3) {
          throw new Error('A joining road bends or meets another road inside that size of roundabout. Try it smaller.');
        }
      }
    }
  }

  const where = (id: number): LocalPoint => moved.get(id) ?? local(id);
  const nodes = data.nodes.map((n) => {
    const p = moved.get(n.id);
    if (!p) return n;
    const { lat, lon } = projection.toGeo(p.x, p.z);
    const out: RawNode = { ...n, lat, lon };
    const arms = parseSigns(n.tags?.[SIGNS_TAG]);
    if (arms.length) {
      // Signs are kept by direction: point each one at the same road again from the new position.
      const before = local(n.id);
      const roads = [...(around.get(n.id) ?? [])].filter((m) => byId.has(m));
      const turned = arms.map((arm) => {
        let best: number | null = null;
        let bestDiff = Infinity;
        for (const m of roads) {
          const q = local(m);
          const diff = bearingDiff(arm.bearing, bearingOf(q.x - before.x, q.z - before.z));
          if (diff < bestDiff) [best, bestDiff] = [m, diff];
        }
        if (best === null) return arm;
        const q = where(best);
        return { ...arm, bearing: bearingOf(q.x - p.x, q.z - p.z) };
      });
      out.tags = { ...n.tags, [SIGNS_TAG]: formatSigns(turned) as string };
    }
    return out;
  });
  const result = { ...data, nodes, rawElements: [...nodes, ...data.ways] };
  return { data: result, oldRadius, radius: size, centre };
}

/** Points round a circle (closed), for previews and demolition checks. */
export function circlePoints(centre: LocalPoint, radius: number, sides = 48): LocalPoint[] {
  return Array.from({ length: sides + 1 }, (_, i) => {
    const a = (i / sides) * Math.PI * 2;
    return { x: centre.x + Math.cos(a) * radius, z: centre.z + Math.sin(a) * radius };
  });
}

/** Real roundabouts: loops of one-way road this long (m) and this wide (mean radius, m). */
const LOOP_LENGTH_M = [20, 300] as const;
const LOOP_RADIUS_M = [5, 45] as const;

/**
 * Find roundabouts drawn as loops of one-way road pieces and make each one a
 * single ring road (direction as mapped, so left-hand-traffic towns keep
 * theirs), with give-way signs where roads join it.
 */
export function detectRoundabouts(data: MapData, projection: Projection): MapData {
  const nodes = new Map(data.nodes.map((n) => [n.id, n]));
  const at = (id: number): LocalPoint => {
    const n = nodes.get(id) as RawNode;
    return projection.toLocal(n.lat, n.lon);
  };
  // One-way road pieces in their direction of travel.
  const out = new Map<number, { to: number; len: number }[]>();
  for (const way of data.ways) {
    if (!isDrivableWay(way) || way.tags?.[ROUNDABOUT_TAG] === 'yes') continue;
    const dir = wayDirection(way);
    if (dir === 'both') continue;
    const seq = dir === 'forward' ? way.nodes : [...way.nodes].reverse();
    for (let i = 1; i < seq.length; i += 1) {
      if (!nodes.has(seq[i - 1]) || !nodes.has(seq[i])) continue;
      const a = at(seq[i - 1]);
      const b = at(seq[i]);
      (out.get(seq[i - 1]) ?? out.set(seq[i - 1], []).get(seq[i - 1])!).push({ to: seq[i], len: Math.hypot(b.x - a.x, b.z - a.z) });
    }
  }

  const taken = new Set<number>();
  const loops: number[][] = [];
  for (const start of out.keys()) {
    if (taken.has(start)) continue;
    // Depth-first search for the shortest way back to the start along one-way pieces.
    let best: number[] | null = null;
    let bestLen = Infinity;
    const stack: { node: number; path: number[]; len: number }[] = [{ node: start, path: [start], len: 0 }];
    let budget = 4000;
    while (stack.length && budget-- > 0) {
      const { node, path, len } = stack.pop() as (typeof stack)[number];
      for (const e of out.get(node) ?? []) {
        const total = len + e.len;
        if (total > LOOP_LENGTH_M[1] || total >= bestLen) continue;
        if (e.to === start) {
          if (path.length >= 4 && total >= LOOP_LENGTH_M[0]) [best, bestLen] = [path, total];
          continue;
        }
        if (path.includes(e.to) || taken.has(e.to)) continue;
        stack.push({ node: e.to, path: [...path, e.to], len: total });
      }
    }
    if (!best) continue;
    // Round enough? Every point near the mean radius, and the loop turns one way only.
    const pts = best.map(at);
    const centre = { x: pts.reduce((t, p) => t + p.x, 0) / pts.length, z: pts.reduce((t, p) => t + p.z, 0) / pts.length };
    const radii = pts.map((p) => Math.hypot(p.x - centre.x, p.z - centre.z));
    const radius = radii.reduce((t, r) => t + r, 0) / radii.length;
    if (radius < LOOP_RADIUS_M[0] || radius > LOOP_RADIUS_M[1]) continue;
    if (radii.some((r) => Math.abs(r - radius) > radius * 0.4)) continue;
    let turning = 0;
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i];
      const q = pts[(i + 1) % pts.length];
      let d = angleOf(q.x - centre.x, q.z - centre.z) - angleOf(p.x - centre.x, p.z - centre.z);
      d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2;
      turning += d;
    }
    if (Math.abs(Math.abs(turning) - Math.PI * 2) > 0.3) continue;
    for (const id of best) taken.add(id);
    loops.push(best);
  }
  if (!loops.length) return data;

  // Replace the loop pieces with one ring road per loop.
  const ids = newIds(data);
  const onLoop = new Set<string>();
  for (const loop of loops) for (let i = 0; i < loop.length; i += 1) onLoop.add(`${loop[i]}>${loop[(i + 1) % loop.length]}`);
  const ways: RawWay[] = [];
  const ringHighway = new Map<number, string>();
  for (const way of data.ways) {
    const dir = wayDirection(way);
    const seq = dir === 'backward' ? [...way.nodes].reverse() : way.nodes;
    const isLoopPiece = (i: number) => dir !== 'both' && onLoop.has(`${seq[i - 1]}>${seq[i]}`);
    if (!isDrivableWay(way) || !seq.some((_, i) => i > 0 && isLoopPiece(i))) {
      ways.push(way);
      continue;
    }
    loops.forEach((loop, k) => {
      if (loop.includes(seq[1]) && wayRank(way) >= wayRank({ type: 'way', id: 0, nodes: [], tags: { highway: ringHighway.get(k) ?? 'service' } })) {
        ringHighway.set(k, way.tags?.highway ?? 'residential');
      }
    });
    // Keep only the parts of this way that are not on the loop.
    let run: number[] = [];
    const runs: number[][] = [];
    for (let i = 0; i < seq.length; i += 1) {
      if (i > 0 && isLoopPiece(i)) {
        if (run.length >= 2) runs.push(run);
        run = [seq[i]];
      } else {
        run.push(seq[i]);
      }
    }
    if (run.length >= 2) runs.push(run);
    runs.forEach((r, k) => ways.push({ ...way, id: k === 0 ? way.id : take(ids), nodes: dir === 'backward' ? [...r].reverse() : r, tags: { ...way.tags } }));
  }

  const signed = new Map<number, RawNode>();
  loops.forEach((loop, k) => {
    ways.push({
      type: 'way',
      id: take(ids),
      nodes: [...loop, loop[0]],
      tags: { highway: ringHighway.get(k) ?? 'residential', junction: 'roundabout', oneway: 'yes', name: 'Roundabout', [ROUNDABOUT_TAG]: 'yes' },
    });
  });
  // Give way where a road leads onto the ring.
  const around = roadNeighbours({ ...data, ways });
  for (const loop of loops) {
    const ring = new Set(loop);
    for (const id of loop) {
      for (const other of around.get(id) ?? []) {
        if (ring.has(other)) continue;
        const node = signed.get(id) ?? { ...(nodes.get(id) as RawNode) };
        signArm(node, at(id), at(other), ['gw']);
        signed.set(id, node);
      }
    }
  }
  const allNodes = data.nodes.map((n) => signed.get(n.id) ?? n);
  return { ...data, nodes: allNodes, ways, rawElements: [...allNodes, ...ways] };
}
