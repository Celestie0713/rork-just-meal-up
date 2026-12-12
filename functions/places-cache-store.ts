/**
 * PlacesCacheStore — a singleton Durable Object that caches AI place-search
 * results so repeated queries don't bill the AI gateway again.
 *
 * Reached through the platform `env.DO` binding with the
 * `X-Rork-DO-Class` / `X-Rork-DO-Id` headers, like GroupStore / MealUpStore.
 *
 * The client keys an entry by (normalized query, location bucket):
 *   - "near me" queries bucket coordinates to a ~55 km grid, so everyone in
 *     the same city shares one cached result per query.
 *   - other queries bucket by the user's country (AI results are country-
 *     scoped), or "global" when no location is known.
 *
 * Routes (paths mirror the public API so index.ts can forward as is):
 *   GET  /places-cache?q=<query>&loc=<bucket>   — cached result or 404
 *   POST /places-cache                          — body: { query, loc, result }
 */

import { DurableObject } from "cloudflare:workers";

import { CORS_HEADERS } from "./group-store";

type Env = {
  STRIPE_SECRET_KEY: string;
  DO: Fetcher;
};

/** How long a cached search result stays fresh. Places change slowly —
 *  72h captures most repeat queries while keeping "permanently closed"
 *  risk acceptable (the AI-side closed filter also drops those on refresh). */
const CACHE_TTL_MS = 72 * 60 * 60 * 1000;

/** Swept on every write: entries older than this are deleted outright. */
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** Same normalization the client does before hashing — lower-case, collapse
 *  whitespace, so "  Sushi   near me " and "sushi near me" share a key. */
function normalizeQuery(q: string): string {
  return (q ?? "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 200);
}

export class PlacesCacheStore extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS places_cache (
        cache_key TEXT PRIMARY KEY,
        results TEXT NOT NULL,
        total_results INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      )
    `);
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (request.method === "GET" && path === "/places-cache") {
        return this.lookup(url);
      }

      if (request.method === "POST" && path === "/places-cache") {
        return this.store(request);
      }

      return Response.json({ error: "not found" }, { status: 404, headers: CORS_HEADERS });
    } catch (e) {
      console.error("PlacesCacheStore error:", e);
      return Response.json(
        { error: e instanceof Error ? e.message : "Internal error" },
        { status: 500, headers: CORS_HEADERS },
      );
    }
  }

  private lookup(url: URL): Response {
    const q = normalizeQuery(url.searchParams.get("q") ?? "");
    const loc = (url.searchParams.get("loc") ?? "global").slice(0, 120);
    if (!q) {
      return Response.json({ error: "Missing q parameter" }, { status: 400, headers: CORS_HEADERS });
    }
    const key = `${q}|${loc}`;
    const now = Date.now();
    const row = this.ctx.storage.sql
      .exec<Record<string, unknown>>(
        "SELECT results, total_results, created_at FROM places_cache WHERE cache_key = ?",
        key,
      )
      .toArray()[0];

    if (!row) {
      return Response.json({ cached: false }, { headers: CORS_HEADERS });
    }

    const createdAt = Number(row.created_at);
    if (!Number.isFinite(createdAt) || now - createdAt > CACHE_TTL_MS) {
      // Expired — treat as a miss and drop it so the table stays lean.
      this.ctx.storage.sql.exec("DELETE FROM places_cache WHERE cache_key = ?", key);
      return Response.json({ cached: false }, { headers: CORS_HEADERS });
    }

    let results: unknown;
    try {
      results = JSON.parse(String(row.results));
    } catch {
      // Corrupt entry — drop it and report a miss.
      this.ctx.storage.sql.exec("DELETE FROM places_cache WHERE cache_key = ?", key);
      return Response.json({ cached: false }, { headers: CORS_HEADERS });
    }

    return Response.json(
      {
        cached: true,
        result: results,
        ageHours: Math.round(((now - createdAt) / 3_600_000) * 10) / 10,
      },
      { headers: CORS_HEADERS },
    );
  }

  private async store(request: Request): Promise<Response> {
    const body = (await request.json()) as {
      query?: string;
      loc?: string;
      result?: { results?: unknown[]; totalResults?: number };
    };
    const q = normalizeQuery(body.query ?? "");
    const loc = (body.loc ?? "global").slice(0, 120);
    const results = body.result?.results;
    if (!q || !Array.isArray(results) || results.length === 0) {
      return Response.json(
        { error: "Missing query or results" },
        { status: 400, headers: CORS_HEADERS },
      );
    }

    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO places_cache (cache_key, results, total_results, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (cache_key) DO UPDATE SET
         results = excluded.results,
         total_results = excluded.total_results,
         created_at = excluded.created_at`,
      `${q}|${loc}`,
      JSON.stringify(body.result),
      Number(body.result?.totalResults) || results.length,
      now,
    );

    // Opportunistic sweep — keeps the table from growing forever.
    this.ctx.storage.sql.exec(
      "DELETE FROM places_cache WHERE created_at < ?",
      now - PRUNE_AFTER_MS,
    );

    return Response.json({ ok: true }, { headers: CORS_HEADERS });
  }
}
