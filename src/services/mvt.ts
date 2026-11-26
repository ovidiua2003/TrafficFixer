/**
 * Minimal Mapbox Vector Tile (MVT v2) decoder.
 * Spec: https://github.com/mapbox/vector-tile-spec/tree/master/2.1
 *
 * Only what the game needs: layer names, feature properties, and geometry
 * as rings/lines of tile-space integer points. No dependencies.
 */

export type MvtValue = string | number | boolean;

export interface MvtPoint {
  x: number;
  y: number;
}

export interface MvtFeature {
  id?: number;
  /** 1 = point, 2 = line, 3 = polygon */
  type: number;
  properties: Record<string, MvtValue>;
  /** Lines: one array per line part. Polygons: one array per ring (closed implicitly). */
  geometry: MvtPoint[][];
}

export interface MvtLayer {
  name: string;
  extent: number;
  features: MvtFeature[];
}

class Reader {
  pos = 0;
  constructor(private readonly buf: Uint8Array, public end = buf.length) {}

  varint(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      const byte = this.buf[this.pos++];
      // Multiply instead of shifting so values above 2^31 stay correct.
      result += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return result;
      shift += 7;
      if (shift > 63) throw new Error('MVT: varint too long');
    }
  }

  svarint(): number {
    const n = this.varint();
    return n % 2 === 1 ? (n + 1) / -2 : n / 2;
  }

  bytes(): Uint8Array {
    const length = this.varint();
    const start = this.pos;
    this.pos += length;
    return this.buf.subarray(start, start + length);
  }

  string(): string {
    return new TextDecoder().decode(this.bytes());
  }

  float(): number {
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4);
    this.pos += 4;
    return view.getFloat32(0, true);
  }

  double(): number {
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
    this.pos += 8;
    return view.getFloat64(0, true);
  }

  /** Packed repeated uint32. */
  packed(): number[] {
    const end = this.varint() + this.pos;
    const values: number[] = [];
    while (this.pos < end) values.push(this.varint());
    return values;
  }

  skip(wireType: number): void {
    switch (wireType) {
      case 0:
        this.varint();
        break;
      case 1:
        this.pos += 8;
        break;
      case 2:
        this.pos += this.varint();
        break;
      case 5:
        this.pos += 4;
        break;
      default:
        throw new Error(`MVT: unsupported wire type ${wireType}`);
    }
  }

  /** Iterate fields of the message in [pos, end). */
  *fields(): Generator<{ field: number; wireType: number }> {
    while (this.pos < this.end) {
      const tag = this.varint();
      yield { field: Math.floor(tag / 8), wireType: tag & 0x7 };
    }
  }
}

function readValue(bytes: Uint8Array): MvtValue {
  const r = new Reader(bytes);
  let value: MvtValue = '';
  for (const { field, wireType } of r.fields()) {
    switch (field) {
      case 1:
        value = r.string();
        break;
      case 2:
        value = r.float();
        break;
      case 3:
        value = r.double();
        break;
      case 4: // int64
      case 5: // uint64
        value = r.varint();
        break;
      case 6:
        value = r.svarint();
        break;
      case 7:
        value = r.varint() !== 0;
        break;
      default:
        r.skip(wireType);
    }
  }
  return value;
}

function decodeGeometry(commands: number[]): MvtPoint[][] {
  const parts: MvtPoint[][] = [];
  let current: MvtPoint[] | null = null;
  let x = 0;
  let y = 0;
  let i = 0;
  const zigzag = (n: number): number => (n % 2 === 1 ? (n + 1) / -2 : n / 2);

  while (i < commands.length) {
    const command = commands[i] & 0x7;
    const count = commands[i] >>> 3;
    i += 1;
    if (command === 1 || command === 2) {
      for (let c = 0; c < count; c += 1) {
        x += zigzag(commands[i]);
        y += zigzag(commands[i + 1]);
        i += 2;
        if (command === 1) {
          current = [];
          parts.push(current);
        }
        current?.push({ x, y });
      }
    } else if (command === 7) {
      // ClosePath: rings are treated as closed implicitly.
    } else {
      throw new Error(`MVT: unknown geometry command ${command}`);
    }
  }
  return parts;
}

function readLayer(bytes: Uint8Array): MvtLayer {
  const r = new Reader(bytes);
  let name = '';
  let extent = 4096;
  const keys: string[] = [];
  const values: MvtValue[] = [];
  const rawFeatures: Uint8Array[] = [];

  for (const { field, wireType } of r.fields()) {
    if (field === 1) name = r.string();
    else if (field === 2) rawFeatures.push(r.bytes());
    else if (field === 3) keys.push(r.string());
    else if (field === 4) values.push(readValue(r.bytes()));
    else if (field === 5) extent = r.varint();
    else r.skip(wireType);
  }

  const features = rawFeatures.map((featureBytes): MvtFeature => {
    const f = new Reader(featureBytes);
    const feature: MvtFeature = { type: 0, properties: {}, geometry: [] };
    for (const { field, wireType } of f.fields()) {
      if (field === 1) {
        feature.id = f.varint();
      } else if (field === 2) {
        const tags = f.packed();
        for (let t = 0; t + 1 < tags.length; t += 2) {
          const key = keys[tags[t]];
          const value = values[tags[t + 1]];
          if (key !== undefined && value !== undefined) feature.properties[key] = value;
        }
      } else if (field === 3) {
        feature.type = f.varint();
      } else if (field === 4) {
        feature.geometry = decodeGeometry(f.packed());
      } else {
        f.skip(wireType);
      }
    }
    return feature;
  });

  return { name, extent, features };
}

/** Decode a whole tile into its layers, keyed by name. Optionally only the named layers. */
export function decodeTile(data: Uint8Array, only?: ReadonlySet<string>): Map<string, MvtLayer> {
  const r = new Reader(data);
  const layers = new Map<string, MvtLayer>();
  for (const { field, wireType } of r.fields()) {
    if (field !== 3) {
      r.skip(wireType);
      continue;
    }
    const bytes = r.bytes();
    if (only) {
      // Peek at the name before decoding the whole layer.
      const peek = new Reader(bytes);
      let name = '';
      for (const { field: f, wireType: w } of peek.fields()) {
        if (f === 1) {
          name = peek.string();
          break;
        }
        peek.skip(w);
      }
      if (!only.has(name)) continue;
    }
    const layer = readLayer(bytes);
    layers.set(layer.name, layer);
  }
  return layers;
}
