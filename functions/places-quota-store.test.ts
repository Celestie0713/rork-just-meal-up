import { expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
const { PlacesQuotaStore } = await import("./places-quota-store");

function makeStore() {
  const db = new Database(":memory:");
  const sql = {
    exec: (query: string, ...args: (string | number)[]) => {
      const rows = db.query(query).all(...args);
      return { toArray: () => rows };
    },
  };
  const store = new PlacesQuotaStore({ storage: { sql } } as never, {} as never);
  const count = async (deviceId: string, lookups = 3): Promise<boolean> => {
    const res = await store.fetch(
      new Request("https://do.internal/places-quota/google", { method: "POST", body: JSON.stringify({ deviceId, lookups }) }),
    );
    return ((await res.json()) as { allowed: boolean }).allowed;
  };
  return { db, count };
}

test("one device stops at 30 lookups (10 searches) a day", async () => {
  const { count } = makeStore();
  for (let i = 0; i < 10; i++) expect(await count("a")).toBe(true);
  expect(await count("a", 1)).toBe(false);
  expect(await count("b")).toBe(true);
});

test("all devices together stop at 1500 lookups a month", async () => {
  const { count } = makeStore();
  for (let i = 0; i < 500; i++) expect(await count(`d${Math.floor(i / 10)}`)).toBe(true);
  expect(await count("new-device", 1)).toBe(false);
});
