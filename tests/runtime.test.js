/**
 * The courier against a real EmDash runtime (Node's built-in SQLite), with the
 * plugins in ./fixtures.js. "Outside" requests go through EmDash's production
 * plugin-route policy boundary, the same code the site's HTTP route runs.
 */
import { definePlugin } from "emdash";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { findDoors, runCourier } from "../src/index.js";
import { INBOX_STATE_KEY, courierStatus, inboxDoor, outboxDoor } from "../src/doors.js";
import { courierKick, courierScheduled } from "../src/store.js";
import { admin, bystander, careless, REVIEWS, reviews, SHOP, shop } from "./fixtures.js";
import { startStore } from "./harness.js";

let store;

async function ship(first, count) {
  const result = await store.runtime.handlePluginApiRoute(SHOP, "POST", "ship",
    new Request("http://store.test/", { method: "POST", body: JSON.stringify({ first, count }), headers: { "Content-Type": "application/json" } }));
  expect(result.success).toBe(true);
}

async function invites() {
  const rows = await store.runtime.db.selectFrom("_plugin_storage").select(["id"])
    .where("plugin_id", "=", REVIEWS).where("collection", "=", "invites").execute();
  return rows.map((row) => row.id).sort();
}

/** The reviews plugin's own view of the courier, read the way its admin page would. */
async function reviewsKv(key) {
  const row = await store.runtime.db.selectFrom("options").select(["value"])
    .where("name", "=", `plugin:${REVIEWS}:${key}`).executeTakeFirst();
  return row ? JSON.parse(row.value) : null;
}

function cursorOf(stored) {
  if (typeof stored === "string") return stored;
  if (stored && typeof stored === "object" && typeof stored.mark === "string") return stored.mark;
  return null;
}

async function reviewsBookmark(from = SHOP, topic = "order.shipped") {
  const state = await reviewsKv(INBOX_STATE_KEY);
  return state?.after?.[`${encodeURIComponent(from)}:${encodeURIComponent(topic)}`] ?? null;
}

beforeEach(async () => {
  store = await startStore([shop, reviews, bystander, careless]);
});

afterEach(async () => {
  await store.stop();
});

describe("finding the doors", () => {
  test("finds every installed plugin's doors without the store naming any plugin", () => {
    const { outboxes, inboxes, problems } = findDoors(store.runtime);
    expect(outboxes).toEqual([SHOP]);
    expect(inboxes).toEqual([REVIEWS]);
    expect(problems).toEqual([{ plugin: "test-careless", code: "PUBLIC_DOOR", route: "courier/inbox" }]);
  });
});

describe("delivering with nobody signed in", () => {
  test("hands shipped orders to the receiver and moves its bookmark in one consolidated state key", async () => {
    await ship(1, 3);
    const report = await runCourier(store.runtime);
    expect(report).toMatchObject({ receivers: 1, handoffs: 1, delivered: 3, unfinished: false });
    expect(await invites()).toEqual(["order-1:shipment-1", "order-2:shipment-1", "order-3:shipment-1"]);
    expect(await reviewsBookmark()).toEqual({ mark: "3", sender: SHOP });
    const optionRows = await store.runtime.db.selectFrom("options").select(["name"])
      .where("name", "like", `plugin:${REVIEWS}:courier:%`).execute();
    expect(optionRows.map((row) => row.name)).toEqual([`plugin:${REVIEWS}:${INBOX_STATE_KEY}`]);
  });

  test("a scheduled scan reports an empty stalled page and resumes from the saved bookmark", async () => {
    await store.stop();
    let advanceFilteredPage = false;
    const originalOutbox = shop.routes["courier/outbox"];
    const filteredPage = outboxDoor({
      "order.shipped": async ({ after }) => ({ items: [], next: advanceFilteredPage ? "2" : after, more: true }),
    });
    const filteredShop = definePlugin({
      ...shop,
      routes: {
        ...shop.routes,
        "courier/outbox": {
          ...originalOutbox,
          handler: (route, ctx) => (route.input.after === "1" ? filteredPage : originalOutbox).handler(route, ctx),
        },
      },
    });
    store = await startStore([filteredShop, reviews]);
    const scheduled = courierScheduled({ withEmDashRuntime: async (fn) => fn(store.runtime) });
    const tick = () => scheduled({}, {}, { waitUntil() {} });

    await ship(1, 1);
    expect(await tick()).toMatchObject({ handoffs: 1, delivered: 1, unfinished: false, problems: [] });
    await ship(3, 1);
    const stalled = await tick();
    const stalledBookmark = await reviewsBookmark();
    const stalledInvites = await invites();

    advanceFilteredPage = true;
    const recovered = await tick();
    const quiet = await tick();
    expect(stalled).toMatchObject({
      handoffs: 0, delivered: 0, unfinished: true,
      problems: [{ plugin: SHOP, code: "STALLED", route: "courier/outbox", topic: "order.shipped" }],
    });
    expect(stalledBookmark).toEqual({ mark: "1", sender: SHOP });
    expect(stalledInvites).toEqual(["order-1:shipment-1"]);
    expect(recovered).toMatchObject({ handoffs: 1, delivered: 1, unfinished: false, problems: [] });
    expect(quiet).toMatchObject({ handoffs: 0, delivered: 0, unfinished: false, problems: [] });
    expect(await reviewsBookmark()).toEqual({ mark: "3", sender: SHOP });
    expect(await invites()).toEqual(["order-1:shipment-1", "order-3:shipment-1"]);
  });

  test("a rejected shipment page does not block a smaller page at the same bookmark", async () => {
    await store.stop();
    const reads = [];
    const outbox = shop.routes["courier/outbox"];
    const sender = definePlugin({
      ...shop,
      routes: { ...shop.routes, "courier/outbox": {
        ...outbox,
        handler: async (route, ctx) => {
          reads.push([route.input.after, route.input.limit]);
          const page = await outbox.handler(route, ctx);
          const third = page.items.find(item => item.data.orderId === "order-3");
          if (third) third.data.details = "x".repeat(1024);
          return page;
        },
      } },
    });
    const mailed = [];
    const mail = definePlugin({
      id: "test-shipping-mail", version: "1.0.0",
      routes: { "courier/inbox": inboxDoor({
        wants: [{ from: SHOP, topic: "order.shipped", limit: 2 }],
        deliver: async ({ items }) => { mailed.push(...items.map(item => item.data.orderId)); return items.length; },
      }) },
    });
    const archive = definePlugin({ ...reviews, id: "test-archive" });
    store = await startStore([sender, archive, reviews, mail]);
    await ship(1, 3);
    const first = await runCourier(store.runtime, { limits: { itemBytes: 1024 } });
    expect(reads).toEqual([[null, 3], [null, 2], ["2", 2]]); // Archive and Reviews share the rejected safe-capped read.
    expect(first.problems.map(problem => problem.code)).toEqual(["BAD_BATCH", "BAD_BATCH", "BAD_BATCH"]);
    expect(await reviewsBookmark()).toBeNull();
    expect(mailed).toEqual(["order-1", "order-2"]);

    expect(await runCourier(store.runtime)).toMatchObject({ delivered: 7, problems: [] });
    expect(await invites()).toHaveLength(3);
    expect(mailed).toEqual(["order-1", "order-2", "order-3"]);
  });

  test("a second run with nothing new hands nothing over", async () => {
    await ship(1, 2);
    await runCourier(store.runtime);
    const again = await runCourier(store.runtime);
    expect(again).toMatchObject({ receivers: 1, handoffs: 0, delivered: 0 });
    expect(await invites()).toHaveLength(2);
  });

  test("only news since the bookmark is carried", async () => {
    await ship(1, 2);
    await runCourier(store.runtime);
    await ship(3, 2);
    const report = await runCourier(store.runtime);
    expect(report.delivered).toBe(2);
    expect(await invites()).toHaveLength(4);
    expect(cursorOf(await reviewsBookmark())).toBe("4");
  });

  test("a bookmark saved as a plain string still resumes and then advances", async () => {
    await store.runtime.db.insertInto("options").values([
      {
        name: `plugin:${REVIEWS}:courier:last-visit`,
        value: JSON.stringify("2026-12-02T11:58:00.000Z"),
        revision: "legacy-visit-1",
      },
      {
        name: `plugin:${REVIEWS}:courier:after:${SHOP}:order.shipped`,
        value: JSON.stringify("2"),
        revision: "legacy-bookmark-1",
      },
    ]).execute();
    await ship(1, 4);
    const report = await runCourier(store.runtime);
    expect(report).toMatchObject({ delivered: 2, unfinished: false });
    expect(report.problems.filter((problem) => problem.code !== "PUBLIC_DOOR")).toEqual([]);
    expect(await invites()).toEqual(["order-3:shipment-1", "order-4:shipment-1"]);
    expect(await reviewsBookmark()).toEqual({ mark: "4", sender: SHOP });
  });

  test("a backlog fetches safe cursor-bearing pages, stops at the run's limit, and drains completely across runs without redelivering", async () => {
    await ship(1, 10);
    const first = await runCourier(store.runtime, { limits: { handoffsPerRun: 2 } });
    expect(first).toMatchObject({ handoffs: 2, delivered: 6, unfinished: true });
    // Compliant outbox returns cursor-bearing 3-item pages so bookmark advances cleanly after each handoff.
    expect(await reviewsBookmark()).toEqual({ mark: "6", sender: SHOP });
    const second = await runCourier(store.runtime, { limits: { handoffsPerRun: 2 } });
    expect(second).toMatchObject({ handoffs: 2, delivered: 4, unfinished: false });
    expect(await invites()).toHaveLength(10);
    expect(await reviewsBookmark()).toEqual({ mark: "10", sender: SHOP });
  });

  test("the same batch delivered twice changes nothing", async () => {
    await ship(1, 2);
    await runCourier(store.runtime);
    // A slower, older run delivers the first batch again from the empty bookmark.
    const repeat = await store.runtime.handlePluginApiRoute(REVIEWS, "POST", "courier/inbox",
      new Request("http://store.test/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          courier: 1, op: "deliver", from: SHOP, topic: "order.shipped", after: null, next: "1",
          items: [{ id: "order-1:shipment-1", at: "2026-11-22T12:00:01.000Z", data: { orderId: "order-1" } }],
        }),
      }));
    expect(repeat).toMatchObject({ success: true, data: { courier: 1, saved: 0, moved: false } });
    expect(await invites()).toHaveLength(2);
    expect(cursorOf(await reviewsBookmark())).toBe("2");
  });

  test("the receiver can tell when the courier last came, and targeted kicks do not fake a scheduled visit", async () => {
    const ctx = { kv: { get: (key) => reviewsKv(key) } };
    expect((await courierStatus(ctx)).state).toBe("missing");
    await ship(1, 1);
    const kicked = await courierKick({
      from: SHOP,
      topic: "order.shipped",
      withEmDashRuntime: async (fn) => fn(store.runtime),
    });
    expect(kicked).toMatchObject({ handoffs: 1, delivered: 1 });
    expect(await invites()).toEqual(["order-1:shipment-1"]);
    expect((await courierStatus(ctx)).state).toBe("missing");

    await runCourier(store.runtime);
    const status = await courierStatus(ctx);
    expect(status.state).toBe("visiting");
    expect((await courierStatus(ctx, Date.parse(status.lastVisit) + 6 * 60_000)).state).toBe("late");
  });

  test("wildcard receiver hears installed senders and surfaces blocked status until delivery heals", async () => {
    await store.stop();
    let shouldFail = true;
    const katana = definePlugin({
      id: "test-katana",
      version: "1.0.0",
      storage: { ledger: { indexes: ["orderId"] } },
      routes: {
        "courier/inbox": inboxDoor({
          wants: [{ from: "*", topic: "order.shipped" }],
          deliver: async ({ items }, ctx) => {
            if (shouldFail) throw new Error("Katana 503");
            let saved = 0;
            for (const item of items) {
              if (await ctx.storage.ledger.exists(item.id)) continue;
              await ctx.storage.ledger.put(item.id, { orderId: item.data.orderId });
              saved += 1;
            }
            return saved;
          },
        }),
      },
    });
    store = await startStore([shop, katana]);
    await ship(1, 2);

    const katanaKv = async (key) => {
      const row = await store.runtime.db.selectFrom("options").select(["value"])
        .where("name", "=", `plugin:test-katana:${key}`).executeTakeFirst();
      return row ? JSON.parse(row.value) : null;
    };
    const statusCtx = { kv: { get: katanaKv } };

    const first = await runCourier(store.runtime);
    expect(first.problems).toEqual([
      { plugin: "test-katana", code: "DELIVERY_FAILED", route: "courier/inbox", from: SHOP, topic: "order.shipped" },
    ]);
    const blockedStatus = await courierStatus(statusCtx);
    expect(blockedStatus.state).toBe("blocked");
    expect(blockedStatus.blocked).toHaveLength(1);
    expect(blockedStatus.blocked[0]).toMatchObject({ from: SHOP, topic: "order.shipped", after: null, failures: 1, error: "Katana 503" });

    // Expire retryAt in KV to simulate the 1-minute backoff window passing, then heal Katana.
    shouldFail = false;
    const rawState = await katanaKv(INBOX_STATE_KEY);
    rawState.blocked[`${SHOP}:order.shipped`].retryAt = new Date(Date.now() - 1000).toISOString();
    await store.runtime.db.updateTable("options")
      .set({ value: JSON.stringify(rawState) })
      .where("name", "=", `plugin:test-katana:${INBOX_STATE_KEY}`)
      .execute();

    const healed = await runCourier(store.runtime);
    expect(healed).toMatchObject({ handoffs: 1, delivered: 2, problems: [] });
    expect(await courierStatus(statusCtx)).toMatchObject({ state: "visiting", blocked: [] });
  });

  test("v0.1.0 multi-lane upgrade: targeted kick before first scheduled run preserves every legacy lane bookmark and existing receiver data", async () => {
    await store.stop();
    const multiShop = definePlugin({
      id: SHOP,
      version: "1.0.0",
      storage: {
        paidOrders: { indexes: ["seq"] },
        shipments: { indexes: ["seq"] },
      },
      routes: {
        seed: {
          handler: async (ctx) => {
            const { paidTo, shippedTo } = ctx.input;
            for (let seq = 1; seq <= paidTo; seq += 1) {
              await ctx.storage.paidOrders.put(`paid-${seq}`, {
                seq,
                orderId: `order-${seq}`,
                paidAt: new Date(Date.UTC(2026, 10, 22, 11, 0, seq % 60)).toISOString(),
              });
            }
            for (let seq = 1; seq <= shippedTo; seq += 1) {
              await ctx.storage.shipments.put(`ship-${seq}`, {
                seq,
                orderId: `order-${seq}`,
                shippedAt: new Date(Date.UTC(2026, 10, 22, 12, 0, seq % 60)).toISOString(),
              });
            }
            return { ok: true };
          },
        },
        "courier/outbox": outboxDoor({
          "order.paid": async ({ after, limit }, ctx) => {
            const from = after === null ? 0 : Number(after);
            const page = await ctx.storage.paidOrders.query({ where: { seq: { gt: from } }, orderBy: { seq: "asc" }, limit });
            const items = page.items.map(({ id, data }) => ({ id, at: data.paidAt, data: { orderId: data.orderId } }));
            const last = page.items.at(-1);
            return { items, next: last ? String(last.data.seq) : after, more: page.hasMore };
          },
          "order.shipped": async ({ after, limit }, ctx) => {
            const from = after === null ? 0 : Number(after);
            const page = await ctx.storage.shipments.query({ where: { seq: { gt: from } }, orderBy: { seq: "asc" }, limit });
            const items = page.items.map(({ id, data }) => ({ id, at: data.shippedAt, data: { orderId: data.orderId } }));
            const last = page.items.at(-1);
            return { items, next: last ? String(last.data.seq) : after, more: page.hasMore };
          },
        }),
      },
    });

    const receivedCalls = [];
    const katana = definePlugin({
      id: "test-katana",
      version: "1.0.0",
      storage: { processed: { indexes: ["topic"] } },
      routes: {
        seedReceiver: {
          handler: async (ctx) => {
            // Existing v0.1.0 persisted receiver data + legacy options keys before upgrade.
            await ctx.storage.processed.put("paid-42", { topic: "order.paid", orderId: "order-42" });
            await ctx.storage.processed.put("ship-80", { topic: "order.shipped", orderId: "order-80" });
            await ctx.kv.set("courier:last-visit", "2026-12-02T11:58:00.000Z");
            await ctx.kv.set(`courier:after:${SHOP}:order.paid`, "42");
            await ctx.kv.set(`courier:after:${SHOP}:order.shipped`, "80");
            return { ok: true };
          },
        },
        "courier/inbox": inboxDoor({
          wants: [
            { from: SHOP, topic: "order.paid" },
            { from: SHOP, topic: "order.shipped" },
          ],
          deliver: async ({ topic, items }, ctx) => {
            receivedCalls.push({ topic, ids: items.map((it) => it.id) });
            let saved = 0;
            for (const item of items) {
              if (await ctx.storage.processed.exists(item.id)) continue;
              await ctx.storage.processed.put(item.id, { topic, orderId: item.data.orderId });
              saved += 1;
            }
            return saved;
          },
        }),
      },
    });

    store = await startStore([multiShop, katana]);
    await store.runtime.handlePluginApiRoute(SHOP, "POST", "seed",
      new Request("http://store.test/", { method: "POST", body: JSON.stringify({ paidTo: 43, shippedTo: 81 }), headers: { "Content-Type": "application/json" } }));
    await store.runtime.handlePluginApiRoute("test-katana", "POST", "seedReceiver",
      new Request("http://store.test/", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } }));

    // 1. Targeted kick on order.paid fires BEFORE the first post-upgrade scheduled tick.
    const kicked = await courierKick({
      from: SHOP,
      topic: "order.paid",
      withEmDashRuntime: async (fn) => fn(store.runtime),
    });
    expect(kicked).toMatchObject({ handoffs: 1, delivered: 1, problems: [] });
    expect(receivedCalls).toEqual([{ topic: "order.paid", ids: ["paid-43"] }]);

    // 2. Subsequent scheduled cron run must resume order.shipped from legacy "80" (only delivering ship-81, never replaying ship-1..ship-80).
    const cronReport = await runCourier(store.runtime);
    expect(cronReport).toMatchObject({ handoffs: 1, delivered: 1, problems: [] });
    expect(receivedCalls).toEqual([
      { topic: "order.paid", ids: ["paid-43"] },
      { topic: "order.shipped", ids: ["ship-81"] },
    ]);

    const katanaStateRow = await store.runtime.db.selectFrom("options").select(["value"])
      .where("name", "=", `plugin:test-katana:${INBOX_STATE_KEY}`).executeTakeFirst();
    const katanaState = JSON.parse(katanaStateRow.value);
    expect(katanaState.after).toEqual({
      [`${SHOP}:order.paid`]: { mark: "43", sender: SHOP },
      [`${SHOP}:order.shipped`]: { mark: "81", sender: SHOP },
    });
    const processedRows = await store.runtime.db.selectFrom("_plugin_storage").select(["id"])
      .where("plugin_id", "=", "test-katana").where("collection", "=", "processed").execute();
    expect(processedRows.map((r) => r.id).sort()).toEqual(["paid-42", "paid-43", "ship-80", "ship-81"]);
  });

  test("real runtime fairness: a wildcard receiver with multiple active senders yields after one batch so a later receiver gets its turn", async () => {
    await store.stop();
    const makeSender = (id, itemId) => definePlugin({
      id,
      version: "1.0.0",
      routes: {
        "courier/outbox": outboxDoor({
          "order.shipped": async ({ after }) => (after === null
            ? { items: [{ id: itemId, at: "2026-11-22T12:00:01.000Z", data: { orderId: itemId } }], next: "1", more: false }
            : { items: [], next: after, more: false }),
        }),
      },
    });
    const deliveryOrder = [];
    const alphaWildcard = definePlugin({
      id: "a-wildcard",
      version: "1.0.0",
      routes: {
        "courier/inbox": inboxDoor({
          wants: [{ from: "*", topic: "order.shipped" }],
          deliver: async ({ from, items }) => {
            deliveryOrder.push(`a-wildcard<-${from}`);
            return items.length;
          },
        }),
      },
    });
    const zedExplicit = definePlugin({
      id: "z-explicit",
      version: "1.0.0",
      routes: {
        "courier/inbox": inboxDoor({
          wants: [{ from: "sender-1", topic: "order.shipped" }],
          deliver: async ({ from, items }) => {
            deliveryOrder.push(`z-explicit<-${from}`);
            return items.length;
          },
        }),
      },
    });
    store = await startStore([
      makeSender("sender-1", "ord-1"),
      makeSender("sender-2", "ord-2"),
      makeSender("sender-3", "ord-3"),
      alphaWildcard,
      zedExplicit,
    ]);

    const first = await runCourier(store.runtime, { limits: { handoffsPerRun: 2 } });
    expect(first).toMatchObject({ receivers: 2, handoffs: 2, delivered: 2, unfinished: true, problems: [] });
    expect(deliveryOrder).toEqual(["a-wildcard<-sender-1", "z-explicit<-sender-1"]);

    const rest = await runCourier(store.runtime, { limits: { handoffsPerRun: 2 } });
    expect(rest).toMatchObject({ receivers: 2, handoffs: 2, delivered: 2, unfinished: false, problems: [] });
    expect(deliveryOrder).toEqual([
      "a-wildcard<-sender-1",
      "z-explicit<-sender-1",
      "a-wildcard<-sender-2",
      "a-wildcard<-sender-3",
    ]);
  });
});

describe("only the store can use the doors", () => {
  for (const [plugin, route] of [[SHOP, "courier/outbox"], [REVIEWS, "courier/inbox"]]) {
    test(`${plugin} ${route}: a request from someone not signed in is refused before it reaches the plugin`, async () => {
      const answer = await store.outside(plugin, route, { courier: 1, op: "wants" });
      expect(answer.status).toBe(401);
      expect(answer.body.error.code).toBe("UNAUTHORIZED");
    });

    test(`${plugin} ${route}: even the store's administrator is refused`, async () => {
      const answer = await store.outside(plugin, route, { courier: 1, op: route.endsWith("outbox") ? "since" : "wants", topic: "order.shipped" }, admin);
      expect(answer.status).toBe(403);
      expect(answer.body.error.code).toBe("COURIER_ONLY");
    });
  }

  test("an outside delivery never lands", async () => {
    await store.outside(REVIEWS, "courier/inbox", {
      courier: 1, op: "deliver", from: SHOP, topic: "order.shipped", after: null, next: "99",
      items: [{ id: "forged", at: "2026-11-22T12:00:00.000Z", data: {} }],
    }, admin);
    expect(await invites()).toEqual([]);
    expect(await reviewsBookmark()).toBeNull();
  });
});
