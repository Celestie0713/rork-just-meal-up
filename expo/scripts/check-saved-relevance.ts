// Compares saved-list results before and after the AI relevance check.
// Run: bun expo/scripts/check-saved-relevance.ts "italian" "congee"
import { createGateway, generateObject } from 'ai';
import { z } from 'zod';

const BACKEND = 'https://just-meal-up-backend.rork.app';
const gateway = createGateway({
  baseURL: 'https://toolkit.rork.com/v2/vercel/v3/ai',
  apiKey: 'server-proxied',
  fetch: async (url, init) => {
    const res = await fetch(`${BACKEND}/places-ai`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: String(url),
        body: typeof init?.body === 'string' ? init.body : '',
        deviceId: 'relevance-check-script',
        headers: Object.fromEntries([...new Headers(init?.headers).entries()].filter(([n]) => n.startsWith('ai-'))),
        modelId: new Headers(init?.headers).get('ai-language-model-id') ?? '',
      }),
    });
    return new Response(await res.text(), { status: res.status, headers: { 'Content-Type': 'application/json' } });
  },
});

type P = { name: string; category: string; area: string; byName?: boolean };
for (const query of process.argv.slice(2)) {
  const r = await fetch(`${BACKEND}/eateries/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ textQuery: query, latitude: 3.056, longitude: 101.807, brand: false, limit: 40 }),
  });
  const { places: all } = (await r.json()) as { places: P[] };
  const named = all.filter((p) => p.byName);
  const places = all.filter((p) => !p.byName);
  const list = places.map((p, i) => `${i}: ${p.name} | ${p.category.replace(/_/g, ' ')} | ${p.area}`).join('\n');
  const t = Date.now();
  const { object } = await generateObject({
    model: gateway(process.env.MODEL ?? 'google/gemini-3.5-flash-lite'),
    schema: z.object({ keep: z.array(z.number()) }),
    prompt: `Someone searched a food app for: "${query}"

Places nearby (index: name | listed category | area). The listed category is often WRONG — judge mainly by the name and what you know about the place.

${list}

Return in "keep" only the indexes of places you KNOW mainly serve "${query}" or are well known for it (e.g. Saizeriya is Italian). Drop places whose name shows a different cuisine or dish (e.g. "Nana Tomyam" is Thai, not Italian; "Nasi Kukus & Western Food" is not Italian), generic names that don't show the food (e.g. "Humble Chef", "Art Food Cafe", "Damai Niaga"), steakhouses, cafes, bars, convenience stores, and anything you are unsure about. Being strict is better than showing irrelevant places.`,
  });
  const keep = new Set(object.keep);
  console.log(`\n== ${query}: ${named.length} by name, AI kept ${keep.size}/${places.length} in ${Date.now() - t} ms`);
  console.log('DROPPED:', places.filter((_, i) => !keep.has(i)).slice(0, 25).map((p) => p.name).join(' · '));
  console.log('AI KEPT:', places.filter((_, i) => keep.has(i)).slice(0, 25).map((p) => p.name).join(' · '));
}
