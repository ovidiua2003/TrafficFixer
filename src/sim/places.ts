import { createProjection } from '../geo/projection';
import type { MapData, RawNode } from '../types/osm';

/**
 * Trip origins and destinations: building centres (x, z in local meters),
 * ordered by building id so the list is stable. Taken once when a game
 * starts and kept for the whole game, so demolitions don't change who
 * travels where and scores stay comparable.
 */
export function placesFromMap(data: MapData): Float32Array {
  const projection = createProjection(data.bbox);
  const nodes = new Map<number, RawNode>(data.nodes.map((node) => [node.id, node]));
  const buildings = data.ways.filter((way) => way.tags?.building).sort((a, b) => a.id - b.id);
  const out: number[] = [];
  for (const way of buildings) {
    const ring = way.nodes.length > 1 && way.nodes[0] === way.nodes[way.nodes.length - 1] ? way.nodes.slice(0, -1) : way.nodes;
    let x = 0;
    let z = 0;
    let count = 0;
    for (const id of ring) {
      const node = nodes.get(id);
      if (!node) continue;
      const p = projection.toLocal(node.lat, node.lon);
      x += p.x;
      z += p.z;
      count += 1;
    }
    if (count) out.push(x / count, z / count);
  }
  return Float32Array.from(out);
}
