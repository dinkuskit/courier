/**
 * Tests for pre-splitting outgoing delivery envelopes, deterministic child
 * delivery idempotency IDs, per-order causal ordering, oversized pending
 * backlog recovery, and partial-ack retention.
 */
import { definePlugin } from "emdash";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  COURIER_CAPABILITIES,
  SAFE_DEFAULT_DELIVER_ITEMS,
  runCourier,
} from "../src/index.js";
import { INBOX_STATE_KEY, courierStatus, inboxDoor, outboxDoor } from "../src/doors.js";
import { startStore } from "./harness.js";

const item = (id, orderId = id, extra = {}) => ({
  id,
  at: "2026-12-29T12:00:00.000Z",
  data: { orderId, ...extra },
});

function memoryKv(initial = {}) {
  const values = new Map(
    Object.entries(initial).map(([k, value], idx) => [k, { value, revision: `r${idx + 1}` }]),
  );
  let reads = 0;
  let writes = 0;
  let rev = values.size;
  return {
    values,
    get stats() { return { reads, writes }; },
    resetStats() { reads = 0; writes = 0; },
    raw(key) { return values.get(key)?.value ?? null; },
    async get(key) {
      reads += 1;
      return values.get(key)?.value ?? null;
    },
    async set(key, value) {
      writes += 1;
      rev += 1;
      values.set(key, { value, revision: `r${rev}` });
    },
    async getVersioned(key) {
      reads += 1;
      return values.get(key) ?? null;
    },
    async compareAndSet(key, expected, value) {
      writes += 1;
      if ((values.get(key)?.revision ?? null) !== expected) return { applied: false };
      rev += 1;
      const revision = `r${rev}`;
      values.set(key, { value, revision });
      return { applied: true, revision };
    },
  };
}

function wrapDoor(door, kvStore) {
  return async (body) => {
    try {
      return { success: true, data: await door.handler({ input: body }, { kv: kvStore }) };
    } catch (error) {
      return { success: false, error: { code: error.code ?? "DOOR_FAILED", message: error.message } };
    }
  };
}

function fakeRuntime(routes) {
  const calls = [];
  return {
    calls,
    configuredPlugins: [...new Set(Object.keys(routes).map((key) => key.split(" ")[0]))].map((id) => ({ id })),
    getPluginRouteMeta(id, route) {
      return routes[`${id} ${route}`] ? { public: false, methods: ["POST"] } : { public: false };
    },
    async handlePluginApiRoute(id, method, route, request) {
      const body = await request.json();
      calls.push({ id, route, body });
      return routes[`${id} ${route}`](body);
    },
  };
}

describe("pre-splitting and safe envelope bounds", () => {
  test("advertises sender readiness capabilities on wants and caps legacy unsafe receiver limits at safe default", async () => {
    const wantsBodies = [];
    const emailDelivered = [];
    const reviewsDelivered = [];
    const emailBridgeCallsPerDeliver = [];

    const runtime = fakeRuntime({
      // Legacy email advertises unsafe SHIPMENT_BATCH=8 on order.shipped and BATCH=25 on order.paid.
      "email courier/inbox": (body) => {
        if (body.op === "wants") {
          wantsBodies.push(body);
          return {
            success: true,
            data: {
              courier: 1,
              wants: [
                { from: "shop", topic: "order.shipped", after: null, limit: 8 },
                { from: "shop", topic: "order.paid", after: null, limit: 25 },
              ],
            },
          };
        }
        // Simulate worst-case contended 3 + 8N bridge calls inside email order.shipped.
        const bridgeCalls = body.topic === "order.shipped" ? 3 + 8 * body.items.length : 3 + body.items.length;
        emailBridgeCallsPerDeliver.push({ topic: body.topic, items: body.items.length, bridgeCalls });
        if (bridgeCalls > 30) {
          return { success: false, error: { code: "SANDBOX_LIMIT_EXCEEDED", message: "Exceeded 30 bridge calls" } };
        }
        emailDelivered.push({ topic: body.topic, ids: body.items.map((it) => it.id), next: body.next });
        return { success: true, data: { courier: 1, saved: body.items.length, moved: body.next !== body.after } };
      },
      // Legacy reviews advertises unsafe limit=50 on order.shipped.
      "reviews courier/inbox": (body) => {
        if (body.op === "wants") {
          wantsBodies.push(body);
          return {
            success: true,
            data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null, limit: 50 }] },
          };
        }
        reviewsDelivered.push({ ids: body.items.map((it) => it.id), next: body.next });
        return { success: true, data: { courier: 1, saved: body.items.length, moved: body.next !== body.after } };
      },
      "shop courier/outbox": (body) => {
        const count = body.topic === "order.shipped" ? 8 : 7;
        const items = Array.from({ length: count }, (_, idx) => item(`${body.topic}-${idx + 1}`, `ord-${idx + 1}`));
        return { success: true, data: { courier: 1, items, next: String(count), more: false } };
      },
    });

    const report = await runCourier(runtime);
    expect(report.problems).toEqual([]);
    expect(report.unfinished).toBe(false);
    expect(report.delivered).toBe(8 + 7 + 8);

    // Every wants request advertises sender readiness capabilities and default cap.
    for (const wantsBody of wantsBodies) {
      expect(wantsBody.capabilities).toEqual([...COURIER_CAPABILITIES]);
      expect(wantsBody.defaultMaxBatchSize).toBe(SAFE_DEFAULT_DELIVER_ITEMS);
    }

    // Legacy email never exceeds 27 bridge calls (3 + 8 * 3 = 27).
    expect(emailBridgeCallsPerDeliver.every((entry) => entry.items <= 3 && entry.bridgeCalls <= 27)).toBe(true);
    expect(reviewsDelivered.every((entry) => entry.ids.length <= 3)).toBe(true);
    // Final chunk advances bookmark to "8"; intermediate chunks keep next === null.
    expect(emailDelivered.filter((e) => e.topic === "order.shipped").map((e) => e.next)).toEqual([null, null, "8"]);
  });

  test("respects receiver-declared maxBatchSize and store deliverItemsPerHandoff overrides", async () => {
    const chunkSizes = [];
    const runtime = fakeRuntime({
      "receiver courier/inbox": (body) => {
        if (body.op === "wants") {
          return {
            success: true,
            data: { courier: 1, wants: [{ from: "shop", topic: "order.paid", after: null, limit: 25, maxBatchSize: 6 }] },
          };
        }
        chunkSizes.push(body.items.length);
        return { success: true, data: { courier: 1, saved: body.items.length, moved: body.next !== body.after } };
      },
      "shop courier/outbox": () => ({
        success: true,
        data: { courier: 1, items: Array.from({ length: 10 }, (_, i) => item(`p-${i + 1}`)), next: "10", more: false },
      }),
    });

    const withDeclared = await runCourier(runtime);
    expect(withDeclared).toMatchObject({ delivered: 10, handoffs: 2, problems: [] });
    expect(chunkSizes).toEqual([6, 4]);

    chunkSizes.length = 0;
    const loweredByStore = await runCourier(runtime, { limits: { deliverItemsPerHandoff: 4 } });
    expect(loweredByStore).toMatchObject({ delivered: 10, handoffs: 3, problems: [] });
    expect(chunkSizes).toEqual([4, 4, 2]);
  });
});

describe("deterministic child delivery IDs and per-order causal ordering", () => {
  test("preserves causal sequence across split child deliveries and halts tail on earlier chunk failure", async () => {
    const seen = [];
    let failSecond = true;
    const kv = memoryKv();
    const savedOrder = [];

    const inbox = inboxDoor({
      wants: [{ from: "shop", topic: "order.tracking_updated", limit: 10 }],
      deliver: async ({ items }) => {
        for (const entry of items) {
          seen.push(entry.id);
          if (failSecond && entry.id === "ord-1:tracking:4") {
            throw new Error("Transient 503");
          }
        }
        for (const entry of items) {
          if (!savedOrder.includes(entry.id)) savedOrder.push(entry.id);
        }
        return items.length;
      },
    });

    const events = [
      item("ord-1:tracking:1", "ord-1", { seq: 1 }),
      item("ord-1:tracking:2", "ord-1", { seq: 2 }),
      item("ord-1:tracking:3", "ord-1", { seq: 3 }),
      item("ord-1:tracking:4", "ord-1", { seq: 4 }),
      item("ord-1:tracking:5", "ord-1", { seq: 5 }),
      item("ord-1:tracking:6", "ord-1", { seq: 6 }),
      item("ord-1:tracking:7", "ord-1", { seq: 7 }),
    ];

    const runtime = fakeRuntime({
      "email courier/inbox": wrapDoor(inbox, kv),
      "shop courier/outbox": () => ({
        success: true,
        data: { courier: 1, items: events, next: "7", more: false },
      }),
    });

    const failed = await runCourier(runtime);
    // Chunk 0 (1..3) succeeded, Chunk 1 (4..6) failed; Chunk 2 (7) must NEVER overtake Chunk 1!
    expect(seen).toEqual([
      "ord-1:tracking:1", "ord-1:tracking:2", "ord-1:tracking:3",
      "ord-1:tracking:4",
    ]);
    expect(savedOrder).toEqual(["ord-1:tracking:1", "ord-1:tracking:2", "ord-1:tracking:3"]);
    expect(failed.problems).toEqual([
      { plugin: "email", code: "DELIVERY_FAILED", route: "courier/inbox", from: "shop", topic: "order.tracking_updated" },
    ]);
    // Bookmark stayed at null (never advanced past completed prefix).
    expect(kv.raw(INBOX_STATE_KEY).after).toEqual({});

    // Capture deterministic deliveryIds from first run and retry after expiring backoff.
    const firstRunDeliveries = runtime.calls
      .filter((c) => c.route === "courier/inbox" && c.body.op === "deliver")
      .map((c) => ({ ids: c.body.items.map((x) => x.id), deliveryId: c.body.deliveryId }));
    expect(firstRunDeliveries).toHaveLength(2);
    expect(firstRunDeliveries[0].deliveryId).toMatch(/^[0-9a-f]{64}$/);
    expect(firstRunDeliveries[1].deliveryId).toMatch(/^[0-9a-f]{64}$/);
    expect(firstRunDeliveries[0].deliveryId).not.toBe(firstRunDeliveries[1].deliveryId);

    failSecond = false;
    kv.raw(INBOX_STATE_KEY).blocked["shop:order.tracking_updated"].retryAt = new Date(Date.now() - 1000).toISOString();
    runtime.calls.length = 0;

    const recovered = await runCourier(runtime);
    expect(recovered.problems).toEqual([]);
    expect(savedOrder).toEqual(events.map((e) => e.id));
    expect(kv.raw(INBOX_STATE_KEY).after["shop:order.tracking_updated"]).toEqual({ mark: "7", sender: "shop" });

    const secondRunDeliveries = runtime.calls
      .filter((c) => c.route === "courier/inbox" && c.body.op === "deliver")
      .map((c) => ({ ids: c.body.items.map((x) => x.id), deliveryId: c.body.deliveryId, part: c.body.part }));

    expect(secondRunDeliveries).toHaveLength(3);
    // Retried chunks 0 and 1 emit the EXACT same deterministic deliveryIds as run 1.
    expect(secondRunDeliveries[0].deliveryId).toBe(firstRunDeliveries[0].deliveryId);
    expect(secondRunDeliveries[1].deliveryId).toBe(firstRunDeliveries[1].deliveryId);
    expect(secondRunDeliveries.map((d) => d.part)).toEqual([
      { index: 0, count: 3 },
      { index: 1, count: 3 },
      { index: 2, count: 3 },
    ]);
  });
});

describe("oversized pending recovery and prefix acknowledgement contract", () => {
  test("inboxDoor with maxBatchSize rejects oversized envelopes before any KV reads or writes", async () => {
    const kv = memoryKv();
    const deliver = async ({ items }) => items.length;
    const door = inboxDoor({
      wants: [{ from: "shop", topic: "order.shipped", limit: 10, maxBatchSize: 3 }],
      deliver,
    });

    await expect(
      door.handler(
        {
          input: {
            courier: 1,
            op: "deliver",
            from: "shop",
            topic: "order.shipped",
            items: [item("1"), item("2"), item("3"), item("4")],
            after: null,
            next: "4",
          },
        },
        { kv },
      ),
    ).rejects.toMatchObject({ code: "OVERSIZED_BATCH", status: 400 });
    expect(kv.stats).toEqual({ reads: 0, writes: 0 });
  });

  test("mixed-version oversized pending backlog recovers when tightened receiver rejects OVERSIZED_BATCH without ack", async () => {
    const kv = memoryKv({
      // Simulate pre-upgrade persisted blocked state from an earlier oversized failure.
      [INBOX_STATE_KEY]: {
        lastVisit: "2026-12-29T11:55:00.000Z",
        after: { "shop:order.shipped": { mark: "10", sender: "shop" } },
        revisions: { "shop:order.shipped": "r5" },
        blocked: {
          "shop:order.shipped": {
            from: "shop",
            topic: "order.shipped",
            after: "10",
            failures: 1,
            retryAt: new Date(Date.now() - 1000).toISOString(),
            error: "OVERSIZED_BATCH",
          },
        },
      },
    });
    const delivered = [];
    const attempts = [];
    // Receiver advertises maxBatchSize: 8 in wants (say stale cache or legacy manifest),
    // but enforces a strict runtime cap of 2 items on deliver.
    const runtime = fakeRuntime({
      "email courier/inbox": async (body) => {
        if (body.op === "wants") {
          return {
            success: true,
            data: {
              courier: 1,
              wants: [{ from: "shop", topic: "order.shipped", after: "10", sender: "shop", revision: "r5", limit: 8, maxBatchSize: 8 }],
            },
          };
        }
        attempts.push({ count: body.items.length, after: body.after, next: body.next, deliveryId: body.deliveryId });
        if (body.items.length > 2) {
          return { success: false, error: { code: "OVERSIZED_BATCH", message: "OVERSIZED_BATCH: Max 2 items" } };
        }
        for (const it of body.items) {
          if (!delivered.includes(it.id)) delivered.push(it.id);
        }
        const moved = body.next !== null && body.next !== body.after;
        if (moved) kv.raw(INBOX_STATE_KEY).after["shop:order.shipped"] = { mark: body.next, sender: "shop" };
        return {
          success: true,
          data: { courier: 1, saved: body.items.length, moved, ...(moved ? { revision: "r6" } : {}) },
        };
      },
      "shop courier/outbox": () => ({
        success: true,
        data: {
          courier: 1,
          items: [item("s-11"), item("s-12"), item("s-13"), item("s-14"), item("s-15")],
          next: "15",
          more: false,
        },
      }),
    });

    const report = await runCourier(runtime);
    expect(report).toMatchObject({ receivers: 1, handoffs: 3, delivered: 5, unfinished: false, problems: [] });
    expect(delivered).toEqual(["s-11", "s-12", "s-13", "s-14", "s-15"]);
    expect(kv.raw(INBOX_STATE_KEY).after["shop:order.shipped"]).toEqual({ mark: "15", sender: "shop" });
    // Started at 5 -> rejected -> halved to 2 -> delivered 2 + 2 + 1!
    expect(attempts.map((a) => [a.count, a.next])).toEqual([
      [5, "15"],
      [2, "10"],
      [2, "10"],
      [1, "15"],
    ]);
  });

  test("retains and retries unconsumed items on explicit { rejected: true, maxBatchSize } response without moving bookmark", async () => {
    const delivered = [];
    const seenSizes = [];
    let bookmark = "0";
    const runtime = fakeRuntime({
      "reviews courier/inbox": (body) => {
        if (body.op === "wants") {
          return {
            success: true,
            data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: bookmark, limit: 10, maxBatchSize: 6 }] },
          };
        }
        seenSizes.push(body.items.length);
        if (body.items.length > 2) {
          return {
            success: true,
            data: { courier: 1, saved: 0, moved: false, rejected: true, maxBatchSize: 2 },
          };
        }
        delivered.push(...body.items.map((x) => x.id));
        const moved = body.next !== null && body.next !== body.after;
        if (moved) bookmark = body.next;
        return { success: true, data: { courier: 1, saved: body.items.length, moved } };
      },
      "shop courier/outbox": () => ({
        success: true,
        data: {
          courier: 1,
          items: Array.from({ length: 5 }, (_, i) => item(`r-${i + 1}`)),
          next: "5",
          more: false,
        },
      }),
    });

    const report = await runCourier(runtime);
    expect(report).toMatchObject({ handoffs: 3, delivered: 5, unfinished: false, problems: [] });
    expect(seenSizes).toEqual([5, 2, 2, 1]);
    expect(delivered).toEqual(["r-1", "r-2", "r-3", "r-4", "r-5"]);
    expect(bookmark).toBe("5");
  });

  test("enforces partial-ack contract: never advances past consumedCount and retains unconsumed suffix", async () => {
    const delivered = [];
    const calls = [];
    let bookmark = "0";
    const runtime = fakeRuntime({
      "receiver courier/inbox": (body) => {
        if (body.op === "wants") {
          return {
            success: true,
            data: { courier: 1, wants: [{ from: "shop", topic: "order.paid", after: bookmark, limit: 10, maxBatchSize: 5 }] },
          };
        }
        calls.push({ ackProtocol: body.ackProtocol, ids: body.items.map((x) => x.id), after: body.after, next: body.next });
        // Consume only 2 items out of 5 on first envelope without moving bookmark.
        if (body.items.length === 5) {
          delivered.push(...body.items.slice(0, 2).map((x) => x.id));
          return {
            success: true,
            data: { courier: 1, ackProtocol: 1, consumedCount: 2, saved: 2, moved: false, maxBatchSize: 2 },
          };
        }
        delivered.push(...body.items.map((x) => x.id));
        const moved = body.next !== null && body.next !== body.after;
        if (moved) bookmark = body.next;
        return {
          success: true,
          data: { courier: 1, ackProtocol: 1, consumedCount: body.items.length, saved: body.items.length, moved },
        };
      },
      "shop courier/outbox": () => ({
        success: true,
        data: {
          courier: 1,
          items: [item("p1"), item("p2"), item("p3"), item("p4"), item("p5")],
          next: "5",
          more: false,
        },
      }),
    });

    const report = await runCourier(runtime);
    expect(report).toMatchObject({ handoffs: 3, delivered: 5, unfinished: false, problems: [] });
    expect(delivered).toEqual(["p1", "p2", "p3", "p4", "p5"]);
    expect(bookmark).toBe("5");
    expect(calls).toEqual([
      { ackProtocol: 1, ids: ["p1", "p2", "p3", "p4", "p5"], after: "0", next: "5" },
      { ackProtocol: 1, ids: ["p3", "p4"], after: "0", next: "0" },
      { ackProtocol: 1, ids: ["p5"], after: "0", next: "5" },
    ]);
  });

  test("fails closed on invalid partial-ack consumedCount and stops without infinite loop on 1-item oversized rejection", async () => {
    const badAckRuntime = fakeRuntime({
      "receiver courier/inbox": (body) => (body.op === "wants"
        ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.paid", after: "0", limit: 3 }] } }
        : { success: true, data: { courier: 1, ackProtocol: 1, consumedCount: 99, saved: 99, moved: true } }),
      "shop courier/outbox": () => ({
        success: true,
        data: { courier: 1, items: [item("x1"), item("x2")], next: "2", more: false },
      }),
    });
    const badReport = await runCourier(badAckRuntime);
    expect(badReport.unfinished).toBe(true);
    expect(badReport.delivered).toBe(0);
    expect(badReport.problems).toEqual([
      { plugin: "receiver", code: "NOT_A_COURIER_ANSWER", route: "courier/inbox", from: "shop", topic: "order.paid" },
    ]);

    let deliverAttempts = 0;
    const oneItemRejectRuntime = fakeRuntime({
      "receiver courier/inbox": (body) => {
        if (body.op === "wants") {
          return { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null, limit: 3 }] } };
        }
        deliverAttempts += 1;
        return { success: false, error: { code: "OVERSIZED_BATCH", message: "OVERSIZED_BATCH: single item too large" } };
      },
      "shop courier/outbox": () => ({
        success: true,
        data: { courier: 1, items: [item("huge-1"), item("huge-2")], next: "2", more: false },
      }),
    });
    const oneItemReport = await runCourier(oneItemRejectRuntime);
    // 2 items -> split to 1 -> rejected at 1 -> stops cleanly (2 attempts total, no loop).
    expect(deliverAttempts).toBe(2);
    expect(oneItemReport.unfinished).toBe(true);
    expect(oneItemReport.problems).toEqual([
      { plugin: "receiver", code: "OVERSIZED_BATCH", route: "courier/inbox", from: "shop", topic: "order.shipped" },
    ]);
  });

  test("real EmDash SQLite runtime: drains oversized pending backlog safely through tightened inboxDoor without skipping items", async () => {
    const outboxPlugin = definePlugin({
      id: "legacy-shop",
      version: "1.0.0",
      storage: { events: { indexes: ["seq"] } },
      routes: {
        seed: {
          handler: async (ctx) => {
            for (let seq = 1; seq <= 7; seq += 1) {
              await ctx.storage.events.put(`order-${seq}:shipped`, {
                seq,
                orderId: `order-${seq}`,
                at: `2026-12-29T12:00:0${seq}.000Z`,
              });
            }
            return { ok: true };
          },
        },
        "courier/outbox": outboxDoor({
          "order.shipped": async ({ after, limit }, ctx) => {
            const from = after === null ? 0 : Number(after);
            const page = await ctx.storage.events.query({
              where: { seq: { gt: from } },
              orderBy: { seq: "asc" },
              limit,
            });
            const items = page.items.map(({ id, data }) => ({
              id,
              at: data.at,
              data: { orderId: data.orderId },
            }));
            const last = page.items.at(-1);
            return { items, next: last ? String(last.data.seq) : after, more: page.hasMore };
          },
        }),
      },
    });

    const deliverBatchSizes = [];
    const tightenedInbox = definePlugin({
      id: "tight-email",
      version: "1.0.0",
      storage: { emails: { indexes: ["orderId"] } },
      routes: {
        "courier/inbox": inboxDoor({
          wants: [{ from: "legacy-shop", topic: "order.shipped", limit: 10, maxBatchSize: 3 }],
          deliver: async ({ items }, ctx) => {
            deliverBatchSizes.push(items.length);
            let saved = 0;
            for (const entry of items) {
              if (await ctx.storage.emails.exists(entry.id)) continue;
              await ctx.storage.emails.put(entry.id, { orderId: entry.data.orderId });
              saved += 1;
            }
            return saved;
          },
        }),
      },
    });

    const store = await startStore([outboxPlugin, tightenedInbox]);
    try {
      await store.runtime.handlePluginApiRoute(
        "legacy-shop",
        "POST",
        "seed",
        new Request("http://store.test/", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } }),
      );

      const report = await runCourier(store.runtime);
      expect(report).toMatchObject({ receivers: 1, handoffs: 3, delivered: 7, unfinished: false, problems: [] });
      expect(deliverBatchSizes).toEqual([3, 3, 1]);

      const rows = await store.runtime.db
        .selectFrom("_plugin_storage")
        .select(["id"])
        .where("plugin_id", "=", "tight-email")
        .where("collection", "=", "emails")
        .execute();
      expect(rows.map((r) => r.id).sort()).toEqual([
        "order-1:shipped",
        "order-2:shipped",
        "order-3:shipped",
        "order-4:shipped",
        "order-5:shipped",
        "order-6:shipped",
        "order-7:shipped",
      ]);

      const statusCtx = {
        kv: {
          async get(key) {
            const row = await store.runtime.db
              .selectFrom("options")
              .select(["value"])
              .where("name", "=", `plugin:tight-email:${key}`)
              .executeTakeFirst();
            return row ? JSON.parse(row.value) : null;
          },
        },
      };
      expect((await courierStatus(statusCtx)).state).toBe("visiting");
    } finally {
      await store.stop();
    }
  });
});

describe("review regressions: prefix-ack cursor validation, ceiling enforcement, stale refusal, and split backoff", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("ackProtocol: 1 fails closed on premature, spoofed, mismatched, or non-bookmark cursors and invalid moved/rejected flags", async () => {
    const badAnswers = [
      // Premature cursor advance on partial prefix (2 of 5)
      { courier: 1, ackProtocol: 1, consumedCount: 2, saved: 2, moved: true, cursor: "5" },
      // Spoofed mid-batch cursor on partial prefix
      { courier: 1, ackProtocol: 1, consumedCount: 2, saved: 2, moved: false, cursor: "spoofed-cursor-999" },
      // Mismatched final cursor on full completion
      { courier: 1, ackProtocol: 1, consumedCount: 5, saved: 5, moved: true, cursor: "wrong-final-cursor" },
      // Non-bookmark cursor
      { courier: 1, ackProtocol: 1, consumedCount: 2, saved: 2, moved: false, cursor: 12345 },
      // moved: true with 0 consumed on non-empty chunk
      { courier: 1, ackProtocol: 1, consumedCount: 0, saved: 0, moved: true, cursor: "5" },
      // Contradictory rejected: true with consumedCount > 0
      { courier: 1, ackProtocol: 1, consumedCount: 2, saved: 2, moved: false, rejected: true },
    ];

    for (const badAnswer of badAnswers) {
      let deliverCalls = 0;
      const runtime = fakeRuntime({
        "receiver courier/inbox": (body) => {
          if (body.op === "wants") {
            return {
              success: true,
              data: { courier: 1, wants: [{ from: "shop", topic: "order.paid", after: "0", limit: 10, maxBatchSize: 5 }] },
            };
          }
          deliverCalls += 1;
          return { success: true, data: badAnswer };
        },
        "shop courier/outbox": () => ({
          success: true,
          data: {
            courier: 1,
            items: Array.from({ length: 5 }, (_, i) => item(`p-${i + 1}`)),
            next: "5",
            more: false,
          },
        }),
      });

      const report = await runCourier(runtime);
      expect(deliverCalls).toBe(1);
      expect(report).toMatchObject({
        delivered: 0,
        handoffs: 0,
        unfinished: true,
        problems: [{ plugin: "receiver", code: "NOT_A_COURIER_ANSWER", route: "courier/inbox", from: "shop", topic: "order.paid" }],
      });
    }
  });

  test("deliverItemsPerHandoff above SAFE_DEFAULT_DELIVER_ITEMS never raises undeclared legacy receivers above 3 items", async () => {
    const chunkSizes = [];
    let advertisedDefault = null;
    const runtime = fakeRuntime({
      "legacy-email courier/inbox": (body) => {
        if (body.op === "wants") {
          advertisedDefault = body.defaultMaxBatchSize;
          return {
            success: true,
            data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null, limit: 8 }] },
          };
        }
        chunkSizes.push(body.items.length);
        return { success: true, data: { courier: 1, saved: body.items.length, moved: body.next !== body.after } };
      },
      "shop courier/outbox": () => ({
        success: true,
        data: {
          courier: 1,
          items: Array.from({ length: 8 }, (_, i) => item(`s-${i + 1}`)),
          next: "8",
          more: false,
        },
      }),
    });

    const report = await runCourier(runtime, { limits: { deliverItemsPerHandoff: 10 } });
    expect(report).toMatchObject({ delivered: 8, handoffs: 3, unfinished: false, problems: [] });
    expect(advertisedDefault).toBe(SAFE_DEFAULT_DELIVER_ITEMS);
    expect(chunkSizes).toEqual([3, 3, 2]);
  });

  test("pre-deliver stale refusal on inboxDoor halts split batch on chunk 0 without advancing, and split final move refusal sets unfinished", async () => {
    const kv = memoryKv({
      [INBOX_STATE_KEY]: {
        lastVisit: "2026-12-29T12:00:00.000Z",
        after: { "shop:order.shipped": { mark: "1", sender: "shop" } },
        revisions: { "shop:order.shipped": "r1" },
        blocked: {},
      },
    });
    const deliveredChunks = [];
    const door = inboxDoor({
      wants: [{ from: "shop", topic: "order.shipped", limit: 10 }],
      deliver: async ({ items }) => {
        deliveredChunks.push(items.map((x) => x.id));
        return items.length;
      },
    });
    const wrapped = wrapDoor(door, kv);
    const runtime = fakeRuntime({
      "reviews courier/inbox": async (body) => {
        const res = await wrapped(body);
        if (body.op === "wants") {
          // Mutate KV revision right after wants so chunk 0 encounters a stale pre-deliver state.
          kv.values.set(INBOX_STATE_KEY, {
            value: {
              lastVisit: "2026-12-29T12:00:00.000Z",
              after: { "shop:order.shipped": { mark: "2", sender: "shop" } },
              revisions: { "shop:order.shipped": "r2" },
              blocked: {},
            },
            revision: "kv-r2",
          });
        }
        return res;
      },
      "shop courier/outbox": () => ({
        success: true,
        data: {
          courier: 1,
          items: Array.from({ length: 6 }, (_, i) => item(`s-${i + 2}`)),
          next: "7",
          more: false,
        },
      }),
    });

    const staleReport = await runCourier(runtime);
    const deliverCalls = runtime.calls.filter((c) => c.route === "courier/inbox" && c.body.op === "deliver");
    // Stopped immediately on chunk 0 stale refusal: chunk 1 was never sent and deliver() never ran.
    expect(deliverCalls).toHaveLength(1);
    expect(deliveredChunks).toEqual([]);
    expect(staleReport).toMatchObject({ delivered: 0, handoffs: 0, unfinished: true, problems: [] });

    // Final split chunk returning moved: false with advanced: true and more: false must report unfinished: true.
    const finalRefusalRuntime = fakeRuntime({
      "reviews courier/inbox": (body) => {
        if (body.op === "wants") {
          return { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: "0", limit: 6 }] } };
        }
        return { success: true, data: { courier: 1, saved: body.next === "0" ? body.items.length : 0, moved: false } };
      },
      "shop courier/outbox": () => ({
        success: true,
        data: {
          courier: 1,
          items: Array.from({ length: 5 }, (_, i) => item(`f-${i + 1}`)),
          next: "5",
          more: false,
        },
      }),
    });
    const finalRefusal = await runCourier(finalRefusalRuntime);
    expect(finalRefusal).toMatchObject({ delivered: 3, handoffs: 1, unfinished: true, problems: [] });
  });

  test("inboxDoor preserves and escalates lane backoff when a persistent failure occurs in chunk 1+ of a split batch", async () => {
    vi.useFakeTimers();
    let nowMs = Date.parse("2026-12-29T12:00:00.000Z");
    vi.setSystemTime(nowMs);

    const kv = memoryKv();
    const door = inboxDoor({
      wants: [{ from: "shop", topic: "order.shipped", limit: 10 }],
      deliver: async ({ items }) => {
        if (items.some((x) => x.id === "ord-4")) throw new Error("Downstream 503 on chunk 1");
        return items.length;
      },
    });
    const runtime = fakeRuntime({
      "email courier/inbox": wrapDoor(door, kv),
      "shop courier/outbox": () => ({
        success: true,
        data: {
          courier: 1,
          items: Array.from({ length: 6 }, (_, i) => item(`ord-${i + 1}`)),
          next: "6",
          more: false,
        },
      }),
    });

    const expectedMinutes = [1, 2, 5];
    for (let i = 0; i < expectedMinutes.length; i += 1) {
      const report = await runCourier(runtime);
      expect(report.problems).toEqual([
        { plugin: "email", code: "DELIVERY_FAILED", route: "courier/inbox", from: "shop", topic: "order.shipped" },
      ]);
      const status = await courierStatus({ kv }, nowMs);
      expect(status.state).toBe("blocked");
      expect(status.blocked).toHaveLength(1);
      expect(status.blocked[0].failures).toBe(i + 1);
      const retryAtMs = nowMs + expectedMinutes[i] * 60_000;
      expect(status.blocked[0].retryAt).toBe(new Date(retryAtMs).toISOString());

      nowMs = retryAtMs;
      vi.setSystemTime(nowMs);
    }
  });

  test("requests limit: 3 from compliant outbox for undeclared receivers so advancing cursors preserve legacy inboxDoor 1m -> 2m -> 5m backoff", async () => {
    vi.useFakeTimers();
    let nowMs = Date.parse("2026-12-29T12:00:00.000Z");
    vi.setSystemTime(nowMs);

    const allEvents = Array.from({ length: 6 }, (_, i) => item(`ord-${i + 1}`));
    const outboxRequests = [];
    const deliverEnvelopes = [];
    const BACKOFF_MINUTES = [1, 2, 5, 15, 60];

    // Simulate a pre-upgrade legacy inboxDoor that ignores `part`/`ackProtocol` and clears `blocked` on ANY successful delivery.
    let bookmark = "0";
    let blocked = null;
    const savedIds = [];

    const runtime = fakeRuntime({
      "legacy-email courier/inbox": (body) => {
        if (body.op === "wants") {
          const want = { from: "shop", topic: "order.shipped", after: bookmark, limit: 10 };
          if (blocked && Date.parse(blocked.retryAt) > Date.now()) want.retryAt = blocked.retryAt;
          return { success: true, data: { courier: 1, wants: [want] } };
        }
        deliverEnvelopes.push({
          after: body.after,
          next: body.next,
          ids: body.items.map((x) => x.id),
          part: body.part,
        });
        if (body.items.some((x) => x.id === "ord-4")) {
          const failures = blocked && blocked.after === body.after ? blocked.failures + 1 : 1;
          const delay = BACKOFF_MINUTES[Math.min(failures - 1, BACKOFF_MINUTES.length - 1)] * 60_000;
          blocked = { after: body.after, failures, retryAt: new Date(Date.now() + delay).toISOString() };
          return { success: false, error: { code: "DELIVERY_FAILED", message: "DELIVERY_FAILED: Downstream 503 on ord-4" } };
        }
        savedIds.push(...body.items.map((x) => x.id));
        const moved = body.next !== null && body.next !== body.after;
        if (moved) bookmark = body.next;
        // Legacy inboxDoor unconditionally cleared blocked on any non-throwing delivery!
        blocked = null;
        return { success: true, data: { courier: 1, saved: body.items.length, moved } };
      },
      "shop courier/outbox": (body) => {
        outboxRequests.push({ after: body.after, limit: body.limit });
        const start = Number(body.after ?? "0");
        const slice = allEvents.slice(start, start + body.limit);
        const next = String(start + slice.length);
        const more = start + slice.length < allEvents.length;
        return { success: true, data: { courier: 1, items: slice, next, more } };
      },
    });

    const expectedMinutes = [1, 2, 5];
    for (let i = 0; i < expectedMinutes.length; i += 1) {
      const report = await runCourier(runtime);
      expect(report.problems).toEqual([
        { plugin: "legacy-email", code: "DELIVERY_FAILED", route: "courier/inbox", from: "shop", topic: "order.shipped" },
      ]);
      expect(bookmark).toBe("3");
      expect(blocked).not.toBeNull();
      expect(blocked.after).toBe("3");
      expect(blocked.failures).toBe(i + 1);
      const retryAtMs = nowMs + expectedMinutes[i] * 60_000;
      expect(blocked.retryAt).toBe(new Date(retryAtMs).toISOString());

      nowMs = retryAtMs;
      vi.setSystemTime(nowMs);
    }

    // First run fetched ("0", 3) -> ("3", 3); retries fetched only ("3", 3) with advancing cursors and zero split chunks.
    expect(outboxRequests).toEqual([
      { after: "0", limit: 3 },
      { after: "3", limit: 3 },
      { after: "3", limit: 3 },
      { after: "3", limit: 3 },
    ]);
    expect(deliverEnvelopes).toEqual([
      { after: "0", next: "3", ids: ["ord-1", "ord-2", "ord-3"], part: undefined },
      { after: "3", next: "6", ids: ["ord-4", "ord-5", "ord-6"], part: undefined },
      { after: "3", next: "6", ids: ["ord-4", "ord-5", "ord-6"], part: undefined },
      { after: "3", next: "6", ids: ["ord-4", "ord-5", "ord-6"], part: undefined },
    ]);
    expect(savedIds).toEqual(["ord-1", "ord-2", "ord-3"]);
  });

  test("stops immediately with unfinished: true and skips 0 items when a non-compliant sender returns 5 items and a legacy inbox answers { saved: 0, moved: false } on chunk 0", async () => {
    for (const legacyRefusal of [
      { courier: 1, saved: 0, moved: false },
      { courier: 1, moved: false },
    ]) {
      let bookmark = "0";
      const deliveredEnvelopes = [];
      const outboxLimits = [];

      const runtime = fakeRuntime({
        "legacy-reviews courier/inbox": (body) => {
          if (body.op === "wants") {
            return {
              success: true,
              data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: bookmark, limit: 10 }] },
            };
          }
          deliveredEnvelopes.push(body.items.map((x) => x.id));
          return { success: true, data: legacyRefusal };
        },
        // Non-compliant sender ignores limit: 3 and returns 5 items anyway.
        "shop courier/outbox": (body) => {
          outboxLimits.push(body.limit);
          return {
            success: true,
            data: {
              courier: 1,
              items: Array.from({ length: 5 }, (_, i) => item(`s-${i + 1}`)),
              next: "5",
              more: false,
            },
          };
        },
      });

      const report = await runCourier(runtime);
      expect(outboxLimits).toEqual([3]);
      // Stopped immediately after chunk 0 refusal; chunk 1 was NEVER delivered and 0 items were skipped.
      expect(deliveredEnvelopes).toEqual([["s-1", "s-2", "s-3"]]);
      expect(bookmark).toBe("0");
      expect(report).toMatchObject({
        receivers: 1,
        handoffs: 0,
        delivered: 0,
        unfinished: true,
        problems: [],
      });
    }

    // Contrast: an ackProtocol: 1 receiver explicitly acknowledging deduplicated items (`consumedCount: 3, saved: 0`) DOES advance.
    let ackBookmark = "0";
    const ackEnvelopes = [];
    const ackRuntime = fakeRuntime({
      "updated-reviews courier/inbox": (body) => {
        if (body.op === "wants") {
          return {
            success: true,
            data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: ackBookmark, limit: 10 }] },
          };
        }
        ackEnvelopes.push(body.items.map((x) => x.id));
        const isFinal = body.next !== body.after;
        if (isFinal) {
          ackBookmark = body.next;
          return { success: true, data: { courier: 1, ackProtocol: 1, consumedCount: body.items.length, saved: body.items.length, moved: true } };
        }
        return { success: true, data: { courier: 1, ackProtocol: 1, consumedCount: body.items.length, saved: 0, moved: false } };
      },
      "shop courier/outbox": () => ({
        success: true,
        data: {
          courier: 1,
          items: Array.from({ length: 5 }, (_, i) => item(`a-${i + 1}`)),
          next: "5",
          more: false,
        },
      }),
    });
    const ackReport = await runCourier(ackRuntime);
    expect(ackEnvelopes).toEqual([["a-1", "a-2", "a-3"], ["a-4", "a-5"]]);
    expect(ackBookmark).toBe("5");
    expect(ackReport).toMatchObject({ handoffs: 1, delivered: 2, unfinished: false, problems: [] });
  });

  test("OVERSIZED_BATCH recovery shrinks adaptive outbox request limit down to 1 so subsequent fetches ask for cursor-bearing smaller pages directly", async () => {
    const allEvents = Array.from({ length: 7 }, (_, i) => item(`ov-${i + 1}`));
    const outboxRequests = [];
    const deliverEnvelopes = [];
    const deliveredIds = [];
    let bookmark = "0";

    const runtime = fakeRuntime({
      "tight-inbox courier/inbox": (body) => {
        if (body.op === "wants") {
          // Stale manifest advertises maxBatchSize: 4, but runtime only accepts 1 item at a time.
          return {
            success: true,
            data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: bookmark, limit: 10, maxBatchSize: 4 }] },
          };
        }
        deliverEnvelopes.push({ count: body.items.length, after: body.after, next: body.next, part: body.part });
        if (body.items.length > 1) {
          return { success: false, error: { code: "OVERSIZED_BATCH", message: "OVERSIZED_BATCH: max 1 item" } };
        }
        deliveredIds.push(...body.items.map((x) => x.id));
        const moved = body.next !== null && body.next !== body.after;
        if (moved) bookmark = body.next;
        return { success: true, data: { courier: 1, saved: body.items.length, moved } };
      },
      "shop courier/outbox": (body) => {
        outboxRequests.push({ after: body.after, limit: body.limit });
        const start = Number(body.after ?? "0");
        const slice = allEvents.slice(start, start + body.limit);
        const next = String(start + slice.length);
        const more = start + slice.length < allEvents.length;
        return { success: true, data: { courier: 1, items: slice, next, more } };
      },
    });

    const report = await runCourier(runtime);
    expect(report).toMatchObject({ receivers: 1, handoffs: 7, delivered: 7, unfinished: false, problems: [] });
    expect(deliveredIds).toEqual(allEvents.map((e) => e.id));
    expect(bookmark).toBe("7");
    // Compliant sender: 4 -> OVERSIZED_BATCH discards batch and refetches 2 -> OVERSIZED_BATCH refetches 1 -> every item advances cursor!
    expect(outboxRequests).toEqual([
      { after: "0", limit: 4 },
      { after: "0", limit: 2 },
      { after: "0", limit: 1 },
      { after: "1", limit: 1 },
      { after: "2", limit: 1 },
      { after: "3", limit: 1 },
      { after: "4", limit: 1 },
      { after: "5", limit: 1 },
      { after: "6", limit: 1 },
    ]);
    // All 7 accepted deliveries arrived as unsplit cursor-bearing 1-item pages with zero pinned next === after chunks.
    expect(deliverEnvelopes).toEqual([
      { count: 4, after: "0", next: "4", part: undefined },
      { count: 2, after: "0", next: "2", part: undefined },
      { count: 1, after: "0", next: "1", part: undefined },
      { count: 1, after: "1", next: "2", part: undefined },
      { count: 1, after: "2", next: "3", part: undefined },
      { count: 1, after: "3", next: "4", part: undefined },
      { count: 1, after: "4", next: "5", part: undefined },
      { count: 1, after: "5", next: "6", part: undefined },
      { count: 1, after: "6", next: "7", part: undefined },
    ]);
  });

  test("OVERSIZED_BATCH recovery on legacy inbox refetches limit: 1 cursor-bearing pages so transient failure on item 2 leaves bookmark at 1 and next run delivers items 2 & 3 without replaying item 1", async () => {
    const allEvents = [item("ord-1"), item("ord-2"), item("ord-3")];
    const outboxRequests = [];
    const deliveredHistory = [];
    const savedIds = [];
    let bookmark = "0";
    let failItem2Once = true;

    const runtime = fakeRuntime({
      // Legacy inbox (no ackProtocol: 1): rejects >1 items with OVERSIZED_BATCH, advances bookmark on moved, and fails item 2 once.
      "legacy-email courier/inbox": (body) => {
        if (body.op === "wants") {
          return {
            success: true,
            data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: bookmark, limit: 10 }] },
          };
        }
        deliveredHistory.push({
          ids: body.items.map((x) => x.id),
          after: body.after,
          next: body.next,
          part: body.part,
        });
        if (body.items.length > 1) {
          return { success: false, error: { code: "OVERSIZED_BATCH", message: "OVERSIZED_BATCH: max 1 item" } };
        }
        if (failItem2Once && body.items[0].id === "ord-2") {
          failItem2Once = false;
          return { success: false, error: { code: "DELIVERY_FAILED", message: "DELIVERY_FAILED: Transient 503 on ord-2" } };
        }
        let saved = 0;
        for (const it of body.items) {
          if (!savedIds.includes(it.id)) {
            savedIds.push(it.id);
            saved += 1;
          }
        }
        const moved = body.next !== null && body.next !== body.after;
        if (moved) bookmark = body.next;
        return { success: true, data: { courier: 1, saved, moved } };
      },
      "shop courier/outbox": (body) => {
        outboxRequests.push({ after: body.after, limit: body.limit });
        const start = Number(body.after ?? "0");
        const slice = allEvents.slice(start, start + body.limit);
        const next = String(start + slice.length);
        const more = start + slice.length < allEvents.length;
        return { success: true, data: { courier: 1, items: slice, next, more } };
      },
    });

    // Run 1: sender returns 3 items -> OVERSIZED_BATCH -> courier discards pendingBatch & refetches limit: 1 ->
    // item 1 advances cursor "0" -> "1" -> item 2 transiently fails leaving bookmark cleanly at "1".
    const run1 = await runCourier(runtime);
    expect(run1).toMatchObject({
      receivers: 1,
      handoffs: 1,
      delivered: 1,
      unfinished: true,
      problems: [{ plugin: "legacy-email", code: "DELIVERY_FAILED", route: "courier/inbox", from: "shop", topic: "order.shipped" }],
    });
    expect(bookmark).toBe("1");
    expect(savedIds).toEqual(["ord-1"]);
    expect(outboxRequests).toEqual([
      { after: "0", limit: 3 },
      { after: "0", limit: 1 },
      { after: "1", limit: 1 },
    ]);
    expect(deliveredHistory).toEqual([
      { ids: ["ord-1", "ord-2", "ord-3"], after: "0", next: "3", part: undefined },
      { ids: ["ord-1"], after: "0", next: "1", part: undefined },
      { ids: ["ord-2"], after: "1", next: "2", part: undefined },
    ]);

    // Run 2: starts cleanly at bookmark "1", never replays ord-1, and delivers ord-2 & ord-3 with advancing cursors.
    outboxRequests.length = 0;
    deliveredHistory.length = 0;
    const run2 = await runCourier(runtime);
    expect(run2).toMatchObject({
      receivers: 1,
      handoffs: 2,
      delivered: 2,
      unfinished: false,
      problems: [],
    });
    expect(bookmark).toBe("3");
    expect(savedIds).toEqual(["ord-1", "ord-2", "ord-3"]);
    expect(outboxRequests).toEqual([
      { after: "1", limit: 3 },
      { after: "1", limit: 1 },
      { after: "2", limit: 1 },
    ]);
    expect(deliveredHistory).toEqual([
      { ids: ["ord-2", "ord-3"], after: "1", next: "3", part: undefined },
      { ids: ["ord-2"], after: "1", next: "2", part: undefined },
      { ids: ["ord-3"], after: "2", next: "3", part: undefined },
    ]);
  });
});
