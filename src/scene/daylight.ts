/**
 * Lighting through the day, keyed to the game clock. Plain numbers so it can
 * be tested; main.ts applies them to the lights, fog and the CSS sky.
 * Nights stay readable: it's a game about watching traffic, not a dark-mode demo.
 */

export interface Daylight {
  /** Direction towards the sun (or moon), normalised, y up. */
  sun: [number, number, number];
  sunColor: number;
  sunIntensity: number;
  skyColor: number;
  groundColor: number;
  hemiIntensity: number;
  skyTop: number;
  skyBottom: number;
  /** 0 by day, 1 at full night. */
  night: number;
}

type Key = { h: number; sunColor: number; sunI: number; sky: number; ground: number; hemiI: number; top: number; bottom: number; night: number };

// Hours of the day with their look; values in between are blended.
const KEYS: Key[] = [
  { h: 0, sunColor: 0x9fb4e0, sunI: 0.35, sky: 0x7486ad, ground: 0x4a4d58, hemiI: 1.35, top: 0x1b2438, bottom: 0x3a4766, night: 1 },
  { h: 5, sunColor: 0x9fb4e0, sunI: 0.35, sky: 0x7486ad, ground: 0x4a4d58, hemiI: 1.35, top: 0x1d2740, bottom: 0x4a5878, night: 1 },
  { h: 6.5, sunColor: 0xffb98a, sunI: 1.3, sky: 0xc9cfe4, ground: 0x9a8f86, hemiI: 1.2, top: 0x7f9cc4, bottom: 0xf3c9a8, night: 0.25 },
  { h: 8, sunColor: 0xfff1dc, sunI: 2.1, sky: 0xdde8f4, ground: 0xbab49e, hemiI: 1.5, top: 0xa7c3dc, bottom: 0xe6ecee, night: 0 },
  { h: 17, sunColor: 0xfff1dc, sunI: 2.1, sky: 0xdde8f4, ground: 0xbab49e, hemiI: 1.5, top: 0xa7c3dc, bottom: 0xe6ecee, night: 0 },
  { h: 19, sunColor: 0xffa56b, sunI: 1.4, sky: 0xd4c4d8, ground: 0x9c8a7c, hemiI: 1.2, top: 0x6f86b8, bottom: 0xf2b48c, night: 0.3 },
  { h: 20.5, sunColor: 0x9fb4e0, sunI: 0.4, sky: 0x7689b0, ground: 0x4c4f5a, hemiI: 1.35, top: 0x232d47, bottom: 0x4b5677, night: 0.9 },
  { h: 24, sunColor: 0x9fb4e0, sunI: 0.35, sky: 0x7486ad, ground: 0x4a4d58, hemiI: 1.35, top: 0x1b2438, bottom: 0x3a4766, night: 1 },
];

function mixColor(a: number, b: number, t: number): number {
  const ch = (c: number, s: number) => (c >> s) & 255;
  let out = 0;
  for (const s of [16, 8, 0]) out |= Math.round(ch(a, s) + (ch(b, s) - ch(a, s)) * t) << s;
  return out;
}

export function daylightAt(hour: number): Daylight {
  const h = ((hour % 24) + 24) % 24;
  let i = 0;
  while (i < KEYS.length - 2 && KEYS[i + 1].h <= h) i += 1;
  const a = KEYS[i];
  const b = KEYS[i + 1];
  const t = (h - a.h) / (b.h - a.h || 1);
  const lerp = (x: number, y: number) => x + (y - x) * t;

  // The sun rises in the east (+x), is south at noon (+z is south), sets in the west.
  // At night the same maths places a moon opposite, kept high enough for soft shadows.
  const dayAngle = ((h - 6) / 12) * Math.PI; // 0 at 06:00, PI at 18:00
  const isDay = h >= 6 && h <= 18;
  const angle = isDay ? dayAngle : dayAngle - Math.PI;
  const elevation = Math.max(0.35, Math.sin(angle)) * (isDay ? 1 : 0.8);
  const x = Math.cos(angle);
  const z = 0.55;
  const len = Math.hypot(x, elevation, z);

  return {
    sun: [x / len, elevation / len, z / len],
    sunColor: mixColor(a.sunColor, b.sunColor, t),
    sunIntensity: lerp(a.sunI, b.sunI),
    skyColor: mixColor(a.sky, b.sky, t),
    groundColor: mixColor(a.ground, b.ground, t),
    hemiIntensity: lerp(a.hemiI, b.hemiI),
    skyTop: mixColor(a.top, b.top, t),
    skyBottom: mixColor(a.bottom, b.bottom, t),
    night: lerp(a.night, b.night),
  };
}

export const hex = (color: number): string => `#${color.toString(16).padStart(6, '0')}`;
