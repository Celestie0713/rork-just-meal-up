/**
 * EateryStore — our own saved list of eateries, built from Overture Maps open
 * data (overturemaps.org), so a search costs no AI lookup.
 *
 * One row per ~5.5 km grid square holding that square's eateries as JSON, so a
 * whole country is only a few thousand rows. Filled by
 * scripts/import-eateries.py.
 */

import { DurableObject } from "cloudflare:workers";
import { matchesBrand, foodMatcher, nameMatcher } from "./eatery-match";

/** [id, name, lat, lng, area, category, address, countryCode] */
type Row = [string, string, number, number, string, string, string, string];

export interface Eatery {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  area: string;
  address: string;
  category: string;
  country: string;
  /** The name itself shows the food searched for. */
  byName: boolean;
}

const CELLS_PER_DEGREE = 20;
const NEARBY_KM = 30;
const WIDE_KM = 100;
const FAR_BRANCH_KM = 400;
const MAX_RESULTS = 40;

function km(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = Math.PI / 180;
  const x = (bLng - aLng) * rad * Math.cos(((aLat + bLat) / 2) * rad);
  return Math.hypot(x, (bLat - aLat) * rad) * 6371;
}

export class EateryStore extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS cells (y INTEGER, x INTEGER, data TEXT, PRIMARY KEY (y, x))");
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const body = (await request.json()) as Record<string, unknown>;
    if (path === "/eateries/import") {
      for (const [y, x, data] of body.rows as [number, number, string][]) {
        this.ctx.storage.sql.exec("INSERT OR REPLACE INTO cells (y, x, data) VALUES (?, ?, ?)", y, x, data);
      }
      return Response.json({ ok: true });
    }
    return Response.json(this.search(body));
  }

  /** Every matching eatery within `radius` km, nearest first. */
  private scan(lat: number, lng: number, radius: number, match: (r: Row) => boolean) {
    const dy = radius / 111;
    const dx = dy / Math.cos((lat * Math.PI) / 180);
    const cell = (v: number) => Math.floor(v * CELLS_PER_DEGREE);
    const found: { row: Row; km: number }[] = [];
    const cursor = this.ctx.storage.sql.exec<{ data: string }>(
      "SELECT data FROM cells WHERE y BETWEEN ? AND ? AND x BETWEEN ? AND ?",
      cell(lat - dy), cell(lat + dy), cell(lng - dx), cell(lng + dx),
    );
    for (const { data } of cursor) {
      for (const row of JSON.parse(data) as Row[]) {
        const d = km(lat, lng, row[2], row[3]);
        if (d <= radius && match(row)) found.push({ row, km: d });
      }
    }
    return found.sort((a, b) => a.km - b.km);
  }

  private search(body: Record<string, unknown>) {
    const lat = Number(body.latitude);
    const lng = Number(body.longitude);
    const textQuery = String(body.textQuery ?? "").slice(0, 120);
    const brand = body.brand === true;
    const areaKm = Number(body.radiusKm) || 0;
    // The app asks for a bigger pool when it double-checks relevance itself.
    const maxResults = Math.min(Math.max(Number(body.limit) || MAX_RESULTS, 1), 100);
    const y = Math.floor(lat * CELLS_PER_DEGREE);
    const x = Math.floor(lng * CELLS_PER_DEGREE);
    const covered =
      this.ctx.storage.sql
        .exec("SELECT 1 FROM cells WHERE y BETWEEN ? AND ? AND x BETWEEN ? AND ? LIMIT 1", y - 2, y + 2, x - 2, x + 2)
        .toArray().length > 0;
    if (!covered) return { covered, places: [], radiusKm: 0 };

    const food = foodMatcher(textQuery);
    const inName = nameMatcher(textQuery);
    const match = brand ? (r: Row) => matchesBrand(r[1], textQuery) : (r: Row) => food(r[1], r[5]);
    // Small circle first: dense cities fill the list without reading far out.
    const steps = areaKm > 0 ? [areaKm] : [10, NEARBY_KM, brand ? FAR_BRANCH_KM : WIDE_KM];
    let found: { row: Row; km: number }[] = [];
    let radiusKm = steps[0];
    for (const step of steps) {
      // Only go past "nearby" when there is nothing at all closer.
      if (step > NEARBY_KM && areaKm === 0 && found.length > 0) break;
      radiusKm = step;
      found = this.scan(lat, lng, step, match);
      if (found.filter((f) => brand || inName(f.row[1])).length >= maxResults) break;
    }

    // A far branch must not be across a border.
    if (brand && radiusKm > NEARBY_KM) {
      const home = this.scan(lat, lng, 10, () => true)[0]?.row[7];
      if (home) found = found.filter((f) => f.row[7] === home);
    }

    // Places matched only by their listed category get their own allowance,
    // so they can't crowd out places whose name shows the food.
    const categoryCap = brand ? 0 : Math.min(60, maxResults);
    let named = 0;
    let unnamed = 0;
    const places: Eatery[] = [];
    const seen: { key: string; lat: number; lng: number }[] = [];
    for (const { row } of found) {
      const [id, name, pLat, pLng, area, category, address, country] = row;
      const key = name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      if (seen.some((s) => s.key === key && km(s.lat, s.lng, pLat, pLng) < 0.25)) continue;
      seen.push({ key, lat: pLat, lng: pLng });
      const byName = brand || inName(name);
      if (byName ? named >= maxResults : unnamed >= categoryCap) continue;
      if (byName) named++;
      else unnamed++;
      places.push({ id, name, latitude: pLat, longitude: pLng, area, category, address, country, byName });
      if (named >= maxResults && unnamed >= categoryCap) break;
    }
    return { covered, places, radiusKm };
  }
}
