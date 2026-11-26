import type { TownLife } from '../types/graph';
import type { Difficulty } from '../game/rules';
import type { EditOp } from '../game/edits';
import type { TrafficMetrics } from '../types/graph';
import type { MapData } from '../types/osm';

/**
 * One autosave slot in IndexedDB. Map data for a 2 x 2 km area can be a few
 * MB, which is too much for localStorage.
 */

export interface GameLocation {
  name: string;
  lat: number;
  lon: number;
  sizeM: number;
}

/** Everything needed to score a game fairly: same seed, same fleet, same trip places. */
export interface GameScoring {
  seed: number;
  vehicleCount: number;
  places: Float32Array;
  baseline: TrafficMetrics | null;
  lastTest: TrafficMetrics | null;
  bestTest: TrafficMetrics | null;
  /**
   * How the scoring run is split: parallel runs with seeds seed, seed+1, ...
   * Missing in older saves, which used one run with a 240 s warm-up.
   */
  runs?: number;
  /** Bonus goals achieved in this game. */
  goals?: string[];
  /** Buildings knocked down so far (the "nothing knocked down" goal). */
  demolished?: number;
  /** Free play (default), today's daily challenge, or a fix opened from a share link. */
  mode?: 'free' | 'daily' | 'shared';
  /** UTC date of the daily challenge, e.g. 2026-11-24. */
  dailyKey?: string;
  /** For shared fixes: the sharer's best score. */
  sharedScore?: number;
  /** Easy, normal, hard or sandbox. Missing (older saves) = normal. */
  difficulty?: Difficulty;
  /** Parked cars and pedestrians, if this game has them. */
  life?: TownLife;
}

export interface SavedGame {
  version: 1;
  savedAt: number;
  location: GameLocation;
  sourceLabel: string;
  data: MapData;
  budgetSpent: number;
  /** Added with the traffic engine; older saves get it measured on load. */
  scoring?: GameScoring;
  /** The edits made so far, for share links (older saves have none). */
  ops?: EditOp[];
  /** Simulated seconds on the game clock. */
  simTime?: number;
}

/** What the start screen shows without loading the whole save. */
export interface SaveSummary {
  savedAt: number;
  locationName: string;
}

const DB_NAME = 'trafficfixer';
const STORE = 'saves';
const SLOT = 'autosave';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB unavailable'));
  });
}

function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const request = action(tx.objectStore(STORE));
        tx.oncomplete = () => {
          db.close();
          resolve(request.result);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error('Save failed'));
        };
      }),
  );
}

export async function writeSave(save: SavedGame): Promise<void> {
  await run('readwrite', (store) => store.put(save, SLOT));
}

export async function readSave(): Promise<SavedGame | null> {
  try {
    const save = await run<SavedGame | undefined>('readonly', (store) => store.get(SLOT) as IDBRequest<SavedGame | undefined>);
    return save?.version === 1 ? save : null;
  } catch {
    return null;
  }
}

export async function readSaveSummary(): Promise<SaveSummary | null> {
  const save = await readSave();
  return save ? { savedAt: save.savedAt, locationName: save.location.name } : null;
}
