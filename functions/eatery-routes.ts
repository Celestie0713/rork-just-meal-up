import { CORS_HEADERS } from "./group-store";

/** POST /eateries/search (public) and /eateries/import (needs IMPORT_KEY). */
export async function handleEateries(request: Request, env: { DO: Fetcher; IMPORT_KEY?: string }): Promise<Response> {
  const reply = (body: unknown, status = 200): Response => Response.json(body, { status, headers: CORS_HEADERS });
  const path = new URL(request.url).pathname;
  if (request.method !== "POST" || (path !== "/eateries/search" && path !== "/eateries/import")) {
    return reply({ error: "not found" }, 404);
  }
  if (path === "/eateries/import" && (!env.IMPORT_KEY || request.headers.get("Authorization") !== `Bearer ${env.IMPORT_KEY}`)) {
    return reply({ error: "unauthorized" }, 401);
  }
  try {
    const req = new Request(`https://do.internal${path}`, { method: "POST", body: await request.text() });
    req.headers.set("X-Rork-DO-Class", "EateryStore");
    req.headers.set("X-Rork-DO-Id", "global");
    const res = await env.DO.fetch(req);
    return reply(await res.json(), res.status);
  } catch (e) {
    console.error("eateries error:", e);
    return reply({ error: "failed" }, 500);
  }
}
