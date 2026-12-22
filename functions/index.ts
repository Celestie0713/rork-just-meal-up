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
import { handleGooglePlaces } from "./places-google";
import { EateryStore } from "./eatery-store";
import { handleEateries } from "./eatery-routes";

export { GroupStore, MealUpStore, PlacesCacheStore, PlacesQuotaStore, EateryStore };

type Env = {
  STRIPE_SECRET_KEY: string;
  EXPO_PUBLIC_RORK_TOOLKIT_SECRET_KEY: string;
  EXPO_PUBLIC_TOOLKIT_URL?: string;
  GEMINI_API_KEY?: string;
  DO: Fetcher;
  IMPORT_KEY?: string;
};

/** Shared daily cap on free-tier Gemini requests — Google's free tier
 * allows 500/day per project; stay under it with margin. When it is used
 * up, the proxy falls back to the paid gateway automatically. */
const GLOBAL_GEMINI_DAILY_LIMIT = 480;

/** Second free model, tried when the requested one is busy. */
const GEMINI_BACKUP_MODEL = "gemini-3.1-flash-lite";
const GEMINI_RETRY_DELAY_MS = 800;

/** Shape of the AI SDK's gateway request body (POST <base>/language-model):
 * structured output schema + V4 prompt messages. */
interface SdkGatewayBody {
  responseFormat?: { type?: string; schema?: unknown };
  maxOutputTokens?: number;
  prompt?: { role?: string; content?: { type?: string; text?: string }[] }[];
}

/** Call the free Gemini API for a structured-output request and answer in
 * the AI SDK's V4 generate-result shape. Returns null (→ caller falls back
 * to the paid gateway) on any unsupported shape or Gemini error. */
async function callGemini(
  env: Env,
  modelId: string,
  sdkBody: SdkGatewayBody,
  schema: unknown,
): Promise<Response | null> {
  const model = modelId.startsWith("google/") ? modelId.slice("google/".length) : modelId;
  const systemParts: { text: string }[] = [];
  const contents: { role: string; parts: { text: string }[] }[] = [];
  for (const message of sdkBody.prompt ?? []) {
    const parts = (message.content ?? []).map((c) => ({ text: c.text ?? "" }));
    if (message.role === "system") systemParts.push(...parts);
    else contents.push({ role: message.role === "assistant" ? "model" : "user", parts });
  }
  if (contents.length === 0) return null;

  const body = {
    contents,
    ...(systemParts.length > 0 ? { systemInstruction: { parts: systemParts } } : {}),
    generationConfig: {
      responseMimeType: "application/json",
      responseJsonSchema: schema,
      maxOutputTokens: sdkBody.maxOutputTokens ?? 6000,
    },
  };
  const request = (name: string) =>
    fetch(`https://generativelanguage.googleapis.com/v1beta/models/${name}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY ?? "" },
      body: JSON.stringify(body),
    });
  try {
    let res = await request(model);
    // Busy (5xx): wait a moment and ask again.
    if (res.status >= 500) {
      console.log(`places-ai: Gemini ${res.status} — retrying`);
      await new Promise((resolve) => setTimeout(resolve, GEMINI_RETRY_DELAY_MS));
      res = await request(model);
    }
    // Still busy or rate limited: the backup free model has its own capacity.
    if ((res.status >= 500 || res.status === 429) && model !== GEMINI_BACKUP_MODEL) {
      console.log(`places-ai: Gemini ${res.status} — trying ${GEMINI_BACKUP_MODEL}`);
      res = await request(GEMINI_BACKUP_MODEL);
    }
    if (!res.ok) {
      console.log(`places-ai: Gemini ${res.status} — falling back to paid gateway`);
      return null;
    }
    const data = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
    };
    const candidate = data.candidates?.[0];
    const text = (candidate?.content?.parts ?? []).map((part) => part.text ?? "").join("");
    if (!text) {
      console.log("places-ai: Gemini returned no text — falling back to paid gateway");
      return null;
    }
    const usage = data.usageMetadata ?? {};
    console.log(`places-ai: served by free Gemini (${usage.totalTokenCount ?? "?"} tokens)`);
    return Response.json(
      {
        content: [{ type: "text", text }],
        structuredOutputText: text,
        finishReason: { unified: "stop", raw: candidate?.finishReason ?? "STOP" },
        usage: {
          inputTokens: { total: usage.promptTokenCount ?? 0, noCache: usage.promptTokenCount ?? 0 },
          outputTokens: { total: usage.candidatesTokenCount ?? 0, text: usage.candidatesTokenCount ?? 0 },
          raw: usage,
        },
        warnings: [],
      },
      { headers: CORS },
    );
  } catch (e) {
    console.log("places-ai: Gemini call failed — falling back to paid gateway:", e);
    return null;
  }
}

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

    // /eateries/* — our own saved eatery list
    if (url.pathname.startsWith("/eateries/")) return handleEateries(request, env);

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
        const payload = (await request.json()) as {
          url?: string;
          body?: string;
          deviceId?: string;
          modelId?: string;
          headers?: Record<string, string>;
        };
        const toolkitHost = env.EXPO_PUBLIC_TOOLKIT_URL
          ? new URL(env.EXPO_PUBLIC_TOOLKIT_URL).host
          : "toolkit.rork.com";
        const target = payload.url ? new URL(payload.url) : null;
        if (!target || (target.host !== toolkitHost && target.host !== "toolkit.rork.com")) {
          return Response.json({ error: "invalid target" }, { status: 400, headers: CORS });
        }

        // Decide the provider BEFORE counting: free Gemini first (when a key
        // is configured and the request is a text-only structured-output
        // call), paid gateway as fallback.
        let sdkBody: SdkGatewayBody | null = null;
        try {
          sdkBody = JSON.parse(payload.body ?? "null") as SdkGatewayBody;
        } catch {
          sdkBody = null;
        }
        const schema =
          sdkBody?.responseFormat?.type === "json" ? sdkBody.responseFormat?.schema : null;
        const textOnlyPrompt = Array.isArray(sdkBody?.prompt)
          ? (sdkBody?.prompt ?? []).every(
              (m) =>
                Array.isArray(m.content) &&
                m.content.every((c) => c?.type === "text" && typeof c?.text === "string"),
            )
          : false;
        const modelId = payload.modelId ?? "";
        const useGemini =
          !!env.GEMINI_API_KEY && !!schema && !!sdkBody && textOnlyPrompt && modelId.startsWith("google/");

        const quotaWrapped = new Request(`https://do.internal/places-quota/check`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            deviceId: payload.deviceId ?? "unknown",
            globalCap: useGemini ? GLOBAL_GEMINI_DAILY_LIMIT : undefined,
          }),
        });
        quotaWrapped.headers.set("X-Rork-DO-Class", "PlacesQuotaStore");
        quotaWrapped.headers.set("X-Rork-DO-Id", "global");
        const quota = (await (await env.DO.fetch(quotaWrapped)).json()) as {
          allowed: boolean;
          count: number;
          limit: number;
          globalCount?: number;
          globalLimit?: number;
        };
        if (!quota.allowed) {
          console.log(`places-ai: device quota exhausted (${quota.count}/${quota.limit})`);
          return Response.json(
            { error: "daily_ai_quota_exceeded", count: quota.count, limit: quota.limit },
            { status: 429, headers: CORS },
          );
        }

        let geminiAttempted = false;
        if (useGemini) {
          if ((quota.globalCount ?? 0) < (quota.globalLimit ?? 0)) {
            const geminiResponse = await callGemini(
              env,
              modelId,
              sdkBody as SdkGatewayBody,
              schema,
            );
            if (geminiResponse) return geminiResponse;
            geminiAttempted = true;
          } else {
            console.log("places-ai: free Gemini daily quota exhausted — using paid gateway");
          }
        }

        const upstream = await fetch(target.toString(), {
          method: "POST",
          headers: {
            // The gateway rejects calls without the AI SDK's `ai-*` headers.
            ...Object.fromEntries(
              Object.entries(payload.headers ?? {}).filter(([name]) => name.toLowerCase().startsWith("ai-")),
            ),
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.EXPO_PUBLIC_RORK_TOOLKIT_SECRET_KEY}`,
          },
          body: payload.body ?? "",
        });
        // When the free tier was tried and only the paid gateway rejected us
        // for lack of credits, that is a TRANSIENT outage from the app's
        // point of view — the free tier may serve the very next request.
        // Answer with a retryable 503 instead of passing the gateway's 402
        // through (which would arm the app's 10-minute "AI offline" state).
        if (geminiAttempted && (upstream.status === 402 || upstream.status === 403)) {
          console.log("places-ai: Gemini failed and gateway has no credits — returning transient 503");
          return Response.json(
            { error: "ai_temporarily_unavailable", upstream: upstream.status },
            { status: 503, headers: CORS },
          );
        }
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

    // Real eateries from Google Maps (Places API).
    if (url.pathname === "/places-google") {
      return handleGooglePlaces(request, env);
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
