import { env } from '../config/env';
import { logger } from '../utils/logger';

/** Great-circle distance in metres. */
export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

const UA = 'AxoraBot/2.0 (AI assistant; reverse geocoding for user-initiated "near me" requests)';
const placeCache = new Map<string, string | null>();

/**
 * Coordinates -> a readable area name using OpenStreetMap Nominatim (free; usage policy asks for a
 * User-Agent and low volume, so results are cached by ~100 m cell). Coordinates are never logged.
 */
export async function reverseGeocode(lat: number, lon: number, signal?: AbortSignal): Promise<string | undefined> {
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  if (placeCache.has(key)) return placeCache.get(key) ?? undefined;
  try {
    const url = `${env.GEO_NOMINATIM_URL}/reverse?format=jsonv2&zoom=16&addressdetails=1&accept-language=en&lat=${lat}&lon=${lon}`;
    const timeout = AbortSignal.timeout(8000);
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!res.ok) throw new Error(`Nominatim ${res.status}`);
    const data = (await res.json()) as { address?: Record<string, string>; display_name?: string };
    const a = data.address ?? {};
    const local = a.suburb ?? a.neighbourhood ?? a.quarter ?? a.village ?? a.hamlet;
    const city = a.city ?? a.town ?? a.municipality ?? a.county ?? a.state_district;
    const parts = [local, city, a.state, a.country].filter((v, i, arr): v is string => !!v && arr.indexOf(v) === i);
    const label = parts.length > 0 ? parts.join(', ') : undefined;
    placeCache.set(key, label ?? null);
    if (placeCache.size > 500) placeCache.delete(placeCache.keys().next().value!);
    return label;
  } catch (error) {
    logger.warn({ message: (error as Error).message }, 'Reverse geocoding failed (continuing without a place name)');
    return undefined;
  }
}

export interface NearbyPlace {
  name: string;
  type: string;
  cuisine?: string;
  distance_m: number;
  address?: string;
  opening_hours?: string;
  phone?: string;
  website?: string;
  maps_url: string;
}

/** What users ask for -> OpenStreetMap tag filters. */
export const CATEGORIES: Record<string, string[]> = {
  restaurant: ['["amenity"~"^(restaurant|fast_food|food_court)$"]'],
  cafe: ['["amenity"="cafe"]'],
  bar: ['["amenity"~"^(bar|pub)$"]'],
  food: ['["amenity"~"^(restaurant|fast_food|cafe|food_court|ice_cream)$"]'],
  bakery: ['["shop"="bakery"]'],
  pharmacy: ['["amenity"="pharmacy"]'],
  hospital: ['["amenity"~"^(hospital|clinic|doctors)$"]'],
  atm: ['["amenity"~"^(atm|bank)$"]'],
  fuel: ['["amenity"="fuel"]'],
  supermarket: ['["shop"~"^(supermarket|convenience|mall)$"]'],
  hotel: ['["tourism"~"^(hotel|guest_house|hostel)$"]'],
  park: ['["leisure"~"^(park|garden)$"]'],
  gym: ['["leisure"="fitness_centre"]'],
  cinema: ['["amenity"="cinema"]'],
  tourist: ['["tourism"~"^(attraction|museum|viewpoint|gallery)$"]'],
  transit: ['["public_transport"="station"]', '["railway"="station"]', '["highway"="bus_stop"]'],
};

export function buildOverpassQuery(category: string, lat: number, lon: number, radius: number): string {
  const filters = CATEGORIES[category] ?? CATEGORIES.food!;
  const parts = filters.map((f) => `nwr${f}["name"](around:${radius},${lat},${lon});`).join('');
  return `[out:json][timeout:12];(${parts});out center 60;`;
}

export function parseOverpass(
  elements: Array<{ lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }>,
  lat: number,
  lon: number,
  limit = 12
): NearbyPlace[] {
  const seen = new Set<string>();
  const out: NearbyPlace[] = [];
  for (const el of elements) {
    const t = el.tags ?? {};
    const pLat = el.lat ?? el.center?.lat;
    const pLon = el.lon ?? el.center?.lon;
    if (!t.name || pLat === undefined || pLon === undefined) continue;
    const dedupe = `${t.name.toLowerCase()}|${pLat.toFixed(3)}|${pLon.toFixed(3)}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const address = [t['addr:housenumber'], t['addr:street'], t['addr:suburb'] ?? t['addr:city']].filter(Boolean).join(' ') || undefined;
    out.push({
      name: t.name,
      type: t.amenity ?? t.shop ?? t.tourism ?? t.leisure ?? t.railway ?? 'place',
      ...(t.cuisine ? { cuisine: t.cuisine.replace(/;/g, ', ').replace(/_/g, ' ') } : {}),
      distance_m: Math.round(haversineMeters(lat, lon, pLat, pLon)),
      ...(address ? { address } : {}),
      ...(t.opening_hours ? { opening_hours: t.opening_hours } : {}),
      ...((t.phone ?? t['contact:phone']) ? { phone: t.phone ?? t['contact:phone'] } : {}),
      ...((t.website ?? t['contact:website']) ? { website: t.website ?? t['contact:website'] } : {}),
      maps_url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(t.name)}%20${pLat},${pLon}`,
    });
  }
  return out.sort((a, b) => a.distance_m - b.distance_m).slice(0, limit);
}

/** Nominatim "search" as a fallback when every Overpass mirror is down: bounded to a box around the user. */
const NOMINATIM_TERMS: Record<string, string> = {
  food: 'restaurant', restaurant: 'restaurant', cafe: 'cafe', bar: 'bar', bakery: 'bakery', pharmacy: 'pharmacy',
  hospital: 'hospital', atm: 'atm', fuel: 'fuel', supermarket: 'supermarket', hotel: 'hotel', park: 'park',
  gym: 'gym', cinema: 'cinema', tourist: 'tourist attraction', transit: 'station',
};

export async function nominatimNearby(category: string, lat: number, lon: number, radius: number, signal?: AbortSignal): Promise<NearbyPlace[]> {
  const dLat = radius / 111_320;
  const dLon = radius / (111_320 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  const params = new URLSearchParams({
    q: NOMINATIM_TERMS[category] ?? 'restaurant',
    format: 'jsonv2', limit: '40', bounded: '1', addressdetails: '1', extratags: '1', 'accept-language': 'en',
    viewbox: `${lon - dLon},${lat + dLat},${lon + dLon},${lat - dLat}`,
  });
  const timeout = AbortSignal.timeout(9000);
  const res = await fetch(`${env.GEO_NOMINATIM_URL}/search?${params}`, {
    headers: { 'User-Agent': UA },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`Nominatim search ${res.status}`);
  const rows = (await res.json()) as Array<{
    lat: string; lon: string; name?: string; type?: string; category?: string;
    address?: Record<string, string>; extratags?: Record<string, string>;
  }>;
  return parseOverpass(
    rows.map((r) => ({
      lat: Number(r.lat),
      lon: Number(r.lon),
      tags: {
        name: r.name ?? '',
        amenity: r.type ?? r.category ?? 'place',
        ...(r.extratags ?? {}),
        ...(r.address?.road ? { 'addr:street': r.address.road } : {}),
        ...(r.address?.house_number ? { 'addr:housenumber': r.address.house_number } : {}),
        ...((r.address?.suburb ?? r.address?.city) ? { 'addr:suburb': (r.address.suburb ?? r.address.city)! } : {}),
      },
    })),
    lat,
    lon
  ).filter((p) => p.distance_m <= radius * 1.3);
}

async function overpassQuery(base: string, body: string, lat: number, lon: number, signal: AbortSignal): Promise<NearbyPlace[]> {
  const res = await fetch(base, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal,
  });
  if (!res.ok) throw new Error(`Overpass ${res.status}`);
  const data = (await res.json()) as { elements?: Parameters<typeof parseOverpass>[0] };
  return parseOverpass(data.elements ?? [], lat, lon);
}

/**
 * Public Overpass servers are often overloaded, so ask all mirrors at once and take the first real
 * answer; if every mirror fails, fall back to Nominatim's own place search.
 */
export async function findNearby(
  category: string,
  lat: number,
  lon: number,
  radius: number,
  signal?: AbortSignal
): Promise<NearbyPlace[]> {
  const body = new URLSearchParams({ data: buildOverpassQuery(category, lat, lon, radius) }).toString();
  const mirrors = env.GEO_OVERPASS_URLS.split(',').map((u) => u.trim()).filter(Boolean);
  const stop = new AbortController();
  const combined = AbortSignal.any([stop.signal, AbortSignal.timeout(12_000), ...(signal ? [signal] : [])]);

  const overpass = Promise.any(mirrors.map((m) => overpassQuery(m, body, lat, lon, combined)));
  // Hedge: if Overpass hasn't answered after 3.5s (or every mirror has already failed), search Nominatim too.
  const fallback = new Promise<NearbyPlace[]>((resolve, reject) => {
    let started = false;
    const go = () => {
      if (started) return;
      started = true;
      nominatimNearby(category, lat, lon, radius, combined).then(resolve, reject);
    };
    const timer = setTimeout(go, 3500);
    overpass.catch(() => {
      clearTimeout(timer);
      go();
    });
  });

  try {
    return await Promise.any([overpass, fallback]);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('Both OpenStreetMap services are unavailable right now');
  } finally {
    stop.abort(); // cancel whatever is still in flight
  }
}
