import { definePlugin } from "emdash";
import { expect, test } from "vitest";

import { INBOX_STATE_KEY, inboxDoor } from "../src/doors.js";
import { courierScheduled } from "../src/store.js";
import { SHOP, shop } from "./fixtures.js";
import { startStore } from "./harness.js";

const TOPIC = "order.shipped";
const OUTBOX = "courier/outbox";
const WIDE = 50;
const SHORT = 2;

function receiver(id, limit, topic = TOPIC) {
  return definePlugin({
    id,
    version: "1.0.0",
    storage: { invites: { indexes: ["orderId"] } },
    routes: {
      "courier/inbox": inboxDoor({
        wants: [{ from: SHOP, topic, limit }],
        deliver: async ({ items }, ctx) => {
          let saved = 0;
          for (const item of items) {
            if (await ctx.storage.invites.exists(item.id)) continue;
            await ctx.storage.invites.put(item.id, { orderId: item.data.orderId });
            saved += 1;
          }
          return saved;
        },
      }),
    },
  });
}

async function savedFor(db, id) {
  const [row, invites] = await Promise.all([
    db.selectFrom("options").select("value").where("name", "=", `plugin:${id}:${INBOX_STATE_KEY}`).executeTakeFirstOrThrow(),
    db.selectFrom("_plugin_storage").select("id").where("plugin_id", "=", id).where("collection", "=", "invites").orderBy("id").execute(),
  ]);
  const stamp = JSON.parse(row.value).after[`${SHOP}:${TOPIC}`];
  return { bookmark: stamp?.mark ?? null, invites: invites.map(({ id }) => id) };
}

test("scheduled delivery can use a short page even when a wider read of the same outbox fails", async () => {
  let wideAvailable = false;
  const reads = [];
  const outbox = shop.routes[OUTBOX];
  const sender = definePlugin({
    ...shop,
    routes: {
      ...shop.routes,
      [OUTBOX]: {
        ...outbox,
        async handler(ctx) {
          const { after, limit } = ctx.input;
          reads.push({ after, limit });
          if (!wideAvailable && limit > SHORT) {
            const error = new Error("OUTBOX_BUSY: A wide shipment page is temporarily unavailable.");
            throw Object.assign(error, { name: "PluginRouteError", code: "OUTBOX_BUSY", status: 503 });
          }
          return outbox.handler(ctx);
        },
      },
    },
  });
  // The runner sorts plugin IDs, so the wide requests reach the outbox first.
  const ids = ["test-a-wide", "test-b-wide", "test-c-short", "test-d-short"];
  const store = await startStore([sender, ...ids.map((id, i) => receiver(id, i < 2 ? WIDE : SHORT))]);
  const readback = () => Promise.all(ids.map((id) => savedFor(store.runtime.db, id)));
  const scheduled = courierScheduled({ withEmDashRuntime: async (run) => run(store.runtime) });
  const tick = () => scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, {}, { waitUntil() {} });
  const all = { bookmark: "3", invites: ["order-1:shipment-1", "order-2:shipment-1", "order-3:shipment-1"] };
  const empty = { bookmark: null, invites: [] };
  try {
    const seed = await store.runtime.handlePluginApiRoute(SHOP, "POST", "ship", new Request("http://store.test/", {
      method: "POST",
      body: JSON.stringify({ first: 1, count: 3 }),
      headers: { "Content-Type": "application/json" },
    }));
    expect(seed.success).toBe(true);

    const first = await tick();
    const firstReads = reads.splice(0);
    const firstSaved = await readback();
    wideAvailable = true;
    const retry = await tick();
    const retryReads = reads.splice(0);
    const retrySaved = await readback();
    const quiet = await tick();
    const quietReads = reads.splice(0);
    const quietSaved = await readback();

    // Share the refusal between equally sized reads, not with the smaller receivers.
    expect(first).toMatchObject({ receivers: 4, handoffs: 4, delivered: 6, unfinished: false });
    expect(first.problems).toEqual(Array(2).fill({ plugin: SHOP, code: "OUTBOX_BUSY", route: OUTBOX, topic: TOPIC }));
    expect(firstReads).toEqual([{ after: null, limit: WIDE }, { after: null, limit: SHORT }, { after: "2", limit: SHORT }]);
    expect(firstSaved).toEqual([empty, empty, all, all]);

    // Catch up the wide receivers without asking for the short receivers' news again.
    expect(retry).toMatchObject({ handoffs: 2, delivered: 6, problems: [] });
    expect(retryReads).toEqual([{ after: null, limit: WIDE }, { after: "3", limit: SHORT }]);
    expect(retrySaved).toEqual([all, all, all, all]);
    expect(quiet).toMatchObject({ handoffs: 0, delivered: 0, problems: [] });
    expect(quietReads).toEqual([{ after: "3", limit: WIDE }]);
    expect(quietSaved).toEqual(retrySaved);
  } finally {
    await store.stop();
  }
});

test("an unknown topic is still reported without asking the outbox for another page size", async () => {
  const topic = "order.refunded";
  const reads = [];
  const outbox = shop.routes[OUTBOX];
  const sender = definePlugin({
    ...shop,
    routes: {
      ...shop.routes,
      [OUTBOX]: {
        ...outbox,
        handler(ctx) {
          reads.push(ctx.input.limit);
          return outbox.handler(ctx);
        },
      },
    },
  });
  const store = await startStore([sender, receiver("test-a-wide", WIDE, topic), receiver("test-b-short", SHORT, topic)]);
  try {
    const scheduled = courierScheduled({ withEmDashRuntime: async (run) => run(store.runtime) });
    const report = await scheduled({}, {}, { waitUntil() {} });
    expect(report).toMatchObject({ receivers: 2, handoffs: 0, delivered: 0, unfinished: false });
    expect(report.problems).toEqual(Array(2).fill({ plugin: SHOP, code: "UNKNOWN_TOPIC", route: OUTBOX, topic }));
    expect(reads).toEqual([WIDE]);
  } finally {
    await store.stop();
  }
});
