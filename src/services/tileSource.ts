import { detectRoundabouts } from '../game/roundabout';
import { createProjection, type LocalPoint, type Projection } from '../geo/projection';
import type { BoundingBox, MapData, RawNode, RawWay, TagMap } from '../types/osm';
import { decodeTile, type MvtFeature, type MvtLayer, type MvtPoint } from './mvt';

/**
 * Map data from OpenFreeMap vector tiles (OpenMapTiles schema, zoom 14).
 *
 * Tiles are CDN-served and need no API key. They carry geometry but not
 * OSM's shared road nodes, so this module rebuilds the road network: vertices
 * that coincide become one node, and road ends that stop on another road on
 * the same level become a junction. The output is OSM-style nodes and ways.
 */

export const OPENFREEMAP_TILEJSON = 'https://tiles.openfreemap.org/planet';
const FALLBACK_TILE_TEMPLATE = 'https://tiles.openfreemap.org/planet/latest/{z}/{x}/{y}.pbf';
export const TILE_ZOOM = 14;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_TILES = 16;

/** Vertices closer than this become one node. Tile precision at z14 is ~0.4 m. */
const NODE_SNAP_M = 0.6;
/** A dangling road end this close to another road on the same level is joined to it. */
const JUNCTION_SNAP_M = 1.5;

// ------------------------------------------------------------ tile math (Web Mercator)

export interface TileXY {
  x: number;
  y: number;
}

export function lonLatToTile(lon: number, lat: number, z: number): { x: number; y: number } {
  const n = 2 ** z;
  const latRad = (lat * Math.PI) / 180;
  return {
    x: ((lon + 180) / 360) * n,
    y: ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
  };
}

export function tileToLonLat(x: number, y: number, z: number): { lon: number; lat: number } {
  const n = 2 ** z;
  return {
    lon: (x / n) * 360 - 180,
    lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI,
  };
}

export function tilesForBbox(bbox: BoundingBox, z = TILE_ZOOM): TileXY[] {
  const nw = lonLatToTile(bbox.minLon, bbox.maxLat, z);
  const se = lonLatToTile(bbox.maxLon, bbox.minLat, z);
  const tiles: TileXY[] = [];
  for (let x = Math.floor(nw.x); x <= Math.floor(se.x); x += 1) {
    for (let y = Math.floor(nw.y); y <= Math.floor(se.y); y += 1) {
      tiles.push({ x, y });
    }
  }
  return tiles;
}

// ------------------------------------------------------------ fetching

async function fetchWithTimeout(url: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

let templatePromise: Promise<string> | null = null;

function resolveTileTemplate(): Promise<string> {
  templatePromise ??= (async () => {
    try {
      const response = await fetchWithTimeout(OPENFREEMAP_TILEJSON);
      if (response.ok) {
        const tileJson = (await response.json()) as { tiles?: string[] };
        if (tileJson.tiles?.[0]) return tileJson.tiles[0];
      }
    } catch (error) {
      console.warn('TileJSON request failed; using the fallback tile URL.', error);
    }
    return FALLBACK_TILE_TEMPLATE;
  })();
  return templatePromise;
}

async function gunzipIfNeeded(bytes: Uint8Array): Promise<Uint8Array> {
  // Most servers send Content-Encoding: gzip and the browser unzips; some send raw gzip.
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    return bytes;
  }
  // Copy into a plain ArrayBuffer-backed array (BlobPart typing rejects SharedArrayBuffer views).
  const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function fetchTile(template: string, tile: TileXY, z: number): Promise<Uint8Array> {
  const url = template.replace('{z}', String(z)).replace('{x}', String(tile.x)).replace('{y}', String(tile.y));
  const response = await fetchWithTimeout(url);
  if (response.status === 204 || response.status === 404) {
    return new Uint8Array(0); // empty tile (e.g. open water)
  }
  if (!response.ok) {
    throw new Error(`Tile ${z}/${tile.x}/${tile.y}: HTTP ${response.status}`);
  }
  return gunzipIfNeeded(new Uint8Array(await response.arrayBuffer()));
}

const TILE_CACHE_LIMIT = 64;
const tileCache = new Map<string, Promise<Map<string, MvtLayer>>>();

/**
 * Decoded transportation + building layers of one z14 tile. Cached, so the
 * area preview and the game load share downloads.
 */
export function loadTileLayers(tile: TileXY): Promise<Map<string, MvtLayer>> {
  const key = `${tile.x}/${tile.y}`;
  let entry = tileCache.get(key);
  if (!entry) {
    entry = resolveTileTemplate()
      .then((template) => fetchTile(template, tile, TILE_ZOOM))
      .then((bytes) => decodeTile(bytes, new Set(['transportation', 'building'])));
    entry.catch(() => tileCache.delete(key)); // let a failed tile be retried
    tileCache.set(key, entry);
    if (tileCache.size > TILE_CACHE_LIMIT) {
      tileCache.delete(tileCache.keys().next().value as string);
    }
  }
  return entry;
}

/** Square bounding box of `sizeM` meters centred on a point. */
export function bboxAround(lat: number, lon: number, sizeM: number): BoundingBox {
  const half = sizeM / 2;
  const dLat = half / 111_320;
  const dLon = half / (111_320 * Math.cos((lat * Math.PI) / 180));
  return { minLat: lat - dLat, maxLat: lat + dLat, minLon: lon - dLon, maxLon: lon + dLon };
}

export interface TileLoadProgress {
  loaded: number;
  total: number;
}

export async function fetchMapFromTiles(
  bbox: BoundingBox,
  onProgress?: (progress: TileLoadProgress) => void,
): Promise<MapData> {
  const tiles = tilesForBbox(bbox);
  if (tiles.length > MAX_TILES) {
    throw new Error(`Area too large (${tiles.length} tiles). Pick a smaller area.`);
  }
  let loaded = 0;
  onProgress?.({ loaded, total: tiles.length });
  const decoded = await Promise.all(
    tiles.map(async (tile) => {
      const layers = await loadTileLayers(tile);
      loaded += 1;
      onProgress?.({ loaded, total: tiles.length });
      return { tile, layers };
    }),
  );
  return buildMapFromTiles(bbox, decoded, TILE_ZOOM);
}

// ------------------------------------------------------------ conversion

interface Rect {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

interface RoadPiece {
  points: LocalPoint[];
  tags: TagMap;
  /** Vertical level: bridges and tunnels only join roads on the same level. */
  level: number;
}

const SKIPPED_SERVICE = new Set(['driveway', 'parking_aisle', 'alley']);

/** OpenMapTiles transportation feature -> OSM-style tags, or null to skip it. */
export function roadTags(properties: MvtFeature['properties']): { tags: TagMap; level: number } | null {
  const cls = String(properties.class ?? '');
  const ramp = Number(properties.ramp ?? 0) === 1;
  let highway: string;
  switch (cls) {
    case 'motorway':
    case 'trunk':
    case 'primary':
    case 'secondary':
    case 'tertiary':
      highway = ramp ? `${cls}_link` : cls;
      break;
    case 'minor':
      highway = 'residential';
      break;
    case 'service':
      if (SKIPPED_SERVICE.has(String(properties.service ?? ''))) return null;
      highway = 'service';
      break;
    case 'track':
      highway = 'track';
      break;
    case 'path':
      highway = String(properties.subclass ?? 'path');
      break;
    default:
      return null; // rail, ferry, busway, construction, ...
  }

  const tags: TagMap = { highway };
  const oneway = Number(properties.oneway ?? 0);
  if (oneway === 1) tags.oneway = 'yes';
  if (oneway === -1) tags.oneway = '-1';
  if (properties.access === 'no' || properties.access === false) tags.access = 'no';
  const brunnel = String(properties.brunnel ?? '');
  if (brunnel === 'bridge' || brunnel === 'tunnel') tags[brunnel] = 'yes';

  const layerTag = Number(properties.layer ?? NaN);
  const level = Number.isFinite(layerTag) ? layerTag : brunnel === 'bridge' ? 1 : brunnel === 'tunnel' ? -1 : 0;
  if (level !== 0) tags.layer = String(level);
  return { tags, level };
}

/** Cohen-Sutherland style clip of one polyline to a rectangle; may return several pieces. */
export function clipPolyline(points: LocalPoint[], rect: Rect): LocalPoint[][] {
  const pieces: LocalPoint[][] = [];
  let current: LocalPoint[] = [];
  const inside = (p: LocalPoint): boolean =>
    p.x >= rect.minX && p.x <= rect.maxX && p.z >= rect.minZ && p.z <= rect.maxZ;

  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    // Liang-Barsky
    let t0 = 0;
    let t1 = 1;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const checks: [number, number][] = [
      [-dx, a.x - rect.minX],
      [dx, rect.maxX - a.x],
      [-dz, a.z - rect.minZ],
      [dz, rect.maxZ - a.z],
    ];
    let visible = true;
    for (const [p, q] of checks) {
      if (p === 0) {
        if (q < 0) visible = false;
      } else {
        const r = q / p;
        if (p < 0) t0 = Math.max(t0, r);
        else t1 = Math.min(t1, r);
      }
    }
    if (!visible || t0 > t1) {
      if (current.length > 1) pieces.push(current);
      current = [];
      continue;
    }
    const start = t0 > 0 ? { x: a.x + dx * t0, z: a.z + dz * t0 } : a;
    const end = t1 < 1 ? { x: a.x + dx * t1, z: a.z + dz * t1 } : b;
    if (current.length === 0) current.push(start);
    current.push(end);
    if (t1 < 1 || !inside(b)) {
      if (current.length > 1) pieces.push(current);
      current = [];
    }
  }
  if (current.length > 1) pieces.push(current);
  return pieces;
}

function signedArea(ring: MvtPoint[]): number {
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    area += (ring[j].x - ring[i].x) * (ring[i].y + ring[j].y);
  }
  return area / 2;
}

/** Outer rings of an MVT polygon feature (holes dropped: buildings are drawn solid). */
function outerRings(feature: MvtFeature): MvtPoint[][] {
  const rings = feature.geometry.filter((ring) => ring.length >= 3);
  if (rings.length === 0) return [];
  const outerSign = Math.sign(signedArea(rings[0]));
  return rings.filter((ring) => Math.sign(signedArea(ring)) === outerSign);
}

class SpatialHash<T> {
  private readonly cells = new Map<string, T[]>();
  constructor(private readonly size: number) {}

  private key(cx: number, cz: number): string {
    return `${cx},${cz}`;
  }

  add(p: LocalPoint, item: T): void {
    const key = this.key(Math.floor(p.x / this.size), Math.floor(p.z / this.size));
    const list = this.cells.get(key);
    if (list) list.push(item);
    else this.cells.set(key, [item]);
  }

  addBox(a: LocalPoint, b: LocalPoint, item: T): void {
    const x0 = Math.floor(Math.min(a.x, b.x) / this.size);
    const x1 = Math.floor(Math.max(a.x, b.x) / this.size);
    const z0 = Math.floor(Math.min(a.z, b.z) / this.size);
    const z1 = Math.floor(Math.max(a.z, b.z) / this.size);
    for (let cx = x0; cx <= x1; cx += 1) {
      for (let cz = z0; cz <= z1; cz += 1) {
        const key = this.key(cx, cz);
        const list = this.cells.get(key);
        if (list) list.push(item);
        else this.cells.set(key, [item]);
      }
    }
  }

  near(p: LocalPoint): T[] {
    const cx = Math.floor(p.x / this.size);
    const cz = Math.floor(p.z / this.size);
    const out: T[] = [];
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        const list = this.cells.get(this.key(cx + dx, cz + dz));
        if (list) out.push(...list);
      }
    }
    return out;
  }
}

/**
 * Where a road ends close to (but not exactly on) another road of the same
 * level, insert the projected point into that road so the two share a node.
 * Tile simplification can drop the shared vertex of a T-junction.
 */
function repairJunctions(pieces: RoadPiece[]): void {
  interface SegmentRef {
    piece: RoadPiece;
    index: number;
  }
  const segments = new SpatialHash<SegmentRef>(JUNCTION_SNAP_M * 4);
  const vertices = new SpatialHash<LocalPoint>(JUNCTION_SNAP_M * 4);
  for (const piece of pieces) {
    piece.points.forEach((p, i) => {
      vertices.add(p, p);
      if (i < piece.points.length - 1) segments.addBox(p, piece.points[i + 1], { piece, index: i });
    });
  }

  const inserts = new Map<RoadPiece, { index: number; t: number; point: LocalPoint }[]>();
  for (const piece of pieces) {
    for (const end of [piece.points[0], piece.points[piece.points.length - 1]]) {
      // Already touching a vertex of another road? Then node snapping handles it.
      const touching = vertices
        .near(end)
        .some((v) => v !== end && Math.hypot(v.x - end.x, v.z - end.z) <= NODE_SNAP_M && !piece.points.includes(v));
      if (touching) continue;

      let best: { ref: SegmentRef; t: number; point: LocalPoint; distance: number } | null = null;
      for (const ref of segments.near(end)) {
        if (ref.piece === piece || ref.piece.level !== piece.level) continue;
        const a = ref.piece.points[ref.index];
        const b = ref.piece.points[ref.index + 1];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const lengthSq = dx * dx + dz * dz;
        if (lengthSq === 0) continue;
        const t = ((end.x - a.x) * dx + (end.z - a.z) * dz) / lengthSq;
        if (t <= 0 || t >= 1) continue;
        const point = { x: a.x + dx * t, z: a.z + dz * t };
        const distance = Math.hypot(point.x - end.x, point.z - end.z);
        if (distance <= JUNCTION_SNAP_M && (!best || distance < best.distance)) {
          best = { ref, t, point, distance };
        }
      }
      if (best) {
        // Move the dangling end onto the road and remember to split that road there.
        end.x = best.point.x;
        end.z = best.point.z;
        const list = inserts.get(best.ref.piece) ?? [];
        list.push({ index: best.ref.index, t: best.t, point: { ...best.point } });
        inserts.set(best.ref.piece, list);
      }
    }
  }

  for (const [piece, list] of inserts) {
    // Insert from the back so earlier indices stay valid.
    list.sort((p, q) => q.index - p.index || q.t - p.t);
    for (const insert of list) {
      piece.points.splice(insert.index + 1, 0, insert.point);
    }
  }
}

/**
 * Where two roads on the same level cross without a shared vertex, add one to
 * both. Tile encoding drops vertices that lie on a straight line, which
 * removes the junction node where two straight roads cross.
 */
function splitCrossings(pieces: RoadPiece[]): number {
  interface SegmentRef {
    piece: RoadPiece;
    index: number;
  }
  const hash = new SpatialHash<SegmentRef>(50);
  for (const piece of pieces) {
    for (let i = 0; i < piece.points.length - 1; i += 1) {
      hash.addBox(piece.points[i], piece.points[i + 1], { piece, index: i });
    }
  }

  const inserts = new Map<RoadPiece, { index: number; t: number; point: LocalPoint }[]>();
  const addInsert = (piece: RoadPiece, index: number, t: number, point: LocalPoint): void => {
    const list = inserts.get(piece) ?? [];
    list.push({ index, t, point });
    inserts.set(piece, list);
  };
  const seen = new Set<string>();
  const pieceIds = new Map(pieces.map((piece, i) => [piece, i] as const));
  let crossings = 0;

  for (const piece of pieces) {
    const pi = pieceIds.get(piece) as number;
    for (let i = 0; i < piece.points.length - 1; i += 1) {
      const a = piece.points[i];
      const b = piece.points[i + 1];
      // Long segments span many cells; query along them.
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 50));
      const candidates = new Set<SegmentRef>();
      for (let s = 0; s <= steps; s += 1) {
        const q = { x: a.x + ((b.x - a.x) * s) / steps, z: a.z + ((b.z - a.z) * s) / steps };
        for (const ref of hash.near(q)) candidates.add(ref);
      }
      for (const ref of candidates) {
        if (ref.piece === piece || ref.piece.level !== piece.level) continue;
        const qi = pieceIds.get(ref.piece) as number;
        const key = pi < qi ? `${pi}:${i}|${qi}:${ref.index}` : `${qi}:${ref.index}|${pi}:${i}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const c = ref.piece.points[ref.index];
        const d = ref.piece.points[ref.index + 1];
        const rX = b.x - a.x;
        const rZ = b.z - a.z;
        const sX = d.x - c.x;
        const sZ = d.z - c.z;
        const denom = rX * sZ - rZ * sX;
        if (Math.abs(denom) < 1e-9) continue;
        const t = ((c.x - a.x) * sZ - (c.z - a.z) * sX) / denom;
        const u = ((c.x - a.x) * rZ - (c.z - a.z) * rX) / denom;
        if (t < 0 || t > 1 || u < 0 || u > 1) continue;
        const point = { x: a.x + rX * t, z: a.z + rZ * t };
        // Crossings at an existing vertex are handled by node snapping.
        const lengthR = Math.hypot(rX, rZ);
        const lengthS = Math.hypot(sX, sZ);
        const interiorR = t * lengthR > NODE_SNAP_M && (1 - t) * lengthR > NODE_SNAP_M;
        const interiorS = u * lengthS > NODE_SNAP_M && (1 - u) * lengthS > NODE_SNAP_M;
        if (!interiorR && !interiorS) continue;
        if (interiorR) addInsert(piece, i, t, point);
        if (interiorS) addInsert(ref.piece, ref.index, u, { ...point });
        crossings += 1;
      }
    }
  }

  for (const [piece, list] of inserts) {
    list.sort((p, q) => q.index - p.index || q.t - p.t);
    for (const insert of list) piece.points.splice(insert.index + 1, 0, insert.point);
  }
  return crossings;
}

export function buildMapFromTiles(
  bbox: BoundingBox,
  tiles: { tile: TileXY; layers: Map<string, MvtLayer> }[],
  z: number,
): MapData {
  const projection: Projection = createProjection(bbox);
  const bboxRect = (() => {
    const sw = projection.toLocal(bbox.minLat, bbox.minLon);
    const ne = projection.toLocal(bbox.maxLat, bbox.maxLon);
    return { minX: sw.x, maxX: ne.x, minZ: ne.z, maxZ: sw.z };
  })();

  const pieces: RoadPiece[] = [];
  const buildingRings: { points: LocalPoint[]; height: number }[] = [];

  for (const { tile, layers } of tiles) {
    const nw = tileToLonLat(tile.x, tile.y, z);
    const se = tileToLonLat(tile.x + 1, tile.y + 1, z);
    const nwLocal = projection.toLocal(nw.lat, nw.lon);
    const seLocal = projection.toLocal(se.lat, se.lon);
    // Clip to the tile proper (tiles overlap by a buffer) and to the chosen area.
    const rect: Rect = {
      minX: Math.max(nwLocal.x, bboxRect.minX),
      maxX: Math.min(seLocal.x, bboxRect.maxX),
      minZ: Math.max(nwLocal.z, bboxRect.minZ),
      maxZ: Math.min(seLocal.z, bboxRect.maxZ),
    };
    if (rect.minX >= rect.maxX || rect.minZ >= rect.maxZ) continue;

    const toLocal = (p: MvtPoint, extent: number): LocalPoint => {
      const { lon, lat } = tileToLonLat(tile.x + p.x / extent, tile.y + p.y / extent, z);
      return projection.toLocal(lat, lon);
    };

    const transportation = layers.get('transportation');
    for (const feature of transportation?.features ?? []) {
      if (feature.type !== 2) continue;
      const mapped = roadTags(feature.properties);
      if (!mapped) continue;
      for (const line of feature.geometry) {
        const local = line.map((p) => toLocal(p, transportation?.extent ?? 4096));
        for (const piece of clipPolyline(local, rect)) {
          pieces.push({ points: piece, tags: mapped.tags, level: mapped.level });
        }
      }
    }

    const buildings = layers.get('building');
    for (const feature of buildings?.features ?? []) {
      if (feature.type !== 3 || feature.properties.hide_3d === true) continue;
      const height = Number(feature.properties.render_height ?? 0) || 6;
      for (const ring of outerRings(feature)) {
        const local = ring.map((p) => toLocal(p, buildings?.extent ?? 4096));
        const cx = local.reduce((sum, p) => sum + p.x, 0) / local.length;
        const cz = local.reduce((sum, p) => sum + p.z, 0) / local.length;
        // Each building is kept by exactly one tile: the one its centre lies in.
        if (cx < rect.minX || cx >= rect.maxX || cz < rect.minZ || cz >= rect.maxZ) continue;
        buildingRings.push({ points: local, height });
      }
    }
  }

  repairJunctions(pieces);
  splitCrossings(pieces);

  // ---- assemble OSM-shaped output
  const nodes: RawNode[] = [];
  const ways: RawWay[] = [];
  let nextId = 1;
  const nodeHash = new SpatialHash<RawNode & { p: LocalPoint }>(NODE_SNAP_M * 2);
  const nodeAt = (p: LocalPoint): number => {
    for (const candidate of nodeHash.near(p)) {
      if (Math.hypot(candidate.p.x - p.x, candidate.p.z - p.z) <= NODE_SNAP_M) return candidate.id;
    }
    const { lat, lon } = projection.toGeo(p.x, p.z);
    const node = { type: 'node' as const, id: nextId++, lat, lon };
    nodes.push(node);
    nodeHash.add(p, { ...node, p });
    return node.id;
  };

  for (const piece of pieces) {
    const ids = piece.points.map(nodeAt).filter((id, i, all) => i === 0 || id !== all[i - 1]);
    if (ids.length >= 2) {
      ways.push({ type: 'way', id: nextId++, nodes: ids, tags: { ...piece.tags } });
    }
  }

  for (const building of buildingRings) {
    const ids: number[] = [];
    for (const p of building.points) {
      const { lat, lon } = projection.toGeo(p.x, p.z);
      const id = nextId++;
      nodes.push({ type: 'node', id, lat, lon });
      ids.push(id);
    }
    ids.push(ids[0]);
    ways.push({
      type: 'way',
      id: nextId++,
      nodes: ids,
      tags: { building: 'yes', height: building.height.toFixed(1) },
    });
  }

  // Roundabouts come as loops of short one-way pieces: make each one a proper ring.
  return detectRoundabouts({ bbox, nodes, ways, rawElements: [...nodes, ...ways] }, projection);
}
