/**
 * Real eateries from Google Maps, through Gemini's "Grounding with Google Maps"
 * on the AI gateway. Only the Maps sources are used (never the model's own
 * prose), so every result is an actual listing. Each lookup costs AI credits,
 * so it is counted and capped first (PlacesQuotaStore). Google's terms don't
 * allow storing these results, so nothing here is cached.
 */

import { CORS_HEADERS } from "./group-store";

type Env = {
  DO: Fetcher;
  EXPO_PUBLIC_RORK_TOOLKIT_SECRET_KEY: string;
  EXPO_PUBLIC_TOOLKIT_URL?: string;
};

export interface MapsPlace {
  id: string;
  name: string;
  url: string;
  latitude: number;
  longitude: number;
  address: string;
  area: string;
}

/** One lookup returns at most ~15 listings, so look from several spots about
 * 4.5 km apart and merge. An eatery's name needs far fewer. */
const FOOD_SPOTS = [
  [0, 0], [0.04, 0], [-0.04, 0], [0, 0.04], [0, -0.04], [0.035, -0.035], [-0.035, 0.035], [-0.035, -0.035],
];
const BRAND_SPOTS = [[0, 0], [0.06, 0], [-0.06, 0]];

async function reserve(env: Env, deviceId: string, lookups: number): Promise<boolean> {
  const req = new Request("https://do.internal/places-quota/google", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId, lookups }),
  });
  req.headers.set("X-Rork-DO-Class", "PlacesQuotaStore");
  req.headers.set("X-Rork-DO-Id", "global");
  const res = (await (await env.DO.fetch(req)).json()) as { allowed?: boolean };
  return res.allowed === true;
}

/** Turns a Maps source into a place; null when it carries no position
 * (review snippets) or says the business is closed. */
export function parseMapsSource(maps: { placeId?: string; uri?: string; title?: string; text?: string }): MapsPlace | null {
  const text = maps.text ?? "";
  const spot = /\*\*Location:\*\*\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/.exec(text);
  if (!maps.placeId || !maps.uri || !maps.title || !spot) return null;
  if (/permanently closed|temporarily closed/i.test(text)) return null;
  const address = /\*\*Address:\*\*\s*(.+)/.exec(text)?.[1]?.trim() ?? "";
  // "Jalan 1, Taman X, 43200 Kajang, Selangor" → "Kajang"
  const parts = address.split(",").map((s) => s.trim()).filter(Boolean);
  const postcodePart = parts.find((s) => /^\d{4,6}\s+\D/.test(s));
  const area = postcodePart?.replace(/^\d+\s+/, "") ?? parts[parts.length - 2] ?? parts[0] ?? "";
  return {
    id: maps.placeId,
    name: maps.title.replace(/^Review of /, "").replace(/ - Google Maps$/, "").trim(),
    url: maps.uri,
    latitude: Number(spot[1]),
    longitude: Number(spot[2]),
    address,
    area,
  };
}

type Grounding = { groundingChunks?: { maps?: Parameters<typeof parseMapsSource>[0] }[] };

async function lookup(env: Env, text: string, latitude: number, longitude: number): Promise<MapsPlace[] | null> {
  const base = env.EXPO_PUBLIC_TOOLKIT_URL || "https://toolkit.rork.com";
  const model = "google/gemini-3.5-flash-lite";
  try {
    const res = await fetch(`${base}/v2/vercel/v3/ai/language-model`, {
      method: "POST",
      signal: AbortSignal.timeout(20000),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.EXPO_PUBLIC_RORK_TOOLKIT_SECRET_KEY}`,
        "ai-language-model-id": model,
        "ai-language-model-specification-version": "3",
        "ai-language-model-streaming": "false",
        "ai-gateway-protocol-version": "0.0.1",
      },
      body: JSON.stringify({
        prompt: [{ role: "user", content: [{ type: "text", text }] }],
        tools: [{ type: "provider", id: "google.google_maps", name: "google_maps", args: {} }],
        providerOptions: { google: { retrievalConfig: { latLng: { latitude, longitude } } } },
      }),
    });
    if (!res.ok) {
      console.error(`places-google: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      return null;
    }
    const data = (await res.json()) as {
      providerMetadata?: { google?: { groundingMetadata?: Grounding }; vertex?: { groundingMetadata?: Grounding } };
    };
    const meta = data.providerMetadata?.google ?? data.providerMetadata?.vertex;
    return (meta?.groundingMetadata?.groundingChunks ?? [])
      .map((c) => (c.maps ? parseMapsSource(c.maps) : null))
      .filter((p): p is MapsPlace => p !== null);
  } catch (e) {
    console.error("places-google lookup failed:", e);
    return null;
  }
}

export async function handleGooglePlaces(request: Request, env: Env): Promise<Response> {
  const reply = (body: unknown, status = 200): Response =>
    Response.json(body, { status, headers: CORS_HEADERS });
  if (request.method !== "POST") return reply({ error: "not found" }, 404);
  try {
    const body = (await request.json()) as {
      textQuery?: unknown;
      latitude?: unknown;
      longitude?: unknown;
      brand?: unknown;
      deviceId?: unknown;
    };
    const textQuery = typeof body.textQuery === "string" ? body.textQuery.trim().slice(0, 120) : "";
    const lat = Number(body.latitude);
    const lng = Number(body.longitude);
    if (!textQuery || !(Math.abs(lat) <= 89) || !(Math.abs(lng) <= 179)) {
      return reply({ error: "invalid search" }, 400);
    }
    const deviceId = typeof body.deviceId === "string" ? body.deviceId.slice(0, 80) : "unknown";
    const spots = body.brand ? BRAND_SPOTS : FOOD_SPOTS;
    if (!(await reserve(env, deviceId, spots.length))) return reply({ status: "limit" });

    const prompt = body.brand
      ? `Find every branch of "${textQuery}" near me on Google Maps, nearest first.`
      : `Find places to eat "${textQuery}" nearest to me on Google Maps.`;
    const found = await Promise.all(spots.map(([a, b]) => lookup(env, prompt, lat + a, lng + b)));
    if (found.every((list) => list === null)) return reply({ status: "error" });
    const unique = new Map<string, MapsPlace>();
    for (const place of found.flatMap((list) => list ?? [])) unique.set(place.id, place);
    console.log(`places-google: ${unique.size} places from ${spots.length} lookups`);
    return reply({ status: "ok", places: [...unique.values()] });
  } catch (e) {
    console.error("places-google error:", e);
    return reply({ status: "error" });
  }
}
