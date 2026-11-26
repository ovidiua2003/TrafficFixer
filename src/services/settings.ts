import { asDifficulty, type Difficulty } from '../game/rules';
import type { TownLife } from '../types/graph';

export type GraphicsQuality = 'low' | 'high';

export interface Settings {
  vehicleCount: number;
  graphics: GraphicsQuality;
  sound: boolean;
  /** Last difficulty picked for a new game. */
  difficulty: Difficulty;
  /** Last town life options picked for a new game (both off by default). */
  life: TownLife;
}

export const VEHICLE_COUNT_OPTIONS = [50, 150, 300, 600] as const;

const STORAGE_KEY = 'trafficfixer.settings';
const DEFAULTS: Settings = { vehicleCount: 150, graphics: 'high', sound: true, difficulty: 'normal', life: {} };

/** Settings live in localStorage: a per-player convenience, so failure just means defaults. */
export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<Settings>;
    return {
      vehicleCount: VEHICLE_COUNT_OPTIONS.includes(parsed.vehicleCount as (typeof VEHICLE_COUNT_OPTIONS)[number])
        ? (parsed.vehicleCount as number)
        : DEFAULTS.vehicleCount,
      graphics: parsed.graphics === 'low' ? 'low' : 'high',
      sound: parsed.sound !== false,
      difficulty: asDifficulty(parsed.difficulty),
      life: { parking: parsed.life?.parking === true, pedestrians: parsed.life?.pedestrians === true },
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(settings: Settings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Storage blocked (private mode etc.): settings last for this session only.
  }
}
