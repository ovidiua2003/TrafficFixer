import type { BoundingBox } from '../types/osm';

/**
 * Single source of truth for geo <-> world coordinates.
 *
 * World frame (meters):
 *   origin = centre of the bbox
 *   +X = east, -Z = north, +Y = up
 *
 * Keeping the origin at the map centre keeps float32 values small (no jitter),
 * and makes the map read correctly from a camera looking north (down -Z).
 */
export interface LocalPoint {
  x: number;
  z: number;
}

export interface GeoPoint {
  lat: number;
  lon: number;
}

const METERS_PER_DEGREE_LAT = 111_320;

export interface Projection {
  readonly originLat: number;
  readonly originLon: number;
  toLocal(lat: number, lon: number): LocalPoint;
  toGeo(x: number, z: number): GeoPoint;
}

export function createProjection(bbox: BoundingBox): Projection {
  const originLat = (bbox.minLat + bbox.maxLat) / 2;
  const originLon = (bbox.minLon + bbox.maxLon) / 2;
  const metersPerLon = METERS_PER_DEGREE_LAT * Math.cos((originLat * Math.PI) / 180);

  return {
    originLat,
    originLon,
    toLocal(lat: number, lon: number): LocalPoint {
      return {
        x: (lon - originLon) * metersPerLon,
        z: -(lat - originLat) * METERS_PER_DEGREE_LAT,
      };
    },
    toGeo(x: number, z: number): GeoPoint {
      return {
        lat: originLat - z / METERS_PER_DEGREE_LAT,
        lon: originLon + x / metersPerLon,
      };
    },
  };
}

/** Width (east-west) and depth (north-south) of a bbox in meters. */
export function bboxSizeMeters(bbox: BoundingBox): { width: number; depth: number } {
  const projection = createProjection(bbox);
  const sw = projection.toLocal(bbox.minLat, bbox.minLon);
  const ne = projection.toLocal(bbox.maxLat, bbox.maxLon);
  return { width: Math.abs(ne.x - sw.x), depth: Math.abs(ne.z - sw.z) };
}
