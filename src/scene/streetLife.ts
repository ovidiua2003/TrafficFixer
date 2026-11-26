/**
 * What town life looks like: cars parked along side streets, zebra stripes
 * and signs at pedestrian crossings, parking signs, and the pedestrians
 * themselves (shown only while waiting at a kerb or crossing).
 */
import * as THREE from 'three';

import type { Projection } from '../geo/projection';
import { CROSSING_TAG, PARKING_TAG, type StreetSignCode } from '../game/signs';
import { roadSurface } from '../services/environment';
import { isDrivableWay, PARKING_STREETS, wayDirection } from '../services/roadGraph';
import type { TownLife } from '../types/graph';
import type { MapData, RawNode } from '../types/osm';

/** Parked cars: one every this many metres of kerb, where a space is taken. */
const PARKED_SPACING_M = 6.5;
const PARKED_SHARE = 0.6;
/** Kerb space kept clear next to junctions and crossings (m). */
const JUNCTION_CLEAR_M = 12;
const CROSSING_CLEAR_M = 7;
const SIGN_SIZE = 4;

/** Stable value in [0, 1) from two integers. */
function hash2(a: number, b: number): number {
  let h = Math.imul((a | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b | 0, 0xc2b2ae35);
  h ^= h >>> 13;
  h = Math.imul(h, 0x27d4eb2f);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

export interface StreetLifeArt {
  carGeometry: THREE.BufferGeometry;
  carPaints: THREE.Color[];
  signMaterial(code: StreetSignCode): THREE.SpriteMaterial;
}

/** Everything static for town life on this map, as one group (empty when the game has neither option). */
export function buildStreetLife(data: MapData, projection: Projection, life: TownLife, art: StreetLifeArt): THREE.Group {
  const group = new THREE.Group();
  group.name = 'street-life';
  if (!life.parking && !life.pedestrians) return group;
  const nodes = new Map<number, RawNode>(data.nodes.map((n) => [n.id, n]));
  const at = (id: number) => {
    const n = nodes.get(id) as RawNode;
    return projection.toLocal(n.lat, n.lon);
  };
  const roads = data.ways.filter(isDrivableWay);
  const uses = new Map<number, number>();
  for (const w of roads) w.nodes.forEach((id, i) => uses.set(id, (uses.get(id) ?? 0) + (i === 0 || i === w.nodes.length - 1 ? 1 : 2)));
  const junctions = [...uses].filter(([, u]) => u >= 3).map(([id]) => at(id));
  const crossings = life.pedestrians
    ? data.nodes.filter((n) => n.tags?.[CROSSING_TAG] === 'zebra' || n.tags?.[CROSSING_TAG] === 'signals').map((n) => ({ node: n, p: projection.toLocal(n.lat, n.lon) }))
    : [];
  const sign = (code: StreetSignCode, x: number, z: number): void => {
    const sprite = new THREE.Sprite(art.signMaterial(code));
    sprite.position.set(x, 2.2, z);
    sprite.scale.set(SIGN_SIZE, SIGN_SIZE, 1);
    sprite.renderOrder = 4;
    group.add(sprite);
  };

  // Zebra stripes across the road, and the blue crossing sign on each kerb.
  if (crossings.length) {
    const stripes: THREE.BufferGeometry[] = [];
    for (const { node, p } of crossings) {
      const way = roads.find((w) => w.nodes.includes(node.id));
      if (!way) continue;
      const k = way.nodes.indexOf(node.id);
      const a = at(way.nodes[Math.max(0, k - 1)]);
      const b = at(way.nodes[Math.min(way.nodes.length - 1, k + 1)]);
      const len = Math.hypot(b.x - a.x, b.z - a.z) || 1;
      const dx = (b.x - a.x) / len;
      const dz = (b.z - a.z) / len;
      const { width, y } = roadSurface(way);
      const angle = Math.atan2(dx, dz);
      for (let off = -width / 2 + 0.6; off <= width / 2 - 0.5; off += 1.1) {
        const stripe = new THREE.PlaneGeometry(0.55, 3).rotateX(-Math.PI / 2).rotateY(angle);
        stripe.translate(p.x - dz * off, y + 0.06, p.z + dx * off);
        stripes.push(stripe);
      }
      const side = width / 2 + 1.5;
      sign('pc', p.x - dz * side - dx * 2.5, p.z + dx * side - dz * 2.5);
      sign('pc', p.x + dz * side + dx * 2.5, p.z - dx * side + dz * 2.5);
    }
    if (stripes.length) {
      const merged = new THREE.BufferGeometry();
      const positions: number[] = [];
      for (const g of stripes) {
        const index = g.getIndex();
        const pos = g.getAttribute('position');
        const order = index ? Array.from(index.array as ArrayLike<number>) : Array.from({ length: pos.count }, (_, i) => i);
        for (const i of order) positions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
        g.dispose();
      }
      merged.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      const zebra = new THREE.Mesh(merged, new THREE.MeshBasicMaterial({ color: 0xf4f5ef, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
      zebra.name = 'zebra-stripes';
      zebra.renderOrder = 1;
      group.add(zebra);
    }
  }

  if (life.parking) {
    const parked: { x: number; z: number; yaw: number; paint: number }[] = [];
    for (const way of roads) {
      if (!PARKING_STREETS.has(way.tags?.highway ?? '') || way.tags?.junction === 'roundabout') continue;
      const rule = way.tags?.[PARKING_TAG];
      const points = way.nodes.filter((id) => nodes.has(id)).map(at);
      if (points.length < 2) continue;
      const { width } = roadSurface(way);
      if (rule === 'no' || rule === 'nostop') {
        // A sign at each end of the stretch, on the right-hand kerb.
        const code: StreetSignCode = rule === 'no' ? 'np' : 'nx';
        const ends: [number, number][] = [
          [0, 1],
          [points.length - 1, points.length - 2],
        ];
        for (const [i, j] of ends) {
          const dx = points[j].x - points[i].x;
          const dz = points[j].z - points[i].z;
          const len = Math.hypot(dx, dz) || 1;
          const back = Math.min(8, len / 2);
          sign(code, points[i].x + (dx / len) * back - (dz / len) * (width / 2 + 1.2), points[i].z + (dz / len) * back + (dx / len) * (width / 2 + 1.2));
        }
        continue;
      }
      // Cars along the kerb: both sides of a two-way street, the right-hand side of a one-way one.
      const sides = wayDirection(way) === 'both' ? [1, -1] : [wayDirection(way) === 'forward' ? 1 : -1];
      const kerb = width / 2 + 0.3;
      let walked = 0;
      for (let s = 0; s + 1 < points.length; s += 1) {
        const a = points[s];
        const b = points[s + 1];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        if (len < 0.5) continue;
        const dx = (b.x - a.x) / len;
        const dz = (b.z - a.z) / len;
        for (let t = PARKED_SPACING_M / 2; t < len; t += PARKED_SPACING_M) {
          const x = a.x + dx * t;
          const z = a.z + dz * t;
          const index = Math.round((walked + t) / PARKED_SPACING_M);
          if (junctions.some((j) => Math.hypot(j.x - x, j.z - z) < JUNCTION_CLEAR_M)) continue;
          if (crossings.some((c) => Math.hypot(c.p.x - x, c.p.z - z) < CROSSING_CLEAR_M)) continue;
          for (const side of sides) {
            if (hash2(way.id, index * 2 + (side > 0 ? 1 : 0)) > PARKED_SHARE) continue;
            // Right of travel in this direction: (-dz, dx) heading along (dx, dz) with z south.
            parked.push({ x: x - dz * kerb * side, z: z + dx * kerb * side, yaw: Math.atan2(dx * side, dz * side), paint: Math.floor(hash2(index, way.id) * 1000) });
          }
        }
        walked += len;
      }
    }
    if (parked.length) {
      const mesh = new THREE.InstancedMesh(art.carGeometry, new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true }), parked.length);
      mesh.name = 'parked-cars';
      const m = new THREE.Matrix4();
      const q = new THREE.Quaternion();
      const up = new THREE.Vector3(0, 1, 0);
      const one = new THREE.Vector3(1, 1, 1);
      parked.forEach((car, i) => {
        q.setFromAxisAngle(up, car.yaw);
        m.compose(new THREE.Vector3(car.x, 0, car.z), q, one);
        mesh.setMatrixAt(i, m);
        mesh.setColorAt(i, art.carPaints[car.paint % art.carPaints.length]);
      });
      mesh.castShadow = true;
      group.add(mesh);
    }
  }
  return group;
}

/** People: a body and a head, coloured by their look. */
export function createPedestrianMesh(max: number): THREE.InstancedMesh {
  const body = new THREE.CylinderGeometry(0.22, 0.28, 1.35, 8).translate(0, 0.68, 0);
  const head = new THREE.SphereGeometry(0.2, 8, 6).translate(0, 1.55, 0);
  const geometry = new THREE.BufferGeometry();
  const parts = [body.toNonIndexed(), head.toNonIndexed()];
  const positions: number[] = [];
  const normals: number[] = [];
  for (const part of parts) {
    positions.push(...(part.getAttribute('position').array as Float32Array));
    normals.push(...(part.getAttribute('normal').array as Float32Array));
  }
  body.dispose();
  head.dispose();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshLambertMaterial({ color: 0xffffff }), max);
  mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(max * 3), 3);
  mesh.count = 0;
  mesh.frustumCulled = false;
  mesh.name = 'pedestrians';
  return mesh;
}

const CLOTHES = [0xd9534f, 0x3d6fb4, 0x2f2f35, 0xe0b84a, 0x5d7f5a, 0xf4f5ef, 0x8a5a9e, 0xe07b39].map((hex) => new THREE.Color(hex));

/** Place pedestrians from a snapshot (x, z, heading, look per person). */
export function updatePedestrians(mesh: THREE.InstancedMesh, data: Float32Array, count: number, stride: number): void {
  const n = Math.min(count, mesh.instanceMatrix.count);
  const m = mesh.instanceMatrix.array as Float32Array;
  const colors = (mesh.instanceColor as THREE.InstancedBufferAttribute).array as Float32Array;
  for (let i = 0; i < n; i += 1) {
    const o = i * stride;
    const c = Math.cos(data[o + 2]);
    const s = Math.sin(data[o + 2]);
    const k = i * 16;
    m.set([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, data[o], 0.1, data[o + 1], 1], k);
    const color = CLOTHES[Math.floor(data[o + 3] * CLOTHES.length) % CLOTHES.length];
    colors[i * 3] = color.r;
    colors[i * 3 + 1] = color.g;
    colors[i * 3 + 2] = color.b;
  }
  mesh.count = n;
  mesh.instanceMatrix.needsUpdate = true;
  (mesh.instanceColor as THREE.InstancedBufferAttribute).needsUpdate = true;
}
