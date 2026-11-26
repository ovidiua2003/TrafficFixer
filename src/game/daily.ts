/**
 * Daily challenge: the same town, cars and trips for everyone on a given
 * (UTC) day, picked from a list of towns with interesting street layouts.
 */
import type { GameLocation } from '../services/saveGame';

export const DAILY_TOWNS: GameLocation[] = [
  { name: 'Delft, Netherlands', lat: 52.0116, lon: 4.3571, sizeM: 1500 },
  { name: 'Lucca, Italy', lat: 43.8429, lon: 10.5027, sizeM: 1500 },
  { name: 'Savannah, United States', lat: 32.0790, lon: -81.0920, sizeM: 1500 },
  { name: 'Sibiu, Romania', lat: 45.7983, lon: 24.1256, sizeM: 1500 },
  { name: 'Annecy, France', lat: 45.8992, lon: 6.1294, sizeM: 1500 },
  { name: 'Kanazawa, Japan', lat: 36.5613, lon: 136.6562, sizeM: 1500 },
  { name: 'Hobart, Australia', lat: -42.8821, lon: 147.3272, sizeM: 1500 },
  { name: 'Galway, Ireland', lat: 53.2730, lon: -9.0530, sizeM: 1500 },
  { name: 'Boulder, United States', lat: 40.0160, lon: -105.2790, sizeM: 1500 },
  { name: 'Freiburg, Germany', lat: 47.9960, lon: 7.8494, sizeM: 1500 },
  { name: 'Cusco, Peru', lat: -13.5200, lon: -71.9750, sizeM: 1500 },
  { name: 'Bruges, Belgium', lat: 51.2093, lon: 3.2247, sizeM: 1500 },
  { name: 'Nelson, New Zealand', lat: -41.2730, lon: 173.2840, sizeM: 1500 },
  { name: 'Tartu, Estonia', lat: 58.3780, lon: 26.7290, sizeM: 1500 },
  { name: 'Pucioasa, Romania', lat: 45.0750, lon: 25.4350, sizeM: 1500 },
];

export const DAILY_VEHICLES = 300;

function hashString(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export interface DailyChallenge {
  key: string;
  location: GameLocation;
  seed: number;
}

export function dailyChallenge(date = new Date()): DailyChallenge {
  const key = date.toISOString().slice(0, 10);
  const hash = hashString(key);
  return { key, location: DAILY_TOWNS[hash % DAILY_TOWNS.length], seed: hash };
}

const STORE_KEY = 'trafficfixer.daily';

export interface DailyResult {
  stars: number;
  score: number;
}

export function dailyResults(): Record<string, DailyResult> {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') as Record<string, DailyResult>;
  } catch {
    return {};
  }
}

export function recordDaily(key: string, result: DailyResult): void {
  const all = dailyResults();
  const best = all[key];
  if (best && best.score >= result.score) return;
  all[key] = result;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(all));
  } catch {
    // Storage full or blocked: the result just isn't remembered.
  }
}

/** Days in a row, ending today or yesterday, with at least one star. */
export function dailyStreak(today = new Date()): number {
  const all = dailyResults();
  let streak = 0;
  const day = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  if (!(all[day.toISOString().slice(0, 10)]?.stars > 0)) day.setUTCDate(day.getUTCDate() - 1);
  while (all[day.toISOString().slice(0, 10)]?.stars > 0) {
    streak += 1;
    day.setUTCDate(day.getUTCDate() - 1);
  }
  return streak;
}
