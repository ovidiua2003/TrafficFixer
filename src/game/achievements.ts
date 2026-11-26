/** Achievements kept in this browser across games. */

export interface Achievement {
  id: string;
  label: string;
  hint: string;
}

export const ACHIEVEMENTS: Achievement[] = [
  { id: 'first-star', label: 'First fix', hint: 'Earn your first star.' },
  { id: 'three-stars', label: 'Town fixed', hint: 'Earn all three stars in a town.' },
  { id: 'all-goals', label: 'Overachiever', hint: 'Meet all four bonus goals in one game.' },
  { id: 'thrifty', label: 'Shoestring', hint: 'Three stars spending less than 25k.' },
  { id: 'lights-out', label: 'Lights out', hint: 'Earn a star after taking out a set of traffic lights.' },
  { id: 'retimer', label: 'Green wave', hint: 'Retime a set of traffic lights.' },
  { id: 'daily', label: 'Daily driver', hint: 'Earn a star in a daily challenge.' },
  { id: 'streak', label: 'Commuter', hint: 'Earn a star in the daily challenge three days running.' },
  { id: 'globetrotter', label: 'Globetrotter', hint: 'Play in three different towns.' },
  { id: 'sharer', label: 'Show and tell', hint: 'Share a fix with a link.' },
];

const STORE_KEY = 'trafficfixer.achievements';
const TOWNS_KEY = 'trafficfixer.towns';

function read<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? 'null') as T) ?? fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Not remembered; not worth interrupting the game for.
  }
}

/** Unlock times by achievement id. */
export function unlockedAchievements(): Record<string, number> {
  return read<Record<string, number>>(STORE_KEY, {});
}

/** Returns the achievement if it was newly unlocked. */
export function unlockAchievement(id: string): Achievement | null {
  const all = unlockedAchievements();
  if (all[id]) return null;
  all[id] = Date.now();
  write(STORE_KEY, all);
  return ACHIEVEMENTS.find((a) => a.id === id) ?? null;
}

/** Remember a town played (rounded position); returns how many different towns so far. */
export function recordTownPlayed(lat: number, lon: number): number {
  const towns = new Set(read<string[]>(TOWNS_KEY, []));
  towns.add(`${lat.toFixed(2)},${lon.toFixed(2)}`);
  write(TOWNS_KEY, [...towns]);
  return towns.size;
}
