import * as THREE from 'three';

import { createProjection, type LocalPoint, type Projection } from '../geo/projection';
import { createMeshBuffers, pushArrows, pushDisc, pushRibbon, type Rgb } from '../geo/ribbon';
import type { MapData, RawNode, RawWay } from '../types/osm';
import { PLAYER_BUILT_TAG } from './roadEditing';
import { isDrivableWay, wayDirection, wayLanesPerDirection } from './roadGraph';
import { CONTROL_TAG } from '../types/graph';
import { ROUNDABOUT_TAG, roundabouts } from '../game/roundabout';

export interface BuildingEntry {
  id: number;
  /** GeoJSON polygon in [lon, lat], closed ring. */
  polygon: {
    type: 'Polygon';
    coordinates: number[][][];
  };
}

export interface EnvironmentBundle {
  group: THREE.Group;
  buildings: THREE.Mesh;
  edges: THREE.LineSegments;
  roads: THREE.Mesh;
  buildingEntries: BuildingEntry[];
  /** Where each building's vertices sit in the merged meshes, so one can be removed in place. */
  buildingRanges: Map<number, BuildingRange>;
  /** Map extent in world meters (y ignored). */
  bounds: THREE.Box3;
}

export interface BuildingRange {
  /** First vertex and vertex count in the building mesh. */
  start: number;
  count: number;
  /** Same for the outline line segments. */
  edgeStart: number;
  edgeCount: number;
}

/** Stable pseudo-random in [0, 1) from a way id, so heights don't change between reloads. */
function hashToUnit(id: number): number {
  let h = Math.imul(id ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function getBuildingHeight(way: RawWay): number {
  const tag = way.tags ?? {};
  const explicitHeight = Number.parseFloat(tag.height ?? '');

  if (Number.isFinite(explicitHeight) && explicitHeight > 0) {
    return explicitHeight;
  }

  const levels = Number.parseFloat(tag['building:levels'] ?? tag.levels ?? '');
  if (Number.isFinite(levels) && levels > 0) {
    return levels * 3.2;
  }

  const buildingType = (tag.building ?? 'residential').toLowerCase();
  const r = hashToUnit(way.id);

  if (['commercial', 'industrial', 'retail'].some((keyword) => buildingType.includes(keyword))) {
    return 8 + r * 12;
  }
  if (['house', 'detached', 'garage', 'shed'].some((keyword) => buildingType.includes(keyword))) {
    return 3.5 + r * 4;
  }
  return 6 + r * 10;
}

function pointsForWay(way: RawWay, nodeMap: Map<number, RawNode>): RawNode[] {
  return way.nodes
    .map((nodeId) => nodeMap.get(nodeId))
    .filter((node): node is RawNode => Boolean(node));
}

/** Ring without the closing duplicate point. */
function openRing(points: RawNode[]): RawNode[] {
  if (points.length > 1 && points[0].id === points[points.length - 1].id) {
    return points.slice(0, -1);
  }
  return points;
}

/** Soft plaster and brick tones for walls, light greys and sandstone for roofs. */
const WALL_COLORS = [0xefe9de, 0xe5ddcd, 0xdcdfe3, 0xe9dbc9, 0xd8ddd1, 0xf2eee6].map((hex) => new THREE.Color(hex));
const ROOF_COLORS = [0xc4c9d0, 0xd3cdc1, 0xb9c0c9, 0xcdc4b6].map((hex) => new THREE.Color(hex));

interface BuildingBuffers {
  positions: number[];
  normals: number[];
  colors: number[];
  edges: number[];
}

/**
 * Extrude one footprint straight into the shared buffers: walls as quads with
 * outward normals, a triangulated flat roof, and outline segments (roof ring
 * and vertical corners). Writing directly avoids building and merging
 * thousands of small geometries and computing edges after the fact.
 */
function appendBuilding(points: LocalPoint[], height: number, id: number, out: BuildingBuffers): boolean {
  const n = points.length;
  if (n < 3) return false;
  // Signed area in the x/z plane decides which way is "outside".
  let area = 0;
  for (let i = 0; i < n; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % n];
    area += a.x * b.z - b.x * a.z;
  }
  if (Math.abs(area) < 1e-3) return false;
  const sign = area > 0 ? 1 : -1;
  const wall = WALL_COLORS[Math.floor(hashToUnit(id * 7 + 3) * WALL_COLORS.length)];
  const roof = ROOF_COLORS[Math.floor(hashToUnit(id * 13 + 5) * ROOF_COLORS.length)];
  const { positions, normals, colors, edges } = out;
  const pushVertex = (x: number, y: number, z: number, nx: number, ny: number, nz: number, c: THREE.Color): void => {
    positions.push(x, y, z);
    normals.push(nx, ny, nz);
    colors.push(c.r, c.g, c.b);
  };

  for (let i = 0; i < n; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % n];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) continue;
    // Outward normal; triangles wound counter-clockwise as seen from outside.
    const nx = (sign * dz) / len;
    const nz = (-sign * dx) / len;
    if (sign > 0) {
      pushVertex(a.x, 0, a.z, nx, 0, nz, wall);
      pushVertex(b.x, height, b.z, nx, 0, nz, wall);
      pushVertex(b.x, 0, b.z, nx, 0, nz, wall);
      pushVertex(a.x, 0, a.z, nx, 0, nz, wall);
      pushVertex(a.x, height, a.z, nx, 0, nz, wall);
      pushVertex(b.x, height, b.z, nx, 0, nz, wall);
    } else {
      pushVertex(a.x, 0, a.z, nx, 0, nz, wall);
      pushVertex(b.x, 0, b.z, nx, 0, nz, wall);
      pushVertex(b.x, height, b.z, nx, 0, nz, wall);
      pushVertex(a.x, 0, a.z, nx, 0, nz, wall);
      pushVertex(b.x, height, b.z, nx, 0, nz, wall);
      pushVertex(a.x, height, a.z, nx, 0, nz, wall);
    }
    edges.push(a.x, height, a.z, b.x, height, b.z); // roof outline
    edges.push(a.x, 0, a.z, a.x, height, a.z); // corner
  }

  // Most footprints are convex (boxes): a fan is exact and much cheaper than ear clipping.
  let convex = true;
  for (let i = 0; i < n && convex; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % n];
    const c = points[(i + 2) % n];
    const cross = (b.x - a.x) * (c.z - b.z) - (b.z - a.z) * (c.x - b.x);
    if (cross * sign < -1e-9) convex = false;
  }
  const triangles: number[][] = [];
  if (convex) {
    for (let i = 1; i < n - 1; i += 1) triangles.push([0, i, i + 1]);
  } else {
    triangles.push(...THREE.ShapeUtils.triangulateShape(points.map((p) => new THREE.Vector2(p.x, p.z)), []));
  }
  for (const [i0, i1, i2] of triangles) {
    const p = points[i0];
    let q = points[i1];
    let r = points[i2];
    // Face up (+y): (q - p) x (r - p) must have a positive y component.
    if ((q.z - p.z) * (r.x - p.x) - (q.x - p.x) * (r.z - p.z) < 0) [q, r] = [r, q];
    pushVertex(p.x, height, p.z, 0, 1, 0, roof);
    pushVertex(q.x, height, q.z, 0, 1, 0, roof);
    pushVertex(r.x, height, r.z, 0, 1, 0, roof);
  }
  return true;
}

export function createEnvironmentFromData(data: MapData): EnvironmentBundle {
  const projection = createProjection(data.bbox);
  const nodeMap = new Map<number, RawNode>();
  for (const node of data.nodes) {
    nodeMap.set(node.id, node);
  }

  const buildingEntries: BuildingEntry[] = [];
  const buildingRanges = new Map<number, BuildingRange>();
  const buffers: BuildingBuffers = { positions: [], normals: [], colors: [], edges: [] };

  for (const way of data.ways) {
    if (way.tags?.building) {
      const ring = openRing(pointsForWay(way, nodeMap));
      const local = ring.map((node) => projection.toLocal(node.lat, node.lon));
      const start = buffers.positions.length / 3;
      const edgeStart = buffers.edges.length / 3;
      if (appendBuilding(local, getBuildingHeight(way), way.id, buffers)) {
        buildingRanges.set(way.id, {
          start,
          count: buffers.positions.length / 3 - start,
          edgeStart,
          edgeCount: buffers.edges.length / 3 - edgeStart,
        });
        const coords = ring.map((node) => [node.lon, node.lat]);
        coords.push([...coords[0]]);
        buildingEntries.push({ id: way.id, polygon: { type: 'Polygon', coordinates: [coords] } });
      }
    }
  }

  const mergedBuildingGeometry = new THREE.BufferGeometry();
  mergedBuildingGeometry.setAttribute('position', new THREE.Float32BufferAttribute(buffers.positions, 3));
  mergedBuildingGeometry.setAttribute('normal', new THREE.Float32BufferAttribute(buffers.normals, 3));
  mergedBuildingGeometry.setAttribute('color', new THREE.Float32BufferAttribute(buffers.colors, 3));
  const edgeGeometry = new THREE.BufferGeometry();
  edgeGeometry.setAttribute('position', new THREE.Float32BufferAttribute(buffers.edges, 3));

  // Lambert rather than physically based: the buildings are matte anyway, and it
  // is far cheaper per pixel when a big town fills the screen.
  const buildingMaterial = new THREE.MeshLambertMaterial({
    vertexColors: true,
    flatShading: true,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
  const buildings = new THREE.Mesh(mergedBuildingGeometry, buildingMaterial);
  buildings.name = 'buildings';
  buildings.castShadow = true;
  buildings.receiveShadow = true;

  // Thin, soft outlines: enough to read edges, not a cartoon.
  const edgeMaterial = new THREE.LineBasicMaterial({ color: 0x3b414a, transparent: true, opacity: 0.35 });
  const edges = new THREE.LineSegments(edgeGeometry, edgeMaterial);
  edges.name = 'building-edges';

  const roads = new THREE.Mesh(
    createRoadGeometry(data, projection, nodeMap),
    // Double-sided so a fold at a very sharp bend never leaves a hole.
    new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }),
  );
  roads.name = 'roads';
  roads.receiveShadow = true;

  const group = new THREE.Group();
  group.name = 'environment';
  group.add(buildings, edges, roads);

  const sw = projection.toLocal(data.bbox.minLat, data.bbox.minLon);
  const ne = projection.toLocal(data.bbox.maxLat, data.bbox.maxLon);
  const bounds = new THREE.Box3(
    new THREE.Vector3(Math.min(sw.x, ne.x), 0, Math.min(sw.z, ne.z)),
    new THREE.Vector3(Math.max(sw.x, ne.x), 0, Math.max(sw.z, ne.z)),
  );

  return { group, buildings, edges, roads, buildingEntries, buildingRanges, bounds };
}

/**
 * Remove demolished buildings without rebuilding the town: their vertices
 * collapse onto one point (zero-area triangles draw nothing) and only those
 * ranges are re-uploaded. Cost depends on the buildings removed, not map size.
 */
export function removeBuildings(env: EnvironmentBundle, ids: Iterable<number>): number {
  const collapse = (attribute: THREE.BufferAttribute, start: number, count: number): void => {
    if (count === 0) return;
    const array = attribute.array as Float32Array;
    const x = array[start * 3];
    const z = array[start * 3 + 2];
    for (let v = start; v < start + count; v += 1) {
      array[v * 3] = x;
      array[v * 3 + 1] = 0;
      array[v * 3 + 2] = z;
    }
    attribute.addUpdateRange(start * 3, count * 3);
    attribute.needsUpdate = true;
  };
  const positions = env.buildings.geometry.getAttribute('position') as THREE.BufferAttribute;
  const edgePositions = env.edges.geometry.getAttribute('position') as THREE.BufferAttribute;
  const removed = new Set<number>();
  for (const id of ids) {
    const range = env.buildingRanges.get(id);
    if (!range) continue;
    collapse(positions, range.start, range.count);
    collapse(edgePositions, range.edgeStart, range.edgeCount);
    env.buildingRanges.delete(id);
    removed.add(id);
  }
  if (removed.size) env.buildingEntries = env.buildingEntries.filter((entry) => !removed.has(entry.id));
  return removed.size;
}

function rgb(hex: number): Rgb {
  const color = new THREE.Color(hex); // converted to the renderer's linear working space
  return [color.r, color.g, color.b];
}

interface RoadStyle {
  color: Rgb;
  width: number;
  y: number;
}

const ROAD_STYLES = {
  // Layers are 5 cm apart so they don't z-fight when seen from far away.
  nonDrivable: { color: rgb(0xf1efe7), width: 2, y: 0.05 },
  minor: { color: rgb(0x9ba2ab), width: 6, y: 0.1 },
  major: { color: rgb(0x6c737d), width: 9, y: 0.15 },
  oneway: { color: rgb(0x3f9e92), width: 6, y: 0.2 },
  playerBuilt: { color: rgb(0x5b8def), width: 6, y: 0.25 },
} satisfies Record<string, RoadStyle>;
const ARROW_COLOR = rgb(0xffffff);
const MAJOR_ROADS = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']);

/** How wide (m) a road is drawn, and its height above the ground. */
export function roadSurface(way: RawWay): { width: number; y: number } {
  const style = roadStyle(way);
  return { width: style.width, y: style.y };
}

function roadStyle(way: RawWay): RoadStyle {
  if (!isDrivableWay(way)) return ROAD_STYLES.nonDrivable;
  const major = MAJOR_ROADS.has(way.tags?.highway ?? '');
  // A roundabout ring reads as ordinary road (its arrows show the way round), not as a one-way street.
  if (way.tags?.[ROUNDABOUT_TAG] === 'yes') return { ...(major ? ROAD_STYLES.major : ROAD_STYLES.minor), width: major ? 8 : 7 };
  const twoLanes = wayLanesPerDirection(way) === 2;
  if (wayDirection(way) !== 'both') return { ...ROAD_STYLES.oneway, width: twoLanes ? 9.5 : major ? 9 : 6 };
  const base = way.tags?.[PLAYER_BUILT_TAG] === 'yes' ? ROAD_STYLES.playerBuilt : major ? ROAD_STYLES.major : ROAD_STYLES.minor;
  // Two lanes each way: wide enough for the cars drawn side by side.
  return twoLanes ? { ...base, width: 13.5 } : base;
}

const ROUNDABOUT_ASPHALT = rgb(0x8a919a);
const ROUNDABOUT_ISLAND = rgb(0x8fbf7a);
const ROUNDABOUT_KERB = rgb(0xf4f5ef);

/** All road surfaces in one mesh (one draw call), coloured by type, with arrows on one-way roads. */
function createRoadGeometry(data: MapData, projection: Projection, nodeMap?: Map<number, RawNode>): THREE.BufferGeometry {
  const lookup = nodeMap ?? new Map(data.nodes.map((node) => [node.id, node] as const));
  const out = createMeshBuffers();
  // Nodes shared by several roads (junctions) or ending a road get a round cap.
  const uses = new Map<number, number>();
  for (const way of data.ways) {
    if (!way.tags?.highway || !isDrivableWay(way)) continue;
    way.nodes.forEach((id, i) => {
      const end = i === 0 || i === way.nodes.length - 1;
      uses.set(id, (uses.get(id) ?? 0) + (end ? 1 : 2));
    });
  }
  for (const way of data.ways) {
    if (!way.tags?.highway) {
      continue;
    }
    const style = roadStyle(way);
    const points = pointsForWay(way, lookup).map((node) => projection.toLocal(node.lat, node.lon));
    pushRibbon(out, points, style.width, style.y, style.color);
    if (isDrivableWay(way)) {
      // Round off junctions, road ends and real bends only; straight-through
      // vertices (most of them) are already covered by the ribbon.
      points.forEach((point, i) => {
        let cap = i === 0 || i === points.length - 1 || (uses.get(way.nodes[i]) ?? 0) > 2;
        if (!cap) {
          const a = points[i - 1];
          const b = points[i + 1];
          const ux = point.x - a.x;
          const uz = point.z - a.z;
          const vx = b.x - point.x;
          const vz = b.z - point.z;
          const cos = (ux * vx + uz * vz) / (Math.hypot(ux, uz) * Math.hypot(vx, vz) || 1);
          cap = cos < 0.97; // bends sharper than ~14 degrees
        }
        if (cap) pushDisc(out, point, style.width / 2, style.y, style.color);
      });
      const direction = wayDirection(way);
      if (direction !== 'both') {
        pushArrows(out, points, direction === 'forward' ? 1 : -1, style.y + 0.05, style.width * 0.7, 25, ARROW_COLOR);
      }
    }
  }
  // Roundabouts: a ring of road around a planted island, over the junction.
  for (const node of data.nodes) {
    if (node.tags?.[CONTROL_TAG] !== 'roundabout' || !uses.has(node.id)) continue;
    const centre = projection.toLocal(node.lat, node.lon);
    pushDisc(out, centre, 13, 0.3, ROUNDABOUT_ASPHALT, 32);
    pushDisc(out, centre, 7, 0.32, ROUNDABOUT_KERB, 32);
    pushDisc(out, centre, 6.2, 0.34, ROUNDABOUT_ISLAND, 32);
  }
  // Roundabouts built as a ring road: a planted island with a kerb inside the ring.
  for (const ring of roundabouts(data, projection)) {
    // Real roundabouts come in all sizes: the island fills the ring inside the road.
    const island = ring.radius - roadStyle(ring.way).width / 2;
    if (island < 1.5) continue;
    pushDisc(out, ring.centre, island, 0.32, ROUNDABOUT_KERB, 32);
    pushDisc(out, ring.centre, island - 0.8, 0.34, ROUNDABOUT_ISLAND, 32);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(out.positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(out.colors, 3));
  // Roads are flat: every normal points up (needed for lighting and shadows).
  const normals = new Float32Array(out.positions.length);
  for (let i = 1; i < normals.length; i += 3) normals[i] = 1;
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  return geometry;
}

/** Rebuild only the road lines after a road edit (buildings untouched). */
export function replaceRoads(env: EnvironmentBundle, data: MapData): void {
  env.roads.geometry.dispose();
  env.roads.geometry = createRoadGeometry(data, createProjection(data.bbox));
}

/** Free GPU memory held by an environment before loading another map. */
export function disposeEnvironment(env: EnvironmentBundle): void {
  env.group.removeFromParent();
  env.buildings.geometry.dispose();
  (env.buildings.material as THREE.Material).dispose();
  env.edges.geometry.dispose();
  (env.edges.material as THREE.Material).dispose();
  env.roads.geometry.dispose();
  (env.roads.material as THREE.Material).dispose();
}
