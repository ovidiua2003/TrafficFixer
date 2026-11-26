/**
 * Plain names for OpenStreetMap road classes ("secondary", "trunk"...),
 * so players see what a road is like rather than map jargon.
 */
const NAMES: Record<string, string> = {
  motorway: 'Motorway',
  trunk: 'Major road',
  primary: 'Main road',
  secondary: 'Main road',
  tertiary: 'Through road',
  unclassified: 'Minor road',
  residential: 'Residential street',
  living_street: 'Shared street',
  service: 'Service road',
  road: 'Road',
};

export function roadKindName(highway: string | undefined): string {
  if (!highway) return 'Road';
  if (highway.endsWith('_link')) return 'Slip road';
  return NAMES[highway] ?? 'Road';
}
