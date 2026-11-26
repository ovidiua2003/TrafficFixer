/**
 * Traffic signs on the roads entering a junction.
 *
 * A junction's signs live in one node tag, one entry per road ("arm"),
 * located by the arm's compass bearing from the junction rather than by way
 * ids, which change as roads are edited and differ between map downloads:
 *
 *   trafficfixer:signs = "0:gw,nl|90:st"   (north arm: give way + no left turn; east arm: stop)
 *
 * Signs on an arm apply to traffic arriving from that road, except "no
 * entry", which forbids driving into it.
 */

export const SIGNS_TAG = 'trafficfixer:signs';

export type SignCode = 'gw' | 'st' | 'nl' | 'nr' | 'ns' | 'nu' | 'ne' | 'os' | 'or' | 'ra' | 'sr';

export const SIGN_CODES: SignCode[] = ['gw', 'st', 'nl', 'nr', 'ns', 'nu', 'ne', 'os', 'or', 'ra', 'sr'];

export const SIGN_NAMES: Record<SignCode, string> = {
  gw: 'Give way',
  st: 'Stop',
  nl: 'No left turn',
  nr: 'No right turn',
  ns: 'No straight on',
  nu: 'No U-turn',
  ne: 'No entry',
  os: 'Straight ahead only',
  or: 'Turn right',
  ra: 'Turn right ahead',
  sr: 'Straight ahead or right',
};

/** Bit flags, as the engine stores them per approach. */
export const SIGN_BITS: Record<SignCode, number> = { gw: 1, st: 2, nl: 4, nr: 8, ns: 16, nu: 32, ne: 64, os: 128, or: 256, ra: 512, sr: 1024 };

/** Blue "must go this way" signs: the turns each one allows (several signs allow any of their turns). */
export const MANDATORY_BITS = SIGN_BITS.os | SIGN_BITS.or | SIGN_BITS.ra | SIGN_BITS.sr;

/** Signs on a road section, not at a junction: parking rules, and the sign at a pedestrian crossing. */
export type StreetSignCode = 'np' | 'nx' | 'pc';
export const STREET_SIGN_NAMES: Record<StreetSignCode, string> = { np: 'No parking', nx: 'No stopping', pc: 'Pedestrian crossing' };

/** Way tag: 'no' (no parking) or 'nostop' (no stopping); absent where parking is allowed. */
export const PARKING_TAG = 'trafficfixer:parking';
export type ParkingRule = 'yes' | 'no' | 'nostop';
/** Node tag on a pedestrian crossing: 'zebra' (cars give way) or 'signals' (lights for pedestrians). */
export const CROSSING_TAG = 'trafficfixer:crossing';
export type CrossingKind = 'zebra' | 'signals';

export interface ArmSigns {
  /** Degrees clockwise from north, of the road leaving the junction. */
  bearing: number;
  signs: SignCode[];
}

/** Arms closer than this (degrees) count as the same road. */
export const ARM_MATCH_DEG = 30;

export function parseSigns(tag: string | undefined): ArmSigns[] {
  if (!tag) return [];
  const arms: ArmSigns[] = [];
  for (const part of tag.split('|')) {
    const [b, codes] = part.split(':');
    const bearing = Number.parseFloat(b);
    if (!Number.isFinite(bearing) || !codes) continue;
    const signs = codes.split(',').filter((c): c is SignCode => (SIGN_CODES as string[]).includes(c));
    if (signs.length) arms.push({ bearing: normaliseBearing(bearing), signs: tidy(signs) });
  }
  return arms;
}

export function formatSigns(arms: ArmSigns[]): string | null {
  const parts = arms.filter((a) => a.signs.length).map((a) => `${Math.round(normaliseBearing(a.bearing))}:${tidy(a.signs).join(',')}`);
  return parts.length ? parts.join('|') : null;
}

/** Sorted, unique, and give way / stop are exclusive (stop wins). */
function tidy(signs: SignCode[]): SignCode[] {
  const set = new Set(signs);
  if (set.has('st')) set.delete('gw');
  return SIGN_CODES.filter((c) => set.has(c));
}

export function normaliseBearing(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

export function bearingDiff(a: number, b: number): number {
  const d = Math.abs(normaliseBearing(a) - normaliseBearing(b));
  return d > 180 ? 360 - d : d;
}

/** Compass bearing of a direction in the local frame (+x east, +z south). */
export function bearingOf(dx: number, dz: number): number {
  return normaliseBearing((Math.atan2(dx, -dz) * 180) / Math.PI);
}

/** Signs on the arm at `bearing` (nearest within ARM_MATCH_DEG), or none. */
export function signsAt(arms: ArmSigns[], bearing: number): SignCode[] {
  let best: ArmSigns | null = null;
  for (const arm of arms) {
    if (bearingDiff(arm.bearing, bearing) <= ARM_MATCH_DEG && (!best || bearingDiff(arm.bearing, bearing) < bearingDiff(best.bearing, bearing))) best = arm;
  }
  return best ? best.signs : [];
}

/** Replace the signs on one arm. */
export function withArmSigns(arms: ArmSigns[], bearing: number, signs: SignCode[]): ArmSigns[] {
  const rest = arms.filter((a) => bearingDiff(a.bearing, bearing) > ARM_MATCH_DEG);
  return signs.length ? [...rest, { bearing: normaliseBearing(bearing), signs: tidy(signs) }].sort((a, b) => a.bearing - b.bearing) : rest;
}

export type Turn = 'left' | 'right' | 'straight' | 'uturn';

/**
 * Classify a move from travel direction (inX, inZ) to (outX, outZ), unit
 * vectors in the local frame (+x east, +z south): a positive cross product
 * is a right turn there (heading north, then east).
 */
export function classifyTurn(inX: number, inZ: number, outX: number, outZ: number): Turn {
  const dot = inX * outX + inZ * outZ;
  const cross = inX * outZ - inZ * outX;
  const angle = (Math.atan2(cross, dot) * 180) / Math.PI;
  if (Math.abs(angle) <= 35) return 'straight';
  if (Math.abs(angle) >= 155) return 'uturn';
  return angle > 0 ? 'right' : 'left';
}

/** Bit of the sign that forbids a turn. */
export const TURN_BAN_BIT: Record<Turn, number> = { left: SIGN_BITS.nl, right: SIGN_BITS.nr, straight: SIGN_BITS.ns, uturn: SIGN_BITS.nu };

/** The mandatory signs that allow a turn. */
export const TURN_ALLOW_BITS: Record<Turn, number> = {
  left: 0,
  right: SIGN_BITS.or | SIGN_BITS.ra | SIGN_BITS.sr,
  straight: SIGN_BITS.os | SIGN_BITS.sr,
  uturn: 0,
};

/** May traffic with these signs make this turn? (bans forbid one turn; blue signs allow only theirs) */
export function turnPermitted(bits: number, turn: Turn): boolean {
  if (bits & TURN_BAN_BIT[turn]) return false;
  if (bits & MANDATORY_BITS) return (bits & TURN_ALLOW_BITS[turn]) !== 0;
  return true;
}

export function compassName(bearing: number): string {
  const names = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  return names[Math.round(normaliseBearing(bearing) / 45) % 8];
}
