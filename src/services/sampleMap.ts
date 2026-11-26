import { createProjection } from '../geo/projection';
import type { BoundingBox, MapData, RawNode, RawWay } from '../types/osm';

/**
 * Deterministic offline sample town: a road grid with shared intersection
 * nodes (so the road graph is connected) and closed building rings.
 * Used for development (?map=sample) and in tests.
 */

const GRID_LINES = 6; // 6 x 6 roads -> 5 x 5 blocks
const BLOCK_SPACING_M = 120;
const ROAD_SETBACK_M = 10;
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

export function createSampleMap(centerLat: number, centerLon: number, seed = 1): MapData {
  const random = mulberry32(seed);
  const halfExtent = ((GRID_LINES - 1) * BLOCK_SPACING_M) / 2 + 60;
  const metersPerLon = METERS_PER_DEGREE_LAT * Math.cos((centerLat * Math.PI) / 180);

  const bbox: BoundingBox = {
    minLat: centerLat - halfExtent / METERS_PER_DEGREE_LAT,
    maxLat: centerLat + halfExtent / METERS_PER_DEGREE_LAT,
    minLon: centerLon - halfExtent / metersPerLon,
    maxLon: centerLon + halfExtent / metersPerLon,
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

  // Road grid: intersections are shared nodes.
  const lineOffset = ((GRID_LINES - 1) * BLOCK_SPACING_M) / 2;
  const linePos = (index: number): number => index * BLOCK_SPACING_M - lineOffset;
  const intersections: number[][] = [];
  for (let row = 0; row < GRID_LINES; row += 1) {
    intersections.push([]);
    for (let col = 0; col < GRID_LINES; col += 1) {
      intersections[row].push(addNode(linePos(col), linePos(row)));
    }
  }

  const middle = Math.floor(GRID_LINES / 2);
  for (let row = 0; row < GRID_LINES; row += 1) {
    ways.push({
      type: 'way',
      id: nextId++,
      nodes: [...intersections[row]],
      tags: { highway: row === middle ? 'primary' : 'residential', name: `Row ${row + 1}` },
    });
  }
  for (let col = 0; col < GRID_LINES; col += 1) {
    const tags: Record<string, string> = {
      highway: col === middle ? 'secondary' : 'residential',
      name: `Column ${col + 1}`,
    };
    if (col === 1) {
      tags.oneway = 'yes';
    }
    ways.push({
      type: 'way',
      id: nextId++,
      nodes: intersections.map((rowNodes) => rowNodes[col]),
      tags,
    });
  }

  // Buildings: up to 2 x 2 lots per block, closed rings.
  const lotSize = (BLOCK_SPACING_M - 2 * ROAD_SETBACK_M) / 2;
  for (let row = 0; row < GRID_LINES - 1; row += 1) {
    for (let col = 0; col < GRID_LINES - 1; col += 1) {
      const blockMinX = linePos(col) + ROAD_SETBACK_M;
      const blockMinZ = linePos(row) + ROAD_SETBACK_M;

      for (let lot = 0; lot < 4; lot += 1) {
        if (random() > 0.85) {
          continue;
        }
        const lotX = blockMinX + (lot % 2) * lotSize;
        const lotZ = blockMinZ + Math.floor(lot / 2) * lotSize;
        const width = lotSize * (0.5 + random() * 0.4);
        const depth = lotSize * (0.5 + random() * 0.4);
        const x0 = lotX + (lotSize - width) / 2;
        const z0 = lotZ + (lotSize - depth) / 2;

        const ring = [
          addNode(x0, z0),
          addNode(x0 + width, z0),
          addNode(x0 + width, z0 + depth),
          addNode(x0, z0 + depth),
        ];
        const isCommercial = row === middle - 1 || row === middle;
        ways.push({
          type: 'way',
          id: nextId++,
          nodes: [...ring, ring[0]],
          tags: {
            building: isCommercial ? 'commercial' : 'residential',
            'building:levels': String(isCommercial ? 3 + Math.floor(random() * 6) : 1 + Math.floor(random() * 4)),
          },
        });
      }
    }
  }

  return { bbox, nodes, ways, rawElements: [...nodes, ...ways] };
}
