/**
 * Place search for choosing where to play.
 *
 * Primary: Nominatim (OpenStreetMap's geocoder). Its usage policy allows
 * at most one request per second and no search-as-you-type, so searches run
 * only when the player submits. Fallback: Photon (Komoot), also OSM-based.
 */

export interface Place {
  name: string;
  /** Second line: region, country. */
  detail: string;
  lat: number;
  lon: number;
}

const NOMINATIM = 'https://nominatim.openstreetmap.org';
const PHOTON = 'https://photon.komoot.io/api/';
const TIMEOUT_MS = 10_000;
const MIN_INTERVAL_MS = 1100;

let lastNominatimRequest = 0;

async function fetchJson<T>(url: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function nominatimThrottle(): Promise<void> {
  const wait = lastNominatimRequest + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) {
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  lastNominatimRequest = Date.now();
}

interface NominatimResult {
  name?: string;
  display_name: string;
  lat: string;
  lon: string;
}

function splitDisplayName(result: NominatimResult): { name: string; detail: string } {
  const parts = result.display_name.split(',').map((part) => part.trim());
  const name = result.name || parts[0] || result.display_name;
  const rest = parts.filter((part) => part !== name);
  // Keep it short: the last few parts are usually county, region, postcode, country.
  return { name, detail: rest.slice(-3).join(', ') };
}

async function searchNominatim(query: string, language: string): Promise<Place[]> {
  await nominatimThrottle();
  const params = new URLSearchParams({ q: query, format: 'jsonv2', limit: '8', 'accept-language': language });
  const results = await fetchJson<NominatimResult[]>(`${NOMINATIM}/search?${params}`);
  return results.map((result) => ({
    ...splitDisplayName(result),
    lat: Number(result.lat),
    lon: Number(result.lon),
  }));
}

interface PhotonResponse {
  features: {
    geometry: { coordinates: [number, number] };
    properties: { name?: string; city?: string; state?: string; country?: string; street?: string };
  }[];
}

async function searchPhoton(query: string, language: string): Promise<Place[]> {
  const params = new URLSearchParams({ q: query, limit: '8' });
  if (['en', 'de', 'fr', 'it'].includes(language)) params.set('lang', language);
  const response = await fetchJson<PhotonResponse>(`${PHOTON}?${params}`);
  return response.features.map((feature) => {
    const p = feature.properties;
    const name = p.name ?? p.street ?? p.city ?? query;
    return {
      name,
      detail: [p.city !== name ? p.city : undefined, p.state, p.country].filter(Boolean).join(', '),
      lat: feature.geometry.coordinates[1],
      lon: feature.geometry.coordinates[0],
    };
  });
}

export async function searchPlaces(query: string): Promise<Place[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) {
    return [];
  }
  const language = (navigator.language || 'en').split('-')[0];
  try {
    return await searchNominatim(trimmed, language);
  } catch (error) {
    console.warn('Nominatim search failed; trying Photon.', error);
    return searchPhoton(trimmed, language);
  }
}

/** Best-effort place name for coordinates (used after "Use my location"). */
export async function reverseGeocode(lat: number, lon: number): Promise<string | null> {
  try {
    await nominatimThrottle();
    const params = new URLSearchParams({ lat: String(lat), lon: String(lon), format: 'jsonv2', zoom: '14' });
    const result = await fetchJson<NominatimResult>(`${NOMINATIM}/reverse?${params}`);
    return splitDisplayName(result).name;
  } catch {
    return null;
  }
}

export function currentPosition(): Promise<{ lat: number; lon: number }> {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(new Error('This browser cannot share its location.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => resolve({ lat: position.coords.latitude, lon: position.coords.longitude }),
      (error) =>
        reject(new Error(error.code === error.PERMISSION_DENIED ? 'Location permission was denied.' : 'Could not get your location.')),
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 600_000 },
    );
  });
}
