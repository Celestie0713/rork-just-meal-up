/**
 * PlacesQuotaStore — a singleton Durable Object that keeps a per-device
 * daily budget for AI place-search requests, so one abusive user or a bug
 * can't burn the whole AI balance in minutes.
 *
 * Reached through the platform `env.DO` binding with the
 * `X-Rork-DO-Class` / `X-Rork-DO-Id` headers, like GroupStore / MealUpStore.
 *
 * Routes (forwarded from index.ts's /places-ai proxy):
 *   POST /places-quota/check   — body { deviceId, globalCap? }; counts one
 *                                AI request and answers whether the device
 *                                is still within today's budget (and,
 *                                when globalCap is set, the shared budget).
 *   GET  /places-quota?device= — current usage without counting (tests).
 *
 * The budget counts individual AI calls (classify + batches + top-up), not
 * searches: 120 calls/day ≈ 24 fresh searches, while a typical person does
 * 2-5. Cached searches never reach here — they are answered by
 * PlacesCacheStore without touching the AI.
 */

import { DurableObject } from "cloudflare:workers";

import { CORS_HEADERS } from "./group-store";

type Env = {
  STRIPE_SECRET_KEY: string;
  DO: Fetcher;
};

/** Daily per-device cap on AI requests. */
const DAILY_AI_REQUEST_LIMIT = 120;

/** Google Maps lookups cost AI credits (about US$0.015 each at list price; a
 * food search uses 8), so they are capped: 500 searches a month in total and
 * 10 a day per device. */
const MONTHLY_GOOGLE_LIMIT = 4000;
const DAILY_GOOGLE_DEVICE_LIMIT = 80;

/** The AI free tier resets at midnight Pacific — use the same day boundary
 * so a paid-gateway switch later lines up naturally. */
function pacificDayKey(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export class PlacesQuotaStore extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS ai_quota (
        device_id TEXT NOT NULL,
        day TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, day)
      )
    `);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS google_quota (
        id TEXT NOT NULL,
        period TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (id, period)
      )
    `);
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (request.method === "GET" && path === "/places-quota") {
        return this.status(url);
      }

      if (request.method === "POST" && path === "/places-quota/check") {
        return this.checkAndCount(request);
      }

      if (request.method === "POST" && path === "/places-quota/google") {
        return this.countGoogle(request);
      }

      return Response.json({ error: "not found" }, { status: 404, headers: CORS_HEADERS });
    } catch (e) {
      console.error("PlacesQuotaStore error:", e);
      return Response.json(
        { error: e instanceof Error ? e.message : "Internal error" },
        { status: 500, headers: CORS_HEADERS },
      );
    }
  }

  /** Reserves a search's Google lookups against the month and the device's day. */
  private async countGoogle(request: Request): Promise<Response> {
    const payload = (await request.json().catch(() => ({}))) as { deviceId?: string; lookups?: number };
    const lookups = Math.min(8, Math.max(1, Math.floor(payload.lookups ?? 1)));
    const deviceId = (payload.deviceId || "unknown").slice(0, 80);
    const day = pacificDayKey();
    const month = day.slice(0, 7);
    const used = (id: string, period: string): number => {
      const row = this.ctx.storage.sql
        .exec<Record<string, unknown>>("SELECT count FROM google_quota WHERE id = ? AND period = ?", id, period)
        .toArray()[0];
      return row ? Number(row.count) : 0;
    };
    const allowed =
      used("__month__", month) + lookups <= MONTHLY_GOOGLE_LIMIT &&
      used(deviceId, day) + lookups <= DAILY_GOOGLE_DEVICE_LIMIT;
    if (allowed) {
      for (const [id, period] of [["__month__", month], [deviceId, day]]) {
        this.ctx.storage.sql.exec(
          `INSERT INTO google_quota (id, period, count) VALUES (?, ?, ?)
           ON CONFLICT(id, period) DO UPDATE SET count = count + ?`,
          id,
          period,
          lookups,
          lookups,
        );
      }
    }
    return Response.json({ allowed }, { headers: CORS_HEADERS });
  }

  /** GET /places-quota?device=<id> — current usage without counting. */
  private status(url: URL): Response {
    const deviceId = (url.searchParams.get("device") ?? "").slice(0, 80);
    if (!deviceId) {
      return Response.json({ error: "Missing device parameter" }, { status: 400, headers: CORS_HEADERS });
    }
    const count = this.countFor(deviceId);
    return Response.json(
      { count, limit: DAILY_AI_REQUEST_LIMIT, remaining: Math.max(0, DAILY_AI_REQUEST_LIMIT - count) },
      { headers: CORS_HEADERS },
    );
  }

  private countFor(deviceId: string): number {
    const day = pacificDayKey();
    const row = this.ctx.storage.sql
      .exec<Record<string, unknown>>(
        "SELECT count FROM ai_quota WHERE device_id = ? AND day = ?",
        deviceId,
        day,
      )
      .toArray()[0];
    return row ? Number(row.count) : 0;
  }

  /** POST /places-quota/check — body { deviceId, globalCap? }. Atomic: DO
   * requests are serialized, so read-then-write cannot race. When globalCap
   * is set, a shared '__global__' counter is also incremented and reported
   * (used to stay inside the free Gemini tier's 500 requests/day). */
  private async checkAndCount(request: Request): Promise<Response> {
    const payload = (await request.json().catch(() => ({}))) as { deviceId?: string; globalCap?: number };
    const deviceId = (payload.deviceId ?? "").slice(0, 80);
    if (!deviceId) {
      return Response.json({ error: "Missing deviceId" }, { status: 400, headers: CORS_HEADERS });
    }
    const day = pacificDayKey();
    const now = Date.now();
    const count = this.countFor(deviceId);

    if (count >= DAILY_AI_REQUEST_LIMIT) {
      return Response.json(
        { allowed: false, count, limit: DAILY_AI_REQUEST_LIMIT },
        { headers: CORS_HEADERS },
      );
    }

    // NOTE: this backend's sql.exec takes bindings as VARARGS, not arrays.
    const upsert = (id: string): void =>
      this.ctx.storage.sql.exec(
        `INSERT INTO ai_quota (device_id, day, count, updated_at) VALUES (?, ?, 1, ?)
         ON CONFLICT(device_id, day) DO UPDATE SET count = count + 1, updated_at = ?`,
        id,
        day,
        now,
        now,
      );
    upsert(deviceId);

    const globalCap =
      typeof payload.globalCap === "number" && payload.globalCap > 0
        ? Math.floor(payload.globalCap)
        : 0;
    let globalCount = 0;
    if (globalCap > 0) {
      globalCount = this.countFor("__global__");
      if (globalCount < globalCap) upsert("__global__");
    }

    // Housekeeping: drop rows untouched for 3 days so the table stays lean.
    this.ctx.storage.sql.exec(
      "DELETE FROM ai_quota WHERE updated_at < ?",
      now - 3 * 24 * 60 * 60 * 1000,
    );

    return Response.json(
      {
        allowed: true,
        count: count + 1,
        limit: DAILY_AI_REQUEST_LIMIT,
        globalCount: globalCap > 0 ? (globalCount < globalCap ? globalCount + 1 : globalCount) : 0,
        globalLimit: globalCap,
      },
      { headers: CORS_HEADERS },
    );
  }
}
