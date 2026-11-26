import { createProjection } from '../geo/projection';
import type { BoundingBox, MapData, RawNode, RawWay } from '../types/osm';

/**
 * A realistic-size test town for performance work: about 2 x 2 km, a street
 * every 70 m with a vertex every ~12 m (like OSM roads), main roads every
 * fifth street, and rows of houses in every block (~6,000 buildings).
 * Deterministic, so benchmarks are comparable run to run.
 * Open the game with ?map=stress&debug to load it.
 */

const METERS_PER_DEGREE_LAT = 111_320;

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

export interface StressOptions {
  sizeM?: number;
  blockM?: number;
  vertexSpacingM?: number;
  housesPerSide?: number;
}

export function createStressMap(centerLat: number, centerLon: number, options: StressOptions = {}): MapData {
  const sizeM = options.sizeM ?? 2000;
  const blockM = options.blockM ?? 70;
  const spacing = options.vertexSpacingM ?? 12;
  const housesPerSide = options.housesPerSide ?? 3;
  const random = mulberry32(42);

  const half = sizeM / 2;
  const metersPerLon = METERS_PER_DEGREE_LAT * Math.cos((centerLat * Math.PI) / 180);
  const bbox: BoundingBox = {
    minLat: centerLat - half / METERS_PER_DEGREE_LAT,
    maxLat: centerLat + half / METERS_PER_DEGREE_LAT,
    minLon: centerLon - half / metersPerLon,
    maxLon: centerLon + half / metersPerLon,
  };
  const projection = createProjection(bbox);
  const nodes: RawNode[] = [];
  const ways: RawWay[] = [];
  let nextId = 1;
  const addNode = (x: number, z: number): number => {
    const { lat, lon } = projection.toGeo(x, z);
    const id = nextId++;
    nodes.push({ type: 'node', id, lat, lon });
    return id;
  };

  const lines = Math.floor((sizeM - 40) / blockM) + 1;
  const offset = ((lines - 1) * blockM) / 2;
  const pos = (i: number): number => i * blockM - offset;
  const junction: number[][] = [];
  for (let r = 0; r < lines; r += 1) {
    junction.push([]);
    for (let c = 0; c < lines; c += 1) junction[r].push(addNode(pos(c), pos(r)));
  }

  const roadClass = (i: number): string => (i % 10 === 5 ? 'primary' : i % 5 === 0 ? 'secondary' : 'residential');
  const steps = Math.max(1, Math.round(blockM / spacing));

  for (let r = 0; r < lines; r += 1) {
    const ids: number[] = [junction[r][0]];
    for (let c = 0; c < lines - 1; c += 1) {
      for (let s = 1; s < steps; s += 1) ids.push(addNode(pos(c) + (blockM * s) / steps, pos(r) + (random() - 0.5) * 0.6));
      ids.push(junction[r][c + 1]);
    }
    const tags: Record<string, string> = { highway: roadClass(r) };
    if (r % 7 === 3) tags.oneway = 'yes';
    ways.push({ type: 'way', id: nextId++, nodes: ids, tags });
  }
  for (let c = 0; c < lines; c += 1) {
    const ids: number[] = [junction[0][c]];
    for (let r = 0; r < lines - 1; r += 1) {
      for (let s = 1; s < steps; s += 1) ids.push(addNode(pos(c) + (random() - 0.5) * 0.6, pos(r) + (blockM * s) / steps));
      ids.push(junction[r + 1][c]);
    }
    ways.push({ type: 'way', id: nextId++, nodes: ids, tags: { highway: roadClass(c) } });
  }

  // Houses along each block's four sides.
  const setback = 9;
  const inner = blockM - 2 * setback;
  const lot = inner / housesPerSide;
  for (let r = 0; r < lines - 1; r += 1) {
    for (let c = 0; c < lines - 1; c += 1) {
      const x0 = pos(c) + setback;
      const z0 = pos(r) + setback;
      for (let i = 0; i < housesPerSide; i += 1) {
        for (let j = 0; j < housesPerSide; j += 1) {
          if (i > 0 && i < housesPerSide - 1 && j > 0 && j < housesPerSide - 1) continue; // courtyard
          const w = lot * (0.55 + random() * 0.3);
          const d = lot * (0.55 + random() * 0.3);
          const bx = x0 + i * lot + (lot - w) / 2;
          const bz = z0 + j * lot + (lot - d) / 2;
          const ring = [addNode(bx, bz), addNode(bx + w, bz), addNode(bx + w, bz + d), addNode(bx, bz + d)];
          ways.push({
            type: 'way',
            id: nextId++,
            nodes: [...ring, ring[0]],
            tags: { building: 'house', 'building:levels': String(1 + Math.floor(random() * 4)) },
          });
        }
      }
    }
  }

  return { bbox, nodes, ways, rawElements: [...nodes, ...ways] };
}
