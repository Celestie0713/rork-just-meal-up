import { useState, useCallback, useEffect } from 'react';
import { Platform } from 'react-native';
import { useMutation } from '@tanstack/react-query';
import { createGateway, generateObject, type ModelMessage } from 'ai';
import { z } from 'zod';
import { BACKEND_URL } from '@/constants/backend';
import { fetchGooglePlaces, type MapsPlace } from '@/lib/google-places';
import { fetchSavedEateries, type SavedEatery } from '@/lib/saved-eateries';

// Toolkit v2 gateway — the v1 compat endpoints (/llm/object) were shut down
// (410 V1_TOOLKIT_DEPRECATED). Calls authenticate with the project's toolkit
// secret on native; on web the build runtime injects a delegated token.

const TOOLKIT_URL = process.env['EXPO_PUBLIC_TOOLKIT_URL'] ?? 'https://toolkit.rork.com';
const gateway = createGateway({
  baseURL: `${TOOLKIT_URL}/v2/vercel/v3/ai`,
  // Placeholder — the gateway resolves auth before calling fetch, and the
  // real key is attached by our backend proxy (fetch below).
  apiKey: 'server-proxied',
  // Every AI request is proxied through our backend: it counts against the
  // device's daily AI budget and attaches the secret key server-side.
  fetch: proxyFetch,
});
/** Fast structured-output model for place search/classification. Flash
 * Lite is ~4x cheaper than Flash ($0.30/$2.50 vs $1.50/$9 per M tokens)
 * and the pipeline's own filters (closed-place removal, brand-name and
 * relevance matching) guard the quality of its output. */
const PLACES_MODEL_ID = 'google/gemini-3.5-flash-lite';

/** Sleep helper for retry backoff. */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Extract an HTTP status from an AI gateway error, if it carries one. */
function extractErrorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const rec = err as Record<string, unknown>;
  if (typeof rec.statusCode === 'number') return rec.statusCode;
  if (typeof rec.status === 'number') return rec.status;
  const m = err instanceof Error ? /failed \((\d{3})\)/.exec(err.message) : null;
  return m ? Number(m[1]) : undefined;
}

/** True when the AI gateway rejected the call because the project's credit
 * balance is empty (402 INSUFFICIENT_BALANCE). Never retried, never recoverable
 * from inside the app — only the owner can top the balance up. */
function isInsufficientCreditsError(err: unknown): boolean {
  if (extractErrorStatus(err) === 402) return true;
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /insufficient.?credits|insufficient_balance/i.test(msg);
}

/** When the gateway is out of credits, stop asking it until this timestamp.
 * A short cooldown keeps one 402 from producing a burst of failed-call logs
 * on every keystroke, while letting search recover automatically a few
 * minutes after the balance is topped up. */
let aiCreditsExhaustedUntil = 0;
const AI_CREDITS_COOLDOWN_MS = 10 * 60 * 1000;

/** When the server says this device's daily AI budget is spent, stop
 * asking until it resets (the server resets at midnight Pacific; a 2-hour
 * client cooldown lines up closely enough and self-heals). */
let aiQuotaExhaustedUntil = 0;
const AI_QUOTA_COOLDOWN_MS = 2 * 60 * 60 * 1000;

/** True when no AI call should be attempted right now — the gateway is out
 * of credits, or this device has used its daily AI budget. */
function aiBlocked(): boolean {
  return Date.now() < aiCreditsExhaustedUntil || Date.now() < aiQuotaExhaustedUntil;
}

/** Stable per-install device id — the server's daily AI budget is per
 * device (the app has no server-side accounts). */
const DEVICE_ID_KEY = 'places_device_id_v2';
let deviceIdCache: string | null = null;
async function getDeviceId(): Promise<string> {
  if (deviceIdCache) return deviceIdCache;
  try {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    let id = await AsyncStorage.getItem(DEVICE_ID_KEY);
    if (!id) {
      id = `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(36).slice(2, 12)}`;
      await AsyncStorage.setItem(DEVICE_ID_KEY, id);
    }
    deviceIdCache = id;
    return id;
  } catch (e) {
    console.log('[Places AI Search] Device id unavailable (using anonymous):', e);
    return 'unknown-device';
  }
}

/** Read one header out of whatever headers container the AI SDK passed. */
function headerValue(headers: unknown, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  if (Array.isArray(headers)) {
    for (const row of headers) {
      if (Array.isArray(row) && row[0]?.toLowerCase() === name) return row[1];
    }
    return undefined;
  }
  if (typeof headers === 'object') {
    return (headers as Record<string, string>)[name];
  }
  return undefined;
}

/** Custom fetch for the AI SDK: instead of calling the gateway directly
 * (which would need the secret key inside the app), every request is
 * proxied through our backend — it counts the call against the device's
 * daily AI budget, serves it from the free Gemini tier when configured,
 * and otherwise attaches the key server-side. */
async function proxyFetch(url: URL | RequestInfo, init?: RequestInit): Promise<Response> {
  if (!BACKEND_URL) return fetch(url, init);
  try {
    const body = typeof init?.body === 'string' ? init.body : '';
    const res = await fetch(`${BACKEND_URL}/places-ai`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: String(url),
        body,
        deviceId: await getDeviceId(),
        // Protocol headers the paid backup needs; never the placeholder key.
        headers: Object.fromEntries(
          [...new Headers(init?.headers).entries()].filter(([name]) => name.startsWith('ai-')),
        ),
        modelId: headerValue(init?.headers, 'ai-language-model-id') ?? '',
      }),
    });
    if (res.status === 429) {
      aiQuotaExhaustedUntil = Date.now() + AI_QUOTA_COOLDOWN_MS;
      console.warn('[Places AI Search] Daily AI budget for this device is used up — OpenStreetMap results only for now.');
    }
    const text = await res.text();
    return new Response(text, {
      status: res.status,
      statusText: res.statusText,
      headers: { 'Content-Type': res.headers.get('content-type') ?? 'application/json' },
    });
  } catch (e) {
    console.warn('[Places AI Search] AI proxy fetch failed (handled):', e);
    throw e instanceof Error ? e : new Error(String(e));
  }
}

/** Record a handled AI failure. Insufficient-credits arms the cooldown and
 * logs a single soft line (the app degrades to OpenStreetMap results, so it
 * is not an error); anything else logs a soft handled-failure line too. */
function noteAiFailure(err: unknown, label: string): void {
  if (extractErrorStatus(err) === 503) {
    // Free-tier hiccup served as a retryable 503 by our proxy. The next
    // search retries fresh — this is NOT an outage, so never arm the
    // "AI offline" banner or the long cooldown.
    console.warn(
      `[Places AI Search] ${label}: AI briefly unavailable (free-tier hiccup) — continuing with OpenStreetMap results for this search.`
    );
  } else if (isInsufficientCreditsError(err)) {
    aiCreditsExhaustedUntil = Date.now() + AI_CREDITS_COOLDOWN_MS;
    console.warn(
      `[Places AI Search] ${label}: AI gateway credits unavailable — using OpenStreetMap results only for now.`
    );
  } else {
    console.warn(`[Places AI Search] ${label} (handled, continuing):`, err);
  }
}

/** generateObject with retry: 5xx / 429 / network errors retry with
 * exponential backoff (max 2 retries per gateway guidance); deterministic
 * 4xx failures (401 auth, 402 balance, 413 payload) fail immediately. */
async function generateObjectWithRetry<T extends z.ZodType>(
  label: string,
  params: { messages: ModelMessage[]; schema: T },
): Promise<z.infer<T>> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await generateObject({
        model: gateway(PLACES_MODEL_ID),
        maxOutputTokens: 16000,
        ...params,
      });
      return res.object as z.infer<T>;
    } catch (err) {
      lastError = err;
      const status = extractErrorStatus(err);
      const retryable = status === undefined || status === 429 || status >= 500;
      // A quota 429 is deterministic for today — never retry it.
      if (attempt === 2 || !retryable || Date.now() < aiQuotaExhaustedUntil) throw err;
      const delayMs = 1000 * 2 ** attempt;
      console.warn(`[Places AI Search] ${label} failed (attempt ${attempt + 1}, status ${status ?? 'network'}), retrying in ${delayMs}ms`);
      await sleep(delayMs);
    }
  }
  throw lastError;
}

const nullableString = z.preprocess((v) => (v === null || v === undefined ? '' : String(v)), z.string());
const nullableNumber = z.preprocess((v) => {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'string') {
    const n = parseFloat(v);
    return isNaN(n) ? 0 : n;
  }
  if (typeof v === 'number') return v;
  return 0;
}, z.number());
const PlaceSchema = z.preprocess(
  (v) => {
    if (typeof v !== 'object' || v === null) return {};
    return v;
  },
  z.object({
    name: nullableString,
    address: nullableString,
    city: nullableString,
    country: nullableString,
    latitude: nullableNumber,
    longitude: nullableNumber,
    rating: nullableNumber,
    priceLevel: nullableNumber,
    placeType: z.preprocess((v2) => {
      if (!Array.isArray(v2)) return typeof v2 === 'string' ? [v2] : [];
      return v2.map((item: any) => (item === null || item === undefined ? '' : String(item)));
    }, z.array(z.string())),
    cuisineEmoji: nullableString,
    // Deliberately NOT generated: phoneNumber, website, googleMapsUrl and
    // openingHours were dropped — the UI never reads them (mapPlaces builds
    // its own Google Maps URL), and each place's hours array alone cost
    // hundreds of output tokens at $2.50/M.
    description: nullableString,
    matchScore: nullableNumber,
    closed: z.preprocess((v2) => {
      if (v2 === true || v2 === 1) return true;
      if (typeof v2 === 'string') return /^(true|yes|1|closed)$/i.test(v2.trim());
      return false;
    }, z.boolean()),
  }).passthrough()
);

const QueryClassificationSchema = z.preprocess(
  (v) => {
    if (typeof v !== 'object' || v === null) return { queryKind: 'other', officialName: '' };
    return v;
  },
  z.object({
    queryKind: z.preprocess(
      (v) => (typeof v === 'string' ? v : 'other'),
      z.enum(['brand', 'dish', 'other'])
    ),
    officialName: nullableString,
    areaName: nullableString,
    areaLatitude: nullableNumber,
    areaLongitude: nullableNumber,
    foodTerms: z.preprocess(
      (v) => (Array.isArray(v) ? v.map(String) : []),
      z.array(z.string())
    )
  })
);

const PlacesResponseSchema = z.preprocess(
  (v) => {
    if (typeof v !== 'object' || v === null) return { places: [], countryScope: '' };
    const obj = v as Record<string, unknown>;
    if (!Array.isArray(obj.places)) return { places: [], countryScope: obj.countryScope };
    return { places: obj.places, countryScope: obj.countryScope };
  },
  z.object({
    places: z.array(PlaceSchema),
    countryScope: nullableString,
  })
);

export interface PlaceResult {
  place: {
    id: string;
    name: string;
    address: string;
    city: string;
    country: string;
    latitude: number;
    longitude: number;
    rating: number;
    priceLevel: number;
    placeType: string[];
    cuisineEmoji: string;
    phoneNumber?: string;
    website?: string;
    googleMapsUrl?: string;
    openingHours?: string[];
    closed?: boolean;
  };
  description: string;
  matchScore: number;
  /** Straight-line km from the user, set at search time when their
   * location is known. Display recomputes from live coords. */
  distanceKm?: number;
}

export interface PlacesSearchResult {
  results: PlaceResult[];
  totalResults: number;
  /** True when AI search was skipped because the gateway is out of credits —
   * the list holds OpenStreetMap results only and is thinner than usual. */
  insufficientCredits: boolean;
  /** True when this device hit its daily AI request budget — same degraded
   * list, but it self-heals at the daily reset. */
  quotaExceeded: boolean;
  /** Short explanation of the distance rule applied, shown above the list
   * (or as the empty-state message). */
  notice?: string;
  /** Location unknown and no area named — nothing was searched. */
  needsLocation?: boolean;
  /** AI was unavailable, so only real map results are listed. */
  mapOnly?: boolean;
  /** Listings come from Google Maps (must be attributed on screen). */
  fromGoogle?: boolean;
  /** Listings come from our saved list (its source is credited on screen). */
  saved?: boolean;
  /** Set when the user can still ask Google Maps for more. */
  more?: GoogleSearchArgs;
}

export interface UserLocation {
  latitude: number;
  longitude: number;
  city?: string;
  country?: string;
}

async function reverseGeocode(latitude: number, longitude: number): Promise<{ city?: string; country?: string }> {
  try {
    if (Platform.OS !== 'web') {
      const Location = await import('expo-location');
      const results = await Location.reverseGeocodeAsync({ latitude, longitude });
      if (results.length > 0) {
        return {
          city: results[0].city ?? results[0].subregion ?? undefined,
          country: results[0].country ?? undefined,
        };
      }
    }
  } catch (e) {
    console.log('[Places] Reverse geocode failed:', e);
  }
  return {};
}

const BASE_PROMPT = `You are a restaurant and venue discovery assistant. Return restaurants that DIRECTLY match the search query, where the dish or cuisine is the PRIMARY specialty. Prioritize real, well-known places. For broad cuisine searches, include as many quality results as you know — cover famous spots, local favorites, chains, hawker stalls, and hidden gems. Always provide a googleMapsUrl. Sort by matchScore descending.

BRAND RECOGNITION: If the query could be a restaurant BRAND NAME — even if misspelled, missing spaces, or concatenated into one word (e.g. "donomakase" → "Don Omakase", "starbuck" → "Starbucks", "kfcmy" → "KFC Malaysia") — FIRST identify the real brand, THEN return that brand's ACTUAL real outlets/branches that you know of, prioritizing the user's country/region. These brand matches must have matchScore 95-100 and list every distinct branch you are confident exists (different branches in the same or different cities are all valid results). NEVER invent branches that you are not confident exist.

NAMING (CRITICAL): Use each place's name EXACTLY as it appears on its real Google Maps listing (e.g. "Nasi Kandar Pelita Bangi", "Restoran Ali Maju"). NEVER invent or guess a generic name (e.g. "Mamak Stall Asri", "Warung Sedap") — if you are not confident the place exists under that exact name on Google Maps, SKIP it entirely. A wrong or generic name means the user cannot find the place on Google Maps.

RELEVANCE (CRITICAL): For a dish or cuisine query, only return places where that dish or cuisine is the place's IDENTITY — it is in the name, it is the menu focus, or the place is known for it (e.g. for "seafood": seafood restaurants, ikan bakar stalls, seafood steamboat places). Do NOT return generic restaurants that merely serve the dish among many others (e.g. for "seafood": a mamak stall or mixed-rice stall with one seafood dish). When in doubt, skip the place.

CLOSED PLACES (CRITICAL): EXCLUDE any place that is permanently closed, out of business, or relocated. If you are NOT confident a place is currently operating today, do not include it.

COUNTRY / NATIONALITY QUERIES: If the query is a country or nationality name ("italy", "japan", "korea", "thai"), treat it as that country's CUISINE — return real places NEAR the user that serve that cuisine. NEVER return restaurants located in that country (unless the user is there).`;

function buildSearchPrompt(query: string, locationContext: string, batchHint: string, isSpecific: boolean): string {
  const quantityLine = isSpecific
    ? 'QUANTITY: Return ONLY places that GENUINELY match this exact name. If fewer than 5 real places exist worldwide, return ONLY those — do NOT fabricate similar-sounding places. Quality over quantity. Return AT MOST 10 places.'
    : 'QUANTITY: Return AT MOST 25 diverse, real restaurants — return as many as genuinely exist up to 25. Every result must be a distinct, real restaurant. Do NOT fabricate places to reach 25.';

  return `${BASE_PROMPT}

A user is searching for: "${query}"${locationContext}

${batchHint}

${quantityLine}

IMPORTANT: ONLY return places people visit to eat or drink — restaurants, cafes, hawker stalls, food courts, street food, bakeries, bars.
NEVER return hotels, hostels, resorts, parks, museums, malls, supermarkets, shops, attractions, or landmarks, even if the name matches the search.

OPEN-FOR-BUSINESS RULE: Only return places that are CURRENTLY operating. NEVER return permanently closed, shut-down, defunct, or out-of-business establishments. Set closed: true ONLY for a place you are including that you know is permanently closed; otherwise closed: false.

LOCATION RULE: Every result MUST be located in ONE country. Follow the location context above: use the user's country unless the query explicitly names a different city/country. Do NOT mix countries in one response.

First provide:
- countryScope: the ONE country ALL your results are located in (empty string if you could not determine one)

For each place provide:
- name: exact official restaurant name
- address: area/neighborhood/district (e.g. "Imbi", "Bukit Bintang", "Damansara Heights", "Petaling Jaya") — NOT a street address. Use the well-known local area name.
- city, country
- latitude/longitude: approximate OK
- rating: 1-5 (0 if unknown)
- priceLevel: 1-4 budget to fine dining (0 if unknown)
- placeType: array like ["restaurant", "indian", "curry"]
- cuisineEmoji: single emoji
- description: ONE short sentence (max ~15 words)
- matchScore: 0-100 relevance to query
- closed: true if the place is PERMANENTLY closed/out of business, otherwise false`;
}

function mapPlaces(places: any[], baseIndex: number): PlaceResult[] {
  return places.map((place: any, i: number) => ({
    place: {
      id: `ai-place-${Date.now()}-${baseIndex + i}`,
      name: place.name,
      address: place.address,
      city: place.city,
      country: place.country,
      latitude: place.latitude,
      longitude: place.longitude,
      rating: place.rating,
      priceLevel: place.priceLevel,
      placeType: place.placeType,
      cuisineEmoji: place.cuisineEmoji || '🍽️',
      googleMapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place.name + ' ' + place.city + ' ' + place.country)}`,
      closed: place.closed === true || place.closed === 'true' || place.closed === 'yes',
    },
    description: place.description
      ? `AI suggestion — ${place.description}`
      : 'AI suggestion — not yet verified against real map data.',
    matchScore: place.matchScore,
  }));
}

const NOMINATIM_FOOD_CATEGORIES: Record<string, Set<string>> = {
  amenity: new Set(['restaurant', 'fast_food', 'cafe', 'pub', 'bar', 'food_court', 'bistro', 'ice_cream', 'canteen']),
  shop: new Set(['bakery', 'deli', 'coffee', 'tea', 'confectionery']),
};

const NOMINATIM_EMOJI: Record<string, string> = {
  restaurant: '🍽️', fast_food: '🍔', cafe: '☕', pub: '🍺', bar: '🍸',
  food_court: '🍜', bistro: '🥂', bakery: '🥐', deli: '🥓', ice_cream: '🍦',
};

interface NominatimHit {
  osm_id?: number;
  category?: string;
  type?: string;
  name?: string;
  display_name?: string;
  lat?: string;
  lon?: string;
  address?: Record<string, string>;
  extratags?: Record<string, string>;
}

/** Real place lookup via OpenStreetMap (Nominatim). Catches actual mapped
 * branches of a brand even when the AI doesn't know it — these are REAL
 * places, so they are merged ahead of AI-generated results. */
async function fetchNominatim(
  query: string,
  userLocation: UserLocation | null | undefined,
  bounded: boolean
): Promise<PlaceResult[]> {
  try {
    let url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=jsonv2&limit=50&addressdetails=1&extratags=1`;
    if (bounded && userLocation) {
      // Restrict to a ~110 km box around the user — approximately their
      // state/region — so Nominatim hits are actually local.
      const d = 1.0;
      url += `&viewbox=${(userLocation.longitude - d).toFixed(4)},${(userLocation.latitude + d).toFixed(4)},${(userLocation.longitude + d).toFixed(4)},${(userLocation.latitude - d).toFixed(4)}&bounded=1`;
    }
    const res = await fetch(url, {
      headers: { 'Accept-Language': 'en', 'User-Agent': 'JustMealUp/1.0 (places search)' },
    });
    if (!res.ok) {
      console.log('[Places Nominatim] HTTP', res.status);
      return [];
    }
    const data = (await res.json()) as NominatimHit[];
    const userCountry = userLocation?.country?.toLowerCase() ?? null;
    const normQuery = normalizeName(query);

    const results: PlaceResult[] = [];
    for (const hit of data) {
      const isFood = NOMINATIM_FOOD_CATEGORIES[hit.category ?? '']?.has(hit.type ?? '');
      if (!isFood || !hit.name || !hit.lat || !hit.lon) continue;
      // Skip closed/down-graded OSM entries (disused:*, closed:*) and
      // names explicitly marked closed.
      const catLower = (hit.category ?? '').toLowerCase();
      const typeLower = (hit.type ?? '').toLowerCase();
      if (catLower.includes('disused') || typeLower.includes('disused') || typeLower.includes('closed')) continue;
      if (/\(closed\)|permanently closed/i.test(hit.name)) continue;
      if (hit.extratags && Object.keys(hit.extratags).some((k) => k.startsWith('disused:') || k === 'closed')) continue;
      // Only keep hits whose name actually relates to the search —
      // Nominatim can return unrelated amenities for odd tokens.
      if (!nameMatchesBrand(hit.name, query)) continue;

      const addr = hit.address ?? {};
      const area = addr.suburb || addr.neighbourhood || addr.quarter || addr.city_district || addr.village || '';
      const city = addr.city || addr.town || addr.village || addr.county || '';
      const country = addr.country || '';
      const name = hit.name;
      const normName = normalizeName(name);

      // Exact name match floats to the top; same-country results next.
      let matchScore = normName.includes(normQuery) || normQuery.includes(normName) ? 92 : 70;
      if (userCountry && country.toLowerCase().includes(userCountry)) matchScore = Math.min(100, matchScore + 6);

      results.push({
        place: {
          id: `osm-place-${hit.osm_id ?? results.length}`,
          name,
          address: area || city,
          city,
          country,
          latitude: parseFloat(hit.lat),
          longitude: parseFloat(hit.lon),
          rating: 0,
          priceLevel: 0,
          placeType: [hit.type ?? 'restaurant'],
          cuisineEmoji: NOMINATIM_EMOJI[hit.type ?? ''] || '🍽️',
          googleMapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name + ' ' + city + ' ' + country)}`,
        },
        description: area
          ? `${name} in ${area}, ${city}. Real location from OpenStreetMap.`
          : `${name} in ${city}. Real location from OpenStreetMap.`,
        matchScore,
      });
    }

    console.log('[Places Nominatim] Real results:', results.length);
    return results;
  } catch (e) {
    console.log('[Places Nominatim] Failed:', e);
    return [];
  }
}

/** Nominatim search anchored to the search centre. Only brand/eatery
 * searches may look beyond the local box, and then only inside the user's
 * own country — never worldwide. */
async function searchNominatim(query: string, center: UserLocation, allowCountryWide: boolean): Promise<PlaceResult[]> {
  const local = await fetchNominatim(query, center, true);
  if (local.length > 0 || !allowCountryWide || !center.country) return local;
  const wider = await fetchNominatim(query, center, false);
  const country = center.country;
  return wider.filter((r) => countriesMatch(r.place.country, country));
}

const STOP_WORDS = new Set([
  'restaurant', 'restoran', 'the', 'a', 'an', 'and', 'of', 'in', 'at', 'on',
  'by', 'cafe', 'bar', 'grill', 'kitchen', 'house', 'place', 'bistro', 'eatery',
  'original', 'classic', 'famous', 'best', 'top', 'new', 'old',
]);

/** Normalize common city abbreviations so 'KL' matches 'Kuala Lumpur' etc. */
const CITY_ALIASES: Record<string, string> = {
  kl: 'kuala lumpur',
  pj: 'petaling jaya',
  jb: 'johor bahru',
  sg: 'singapore',
  hk: 'hong kong',
  nyc: 'new york',
  la: 'los angeles',
  sf: 'san francisco',
  dc: 'washington',
  bkk: 'bangkok',
  klcc: 'kuala lumpur',
  mtl: 'montreal',
  chi: 'chicago',
};

function normalizeCity(city: string): string {
  const trimmed = city.toLowerCase().trim();
  return CITY_ALIASES[trimmed] ?? trimmed;
}

function significantWords(name: string): string[] {
  return name.toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
}

/** True if a and b share at least one significant word (length >= 4 chars). */
function hasAnySignificantWordOverlap(a: string, b: string): boolean {
  const wordsA = significantWords(a);
  const wordsB = significantWords(b);
  if (wordsA.length === 0 || wordsB.length === 0) return false;
  const setB = new Set(wordsB);
  return wordsA.some((w) => w.length >= 4 && setB.has(w));
}

/** Two places are likely the same if 2+ significant words overlap. */
function hasHighWordOverlap(a: string, b: string): boolean {
  const wordsA = significantWords(a);
  const wordsB = significantWords(b);
  if (wordsA.length === 0 || wordsB.length === 0) return false;
  const setB = new Set(wordsB);
  const overlap = wordsA.filter((w) => setB.has(w)).length;
  const minLen = Math.min(wordsA.length, wordsB.length);
  return overlap >= Math.min(2, minLen);
}

/** Classify a search query: a specific brand name (even misspelled or
 * concatenated) vs a dish/cuisine vs anything else. Brand queries get a
 * precision search with hard name-matching instead of the broad cuisine
 * search that produces irrelevant results. */
interface Classification {
  isBrand: boolean;
  kind: 'brand' | 'dish' | 'other';
  officialName: string;
  areaName: string;
  areaLatitude: number;
  areaLongitude: number;
  foodTerms: string[];
}

async function classifyQuery(query: string): Promise<Classification | null> {
  try {
    const res = await generateObjectWithRetry('Classification', {
      messages: [
        {
          role: "user",
          content: `You classify restaurant/food search queries for a place-search app.

Query: "${query}"

Decide:
- IMPORTANT: a dish is not a brand no matter how it is typed — "rot i canai", "roticanai" and "nasi lemak" are all the DISH, not a brand. Only answer "brand" when the query clearly names a specific establishment, chain or franchise (e.g. "McDonald's", "Don Omakase", "kfc").
- queryKind:
  - "brand": the user is searching for a specific NAMED restaurant / chain / venue (a proper name), even if misspelled, missing spaces, or concatenated into one word (e.g. "donomakase" → Don Omakase, "starbuck" → Starbucks). Franchise chains count. NOT dishes or cuisine styles like "omakase", "sushi", "nasi lemak".
  - "dish": a dish, food type, cuisine, or dining style (e.g. "sushi", "omakase", "ramen", "nasi lemak", "seafood near me").
  - "other": anything else (e.g. "romantic dinner", "best cafes", "breakfast").
- officialName: if brand, the corrected official brand name with proper spacing and spelling (e.g. "Don Omakase"). Empty string for dish/other.
- areaName: the state, city, town, neighbourhood or area the query asks to search in (e.g. "roti canai in Penang" → "Penang", "burger kepong maluri" → "Kepong Maluri", "Burger King Bangsar" → "Bangsar" with officialName "Burger King"). Empty string when no location is named. "near me" is NOT an area. A country or nationality word on its own ("italy", "japan", "korean") is a CUISINE, NOT an area. Words that are part of an eatery's name are NOT an area.
- areaLatitude, areaLongitude: approximate centre of that area (0 when areaName is empty).
- foodTerms: the NORMALIZED dish/cuisine words the results must be about — translate country/nationality names to their cuisine adjective plus that cuisine's signature foods ("italy" → ["italian", "pizza", "pasta"], "japan" → ["japanese", "sushi", "ramen"], "korea" → ["korean", "kimchi", "bbq"]), and split dishes into their words ("roti canai" → ["roti", "canai"], "korean bbq" → ["korean", "bbq"]). For brand queries return [].`,
        },
      ],
      schema: QueryClassificationSchema,
    });
    const isBrand = res.queryKind === 'brand';
    const officialName = (res.officialName || '').trim();
    console.log('[Places AI Search] Classified:', res.queryKind, 'officialName:', officialName, 'area:', res.areaName);
    const foodTerms = (res.foodTerms ?? [])
      .map((t) => t.toLowerCase().trim())
      .filter((t) => t.length >= 3);
    return {
      isBrand,
      kind: res.queryKind,
      officialName: officialName || query,
      areaName: res.areaName.trim(),
      areaLatitude: res.areaLatitude,
      areaLongitude: res.areaLongitude,
      foodTerms,
    };
  } catch (e) {
    noteAiFailure(e, 'Query classification failed');
    return null;
  }
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '').trim();
}

/** True when one normalized name fully contains the other. */
function oneContainsOther(a: string, b: string): boolean {
  const normA = normalizeName(a);
  const normB = normalizeName(b);
  return normA.length > 3 && normB.length > 3 && (normA.includes(normB) || normB.includes(normA));
}

/** Levenshtein edit distance (small strings only). */
function editDistance(a: string, b: string): number {
  if (a.length > 40 || b.length > 40) return Math.abs(a.length - b.length) + 100;
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

function editDistanceRatio(a: string, b: string): number {
  const max = Math.max(a.length, b.length);
  if (max === 0) return 0;
  return editDistance(a, b) / max;
}

/** True when a place name plausibly matches the brand the user searched for:
 * containment, ALL significant brand tokens present, or a close typo match.
 * Used to hard-filter brand searches so unrelated restaurants can't leak in. */
function nameMatchesBrand(name: string, brand: string): boolean {
  const a = normalizeName(name);
  const b = normalizeName(brand);
  if (a.length < 3 || b.length < 3) return false;
  if (a.includes(b) || b.includes(a)) return true;
  // Every significant brand token must appear in the name (e.g. brand
  // "Don Omakase" matches "Don Omakase Damansara" but NOT "Don the Burger").
  const tokens = brand.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  if (tokens.length > 0 && tokens.every((t) => a.includes(t))) return true;
  // Typo tolerance: "Donomakase Restorant" vs "Don Omakase"
  return editDistanceRatio(a, b) < 0.4;
}

/** Rough km distance using equirectangular approx. */
function approxDistanceKm(a: PlaceResult, b: PlaceResult): number {
  const latDiff = Math.abs(a.place.latitude - b.place.latitude);
  const lngDiff = Math.abs(a.place.longitude - b.place.longitude);
  const avgLat = (a.place.latitude + b.place.latitude) / 2 * Math.PI / 180;
  const kmPerDeg = 111.32;
  const dx = lngDiff * kmPerDeg * Math.cos(avgLat);
  const dy = latDiff * kmPerDeg;
  return Math.sqrt(dx * dx + dy * dy);
}

function isSameLocation(a: PlaceResult, b: PlaceResult): boolean {
  // Both at (0,0) means the AI didn't provide real coords — skip location check.
  if (a.place.latitude === 0 && a.place.longitude === 0 && b.place.latitude === 0 && b.place.longitude === 0) {
    return false;
  }
  // If either is at (0,0), can't compare distances meaningfully
  if (a.place.latitude === 0 && a.place.longitude === 0) return false;
  if (b.place.latitude === 0 && b.place.longitude === 0) return false;
  return approxDistanceKm(a, b) < 0.8; // ~800m — aggressive to catch AI coordinate variation
}

function isSimilarName(a: PlaceResult, b: PlaceResult, strict = false): boolean {
  // Strict mode: ignore city — used for quoted/specific searches where
  // the same restaurant name in different cities is still a duplicate.
  if (!strict) {
    if (normalizeCity(a.place.city) !== normalizeCity(b.place.city)) return false;
  }
  // 2+ word overlap — strong signal
  if (hasHighWordOverlap(a.place.name, b.place.name)) return true;
  // One name fully contains the other when stripped
  if (oneContainsOther(a.place.name, b.place.name)) return true;
  // 1 significant word (≥4 chars) overlap + close coordinates
  if (hasAnySignificantWordOverlap(a.place.name, b.place.name) && approxDistanceKm(a, b) < 2.0) return true;
  // One name fully contains the other when stripped — but only when the
  // coordinates are close. Identical names far apart in the same city can be
  // REAL different branches of a chain (e.g. Don Omakase across KL), so
  // distance-gate this rule. Entries with unknown coords (0,0) fall back to
  // the old behavior (always dedupe).
  if (oneContainsOther(a.place.name, b.place.name)) {
    if (a.place.latitude === 0 && a.place.longitude === 0) return true;
    if (b.place.latitude === 0 && b.place.longitude === 0) return true;
    return approxDistanceKm(a, b) < 2.0;
  }
  return false;
}

/** Words that carry no relevance signal in a food search query. */
const QUERY_STOP_WORDS = new Set([
  'near', 'me', 'nearby', 'around', 'close', 'my', 'area', 'the', 'a', 'an',
  'for', 'with', 'and', 'or', 'to', 'of', 'in', 'at', 'best', 'good', 'top',
  'recommended', 'places', 'place', 'food', 'eat', 'eating',
]);

/** Lowercase query words that matter for relevance (>=3 chars, no stopwords). */
function queryTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !QUERY_STOP_WORDS.has(t));
}

/** Like normalizeName but keeps word boundaries. */
function looseText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Substring check with plural/singular tolerance: "curries" ~ "curry". */
function textHasToken(text: string, token: string): boolean {
  if (text.includes(token)) return true;
  if (token.length > 3 && token.endsWith('s') && text.includes(token.slice(0, -1))) return true;
  if (text.includes(token + 's')) return true;
  return false;
}

/** Categories that are clearly NOT somewhere people go to eat or drink. */
const NON_FOOD_TYPES = new Set([
  'hotel', 'hostel', 'motel', 'guesthouse', 'apartment', 'resort', 'lodge',
  'park', 'garden', 'museum', 'gallery', 'attraction', 'monument', 'memorial',
  'landmark', 'viewpoint', 'zoo', 'mall', 'supermarket', 'grocery',
  'convenience', 'departmentstore', 'market', 'store', 'shop',
  'atm', 'bank', 'pharmacy', 'hospital', 'clinic', 'doctor', 'dentist',
  'school', 'university', 'college', 'kindergarten', 'library',
  'gym', 'fitness', 'spa', 'salon', 'hairdresser', 'beauty',
  'airport', 'aerodrome', 'station', 'busstation', 'subway', 'ferryterminal',
  'placeofworship', 'church', 'mosque', 'temple', 'synagogue',
  'cinema', 'theatre', 'theater', 'stadium', 'nightclub', 'casino',
  'parking', 'fuel', 'carwash', 'laundry', 'postoffice', 'police', 'townhall',
  'office', 'residential', 'house', 'building',
]);

/** Words that signal a place serves food or drink. */
const FOOD_SIGNAL_WORDS = [
  'restaurant', 'cafe', 'caf', 'coffee', 'food', 'eat', 'dining', 'kitchen',
  'grill', 'cuisine', 'bakery', 'bistro', 'bar', 'pub', 'diner', 'noodle',
  'ramen', 'sushi', 'sashimi', 'pizza', 'burger', 'chicken', 'curry', 'bbq',
  'steamboat', 'hotpot', 'hawker', 'foodcourt', 'deli', 'steakhouse',
  'seafood', 'dessert', 'tea', 'wine', 'beer', 'cocktail', 'izakaya',
  'yakiniku', 'donburi', 'udon', 'soba', 'dimsum', 'boba', 'juice', 'nasi',
  'mee', 'warung', 'mamak', 'brunch', 'lunch', 'dinner', 'menu', 'dishes', 'drinks',
];

/** True when a place is somewhere people go to eat or drink: its category
 * must not be a non-food type, and its name, types, or description must
 * carry a food/drink signal. Filters out hotels, parks, shops, etc. */
function isFoodPlace(result: PlaceResult): boolean {
  const types = result.place.placeType
    .map((t) => normalizeName(String(t)))
    .filter(Boolean);
  if (types.some((t) => NON_FOOD_TYPES.has(t))) return false;
  const text = normalizeName(
    `${result.place.name} ${types.join(' ')} ${result.description ?? ''}`
  );
  return FOOD_SIGNAL_WORDS.some((w) => text.includes(w));
}

/** Alternate names that all refer to the same country. */
const COUNTRY_ALIASES: string[][] = [
  ['usa', 'unitedstates', 'unitedstatesofamerica', 'america'],
  ['uk', 'unitedkingdom', 'greatbritain', 'britain', 'england'],
  ['uae', 'unitedarabemirates'],
  ['southkorea', 'korea', 'republicofkorea'],
  ['netherlands', 'holland'],
];

function normalizeCountry(c: string): string {
  return c.toLowerCase().replace(/[^a-z]/g, '');
}

/** Loose country-name comparison: equality, containment, or alias groups
 * ("USA" ~ "United States", "UK" ~ "England"). */
function countriesMatch(a: string, b: string): boolean {
  const na = normalizeCountry(a);
  const nb = normalizeCountry(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length > 3 && nb.length > 3 && (na.includes(nb) || nb.includes(na))) return true;
  return COUNTRY_ALIASES.some((group) => group.includes(na) && group.includes(nb));
}

/** True when ANY meaningful query token appears in the place's name,
 * types, or description. For dish queries ("roti canai") this is the right
 * strictness: a mamak stall near you IS a relevant result even when its
 * name never says "roti" — requiring EVERY token is what used to wipe out
 * all the real nearby places and leave only far-famous AI entries. */
const SERVING_VERBS = new Set([
  'serve', 'serves', 'serving', 'served', 'specialise', 'specialises', 'specialising',
  'specialize', 'specializes', 'specializing', 'offer', 'offers', 'offering',
  'famous', 'known', 'renowned',
]);
const SPECIALTY_NOUNS = new Set([
  'specialty', 'specialities', 'specialists', 'dish', 'dishes', 'menu', 'restaurant',
  'place', 'spot', 'joint', 'stall', 'stalls', 'heaven', 'paradise', 'hub', 'kingdom', 'corner',
]);
/** Location prepositions: "beside the roti stall" mentions the dish only
 * to say where the place is — not what it serves. */
const LOCATIVE_PREPS = new Set([
  'beside', 'near', 'nearby', 'next', 'opposite', 'behind', 'across', 'along',
  'facing', 'overlooking', 'adjacent',
]);

/** Words that add no meaning when measuring how close a serving verb is
 * to the dish ("famous FOR ITS grilled seafood" is one meaningful step). */
const FILLER_WORDS = new Set([
  'for', 'the', 'its', 'a', 'an', 'of', 'their', 'his', 'her', 'some', 'with', 'and', 'as',
]);

/** True when a query token appears in a place's NAME or TYPES (a strong
 * signal), or in a description sentence that actually claims the place
 * serves or is known for it — the token sits within a few words after a
 * serving verb ("serving grilled seafood") or right before a specialty
 * noun ("seafood dishes"). A passing mention ("local dishes including
 * seafood") no longer counts, so a generic restaurant can't sneak into a
 * cuisine search. */
function isAnyTokenRelevant(place: PlaceResult, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const nameText = looseText(`${place.place.name} ${place.place.placeType.join(' ')}`);
  const sentences = (place.description ?? '')
    .split(/(?<=[.!?])\s+/)
    .map(looseText)
    .filter(Boolean);
  return tokens.some((t) => {
    if (textHasToken(nameText, t)) return true;
    return sentences.some((sentence) => {
      if (!textHasToken(sentence, t)) return false;
      const words = sentence.split(' ');
      for (let i = 0; i < words.length; i++) {
        if (!textHasToken(words[i], t)) continue;
        // Dish leading the sentence ("Roti canai here is crispy...") reads
        // as what the place is about.
        if (i === 0) return true;
        // Serving verb within 3 meaningful words before the token
        // (fillers don't count): "famous for its seafood".
        let meaningful = 0;
        for (let back = 1; i - back >= 0; back++) {
          const w = words[i - back];
          if (SERVING_VERBS.has(w)) return true;
          if (!FILLER_WORDS.has(w)) meaningful++;
          if (meaningful >= 3) break;
        }
        // Specialty noun right after: "seafood dishes", "seafood restaurant".
        // Specialty noun right after: "seafood dishes", "seafood restaurant" —
        // unless a location phrase frames it ("beside the roti stall").
        const prev = i > 0 ? words[i - 1] : '';
        const prevMeaningful = i > 1 && FILLER_WORDS.has(prev) ? words[i - 2] : prev;
        if (!LOCATIVE_PREPS.has(prevMeaningful)) {
          if (i + 1 < words.length && SPECIALTY_NOUNS.has(words[i + 1])) return true;
          if (i + 2 < words.length && words[i + 1] === 'the' && SPECIALTY_NOUNS.has(words[i + 2])) return true;
        }
      }
      return false;
    });
  });
}

function deduplicatePlaces(results: PlaceResult[], strict = false): PlaceResult[] {
  const deduped: PlaceResult[] = [];

  for (const r of results) {
    const isDup = deduped.some(
      (existing) =>
        isSameLocation(existing, r) || isSimilarName(existing, r, strict),
    );
    if (isDup) continue;
    deduped.push(r);
  }

  return deduped;
}

/** Human label for a distance: metres under 1 km, one-decimal km above. */
export function formatDistanceKm(d: number): string {
  if (!Number.isFinite(d) || d < 0) return '';
  if (d < 1) return `${Math.round(d * 1000)} m`;
  if (d < 20) return `${d.toFixed(1)} km`;
  return `${Math.round(d)} km`;
}

/** Straight-line distance in km between two coordinates. */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** How far away a result is from the user, or null when either side is
 * unknown. (0,0) entries are hallucinated/garbage and report null. */
function resultDistanceKm(r: PlaceResult, loc: UserLocation): number | null {
  if (!r.place.latitude && !r.place.longitude) return null;
  if (r.place.latitude === 0 && r.place.longitude === 0) return null;
  return haversineKm(loc.latitude, loc.longitude, r.place.latitude, r.place.longitude);
}

const OVERPASS_EMOJI: Record<string, string> = {
  restaurant: '🍽️', fast_food: '🍔', cafe: '☕', pub: '🍺', bar: '🍸',
  food_court: '🍜', biergarten: '🍺', ice_cream: '🍦',
};

interface OverpassElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

/** Public Overpass instances, tried in order — the main one is often at
 * capacity, and the mirrors independently fail now and then. */
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.osm.jp/api/interpreter',
];

/** REAL nearby places from OpenStreetMap (Overpass API): named food/drink
 * amenities within `radiusKm` of the user's exact coordinates. Free, no
 * API key, and the coordinates are surveyed — not AI guesses. With
 * `nameRegex`, only places whose NAME or CUISINE tag matches the regex
 * (case-insensitive) are returned — real dish/brand matches, e.g.
 * "roti|canai" finds actual roti canai stalls near the user. */
/** Last time every map mirror failed, so thin lists can be explained. */
let mapFailedAt = 0;

async function searchOverpassFood(
  lat: number,
  lng: number,
  radiusKm: number,
  opts?: { nameRegex?: string; idPrefix?: string; scoreBase?: number },
): Promise<PlaceResult[]> {
  const amenityRe = '^(restaurant|cafe|fast_food|food_court|bar|pub|biergarten|ice_cream)$';
  const nameFilter = opts?.nameRegex ? `["name"~"${opts.nameRegex}",i]` : '["name"]';
  const cuisineFilter = opts?.nameRegex ? `["cuisine"~"${opts.nameRegex}",i]` : '';
  const prefix = opts?.idPrefix ?? 'osm-nearby';
  const q = `[out:json][timeout:25];
(
  node["amenity"~"${amenityRe}"]${nameFilter}(around:${Math.round(radiusKm * 1000)},${lat},${lng});
  way["amenity"~"${amenityRe}"]${nameFilter}(around:${Math.round(radiusKm * 1000)},${lat},${lng});
  relation["amenity"~"${amenityRe}"]${nameFilter}(around:${Math.round(radiusKm * 1000)},${lat},${lng});${
    cuisineFilter
      ? `
  node["amenity"~"${amenityRe}"]${cuisineFilter}(around:${Math.round(radiusKm * 1000)},${lat},${lng});
  way["amenity"~"${amenityRe}"]${cuisineFilter}(around:${Math.round(radiusKm * 1000)},${lat},${lng});`
      : ''
  }
);
out body center 250;`;

  // Ask every mirror at once and take the first good answer — trying them
  // one after another cost 20+ seconds when the first ones were down.
  const data = await new Promise<{ elements?: OverpassElement[] } | null>((resolve) => {
    let pending = OVERPASS_ENDPOINTS.length;
    for (const endpoint of OVERPASS_ENDPOINTS) {
      const asAny = AbortSignal as any;
      const signal = typeof asAny?.timeout === 'function' ? asAny.timeout(15000) : undefined;
      fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(q)}`,
        signal,
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          resolve((await res.json()) as { elements?: OverpassElement[] });
        })
        .catch((e) => {
          console.log('[Places Overpass]', endpoint, 'failed:', String(e));
        })
        .finally(() => {
          pending -= 1;
          if (pending === 0) resolve(null);
        });
    }
  });
  if (!data) {
    mapFailedAt = Date.now();
    console.log('[Places Overpass] All mirrors failed — continuing without map results');
    return [];
  }
    const results: PlaceResult[] = [];
    for (const el of data.elements ?? []) {
      const tags = el.tags ?? {};
      const name = tags.name?.trim();
      const c = el.type === 'node' ? { lat: el.lat, lon: el.lon } : el.center;
      if (!name || !c?.lat || !c?.lon) continue;
      if (/\(closed\)|permanently closed/i.test(name)) continue;
      if (Object.keys(tags).some((k) => k.startsWith('disused:') || k === 'closed')) continue;
      const dKm = haversineKm(lat, lng, c.lat, c.lon);
      const cuisine = (tags.cuisine ?? '').split(';').filter(Boolean).slice(0, 2);
      const amenity = tags.amenity ?? 'restaurant';
      results.push({
        place: {
          id: `${prefix}-${el.type}-${el.id}`,
          name,
          address: tags['addr:suburb'] || tags['addr:street'] || '',
          city: tags['addr:city'] || '',
          country: tags['addr:country'] || '',
          latitude: c.lat,
          longitude: c.lon,
          rating: 0,
          priceLevel: 0,
          placeType: [amenity, ...cuisine],
          cuisineEmoji: OVERPASS_EMOJI[amenity] || '🍽️',
          googleMapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${name} ${c.lat},${c.lon}`)}`,
        },
        description:
          dKm < 1
            ? 'Just around the corner from you — real place from OpenStreetMap.'
            : `About ${dKm.toFixed(1)} km from you — real place from OpenStreetMap.`,
        matchScore: Math.max(opts?.nameRegex ? 70 : 55, (opts?.scoreBase ?? 95) - Math.round(dKm)),
        distanceKm: dKm,
      });
    }
      console.log('[Places Overpass] Map results:', results.length, opts?.nameRegex ? `(matched "${opts.nameRegex}")` : '');
  return results;
}

/** Words shared by countless eateries — they don't identify one. */
const GENERIC_NAME_WORDS = new Set([
  'restaurant', 'restoran', 'cafe', 'café', 'kafe', 'kedai', 'makan', 'kopitiam',
  'stall', 'house', 'the', 'food', 'court', 'warung', 'gerai', 'corner',
]);

/** The words that identify a name: "Restoran Ah Fatt (Kajang)" → ah, fatt. */
function coreNameWords(name: string): string[] {
  return looseText(name.replace(/\(.*?\)/g, ' '))
    .split(' ')
    .filter((w) => w && !GENERIC_NAME_WORDS.has(w));
}

/** AI models invent plausible eatery names, so a suggestion only counts
 * when the public map has a place of that name in the area. Returns the MAP
 * entries (real names and positions), never the AI's own. */
async function confirmOnMap(
  suggestions: PlaceResult[],
  center: UserLocation,
  radiusKm: number,
): Promise<PlaceResult[]> {
  const wanted = suggestions
    .map((r) => coreNameWords(r.place.name))
    .filter((words) => words.join('').length >= 4);
  if (wanted.length === 0) return [];
  const found = await searchOverpassFood(center.latitude, center.longitude, radiusKm, {
    nameRegex: wanted.map((words) => words.join('.{0,3}')).join('|'),
    idPrefix: 'osm-confirmed',
    scoreBase: 99,
  });
  return found.filter((r) => {
    const have = ` ${coreNameWords(r.place.name).join(' ')} `;
    return wanted.some((words) => have.includes(` ${words.join(' ')} `));
  });
}

const NEARBY_RADIUS_KM = 30;
const WIDE_RADIUS_KM = 100;
const TARGET_RESULTS = 100;

/** Cuisine words for country names — only used when AI is unavailable. */
const COUNTRY_CUISINE: Record<string, string> = {
  italy: 'italian', japan: 'japanese', china: 'chinese', korea: 'korean',
  thailand: 'thai', india: 'indian', mexico: 'mexican', france: 'french',
  vietnam: 'vietnamese', indonesia: 'indonesian', philippines: 'filipino',
  spain: 'spanish', turkey: 'turkish', malaysia: 'malaysian',
};

interface SearchArea {
  center: UserLocation;
  radiusKm: number;
  label: string;
}

/** Locate a named area ("Kepong Maluri"), preferring the user's country.
 * Falls back to the classifier's approximate coordinates. */
async function geocodeArea(
  name: string,
  aiLat: number,
  aiLng: number,
  userLocation: UserLocation | null | undefined,
): Promise<SearchArea | null> {
  const country = userLocation?.country;
  const attempts = country ? [`${name}, ${country}`, name] : [name];
  for (const q of attempts) {
    try {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=jsonv2&limit=1&addressdetails=1`,
        { headers: { 'Accept-Language': 'en', 'User-Agent': 'JustMealUp/1.0 (places search)' } }
      );
      if (!res.ok) continue;
      const hit = ((await res.json()) as (NominatimHit & { boundingbox?: string[] })[])[0];
      if (!hit?.lat || !hit.lon) continue;
      const [south, north, west, east] = (hit.boundingbox ?? []).map(Number);
      const half = Number.isFinite(east) ? haversineKm(south, west, north, east) / 2 : 0;
      return {
        center: { latitude: Number(hit.lat), longitude: Number(hit.lon), city: name, country: hit.address?.country ?? country },
        radiusKm: Math.min(400, Math.max(8, half)),
        label: name,
      };
    } catch (e) {
      console.log('[Places] Area lookup failed:', e);
    }
  }
  if (aiLat !== 0 || aiLng !== 0) {
    return { center: { latitude: aiLat, longitude: aiLng, city: name, country }, radiusKm: 10, label: name };
  }
  return null;
}

/** What to type into Google: the food without the area or "near me", with
 * country words turned into their cuisine ("italy" → "italian restaurant"). */
function googleTextQuery(query: string, areaName: string): string {
  let q = query.toLowerCase();
  if (areaName) q = q.split(areaName.toLowerCase()).join(' ');
  q = q
    .replace(/\b(near me|nearby|around me|close to me|in my area)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+(in|at|near|around)$/, '');
  const words = q.split(' ').map((w) => COUNTRY_CUISINE[w] ?? w);
  const text = words.join(' ');
  const cuisines = new Set(Object.values(COUNTRY_CUISINE));
  if (words.length === 1 && cuisines.has(text)) return `${text} restaurant`;
  return text || 'restaurant';
}

function fromGoogle(p: MapsPlace, country: string): PlaceResult {
  return {
    place: {
      id: `g-${p.id}`,
      name: p.name,
      address: p.address,
      city: p.area,
      country,
      latitude: p.latitude,
      longitude: p.longitude,
      rating: 0,
      priceLevel: 0,
      placeType: [],
      cuisineEmoji: '🍽️',
      googleMapsUrl: p.url,
    },
    // Google requires each listing to be attributed, unaltered.
    description: 'Google Maps',
    matchScore: 100,
  };
}

interface GoogleSearchArgs {
  textQuery: string;
  brand: string | null;
  center: UserLocation;
  area: SearchArea | null;
}

const SAVED_COUNTRIES: Record<string, string> = { MY: 'Malaysia', SG: 'Singapore' };

function savedEmoji(category: string): string {
  const match = [
    ['burger', '🍔'], ['pizza', '🍕'], ['sushi', '🍣'], ['japanese', '🍣'], ['coffee', '☕'], ['cafe', '☕'],
    ['bakery', '🥐'], ['dessert', '🍰'], ['ice_cream', '🍦'], ['seafood', '🦐'], ['chinese', '🥢'],
    ['indian', '🍛'], ['noodle', '🍜'], ['chicken', '🍗'], ['bar', '🍺'],
  ].find(([word]) => category.includes(word));
  return match?.[1] ?? '🍽️';
}

function fromSaved(p: SavedEatery): PlaceResult {
  const country = SAVED_COUNTRIES[p.country] ?? p.country;
  const where = [p.name, p.address, p.area, country].filter(Boolean).join(', ');
  return {
    place: {
      id: `ov-${p.id}`,
      name: p.name,
      address: p.address || p.area,
      city: p.area,
      country,
      latitude: p.latitude,
      longitude: p.longitude,
      rating: 0,
      priceLevel: 0,
      placeType: p.category ? [p.category.replace(/_/g, ' ')] : [],
      cuisineEmoji: savedEmoji(p.category),
      googleMapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(where)}`,
    },
    description: '',
    matchScore: 100,
  };
}

const SAVED_POOL = 40;
const RELEVANCE_TIMEOUT_MS = 8000;
const SAVED_SHOWN = 40;

const RelevanceSchema = z.object({
  keep: z.array(z.preprocess((v) => Number(v), z.number())),
});

/** The open data often tags places with the wrong cuisine ("Nana Tomyam" as
 * Italian), so an AI pass keeps only places that truly fit the search.
 * Null when the check can't run. */
async function relevantIndexes(query: string, places: SavedEatery[]): Promise<Set<number> | null> {
  if (aiBlocked() || places.length === 0) return places.length === 0 ? new Set() : null;
  const list = places
    .map((p, i) => `${i}: ${p.name} | ${p.category.replace(/_/g, ' ') || 'eatery'} | ${p.area}`)
    .join('\n');
  try {
    const check = generateObjectWithRetry('Relevance', {
      messages: [
        {
          role: 'user',
          content: `Someone searched a food app for: "${query}"

Places nearby (index: name | listed category | area). The listed category is often WRONG — judge mainly by the name and what you know about the place.

${list}

Return in "keep" only the indexes of places you KNOW mainly serve "${query}" or are well known for it (e.g. Saizeriya is Italian). Drop places whose name shows a different cuisine or dish (e.g. "Nana Tomyam" is Thai, not Italian; "Nasi Kukus & Western Food" is not Italian), generic names that don't show the food (e.g. "Humble Chef", "Art Food Cafe", "Damai Niaga"), steakhouses, cafes, bars, convenience stores, and anything you are unsure about. Being strict is better than showing irrelevant places.`,
        },
      ],
      schema: RelevanceSchema,
    });
    check.catch(() => undefined); // A late failure after the time limit is ignored.
    // Never keep people waiting on it: past the limit, name matches only.
    const res = await Promise.race([
      check,
      sleep(RELEVANCE_TIMEOUT_MS).then(() => {
        throw new Error('Relevance check timed out');
      }),
    ]);
    const keep = new Set(res.keep.filter((i) => Number.isInteger(i) && i >= 0 && i < places.length));
    console.log('[Places Saved] Relevance kept', keep.size, 'of', places.length);
    return keep;
  } catch (e) {
    noteAiFailure(e, 'Relevance check failed');
    return null;
  }
}

/** Our own saved list: no lookup fee. Null where it has no data. */
async function searchSaved(args: GoogleSearchArgs, userQuery: string): Promise<PlacesSearchResult | null> {
  const { textQuery, brand, center, area } = args;
  const reply = await fetchSavedEateries({
    textQuery,
    latitude: center.latitude,
    longitude: center.longitude,
    brand: !!brand,
    radiusKm: area?.radiusKm,
    limit: brand ? SAVED_SHOWN : SAVED_POOL,
  });
  if (!reply?.covered) return null;
  let places = reply.places;
  if (!brand && places.length > 0) {
    // A name that shows the food is kept; places matched only by their
    // (often wrong) listed category are checked by AI.
    const unsure = places.filter((p) => !p.byName);
    const keep = await relevantIndexes(userQuery, unsure);
    const approved = new Set(keep ? unsure.filter((_, i) => keep.has(i)) : []);
    const strict = places.filter((p) => p.byName || approved.has(p));
    // If the check couldn't run and no name matched, show what we have.
    if (keep || strict.length > 0) places = strict;
  }
  const results = places
    .slice(0, SAVED_SHOWN)
    .map(fromSaved)
    .map((r) => ({ ...r, distanceKm: resultDistanceKm(r, center) ?? undefined }));

  let notice = area ? `Showing results around ${area.label}.` : undefined;
  if (results.length === 0) {
    notice = area
      ? `No matching places found around ${area.label}.`
      : brand
        ? `Couldn't find "${brand}" nearby.`
        : `Nothing found within ${WIDE_RADIUS_KM} km of you.`;
  } else if (!area && reply.radiusKm > NEARBY_RADIUS_KM) {
    notice = brand
      ? `No branch within ${NEARBY_RADIUS_KM} km — showing the nearest ones.`
      : `Nothing within ${NEARBY_RADIUS_KM} km — showing places up to ${WIDE_RADIUS_KM} km away.`;
  }
  console.log('[Places Saved] Final:', results.length);
  return {
    results,
    totalResults: results.length,
    insufficientCredits: false,
    quotaExceeded: false,
    notice,
    saved: true,
    more: args,
  };
}

/** Adds Google Maps listings the saved list didn't have, nearest first. */
async function addGoogleResults(base: PlacesSearchResult, args: GoogleSearchArgs): Promise<PlacesSearchResult> {
  const google = await searchGoogle(args);
  if (typeof google === 'string') {
    return {
      ...base,
      notice: google === 'limit'
        ? 'The Google Maps search limit is used up for now.'
        : 'Google Maps search failed. Try again.',
    };
  }
  const added = google.results.filter(
    (g) => !base.results.some((r) => isSameLocation(r, g) && isSimilarName(r, g, true)),
  );
  const results = [...base.results, ...added].sort((a, b) => (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9));
  return {
    ...base,
    results,
    totalResults: results.length,
    more: undefined,
    fromGoogle: added.length > 0,
    notice: added.length > 0
      ? `Added ${added.length} more from Google Maps.`
      : 'Google Maps had nothing more to add.',
  };
}

/** Real listings from Google Maps, nearest first, under the same distance
 * rules as the free search. Returns the reason when Google can't answer. */
async function searchGoogle(opts: GoogleSearchArgs): Promise<PlacesSearchResult | 'limit' | 'error'> {
  const { textQuery, brand, center, area } = opts;
  const reply = await fetchGooglePlaces({
    textQuery,
    latitude: center.latitude,
    longitude: center.longitude,
    brand: !!brand,
    deviceId: await getDeviceId(),
  });
  if (reply.status !== 'ok') return reply.status;
  const all = (reply.places ?? [])
    .filter((p) => !brand || nameMatchesBrand(p.name, brand))
    .map((p) => fromGoogle(p, center.country ?? ''))
    .map((r) => ({ ...r, distanceKm: resultDistanceKm(r, center) ?? undefined }))
    .sort((a, b) => (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9));
  const within = (km: number) => all.filter((r) => r.distanceKm !== undefined && r.distanceKm <= km).slice(0, 40);

  const radiusKm = area ? area.radiusKm : NEARBY_RADIUS_KM;
  let final = within(radiusKm);
  let notice = area ? `Showing results around ${area.label}.` : undefined;

  if (final.length === 0 && !area) {
    // A brand may be further away, but never across the border.
    final = brand
      ? within(400).filter((r) => center.country === 'Singapore' || !/singapore/i.test(r.place.address))
      : within(WIDE_RADIUS_KM);
    if (final.length > 0) {
      notice = brand
        ? `No branch within ${NEARBY_RADIUS_KM} km — showing the nearest ones.`
        : `Nothing within ${NEARBY_RADIUS_KM} km — showing places up to ${WIDE_RADIUS_KM} km away.`;
    }
  }
  if (final.length === 0) {
    notice = area
      ? `No matching places found around ${area.label}.`
      : brand
        ? `Couldn't find "${brand}" in ${center.country ?? 'your country'}.`
        : `Nothing found within ${WIDE_RADIUS_KM} km of you.`;
  }
  console.log('[Places Google] Final:', final.length);
  return {
    results: final,
    totalResults: final.length,
    insufficientCredits: false,
    quotaExceeded: false,
    notice,
    fromGoogle: true,
  };
}

async function searchPlacesAI(query: string, userLocation?: UserLocation | null): Promise<PlacesSearchResult> {
  const isQuoted = /^["\u201c\u201d].*["\u201c\u201d]$/.test(query.trim());
  const cleanQuery = isQuoted ? query.trim().replace(/^["\u201c\u201d]|["\u201c\u201d]$/g, '') : query.trim();
  const empty = (extra: Partial<PlacesSearchResult>): PlacesSearchResult => ({
    results: [],
    totalResults: 0,
    insufficientCredits: Date.now() < aiCreditsExhaustedUntil,
    quotaExceeded: Date.now() < aiQuotaExhaustedUntil,
    ...extra,
  });

  // AI request 1 of 2: what is being asked for, and where.
  let cls: Classification | null = aiBlocked() ? null : await classifyQuery(cleanQuery);
  if (!cls) {
    const inArea = /^(.+?)\s+(?:in|at)\s+(.+)$/i.exec(cleanQuery);
    const what = inArea ? inArea[1] : cleanQuery;
    cls = {
      isBrand: false,
      kind: 'dish',
      officialName: what,
      areaName: inArea ? inArea[2] : '',
      areaLatitude: 0,
      areaLongitude: 0,
      foodTerms: queryTokens(what).map((t) => COUNTRY_CUISINE[t] ?? t),
    };
  }
  const isBrand = isQuoted || cls.isBrand;
  const officialName = isQuoted && !cls.areaName ? cleanQuery : cls.officialName;
  const foodTerms = (cls.foodTerms.length > 0 ? cls.foodTerms : queryTokens(cleanQuery))
    .map((t) => t.replace(/[^\p{L}\p{N} ]/gu, ''))
    .filter(Boolean);

  // Where to search: the named area if there is one, otherwise the user.
  let area: SearchArea | null = null;
  if (cls.areaName) {
    area = await geocodeArea(cls.areaName, cls.areaLatitude, cls.areaLongitude, userLocation);
    if (!area) return empty({ notice: `Couldn't find the area "${cls.areaName}". Check the spelling and try again.` });
  }
  const center = area?.center ?? userLocation ?? null;
  if (!center) {
    return empty({
      needsLocation: true,
      notice: 'Turn on location, or add an area to your search, e.g. “sushi in Bangsar”.',
    });
  }
  const radiusKm = area ? area.radiusKm : NEARBY_RADIUS_KM;

  // Our saved list first; Google Maps only where it has no data.
  const args: GoogleSearchArgs = {
    textQuery: isBrand ? officialName : googleTextQuery(cleanQuery, cls.areaName),
    brand: isBrand ? officialName : null,
    center,
    area,
  };
  const saved = await searchSaved(args, cleanQuery);
  if (saved) return saved;

  let googleNotice: string | undefined;
  {
    const google = await searchGoogle(args);
    if (typeof google !== 'string') return google;
    googleNotice =
      google === 'limit'
        ? 'The Google Maps search limit is used up for now — showing free map results.'
        : 'Google Maps search failed — showing free map results.';
  }

  const locationContext = area
    ? `\n\nSearch ONLY in and around ${area.label}${center.country ? `, ${center.country}` : ''} (lat ${center.latitude}, lon ${center.longitude}), within ${Math.round(radiusKm)} km. Give accurate coordinates.`
    : `\n\nThe user is at lat ${center.latitude}, lon ${center.longitude}${center.city ? `, in ${center.city}` : ''}${center.country ? `, ${center.country}` : ''}. Return real places as close to these coordinates as possible, within ${NEARBY_RADIUS_KM} km. Only if none exist that close, return places up to ${WIDE_RADIUS_KM} km away. Never go beyond that or outside ${center.country ?? 'this country'}${isBrand ? ' (exception: if this eatery has no branch nearby, return its nearest branches in the same country)' : ''}. Give accurate coordinates.`;
  const hint = isBrand
    ? `EATERY SEARCH: the user wants the eatery "${officialName}". Return ONLY real branches of this exact eatery that you are confident exist, nearest first. matchScore 95-100.`
    : `Return the best matching places close to the search location: a mix of well-known spots and everyday local favourites (stalls, kopitiams, cafes). Food terms: ${foodTerms.join(', ')}.`;

  const nameRegex = isBrand
    ? queryTokens(officialName).join('.*')
    : foodTerms.join('|');
  const mapSearch = (km: number) =>
    nameRegex
      ? searchOverpassFood(center.latitude, center.longitude, km, { nameRegex, idPrefix: 'osm-named', scoreBase: 99 })
      : Promise.resolve([] as PlaceResult[]);

  const startedAt = Date.now();

  // AI request 2 of 2 (one list, up to 20 places) alongside the free map data.
  let aiFailed = false;
  const [aiRes, mapped, nominatim] = await Promise.all([
    (async () => {
      if (aiBlocked()) {
        aiFailed = true;
        return { places: [], countryScope: '' };
      }
      try {
        const prompt = buildSearchPrompt(isBrand ? officialName : cleanQuery, locationContext, hint, isBrand);
        return await generateObjectWithRetry('Search', {
          messages: [{ role: 'user', content: prompt }],
          schema: PlacesResponseSchema,
        });
      } catch (err) {
        aiFailed = true;
        noteAiFailure(err, 'Search failed');
        return { places: [], countryScope: '' };
      }
    })(),
    mapSearch(Math.min(radiusKm, WIDE_RADIUS_KM)),
    searchNominatim(officialName, center, isBrand && !area),
  ]);

  const matches = (r: PlaceResult): boolean => {
    if (r.place.closed || !isFoodPlace(r)) return false;
    if (!r.place.latitude && !r.place.longitude) return false;
    if (isBrand) {
      return nameMatchesBrand(r.place.name, officialName);
    }
    // 'other' ("romantic dinner", "breakfast") has no dish words to match.
    return r.place.id.startsWith('osm-') || cls?.kind === 'other' || isAnyTokenRelevant(r, foodTerms);
  };
  // Real map places first so they win dedup against AI approximations.
  const prepare = (list: PlaceResult[]): PlaceResult[] =>
    deduplicatePlaces(list.filter(matches)).map((r) => ({
      ...r,
      distanceKm: resultDistanceKm(r, center) ?? undefined,
    }));
  const byDistance = (a: PlaceResult, b: PlaceResult) => (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9);
  const within = (list: PlaceResult[], km: number) =>
    list.filter((r) => r.distanceKm !== undefined && r.distanceKm <= km).sort(byDistance);

  // The AI's list is only used to find more REAL places on the map.
  const confirmed = await confirmOnMap(
    mapPlaces(aiRes.places, 0),
    center,
    Math.min(radiusKm, WIDE_RADIUS_KM),
  );
  let candidates = prepare([...mapped, ...confirmed, ...nominatim]);
  let final = within(candidates, radiusKm);
  let notice: string | undefined = area ? `Showing results around ${area.label}.` : undefined;

  if (final.length === 0 && !area) {
    if (isBrand) {
      // Nearest branches within the user's own country, always labelled.
      final = candidates
        .filter((r) => !center.country || !r.place.country || countriesMatch(r.place.country, center.country))
        .sort(byDistance);
      if (final.length > 0) notice = `No branch within ${NEARBY_RADIUS_KM} km — showing the nearest ones.`;
    } else {
      candidates = prepare([...(await mapSearch(WIDE_RADIUS_KM)), ...confirmed, ...nominatim]);
      final = within(candidates, WIDE_RADIUS_KM);
      if (final.length > 0) notice = `Nothing within ${NEARBY_RADIUS_KM} km — showing places up to ${WIDE_RADIUS_KM} km away.`;
    }
  }
  if (final.length === 0) {
    notice = area
      ? `No matching places found around ${area.label}.`
      : isBrand
        ? `Couldn't find "${officialName}" in ${center.country ?? 'your country'}.`
        : `Nothing found within ${WIDE_RADIUS_KM} km of you.`;
  }
  final = final.slice(0, TARGET_RESULTS);
  const mapDown = mapFailedAt >= startedAt;
  if (mapDown) {
    notice = [
      final.length > 0 ? notice : undefined,
      'The free map service is busy, so places are missing. Try again shortly.',
    ].filter(Boolean).join(' ');
  }
  console.log('[Places AI Search] Final:', final.length, 'kind:', isBrand ? 'brand' : cls.kind, 'area:', area?.label ?? '(user)', 'farthest km:', Math.round(Math.max(0, ...final.map((r) => r.distanceKm ?? 0))));

  if (googleNotice) notice = [googleNotice, notice].filter(Boolean).join(' ');

  const result: PlacesSearchResult = {
    ...empty({ notice, mapOnly: aiFailed }),
    results: final,
    totalResults: final.length,
  };
  return result;
}

async function reverseGeocodeWeb(latitude: number, longitude: number): Promise<{ city?: string; country?: string }> {
  try {
    const response = await fetch(
      `https://nominatim.openstreetmap.org/reverse?lat=${latitude}&lon=${longitude}&format=json&accept-language=en`
    );
    if (response.ok) {
      const data = await response.json();
      const address = data?.address;
      if (address) {
        return {
          city: address.city || address.town || address.village || address.suburb || address.state,
          country: address.country,
        };
      }
    }
  } catch (e) {
    console.log('[Places] Web reverse geocode failed:', e);
  }
  return {};
}

function isNearMeQuery(query: string): boolean {
  const q = query.toLowerCase();
  return q.includes('near me') || q.includes('nearby') || q.includes('around me') || q.includes('close to me') || q.includes('my area');
}

export function usePlacesSearch() {
  const [data, setData] = useState<PlacesSearchResult | null>(null);
  const [userLocation, setUserLocation] = useState<UserLocation | null>(null);
  const [locationReady, setLocationReady] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [locationPermissionDenied, setLocationPermissionDenied] = useState(false);

  // Auto-detect location lazily only when the Places tab is active.
  // Aggressive permission requests on mount crash the cloud simulator
  // with an opaque {} error because expo-location tries to talk to
  // hardware that doesn't exist.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    async function getLocation() {
      try {
        console.log('[Places] Starting location detection, platform:', Platform.OS);

        if (Platform.OS === 'web') {
          if ('geolocation' in navigator) {
            console.log('[Places] Requesting web geolocation...');
            navigator.geolocation.getCurrentPosition(
              async (position) => {
                if (cancelled) return;
                console.log('[Places] Web raw coords:', position.coords.latitude, position.coords.longitude);
                const loc: UserLocation = {
                  latitude: position.coords.latitude,
                  longitude: position.coords.longitude,
                };
                const geo = await reverseGeocodeWeb(loc.latitude, loc.longitude);
                loc.city = geo.city;
                loc.country = geo.country;
                if (!cancelled) {
                  setUserLocation(loc);
                  setLocationReady(true);
                  console.log('[Places] Web location detected:', loc);
                }
              },
              (err) => {
                console.log('[Places] Web geolocation error:', err.message, 'code:', err.code);
                if (!cancelled) {
                  setLocationError(err.message);
                  setLocationReady(true);
                }
              },
              { timeout: 15000, enableHighAccuracy: false, maximumAge: 300000 }
            );
          } else {
            console.log('[Places] Web geolocation not available');
            setLocationError('Geolocation not supported');
            setLocationReady(true);
          }
        }
        // On native, skip auto-detection — only resolve via explicit
        // requestLocationPermission() to avoid {} crash in cloud simulators.
      } catch (error) {
        console.log('[Places] Location error:', error);
        if (!cancelled) {
          setLocationError('Failed to get location. Please check your location settings.');
          setLocationReady(true);
        }
      }
    }

    // Only run on web — native auto-detection is disabled to prevent
    // expo-location from crashing the cloud simulator bridge.
    if (Platform.OS === 'web') {
      timer = setTimeout(() => {
        void getLocation();
      }, 500);
    } else {
      // Mark location as "not detected" without attempting native calls.
      setLocationReady(true);
    }

    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, []);

  /** Detects the user's location on demand. Returns the location, or null
   * when unavailable/denied. Truthy for boolean-style callers. */
  const requestLocationPermission = useCallback(async (): Promise<UserLocation | null> => {
    try {
      if (Platform.OS === 'web') {
        return new Promise<UserLocation | null>((resolve) => {
          if ('geolocation' in navigator) {
            navigator.geolocation.getCurrentPosition(
              async (position) => {
                const loc: UserLocation = {
                  latitude: position.coords.latitude,
                  longitude: position.coords.longitude,
                };
                const geo = await reverseGeocodeWeb(loc.latitude, loc.longitude);
                loc.city = geo.city;
                loc.country = geo.country;
                setUserLocation(loc);
                setLocationReady(true);
                setLocationError(null);
                setLocationPermissionDenied(false);
                resolve(loc);
              },
              () => resolve(null),
              { timeout: 15000, enableHighAccuracy: false, maximumAge: 300000 }
            );
          } else {
            resolve(null);
          }
        });
      } else {
        const Location = await import('expo-location');
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status === 'granted') {
          const position = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.Balanced,
          });
          const loc: UserLocation = {
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
          };
          const geo = await reverseGeocode(loc.latitude, loc.longitude);
          loc.city = geo.city;
          loc.country = geo.country;
          setUserLocation(loc);
          setLocationReady(true);
          setLocationError(null);
          setLocationPermissionDenied(false);
          return loc;
        }
        setLocationPermissionDenied(true);
        return null;
      }
    } catch (error) {
      console.log('[Places] Manual location request error:', error);
      return null;
    }
  }, []);

  const mutation = useMutation({
    mutationFn: (v: { query: string; location: UserLocation | null }) =>
      searchPlacesAI(v.query, v.location),
    onSuccess: (result) => {
      console.log("[Places Search] Success:", result.totalResults, "results");
      setData(result);
    },
    onError: (error) => {
      console.error("[Places Search] Error:", error);
    },
  });

  const moreMutation = useMutation({
    mutationFn: async (base: PlacesSearchResult) => ({
      base,
      result: base.more ? await addGoogleResults(base, base.more) : base,
    }),
    // Ignore the answer if the user has searched again meanwhile.
    onSuccess: ({ base, result }) => setData((current) => (current === base ? result : current)),
  });
  const findMore = () => {
    if (data?.more && !moreMutation.isPending) moreMutation.mutate(data);
  };

  // Detect the user's location BEFORE searching so results are scoped to
  // where they actually are. On web this reuses the browser geolocation
  // prompt; on native it fires the explicit permission request (safe inside
  // try/catch). If detection fails, search globally like before.
  const search = useCallback(async (query: string) => {
    const q = query.trim();
    if (q.length === 0) return;
    let loc = userLocation;
    if (!loc) {
      console.log('[Places] No location yet — detecting before search');
      loc = await requestLocationPermission();
    }
    mutation.mutate({ query: q, location: loc });
  }, [userLocation, requestLocationPermission, mutation]);

  const clearResults = useCallback(() => {
    setData(null);
  }, []);

  const needsLocationForQuery = useCallback((query: string): boolean => {
    return isNearMeQuery(query) && !userLocation;
  }, [userLocation]);

  return {
    data,
    isLoading: mutation.isPending,
    isError: mutation.isError,
    error: mutation.error,
    search,
    locationReady,
    locationDetected: userLocation !== null,
    locationCoords: userLocation,
    locationCity: userLocation?.city ?? null,
    locationError,
    locationPermissionDenied,
    insufficientCredits: data?.insufficientCredits ?? false,
    quotaExceeded: data?.quotaExceeded ?? false,
    needsLocationForQuery,
    requestLocationPermission,
    clearResults,
    findMore,
    isFindingMore: moreMutation.isPending,
    refetch: () => {
      if (mutation.variables) {
        mutation.mutate(mutation.variables);
      }
    },
  };
}
