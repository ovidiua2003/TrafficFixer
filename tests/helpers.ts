/** Shared test helpers: a tiny vector-tile encoder and map fixtures. */
import { createProjection } from '../src/geo/projection';
import { lonLatToTile, tilesForBbox } from '../src/services/tileSource';
import type { BoundingBox, MapData } from '../src/types/osm';

// ---- minimal protobuf / MVT encoder (independent of the decoder under test)
const varint = (n: number, out: number[]): void => {
  while (n >= 0x80) {
    out.push((n % 128) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
};
const zigzag = (n: number): number => (n < 0 ? -2 * n - 1 : 2 * n);
const field = (f: number, wireType: number, out: number[]): void => varint(f * 8 + wireType, out);
const bytesField = (f: number, bytes: number[], out: number[]): void => {
  field(f, 2, out);
  varint(bytes.length, out);
  for (const b of bytes) out.push(b);
};
const utf8 = (s: string): number[] => Array.from(new TextEncoder().encode(s));

export type FeatureSpec = { type: 1 | 2 | 3; props: Record<string, string | number>; geom: [number, number][][]; close?: boolean };

export function encodeLayer(name: string, features: FeatureSpec[], extent = 4096): number[] {
  const keys: string[] = [];
  const values: (string | number)[] = [];
  const out: number[] = [];
  bytesField(1, utf8(name), out);
  for (const f of features) {
    const fo: number[] = [];
    const tags: number[] = [];
    for (const [k, v] of Object.entries(f.props)) {
      let ki = keys.indexOf(k);
      if (ki < 0) ki = keys.push(k) - 1;
      let vi = values.indexOf(v);
      if (vi < 0) vi = values.push(v) - 1;
      tags.push(ki, vi);
    }
    const tb: number[] = [];
    tags.forEach((t) => varint(t, tb));
    bytesField(2, tb, fo);
    field(3, 0, fo);
    varint(f.type, fo);
    const g: number[] = [];
    let cx = 0;
    let cy = 0;
    for (const part of f.geom) {
      varint(9, g);
      varint(zigzag(part[0][0] - cx), g);
      varint(zigzag(part[0][1] - cy), g);
      [cx, cy] = part[0];
      varint(2 | ((part.length - 1) << 3), g);
      for (const [x, y] of part.slice(1)) {
        varint(zigzag(x - cx), g);
        varint(zigzag(y - cy), g);
        cx = x;
        cy = y;
      }
      if (f.close) varint(15, g);
    }
    bytesField(4, g, fo);
    bytesField(2, fo, out);
  }
  keys.forEach((k) => bytesField(3, utf8(k), out));
  values.forEach((v) => {
    const vo: number[] = [];
    if (typeof v === 'string') bytesField(1, utf8(v), vo);
    else if (Number.isInteger(v)) {
      field(6, 0, vo);
      varint(zigzag(v), vo);
    } else {
      field(3, 1, vo);
      vo.push(...new Uint8Array(new Float64Array([v]).buffer));
    }
    bytesField(4, vo, out);
  });
  field(5, 0, out);
  varint(extent, out);
  field(15, 0, out);
  varint(2, out);
  return out;
}

export function encodeTile(layers: number[][]): Uint8Array {
  const out: number[] = [];
  layers.forEach((layer) => bytesField(3, layer, out));
  return new Uint8Array(out);
}

export const PUCIOASA: BoundingBox = { minLat: 45.065, minLon: 25.425, maxLat: 45.085, maxLon: 25.445 };

/** A grid town spread over the z14 tiles of `bbox`, in global tile pixels so roads continue across tiles. */
export function syntheticTownTiles(bbox: BoundingBox = PUCIOASA): Map<string, Uint8Array> {
  let rnd = 7;
  const r = (): number => (rnd = (rnd * 16807) % 2147483647) / 2147483647;
  const tiles = new Map<string, Uint8Array>();
  for (const t of tilesForBbox(bbox)) {
    const ox = t.x * 4096;
    const oy = t.y * 4096;
    const L = (gx: number, gy: number): [number, number] => [Math.round(gx - ox), Math.round(gy - oy)];
    const roads: FeatureSpec[] = [];
    const buildings: FeatureSpec[] = [];
    const step = 560;
    const [x0, x1, y0, y1] = [ox - 64, ox + 4160, oy - 64, oy + 4160];
    for (let gy = Math.ceil(y0 / step) * step; gy <= y1; gy += step) {
      const props: Record<string, string | number> = { class: (gy / step) % 4 === 0 ? 'primary' : 'minor' };
      if ((gy / step) % 5 === 2) props.oneway = 1;
      roads.push({ type: 2, props, geom: [[L(x0, gy), L(x1, gy)]] });
    }
    for (let gx = Math.ceil(x0 / step) * step; gx <= x1; gx += step) {
      roads.push({ type: 2, props: { class: (gx / step) % 6 === 0 ? 'secondary' : 'minor' }, geom: [[L(gx, y0), L(gx, y1)]] });
    }
    for (let gx = Math.ceil(x0 / step) * step; gx < x1; gx += step) {
      for (let gy = Math.ceil(y0 / step) * step; gy < y1; gy += step) {
        for (let k = 0; k < 4; k += 1) {
          const bx = gx + 40 + (k % 2) * 250 + r() * 60;
          const by = gy + 40 + Math.floor(k / 2) * 250 + r() * 60;
          const w = 120 + r() * 80;
          const h = 120 + r() * 80;
          if (bx + w > gx + step - 30 || by + h > gy + step - 30) continue;
          buildings.push({
            type: 3,
            props: { render_height: Math.round(4 + r() * 20) },
            geom: [[L(bx, by), L(bx + w, by), L(bx + w, by + h), L(bx, by + h)]],
            close: true,
          });
        }
      }
    }
    tiles.set(`${t.x}/${t.y}`, encodeTile([encodeLayer('transportation', roads), encodeLayer('building', buildings)]));
  }
  return tiles;
}

/** Building centres (x, z) of a map, for quick checks. */
export function nodeNear(map: MapData, x: number, z: number, ids?: Set<number>): number {
  const projection = createProjection(map.bbox);
  let best = -1;
  let bestD = Infinity;
  for (const node of map.nodes) {
    if (ids && !ids.has(node.id)) continue;
    const p = projection.toLocal(node.lat, node.lon);
    const d = Math.hypot(p.x - x, p.z - z);
    if (d < bestD) {
      bestD = d;
      best = node.id;
    }
  }
  return best;
}

export { lonLatToTile };
