/**
 * Places search quality test — runs the SAME calls the app's
 * use-places-search makes (classification + 3 batches on Flash Lite) for a
 * few real queries, and reports result counts, field quality, and cost
 * estimates. Needs AI gateway credits in the account balance.
 *
 * Run:  cd expo && rork env run -- bun scripts/test-places-quality.ts
 * (or with specific queries: rork env run -- bun scripts/test-places-quality.ts "MK Dinner Kajang" "sushi near me")
 */

import { createGateway, generateObject } from 'ai';
import { z } from 'zod';

const TOOLKIT_URL = process.env['EXPO_PUBLIC_TOOLKIT_URL'] ?? 'https://toolkit.rork.com';
const MODEL_ID = 'google/gemini-3.5-flash-lite';

const gateway = createGateway({
  baseURL: `${TOOLKIT_URL}/v2/vercel/v3/ai`,
  apiKey: process.env['EXPO_PUBLIC_RORK_TOOLKIT_SECRET_KEY'] ?? '',
});

const nullableString = z.preprocess((v) => (v === null || v === undefined ? '' : String(v)), z.string());
const nullableNumber = z.preprocess((v) => {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'string') return isNaN(parseFloat(v)) ? 0 : parseFloat(v);
  return typeof v === 'number' ? v : 0;
}, z.number());

const PlaceSchema = z.object({
  name: nullableString,
  address: nullableString,
  city: nullableString,
  country: nullableString,
  latitude: nullableNumber,
  longitude: nullableNumber,
  rating: nullableNumber,
  priceLevel: nullableNumber,
  placeType: z.array(z.string()).default([]),
  cuisineEmoji: nullableString,
  description: nullableString,
  matchScore: nullableNumber,
  closed: z.boolean().default(false),
});

const ResponseSchema = z.object({
  places: z.array(PlaceSchema).max(10),
  countryScope: nullableString,
});

const QUERIES = process.argv.slice(2).length > 0
  ? process.argv.slice(2)
  : ['Don Omakase', 'best nasi lemak in Malaysia', 'sushi near me'];

function audit(places: z.infer<typeof PlaceSchema>[]): string[] {
  const problems: string[] = [];
  const unnamed = places.filter((p) => !p.name).length;
  if (unnamed) problems.push(`${unnamed} place(s) missing a name`);
  const noCoords = places.filter((p) => p.latitude === 0 && p.longitude === 0).length;
  if (noCoords) problems.push(`${noCoords} place(s) at (0,0) — likely hallucinated`);
  const closed = places.filter((p) => p.closed).length;
  if (closed) problems.push(`${closed} permanently closed place(s) included`);
  const longDesc = places.filter((p) => p.description.length > 160).length;
  if (longDesc) problems.push(`${longDesc} description(s) over 160 chars`);
  const noEmoji = places.filter((p) => !p.cuisineEmoji).length;
  if (noEmoji) problems.push(`${noEmoji} missing cuisine emoji`);
  const countries = new Set(places.filter((p) => p.country).map((p) => p.country));
  if (countries.size > 1) problems.push(`mixed countries: ${[...countries].join(', ')}`);
  return problems;
}

async function searchQuery(query: string): Promise<void> {
  const prompt = `List up to 10 real, currently-operating places people visit to eat or drink for the search "${query}". For each: name, address (area/district only), city, country, latitude, longitude, rating (1-5, 0 if unknown), priceLevel (1-4, 0 if unknown), placeType (array), cuisineEmoji (single emoji), description (ONE short sentence, max ~15 words), matchScore (0-100), closed (boolean). Never return hotels, parks, shops, or permanently closed places. Also return countryScope: the ONE country all results are in (empty string if unknown).`;

  const t0 = Date.now();
  const seen: z.infer<typeof ResponseSchema>['places'] = [];
  try {
    const batches = await Promise.all(
      [1, 2, 3].map((n) =>
        generateObject({
          model: gateway(MODEL_ID),
          maxOutputTokens: 6000,
          messages: [{ role: 'user', content: `${prompt}\n\nBATCH ${n}/3: ${n === 1 ? 'famous and iconic places' : n === 2 ? 'local favorites and hidden gems' : 'neighborhood spots and everyday eateries'}.` }],
          schema: ResponseSchema,
        })
      )
    );
    for (const b of batches) seen.push(...b.object.places);

    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`\n=== "${query}" — ${seen.length} results in ${elapsed}s ===`);
    console.log(`countryScope: ${batches.map((b) => b.object.countryScope).filter(Boolean)[0] || '(none)'}`);
    for (const p of seen.slice(0, 30)) {
      console.log(`  ${p.cuisineEmoji || '🍽️'} ${p.name} — ${p.address}, ${p.city}, ${p.country} (${p.rating || '?'}★, match ${p.matchScore})`);
    }
    const problems = audit(seen);
    console.log(problems.length ? `QUALITY: ${problems.join('; ')}` : 'QUALITY: clean');
  } catch (e: any) {
    const status = e?.statusCode ?? e?.status ?? '';
    console.error(`\n=== "${query}" FAILED (${status}) ===`);
    console.error(String(e?.message ?? e).slice(0, 300));
    if (String(status) === '402') {
      console.error('→ Gateway balance empty. Top up Rork account credits first, then re-run.');
    }
  }
}

for (const q of QUERIES) await searchQuery(q);
