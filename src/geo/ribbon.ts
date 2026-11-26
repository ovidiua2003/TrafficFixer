import type { LocalPoint } from './projection';

/**
 * Flat triangle geometry along polylines, written into plain arrays so the
 * same code builds road surfaces, previews and highlights. No Three.js here.
 */
export interface MeshBuffers {
  positions: number[];
  colors: number[];
}

export type Rgb = readonly [number, number, number];

export function createMeshBuffers(): MeshBuffers {
  return { positions: [], colors: [] };
}

function pushTriangle(out: MeshBuffers, color: Rgb, a: number[], b: number[], c: number[]): void {
  // Plain pushes: spreading arrays here was a measurable cost on big maps.
  const p = out.positions;
  p.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  const [r, g, bl] = color;
  out.colors.push(r, g, bl, r, g, bl, r, g, bl);
}

/** Quad strip of the given width along `points`, with averaged normals at bends. */
export function pushRibbon(out: MeshBuffers, points: LocalPoint[], width: number, y: number, color: Rgb): void {
  if (points.length < 2) return;
  const half = width / 2;
  const normals = points.map((_, i) => {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(points.length - 1, i + 1)];
    const dx = next.x - prev.x;
    const dz = next.z - prev.z;
    const length = Math.hypot(dx, dz) || 1;
    return { x: -dz / length, z: dx / length };
  });
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    const na = normals[i];
    const nb = normals[i + 1];
    const a1 = [a.x + na.x * half, y, a.z + na.z * half];
    const a2 = [a.x - na.x * half, y, a.z - na.z * half];
    const b1 = [b.x + nb.x * half, y, b.z + nb.z * half];
    const b2 = [b.x - nb.x * half, y, b.z - nb.z * half];
    // Counter-clockwise seen from above (+Y), so the faces aren't back-face culled.
    pushTriangle(out, color, a1, b1, a2);
    pushTriangle(out, color, b1, b2, a2);
  }
}

/** Filled polygon (an octagon by default), used to round off joints and junctions. */
export function pushDisc(out: MeshBuffers, center: LocalPoint, radius: number, y: number, color: Rgb, sides = 8): void {
  for (let i = 0; i < sides; i += 1) {
    const t0 = (i / sides) * Math.PI * 2;
    const t1 = ((i + 1) / sides) * Math.PI * 2;
    pushTriangle(
      out,
      color,
      [center.x, y, center.z],
      [center.x + Math.cos(t1) * radius, y, center.z + Math.sin(t1) * radius],
      [center.x + Math.cos(t0) * radius, y, center.z + Math.sin(t0) * radius],
    );
  }
}

/**
 * Direction chevrons along a polyline. `sign` 1 points along the node order,
 * -1 against it.
 */
export function pushArrows(
  out: MeshBuffers,
  points: LocalPoint[],
  sign: 1 | -1,
  y: number,
  size: number,
  spacing: number,
  color: Rgb,
): void {
  let next = spacing / 2;
  let travelled = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    if (length === 0) continue;
    const dir = { x: ((b.x - a.x) / length) * sign, z: ((b.z - a.z) / length) * sign };
    const n = { x: -dir.z, z: dir.x };
    while (next <= travelled + length) {
      const d = next - travelled;
      const c = { x: a.x + ((b.x - a.x) * d) / length, z: a.z + ((b.z - a.z) * d) / length };
      pushTriangle(
        out,
        color,
        [c.x + dir.x * size * 0.6, y, c.z + dir.z * size * 0.6],
        [c.x - dir.x * size * 0.4 - n.x * size * 0.45, y, c.z - dir.z * size * 0.4 - n.z * size * 0.45],
        [c.x - dir.x * size * 0.4 + n.x * size * 0.45, y, c.z - dir.z * size * 0.4 + n.z * size * 0.45],
      );
      next += spacing;
    }
    travelled += length;
  }
}
