import type { MapData, RawNode, RawWay, TagMap } from '../types/osm';
import { isDrivableWay } from './roadGraph';

/**
 * The road network packed into typed arrays for posting to workers. Cloning
 * thousands of small node/way objects costs milliseconds per worker; copying a
 * few flat arrays costs microseconds.
 */
export interface PackedRoads {
  nodeIds: Float64Array;
  /** lat, lon per node. */
  coords: Float64Array;
  wayIds: Float64Array;
  /** Way i uses wayNodes[wayStart[i] .. wayStart[i + 1]) as indices into nodeIds. */
  wayStart: Uint32Array;
  wayNodes: Uint32Array;
  /** JSON: [wayTags[], [nodeIndex, nodeTags][]]. Tags are few and small. */
  tags: string;
}

export function packRoads(data: Pick<MapData, 'nodes' | 'ways'>): PackedRoads {
  const ways = data.ways.filter(isDrivableWay);
  const index = new Map<number, number>();
  for (const way of ways) for (const id of way.nodes) if (!index.has(id)) index.set(id, index.size);
  const nodeIds = new Float64Array(index.size);
  const coords = new Float64Array(index.size * 2);
  const nodeTags: [number, TagMap][] = [];
  for (const node of data.nodes) {
    const i = index.get(node.id);
    if (i === undefined) continue;
    nodeIds[i] = node.id;
    coords[i * 2] = node.lat;
    coords[i * 2 + 1] = node.lon;
    if (node.tags) nodeTags.push([i, node.tags]);
  }
  const wayIds = new Float64Array(ways.length);
  const wayStart = new Uint32Array(ways.length + 1);
  let total = 0;
  for (const way of ways) total += way.nodes.length;
  const wayNodes = new Uint32Array(total);
  let k = 0;
  ways.forEach((way, w) => {
    wayIds[w] = way.id;
    wayStart[w] = k;
    for (const id of way.nodes) wayNodes[k++] = index.get(id) as number;
  });
  wayStart[ways.length] = k;
  return { nodeIds, coords, wayIds, wayStart, wayNodes, tags: JSON.stringify([ways.map((w) => w.tags ?? null), nodeTags]) };
}

export function unpackRoads(packed: PackedRoads): { nodes: RawNode[]; ways: RawWay[] } {
  const [wayTags, nodeTags] = JSON.parse(packed.tags) as [(TagMap | null)[], [number, TagMap][]];
  const nodes: RawNode[] = new Array(packed.nodeIds.length);
  for (let i = 0; i < nodes.length; i += 1) {
    nodes[i] = { type: 'node', id: packed.nodeIds[i], lat: packed.coords[i * 2], lon: packed.coords[i * 2 + 1] };
  }
  for (const [i, tags] of nodeTags) nodes[i].tags = tags;
  const ways: RawWay[] = new Array(packed.wayIds.length);
  for (let w = 0; w < ways.length; w += 1) {
    const ids: number[] = [];
    for (let k = packed.wayStart[w]; k < packed.wayStart[w + 1]; k += 1) ids.push(packed.nodeIds[packed.wayNodes[k]]);
    const way: RawWay = { type: 'way', id: packed.wayIds[w], nodes: ids };
    if (wayTags[w]) way.tags = wayTags[w] as TagMap;
    ways[w] = way;
  }
  return { nodes, ways };
}
