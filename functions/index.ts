/**
 * Cloudflare Worker — Stripe Checkout endpoints + Groups API.
 *
 * Stripe: creates and retrieves Stripe Checkout sessions.
 * Groups: a CRUD API backed by the GroupStore Durable Object (SQLite),
 * reached through the platform `env.DO` binding (legacy functions/ backend).
 */

import { GroupStore, CORS_HEADERS } from "./group-store";
import { MealUpStore } from "./meal-up-store";
import { PlacesCacheStore } from "./places-cache-store";
import { PlacesQuotaStore } from "./places-quota-store";

export { GroupStore, MealUpStore, PlacesCacheStore, PlacesQuotaStore };

type Env = {
  STRIPE_SECRET_KEY: string;
  EXPO_PUBLIC_RORK_TOOLKIT_SECRET_KEY: string;
  EXPO_PUBLIC_TOOLKIT_URL?: string;
  DO: Fetcher;
};

const CORS = CORS_HEADERS;

/** Currency codes the client may request (from its registered country). */
const ALLOWED_CURRENCIES = new Set([
  "usd", "cad", "gbp", "eur", "jpy", "cny", "inr", "aud", "nzd",
  "chf", "sek", "nok", "dkk", "mxn", "brl", "krw", "sgd", "hkd",
  "thb", "myr", "idr", "php", "vnd", "try", "rub", "pln", "czk",
  "huf", "zar", "ils", "aed", "sar",
]);

/** Stripe zero-decimal currencies — unit_amount equals whole units. */
const ZERO_DECIMAL_CURRENCIES = new Set(["jpy", "krw", "vnd"]);

async function stripeFetch(
  path: string,
  env: Env,
  init?: RequestInit,
): Promise<Record<string, unknown>> {
  const res = await fetch(`https://api.stripe.com/v1${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
      ...(init?.headers ?? {}),
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Stripe API error ${res.status}: ${body.slice(0, 200)}`);
  }

  return res.json() as Promise<Record<string, unknown>>;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    // POST /checkout-session — create a Stripe Checkout session
    if (url.pathname === "/checkout-session" && request.method === "POST") {
      try {
        const body = (await request.json()) as {
          amount: number;
          successUrl: string;
          cancelUrl: string;
          description?: string;
          currency?: string;
        };

        if (!body.amount || body.amount <= 0 || body.amount > 50000) {
          return Response.json(
            { error: "Invalid amount" },
            { status: 400, headers: CORS },
          );
        }

        if (!body.successUrl || !body.cancelUrl) {
          return Response.json(
            { error: "Missing successUrl or cancelUrl" },
            { status: 400, headers: CORS },
          );
        }

        const currency =
          body.currency && ALLOWED_CURRENCIES.has(body.currency.toLowerCase())
            ? body.currency.toLowerCase()
            : "usd";
        const amountInMinorUnits = ZERO_DECIMAL_CURRENCIES.has(currency)
          ? Math.round(body.amount)
          : Math.round(body.amount * 100);
        const params = new URLSearchParams({
          "mode": "payment",
          "payment_method_types[]": "card",
          "line_items[0][price_data][currency]": currency,
          "line_items[0][price_data][product_data][name]":
            body.description ?? "Tip",
          "line_items[0][price_data][unit_amount]": String(amountInMinorUnits),
          "line_items[0][quantity]": "1",
          "success_url": body.successUrl,
          "cancel_url": body.cancelUrl,
        });

        const session = await stripeFetch(
          "/checkout/sessions",
          env,
          { method: "POST", body: params },
        );

        if (!session.url || !session.id) {
          throw new Error("Stripe did not return a session URL");
        }

        return Response.json(
          { url: session.url, sessionId: session.id },
          { status: 200, headers: { ...CORS, "Content-Type": "application/json" } },
        );
      } catch (e) {
        console.error("checkout-session error:", e);
        return Response.json(
          { error: e instanceof Error ? e.message : "Internal error" },
          { status: 500, headers: CORS },
        );
      }
    }

    // GET /checkout-session?sessionId=cs_xxx — retrieve session status
    if (url.pathname === "/checkout-session" && request.method === "GET") {
      const sessionId = url.searchParams.get("sessionId");
      if (!sessionId) {
        return Response.json(
          { error: "Missing sessionId parameter" },
          { status: 400, headers: CORS },
        );
      }

      try {
        const session = await stripeFetch(
          `/checkout/sessions/${encodeURIComponent(sessionId)}`,
          env,
        );

        return Response.json(
          {
            paymentStatus: session.payment_status,
            status: session.status,
            amountTotal: session.amount_total,
          },
          { status: 200, headers: { ...CORS, "Content-Type": "application/json" } },
        );
      } catch (e) {
        console.error("get-checkout-session error:", e);
        return Response.json(
          { error: e instanceof Error ? e.message : "Internal error" },
          { status: 500, headers: CORS },
        );
      }
    }

    // Groups API — forwarded to the GroupStore Durable Object.
    if (url.pathname === "/groups" || url.pathname.startsWith("/groups/")) {
      const wrapped = new Request(request.url, request);
      wrapped.headers.set("X-Rork-DO-Class", "GroupStore");
      wrapped.headers.set("X-Rork-DO-Id", "global");
      return env.DO.fetch(wrapped);
    }

    // Meal-ups API — forwarded to the MealUpStore Durable Object.
    if (url.pathname === "/meal-ups" || url.pathname.startsWith("/meal-ups/")) {
      const wrapped = new Request(request.url, request);
      wrapped.headers.set("X-Rork-DO-Class", "MealUpStore");
      wrapped.headers.set("X-Rork-DO-Id", "global");
      return env.DO.fetch(wrapped);
    }

    // Places AI proxy — the app's AI place-search requests come here so the
    // secret gateway key stays on the server and every call is counted
    // against the device's daily budget. Cache hits never arrive (the app
    // checks PlacesCacheStore first), and budget-exhausted devices get 429.
    if (url.pathname === "/places-ai" && request.method === "POST") {
      try {
        const payload = (await request.json()) as { url?: string; body?: string; deviceId?: string };
        const toolkitHost = env.EXPO_PUBLIC_TOOLKIT_URL
          ? new URL(env.EXPO_PUBLIC_TOOLKIT_URL).host
          : "toolkit.rork.com";
        const target = payload.url ? new URL(payload.url) : null;
        if (!target || (target.host !== toolkitHost && target.host !== "toolkit.rork.com")) {
          return Response.json({ error: "invalid target" }, { status: 400, headers: CORS });
        }

        const quotaWrapped = new Request(`https://do.internal/places-quota/check`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ deviceId: payload.deviceId ?? "unknown" }),
        });
        quotaWrapped.headers.set("X-Rork-DO-Class", "PlacesQuotaStore");
        quotaWrapped.headers.set("X-Rork-DO-Id", "global");
        const quota = (await (await env.DO.fetch(quotaWrapped)).json()) as {
          allowed: boolean;
          count: number;
          limit: number;
        };
        if (!quota.allowed) {
          console.log(`places-ai: device quota exhausted (${quota.count}/${quota.limit})`);
          return Response.json(
            { error: "daily_ai_quota_exceeded", count: quota.count, limit: quota.limit },
            { status: 429, headers: CORS },
          );
        }

        const upstream = await fetch(target.toString(), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.EXPO_PUBLIC_RORK_TOOLKIT_SECRET_KEY}`,
          },
          body: payload.body ?? "",
        });
        // Pass the upstream status through untouched — the client already
        // handles 402 (no credits), 429 (rate limit) and 5xx.
        return new Response(upstream.body, {
          status: upstream.status,
          headers: {
            "Content-Type": upstream.headers.get("content-type") ?? "application/json",
            ...CORS,
          },
        });
      } catch (e) {
        console.error("places-ai proxy error:", e);
        return Response.json(
          { error: e instanceof Error ? e.message : "proxy error" },
          { status: 502, headers: CORS },
        );
      }
    }

    // Places AI quota status — GET /places-ai-quota?device=<id>, no count.
    if (url.pathname === "/places-ai-quota" && request.method === "GET") {
      const device = url.searchParams.get("device") ?? "";
      const wrapped = new Request(`https://do.internal/places-quota?device=${encodeURIComponent(device)}`, {
        method: "GET",
      });
      wrapped.headers.set("X-Rork-DO-Class", "PlacesQuotaStore");
      wrapped.headers.set("X-Rork-DO-Id", "global");
      return env.DO.fetch(wrapped);
    }

    // Places search cache — forwarded to the PlacesCacheStore Durable Object.
    if (url.pathname === "/places-cache" || url.pathname.startsWith("/places-cache/")) {
      const wrapped = new Request(request.url, request);
      wrapped.headers.set("X-Rork-DO-Class", "PlacesCacheStore");
      wrapped.headers.set("X-Rork-DO-Id", "global");
      return env.DO.fetch(wrapped);
    }

    // Health check
    if (url.pathname === "/ping") {
      return Response.json(
        { ok: true, now: new Date().toISOString() },
        { headers: CORS },
      );
    }

    return new Response("not found", { status: 404, headers: CORS });
  },
} satisfies ExportedHandler<Env>;
