export interface BoundingBox {
  minLat: number;
  minLon: number;
  maxLat: number;
  maxLon: number;
}

export interface TagMap {
  [key: string]: string | undefined;
}

export interface RawNode {
  type: 'node';
  id: number;
  lat: number;
  lon: number;
  tags?: TagMap;
}

export interface RawWay {
  type: 'way';
  id: number;
  nodes: number[];
  tags?: TagMap;
}

export type RawElement = RawNode | RawWay;

/** A town's map: roads and buildings as OSM-style nodes and ways, built from vector tiles. */
export interface MapData {
  bbox: BoundingBox;
  nodes: RawNode[];
  ways: RawWay[];
  rawElements: RawElement[];
}
