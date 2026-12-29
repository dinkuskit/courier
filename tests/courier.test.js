/**
 * The courier's own rules, against a stand-in runtime: bad answers are never
 * delivered, missing senders are reported, the door helpers work for
 * sandboxed plugins' two-argument handlers, and the Cloudflare timer hands
 * each run to the Worker.
 */
import { afterEach, describe, expect, test, vi } from "vitest";

import { checkSenders, installedPluginIds, runCourier } from "../src/index.js";
import { INBOX_STATE_KEY, courierStatus, inboxDoor, outboxDoor } from "../src/doors.js";
import { courierKick, courierScheduled, courierTick } from "../src/store.js";

/** A runtime with the given route handlers, keyed "plugin route". */
function fakeRuntime(routes, { sandboxed = [], registryStates = null } = {}) {
  const calls = [];
  const runtime = {
    calls,
    configuredPlugins: [...new Set(Object.keys(routes).map((key) => key.split(" ")[0]))]
      .filter((id) => !sandboxed.includes(id)).map((id) => ({ id })),
    sandboxedPlugins: new Map(sandboxed.map((id) => [`${id}:1.0.0`, {}])),
    getPluginRouteMeta(id, route) {
      return routes[`${id} ${route}`] ? { public: false, methods: ["POST"] } : { public: false };
    },
    async handlePluginApiRoute(id, method, route, request, user) {
      const body = await request.json();
      calls.push({ id, route, body, user });
      return routes[`${id} ${route}`](body);
    },
  };
  if (registryStates !== null) {
    runtime.db = {
      selectFrom(table) {
        if (table !== "_plugin_state") throw new Error(`unexpected table ${table}`);
        const filters = [];
        const query = {
          select() { return query; },
          where(col, op, val) { filters.push([col, op, val]); return query; },
          async execute() {
            if (typeof registryStates === "function") return registryStates();
            return registryStates.filter((row) => filters.every(([col, , val]) => row[col] === val));
          },
        };
        return query;
      },
    };
  }
  return runtime;
}

function countedKv(initial = {}) {
  const values = new Map(
    Object.entries(initial).map(([k, value], idx) => [k, { value, revision: `r${idx + 1}` }]),
  );
  let reads = 0;
  let writes = 0;
  let rev = values.size;
  return {
    get stats() { return { reads, writes }; },
    resetStats() { reads = 0; writes = 0; },
    raw(key) { return values.get(key)?.value ?? null; },
    get: async (key) => {
      reads += 1;
      return values.get(key)?.value ?? null;
    },
    set: async (key, value) => {
      writes += 1;
      rev += 1;
      values.set(key, { value, revision: `r${rev}` });
    },
    getVersioned: async (key) => {
      reads += 1;
      return values.get(key) ?? null;
    },
    compareAndSet: async (key, revision, value) => {
      writes += 1;
      if ((values.get(key)?.revision ?? null) !== revision) return { applied: false };
      rev += 1;
      values.set(key, { value, revision: `r${rev}` });
      return { applied: true };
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

const wantsShop = { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null }] } };
const item = (id) => ({ id, at: "2026-11-22T12:00:00.000Z", data: { orderId: id } });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("finding plugins", () => {
  test("reads trusted plugins and sandboxed plugins' id:version keys", () => {
    const runtime = fakeRuntime({ "a courier/inbox": () => null, "b courier/outbox": () => null }, { sandboxed: ["b"] });
    expect(installedPluginIds(runtime)).toEqual(["a", "b"]);
  });
});

describe("what the courier refuses to carry", () => {
  test("calls every door with no person attached", async () => {
    const runtime = fakeRuntime({
      "reviews courier/inbox": () => wantsShop,
      "shop courier/outbox": () => ({ success: true, data: { courier: 1, items: [], next: null, more: false } }),
    });
    await runCourier(runtime);
    expect(runtime.calls.length).toBeGreaterThan(0);
    expect(runtime.calls.every((call) => call.user === undefined)).toBe(true);
  });

  test("asks the sender for the safe default cap on undeclared receivers and the receiver's number (50 default, max 100) when maxBatchSize is declared", async () => {
    const askedUndeclared = [];
    for (const limit of [2, undefined, 100, 500]) {
      const deliveredChunks = [];
      const runtime = fakeRuntime({
        "reviews courier/inbox": (body) => {
          if (body.op === "wants") {
            return { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null, limit }] } };
          }
          deliveredChunks.push(body.items.length);
          return { success: true, data: { courier: 1, saved: body.items.length, moved: body.next !== body.after } };
        },
        "shop courier/outbox": (body) => {
          askedUndeclared.push(body.limit);
          return { success: true, data: { courier: 1, items: Array.from({ length: body.limit }, (_, n) => item(`x${n}`)), next: "1", more: false } };
        },
      });
      const report = await runCourier(runtime);
      expect(report.problems).toEqual([]);
      expect(deliveredChunks.every((size) => size <= 3)).toBe(true);
      expect(report.delivered).toBe(askedUndeclared.at(-1));
      expect(report.unfinished).toBe(false);
    }
    expect(askedUndeclared).toEqual([2, 3, 3, 3]);

    // When a receiver explicitly declares verified maxBatchSize: 100, the outbox is asked for 50 (default) up to 100.
    const askedDeclared = [];
    for (const limit of [undefined, 100, 500]) {
      const explicitRuntime = fakeRuntime({
        "reviews courier/inbox": (body) => (body.op === "wants"
          ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null, limit, maxBatchSize: 100 }] } }
          : { success: true, data: { courier: 1, saved: body.items.length, moved: true } }),
        "shop courier/outbox": (body) => {
          askedDeclared.push(body.limit);
          return {
            success: true,
            data: { courier: 1, items: Array.from({ length: body.limit }, (_, n) => item(`x${n}`)), next: "1", more: false },
          };
        },
      });
      const report = await runCourier(explicitRuntime);
      expect(report).toMatchObject({ handoffs: 1, delivered: askedDeclared.at(-1), unfinished: false, problems: [] });
    }
    expect(askedDeclared).toEqual([50, 100, 100]);
  });

  test("reads the door's code from a sandboxed plugin's refusal, which EmDash passes on only as ROUTE_ERROR", async () => {
    for (const code of ["UNKNOWN_TOPIC", "COURIER_ONLY"]) {
      const runtime = fakeRuntime({
        "reviews courier/inbox": () => wantsShop,
        "shop courier/outbox": () => ({ success: false, error: { code: "ROUTE_ERROR", message: `PluginRouteError: ${code}: The door said no.` } }),
      });
      expect((await runCourier(runtime)).problems).toEqual([{ plugin: "shop", code, route: "courier/outbox", topic: "order.shipped" }]);
    }
  });

  test("a sandboxed error with no code in its message stays ROUTE_ERROR", async () => {
    const runtime = fakeRuntime({
      "reviews courier/inbox": () => wantsShop,
      "shop courier/outbox": () => ({ success: false, error: { code: "ROUTE_ERROR", message: "Error: something broke" } }),
    });
    expect((await runCourier(runtime)).problems[0].code).toBe("ROUTE_ERROR");
  });

  test("receivers with nothing new spend none of the run's handoffs, so a later receiver still gets its news", async () => {
    const idle = Array.from({ length: 20 }, (_, n) => ({ from: "shop", topic: `quiet.${n}`, after: "0" }));
    const runtime = fakeRuntime({
      "a-first courier/inbox": (body) => (body.op === "wants" ? { success: true, data: { courier: 1, wants: idle } } : { success: true, data: { courier: 1, saved: 0, moved: true } }),
      "b-later courier/inbox": (body) => (body.op === "wants" ? wantsShop : { success: true, data: { courier: 1, saved: body.items.length, moved: true } }),
      "shop courier/outbox": (body) => ({ success: true, data: body.topic === "order.shipped"
        ? { courier: 1, items: [item("x")], next: "1", more: false } : { courier: 1, items: [], next: body.after, more: false } }),
    });
    const report = await runCourier(runtime);
    expect(report).toMatchObject({ receivers: 2, handoffs: 1, delivered: 1, unfinished: false });
    expect(runtime.calls.filter((call) => call.body.op === "deliver").map((call) => call.id)).toEqual(["b-later"]);
  });

  test("a store may lower the limits, never raise them", async () => {
    const big = { ...item("x"), data: { note: "a".repeat(9000) } };
    const runtime = fakeRuntime({
      "reviews courier/inbox": (body) => (body.op === "wants" ? wantsShop : { success: true, data: { courier: 1, saved: body.items.length, moved: true } }),
      "shop courier/outbox": () => ({ success: true, data: { courier: 1, items: [big], next: "1", more: false } }),
    });
    expect((await runCourier(runtime, { limits: { itemBytes: 16384, handoffsPerRun: 21 } })).problems[0].code).toBe("BAD_BATCH");
    const many = fakeRuntime({
      "reviews courier/inbox": (body) => (body.op === "wants" ? wantsShop : { success: true, data: { courier: 1, saved: body.items.length, moved: true } }),
      "shop courier/outbox": (body) => ({ success: true, data: { courier: 1, items: [item(`i${body.after}`)], next: String(Number(body.after ?? 0) + 1), more: true } }),
    });
    expect(await runCourier(many, { limits: { handoffsPerRun: 500 } })).toMatchObject({ handoffs: 20, unfinished: true });
    expect(await runCourier(many, { limits: { handoffsPerRun: 3 } })).toMatchObject({ handoffs: 3, unfinished: true });
  });

  test("a receiver asking for a sender that is not installed is reported", async () => {
    const runtime = fakeRuntime({ "reviews courier/inbox": () => wantsShop });
    const report = await runCourier(runtime);
    expect(report.problems).toEqual([{ plugin: "reviews", code: "SENDER_MISSING", from: "shop", topic: "order.shipped" }]);
  });

  test("resolves an opaque Registry outbox by its active _plugin_state.registry_slug and preserves want.from on deliver", async () => {
    const opaqueShop = "r_gshdrqaldna3r7sn";
    const opaqueReviews = "r_abcdefghijklmnop";
    const runtime = fakeRuntime({
      [`${opaqueReviews} courier/inbox`]: (body) => (body.op === "wants" ? wantsShop : { success: true, data: { courier: 1, saved: body.items.length, moved: true } }),
      [`${opaqueShop} courier/outbox`]: () => ({ success: true, data: { courier: 1, items: [item("ord-1")], next: "1", more: false } }),
    }, {
      sandboxed: [opaqueShop, opaqueReviews],
      registryStates: [
        { plugin_id: opaqueShop, source: "registry", status: "active", registry_slug: "shop" },
        { plugin_id: "r_inactive00000000", source: "registry", status: "inactive", registry_slug: "shop" },
        { plugin_id: "r_other00000000000", source: "marketplace", status: "active", registry_slug: "shop" },
      ],
    });
    const report = await runCourier(runtime);
    expect(report).toMatchObject({ receivers: 1, handoffs: 1, delivered: 1, problems: [] });
    expect(runtime.calls.find((c) => c.route === "courier/outbox")?.id).toBe(opaqueShop);
    expect(runtime.calls.find((c) => c.body.op === "deliver")?.body.from).toBe("shop");
  });

  test("fails closed as SENDER_AMBIGUOUS when two active outboxes match one slug, and options.senders disambiguates", async () => {
    const first = "r_gshdrqaldna3r7sn";
    const second = "r_bbbbbbbbbbbbbbbb";
    const runtime = fakeRuntime({
      "r_reviews000000000 courier/inbox": (body) => (body.op === "wants" ? wantsShop : { success: true, data: { courier: 1, saved: body.items.length, moved: true } }),
      [`${first} courier/outbox`]: () => ({ success: true, data: { courier: 1, items: [item("from-first")], next: "1", more: false } }),
      [`${second} courier/outbox`]: () => ({ success: true, data: { courier: 1, items: [item("from-second")], next: "1", more: false } }),
    }, {
      sandboxed: [first, second, "r_reviews000000000"],
      registryStates: [
        { plugin_id: first, source: "registry", status: "active", registry_slug: "shop" },
        { plugin_id: second, source: "registry", status: "active", registry_slug: "shop" },
      ],
    });
    const ambiguous = await runCourier(runtime);
    expect(ambiguous).toMatchObject({ handoffs: 0, delivered: 0 });
    expect(ambiguous.problems).toEqual([{ plugin: "r_reviews000000000", code: "SENDER_AMBIGUOUS", from: "shop", topic: "order.shipped" }]);

    const pinned = await runCourier(runtime, { senders: { shop: second } });
    expect(pinned).toMatchObject({ receivers: 1, handoffs: 1, delivered: 1, problems: [] });
    expect(runtime.calls.find((c) => c.route === "courier/outbox")?.id).toBe(second);
    expect(runtime.calls.find((c) => c.body.op === "deliver")?.body.items[0].id).toBe("from-second");
  });

  test("fails closed as SENDER_AMBIGUOUS when a configured outbox and a Registry outbox share the same name", async () => {
    const opaqueShop = "r_gshdrqaldna3r7sn";
    const runtime = fakeRuntime({
      "reviews courier/inbox": () => wantsShop,
      "shop courier/outbox": () => ({ success: true, data: { courier: 1, items: [item("a")], next: "1", more: false } }),
      [`${opaqueShop} courier/outbox`]: () => ({ success: true, data: { courier: 1, items: [item("b")], next: "1", more: false } }),
    }, {
      sandboxed: [opaqueShop],
      registryStates: [{ plugin_id: opaqueShop, source: "registry", status: "active", registry_slug: "shop" }],
    });
    const report = await runCourier(runtime);
    expect(report.problems).toEqual([{ plugin: "reviews", code: "SENDER_AMBIGUOUS", from: "shop", topic: "order.shipped" }]);
  });

  test("options.senders fails closed when the pinned id has no installed outbox, and ignores inherited prototype keys", async () => {
    const runtime = fakeRuntime({
      "reviews courier/inbox": () => ({ success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null }, { from: "toString", topic: "t", after: null }] } }),
      "shop courier/outbox": () => ({ success: true, data: { courier: 1, items: [item("a")], next: "1", more: false } }),
    });
    const report = await runCourier(runtime, { senders: { shop: "r_missing000000000" } });
    expect(report.handoffs).toBe(0);
    expect(report.problems).toEqual([
      { plugin: "reviews", code: "SENDER_MISSING", from: "shop", topic: "order.shipped" },
      { plugin: "reviews", code: "SENDER_MISSING", from: "toString", topic: "t" },
    ]);
  });

  test("checkSenders accepts a plain id or an active slug row, and names an opaque outbox that has neither", async () => {
    const [named, unnamed, inactive] = ["r_gshdrqaldna3r7sn", "r_bbbbbbbbbbbbbbbb", "r_cccccccccccccccc"];
    const answer = () => { throw new Error("checkSenders must call no plugin"); };
    const runtime = fakeRuntime({
      "shop courier/outbox": answer,
      "reviews courier/inbox": answer,
      [`${named} courier/outbox`]: answer,
      [`${unnamed} courier/outbox`]: answer,
      [`${inactive} courier/outbox`]: answer,
    }, {
      sandboxed: [named, unnamed, inactive],
      registryStates: [
        { plugin_id: named, source: "registry", status: "active", registry_slug: "coupons" },
        { plugin_id: inactive, source: "registry", status: "inactive", registry_slug: "email" },
      ],
    });
    expect(await checkSenders(runtime)).toEqual([
      { plugin: unnamed, code: "SENDER_UNMAPPED" },
      { plugin: inactive, code: "SENDER_UNMAPPED" },
    ]);
    // An id with no outbox is not mounted as a sender, even when the plugin itself is installed.
    expect(await checkSenders(runtime, { senders: { a: unnamed, b: inactive, c: "reviews", d: undefined } })).toEqual([
      { plugin: "reviews", code: "SENDER_NOT_MOUNTED", from: "c" },
      { plugin: "undefined", code: "SENDER_NOT_MOUNTED", from: "d" },
    ]);
    expect(await checkSenders(runtime, null)).toHaveLength(2);
    expect(runtime.calls).toEqual([]);
  });

  test("a run stays quiet about an unmapped outbox that no receiver asked for by name, and a kick never reports wiring", async () => {
    const opaque = "r_gshdrqaldna3r7sn";
    let from = "*";
    const runtime = fakeRuntime({
      "reviews courier/inbox": (body) => (body.op === "wants"
        ? { success: true, data: { courier: 1, wants: [{ from, topic: "order.shipped", after: null }] } }
        : { success: true, data: { courier: 1, saved: body.items.length, moved: true } }),
      [`${opaque} courier/outbox`]: () => ({ success: true, data: { courier: 1, items: [item("a")], next: "1", more: false } }),
    }, { sandboxed: [opaque] });
    expect(await runCourier(runtime)).toMatchObject({ delivered: 1, problems: [], wiring: [] });
    from = "shop";
    expect(await runCourier(runtime)).toMatchObject({ delivered: 0, wiring: [{ plugin: opaque, code: "SENDER_UNMAPPED" }] });
    expect(await runCourier(runtime, { topic: "order.shipped", kick: true })).toMatchObject({ delivered: 0, wiring: [] });
  });

  test("falls back to direct plugin ids when _plugin_state.registry_slug is unavailable", async () => {
    const runtime = fakeRuntime({
      "reviews courier/inbox": (body) => (body.op === "wants" ? wantsShop : { success: true, data: { courier: 1, saved: body.items.length, moved: true } }),
      "shop courier/outbox": () => ({ success: true, data: { courier: 1, items: [item("x")], next: "1", more: false } }),
    }, {
      registryStates: () => { throw new Error("no such column: registry_slug"); },
    });
    const report = await runCourier(runtime);
    expect(report).toMatchObject({ receivers: 1, handoffs: 1, delivered: 1, problems: [] });
  });

  for (const [name, batch] of [
    ["an item over 8 KB", { items: [{ ...item("x"), data: { note: "a".repeat(9000) } }], next: "1", more: false }],
    ["two items with one id", { items: [item("x"), item("x")], next: "1", more: false }],
    ["an item without an id", { items: [{ at: "2026-11-22T12:00:00.000Z", data: {} }], next: "1", more: false }],
    ["an item with a bad time", { items: [{ id: "x", at: "soon", data: {} }], next: "1", more: false }],
    ["more items than were asked for", { items: Array.from({ length: 51 }, (_, n) => item(`x${n}`)), next: "1", more: false }],
  ]) {
    test(`a batch with ${name} is not delivered`, async () => {
      let delivered = false;
      const runtime = fakeRuntime({
        "reviews courier/inbox": (body) => {
          if (body.op === "deliver") delivered = true;
          return wantsShop;
        },
        "shop courier/outbox": () => ({ success: true, data: { courier: 1, ...batch } }),
      });
      const report = await runCourier(runtime);
      expect(delivered).toBe(false);
      expect(report.problems).toEqual([{ plugin: "shop", code: "BAD_BATCH", route: "courier/outbox", topic: "order.shipped" }]);
    });
  }

  test("an answer that is not a courier answer is reported, not delivered", async () => {
    const runtime = fakeRuntime({ "reviews courier/inbox": () => ({ success: true, data: { hello: true } }) });
    const report = await runCourier(runtime);
    expect(report.problems).toEqual([{ plugin: "reviews", code: "NOT_A_COURIER_ANSWER", route: "courier/inbox" }]);
  });

  test("a sender that says 'more' without moving its bookmark does not loop", async () => {
    let asked = 0;
    const runtime = fakeRuntime({
      "reviews courier/inbox": (body) => (body.op === "wants"
        ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: "same" }] } }
        : { success: true, data: { courier: 1, saved: 1, moved: false } }),
      "shop courier/outbox": () => {
        asked += 1;
        return { success: true, data: { courier: 1, items: [item(`x${asked}`)], next: "same", more: true } };
      },
    });
    const report = await runCourier(runtime);
    expect(asked).toBe(1);
    expect(report.unfinished).toBe(true);
    expect(report.problems.map((problem) => problem.code)).toEqual(["STALLED"]);
  });
});

describe("D1 query budget, round-robin fairness, backoff, wildcard, and wants guard", () => {
  test("packs bookmarks and throttles idle lastVisit writes so idle runs cost 1 KV read and 0 writes per inbox", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00.000Z"));
    const store = countedKv();
    const door = inboxDoor({
      wants: [
        { from: "shop", topic: "order.paid" },
        { from: "shop", topic: "order.shipped" },
        { from: "cms", topic: "product.published" },
      ],
      deliver: async ({ items }) => items.length,
    });

    // Initial visit seeds courier:state once (no per-topic kv.get loop).
    await door.handler({ input: { courier: 1, op: "wants" } }, { kv: store });
    expect(store.stats).toEqual({ reads: 2, writes: 1 });

    // Minutes 1, 2, 3: 1 KV read, 0 KV writes, status remains "visiting".
    for (const minute of [1, 2, 3]) {
      vi.setSystemTime(new Date(Date.UTC(2026, 11, 2, 12, minute, 0)));
      store.resetStats();
      await door.handler({ input: { courier: 1, op: "wants" } }, { kv: store });
      expect(store.stats).toEqual({ reads: 1, writes: 0 });
      expect((await courierStatus({ kv: store })).state).toBe("visiting");
    }

    // Minute 4: refreshes lastVisit once inside the 5-minute late window.
    vi.setSystemTime(new Date("2026-12-02T12:04:00.000Z"));
    store.resetStats();
    await door.handler({ input: { courier: 1, op: "wants" } }, { kv: store });
    expect(store.stats).toEqual({ reads: 1, writes: 1 });
    expect(store.raw(INBOX_STATE_KEY).lastVisit).toBe("2026-12-02T12:04:00.000Z");
  });

  test("migrates legacy 0.1.0 courier:last-visit and courier:after:* keys once into courier:state", async () => {
    const store = countedKv({
      "courier:last-visit": "2026-12-02T11:59:00.000Z",
      "courier:after:shop:order.shipped": "42",
    });
    const door = inboxDoor({
      wants: [{ from: "shop", topic: "order.shipped" }],
      deliver: async ({ items }) => items.length,
    });
    const first = await door.handler({ input: { courier: 1, op: "wants" } }, { kv: store });
    expect(first.wants).toEqual([{ from: "shop", topic: "order.shipped", after: "42", sender: null, revision: "r2", limit: 50 }]);
    expect(store.raw(INBOX_STATE_KEY).after).toEqual({ "shop:order.shipped": "42" });

    store.resetStats();
    const second = await door.handler({ input: { courier: 1, op: "wants" } }, { kv: store });
    expect(second.wants[0].after).toBe("42");
    expect(store.stats).toEqual({ reads: 1, writes: 0 });
  });

  test("preserves every declared legacy lane when a first kick or failing delivery commits courier:state before any cron run", async () => {
    for (const shouldThrow of [false, true]) {
      const store = countedKv({
        "courier:last-visit": "2026-12-02T11:59:00.000Z",
        "courier:after:shop:order.paid": "42",
        "courier:after:shop:order.shipped": "80",
      });
      const door = inboxDoor({
        wants: [
          { from: "shop", topic: "order.paid" },
          { from: "shop", topic: "order.shipped" },
        ],
        deliver: async ({ items }) => {
          if (shouldThrow) throw new Error("Katana 503");
          return items.length;
        },
      });
      if (shouldThrow) {
        await expect(
          door.handler({ input: { courier: 1, op: "deliver", from: "shop", topic: "order.paid", items: [item("p43")], after: "42", next: "43" } }, { kv: store }),
        ).rejects.toMatchObject({ code: "DELIVERY_FAILED" });
        expect(store.raw(INBOX_STATE_KEY).after).toEqual({
          "shop:order.paid": "42",
          "shop:order.shipped": "80",
        });
      } else {
        await door.handler({ input: { courier: 1, op: "deliver", from: "shop", topic: "order.paid", items: [item("p43")], after: "42", next: "43" } }, { kv: store });
        expect(store.raw(INBOX_STATE_KEY).after).toEqual({
          "shop:order.paid": "43",
          "shop:order.shipped": "80",
        });
      }
      const wantsRes = await door.handler({ input: { courier: 1, op: "wants" } }, { kv: store });
      expect(wantsRes.wants.find((w) => w.topic === "order.shipped")?.after).toBe("80");
    }
  });

  test("deduplicates identical (sender, topic, after) outbox reads across multiple subscribers in one tick", async () => {
    let outboxReads = 0;
    const runtime = fakeRuntime({
      "a-katana courier/inbox": wrapDoor(inboxDoor({ wants: [{ from: "shop", topic: "order.paid" }], deliver: async ({ items }) => items.length }), countedKv()),
      "b-webhooks courier/inbox": wrapDoor(inboxDoor({ wants: [{ from: "shop", topic: "order.paid" }], deliver: async ({ items }) => items.length }), countedKv()),
      "c-accounting courier/inbox": wrapDoor(inboxDoor({ wants: [{ from: "shop", topic: "order.paid" }], deliver: async ({ items }) => items.length }), countedKv()),
      "shop courier/outbox": (body) => {
        outboxReads += 1;
        const page = body.after === null
          ? { items: [item("o1")], next: "1", more: true }
          : { items: [item("o2")], next: "2", more: false };
        return { success: true, data: { courier: 1, ...page } };
      },
    });
    const report = await runCourier(runtime);
    expect(report).toMatchObject({ receivers: 3, handoffs: 6, delivered: 6, unfinished: false, problems: [] });
    // Two pages shared across three subscribers = 2 outbox reads instead of 6.
    expect(outboxReads).toBe(2);
  });

  test("does not collide sentinel cursor or literal 'null' with null cursor in outbox cache", async () => {
    const sentinelCursor = `${String.fromCharCode(1)}null`;
    const deliveredByReceiver = { crafted: [], literalNull: [], real: [] };
    const outboxCalls = [];
    const runtime = fakeRuntime({
      "a-crafted courier/inbox": (body) => {
        if (body.op === "wants") {
          return { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: sentinelCursor }] } };
        }
        deliveredByReceiver.crafted.push(...body.items.map((it) => it.id));
        return { success: true, data: { courier: 1, saved: body.items.length, moved: true } };
      },
      "b-literal-null courier/inbox": (body) => {
        if (body.op === "wants") {
          return { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: "null" }] } };
        }
        deliveredByReceiver.literalNull.push(...body.items.map((it) => it.id));
        return { success: true, data: { courier: 1, saved: body.items.length, moved: true } };
      },
      "c-real courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "shop", topic: "order.shipped" }],
        deliver: async ({ items }) => {
          deliveredByReceiver.real.push(...items.map((it) => it.id));
          return items.length;
        },
      }), countedKv()),
      "shop courier/outbox": (body) => {
        outboxCalls.push(body.after);
        if (body.after === sentinelCursor) {
          return { success: false, error: { code: "BAD_CURSOR", message: "bad cursor" } };
        }
        if (body.after === "null") {
          return { success: true, data: { courier: 1, items: [item("lit-1")], next: "lit-next", more: false } };
        }
        expect(body.after).toBeNull();
        return { success: true, data: { courier: 1, items: [item("real-1")], next: "1", more: false } };
      },
    });

    const report = await runCourier(runtime);
    expect(outboxCalls).toEqual([sentinelCursor, "null", null]);
    expect(deliveredByReceiver).toEqual({
      crafted: [],
      literalNull: ["lit-1"],
      real: ["real-1"],
    });
    expect(report).toMatchObject({
      receivers: 3,
      handoffs: 2,
      delivered: 2,
      problems: [{ plugin: "shop", code: "BAD_CURSOR", route: "courier/outbox", topic: "order.shipped" }],
    });
  });

  test("does not collide NUL-containing sender/topic pairs across outbox cache, unknownTopics, readWants, normalizeWants, or explicitPairs", async () => {
    const NUL = String.fromCharCode(0);
    const SOH = String.fromCharCode(1);
    const senderAB = `a${NUL}b`;
    const topicBC = `b${NUL}c`;
    const craftedTopic = `order.shipped${NUL}${SOH}null`;
    const delivered = [];
    const seenOutboxPolls = [];
    const runtime = fakeRuntime({
      // readWants deduping (`seen`) and explicitPairs must distinguish (senderAB, "c") from ("a", topicBC),
      // and outbox cache + unknownTopics must distinguish embedded control-byte combinations.
      "a-crafted courier/inbox": (body) => {
        if (body.op === "wants") {
          return {
            success: true,
            data: {
              courier: 1,
              wants: [
                { from: "a", topic: topicBC, after: null },
                { from: senderAB, topic: "c", after: null },
                { from: "shop", topic: craftedTopic, after: "x" },
                { from: "shop", topic: "order.shipped", after: null },
              ],
            },
          };
        }
        delivered.push({ from: body.from, topic: body.topic, ids: body.items.map((it) => it.id) });
        return { success: true, data: { courier: 1, saved: body.items.length, moved: true } };
      },
      "b-real courier/inbox": wrapDoor(inboxDoor({
        wants: [
          { from: senderAB, topic: "c" },
          { from: "a", topic: topicBC },
          { from: "shop", topic: "order.shipped" },
        ],
        deliver: async ({ from, topic, items }) => {
          delivered.push({ from: `b:${from}`, topic, ids: items.map((it) => it.id) });
          return items.length;
        },
      }), countedKv()),
      "a courier/outbox": (body) => {
        seenOutboxPolls.push({ plugin: "a", topic: body.topic, after: body.after });
        return { success: false, error: { code: "UNKNOWN_TOPIC" } };
      },
      [`${senderAB} courier/outbox`]: (body) => {
        seenOutboxPolls.push({ plugin: senderAB, topic: body.topic, after: body.after });
        return { success: true, data: { courier: 1, items: [item("ab-1")], next: "1", more: false } };
      },
      "shop courier/outbox": (body) => {
        seenOutboxPolls.push({ plugin: "shop", topic: body.topic, after: body.after });
        if (body.topic === craftedTopic) {
          return { success: false, error: { code: "UNKNOWN_TOPIC" } };
        }
        expect(body.topic).toBe("order.shipped");
        expect(body.after).toBeNull();
        return { success: true, data: { courier: 1, items: [item("real-ship")], next: "1", more: false } };
      },
    });

    const report = await runCourier(runtime);
    expect(report).toMatchObject({
      receivers: 2,
      handoffs: 4,
      delivered: 4,
      unfinished: false,
    });
    // ("a", topicBC) and ("shop", craftedTopic) each fail once (cached in unknownTopics on b-real's pass);
    // (senderAB, "c") and ("shop", "order.shipped") each poll once and share their batch across both receivers.
    expect(seenOutboxPolls).toEqual([
      { plugin: "a", topic: topicBC, after: null },
      { plugin: senderAB, topic: "c", after: null },
      { plugin: "shop", topic: craftedTopic, after: "x" },
      { plugin: "shop", topic: "order.shipped", after: null },
    ]);
    expect(report.problems).toEqual([
      { plugin: "a", code: "UNKNOWN_TOPIC", route: "courier/outbox", topic: topicBC },
      { plugin: "a", code: "UNKNOWN_TOPIC", route: "courier/outbox", topic: topicBC },
      { plugin: "shop", code: "UNKNOWN_TOPIC", route: "courier/outbox", topic: craftedTopic },
    ]);
    expect(delivered).toEqual([
      { from: `b:${senderAB}`, topic: "c", ids: ["ab-1"] },
      { from: senderAB, topic: "c", ids: ["ab-1"] },
      { from: "b:shop", topic: "order.shipped", ids: ["real-ship"] },
      { from: "shop", topic: "order.shipped", ids: ["real-ship"] },
    ]);
  });

  test("explicitPairs does not skip a NUL-containing sender on wildcard topic", async () => {
    const NUL = String.fromCharCode(0);
    const senderAB = `a${NUL}b`;
    const topicBC = `b${NUL}c`;
    const delivered = [];
    const runtime = fakeRuntime({
      "inbox courier/inbox": (body) => {
        if (body.op === "wants") {
          return {
            success: true,
            data: {
              courier: 1,
              wants: [
                { from: "a", topic: topicBC, after: null },
                { from: "*", topic: "c", after: null },
              ],
            },
          };
        }
        delivered.push({ from: body.from, topic: body.topic, ids: body.items.map((it) => it.id) });
        return { success: true, data: { courier: 1, saved: body.items.length, moved: true } };
      },
      "a courier/outbox": (body) => {
        if (body.topic === topicBC) {
          return { success: true, data: { courier: 1, items: [item("explicit-1")], next: "1", more: false } };
        }
        return { success: false, error: { code: "UNKNOWN_TOPIC" } };
      },
      [`${senderAB} courier/outbox`]: (body) => {
        if (body.topic === "c") {
          return { success: true, data: { courier: 1, items: [item("wild-1")], next: "1", more: false } };
        }
        return { success: false, error: { code: "UNKNOWN_TOPIC" } };
      },
    });

    const report = await runCourier(runtime);
    expect(report).toMatchObject({ receivers: 1, handoffs: 2, delivered: 2, problems: [] });
    expect(delivered).toEqual([
      { from: "a", topic: topicBC, ids: ["explicit-1"] },
      { from: senderAB, topic: "c", ids: ["wild-1"] },
    ]);
  });

  test("courierKick does not coalesce NUL-containing (from, topic) pairs", async () => {
    const NUL = String.fromCharCode(0);
    const senderAB = `a${NUL}b`;
    const topicBC = `b${NUL}c`;
    const polled = [];
    const runtime = fakeRuntime({
      [`${senderAB} courier/outbox`]: (body) => {
        polled.push({ sender: senderAB, topic: body.topic });
        return { success: true, data: { courier: 1, items: [], next: null, more: false } };
      },
      "a courier/outbox": (body) => {
        polled.push({ sender: "a", topic: body.topic });
        return { success: true, data: { courier: 1, items: [], next: null, more: false } };
      },
      "inbox courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: senderAB, topic: "c" }, { from: "a", topic: topicBC }],
        deliver: async ({ items }) => items.length,
      }), countedKv()),
    });
    const withEmDashRuntime = async (fn) => fn(runtime);
    const p1 = courierKick({ from: senderAB, topic: "c", withEmDashRuntime });
    const p2 = courierKick({ from: "a", topic: topicBC, withEmDashRuntime });
    expect(p1).not.toBe(p2);
    await Promise.all([p1, p2]);
    expect(polled).toEqual([
      { sender: senderAB, topic: "c" },
      { sender: "a", topic: topicBC },
    ]);
  });

  test("round-robins one batch per lane per pass so a backlogged receiver cannot starve later plugins or their lastVisit", async () => {
    const aStore = countedKv();
    const zStore = countedKv();
    const deliveredOrder = [];
    const runtime = fakeRuntime({
      "a-analytics courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "shop", topic: "events" }],
        deliver: async ({ items }) => { deliveredOrder.push("a-analytics"); return items.length; },
      }), aStore),
      "z-katana courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "shop", topic: "order.paid" }],
        deliver: async ({ items }) => { deliveredOrder.push("z-katana"); return items.length; },
      }), zStore),
      "shop courier/outbox": (body) => {
        if (body.topic === "events") {
          const n = Number(body.after ?? 0) + 1;
          return { success: true, data: { courier: 1, items: [item(`e${n}`)], next: String(n), more: true } };
        }
        return { success: true, data: { courier: 1, items: [item("ord-1")], next: "1", more: false } };
      },
    });

    const report = await runCourier(runtime, { limits: { handoffsPerRun: 4 } });
    expect(report).toMatchObject({ receivers: 2, handoffs: 4, delivered: 4, unfinished: true, problems: [] });
    expect(deliveredOrder).toEqual(["a-analytics", "z-katana", "a-analytics", "a-analytics"]);
    expect((await courierStatus({ kv: zStore })).state).toBe("visiting");
  });

  test("gives later receivers a turn before a wildcard want exhausts the handoff budget across 20 active senders", async () => {
    const deliveredTo = [];
    const senderRoutes = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => {
        const id = `s-${String(i + 1).padStart(2, "0")}`;
        return [`${id} courier/outbox`, () => ({ success: true, data: { courier: 1, items: [item(`${id}-1`)], next: "1", more: false } })];
      }),
    );
    const runtime = fakeRuntime({
      ...senderRoutes,
      "a-analytics courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "*", topic: "order.paid" }],
        deliver: async ({ from, items }) => { deliveredTo.push(`a-analytics<-${from}`); return items.length; },
      }), countedKv()),
      "z-accounting courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "s-01", topic: "order.paid" }],
        deliver: async ({ from, items }) => { deliveredTo.push(`z-accounting<-${from}`); return items.length; },
      }), countedKv()),
    });

    const report = await runCourier(runtime);
    expect(report).toMatchObject({ receivers: 2, handoffs: 20, delivered: 20, unfinished: true, problems: [] });
    // Pass 1 gives a-analytics 1 batch (s-01), then immediately gives z-accounting its batch (s-01) before a-analytics drains s-02..s-19.
    expect(deliveredTo.slice(0, 3)).toEqual(["a-analytics<-s-01", "z-accounting<-s-01", "a-analytics<-s-02"]);
    expect(deliveredTo.includes("z-accounting<-s-01")).toBe(true);
  });

  test("stops paging a lane when deliver answers moved: false instead of burning the handoff budget", async () => {
    let outboxReads = 0;
    const runtime = fakeRuntime({
      "a-stale courier/inbox": (body) => (body.op === "wants"
        ? wantsShop
        : { success: true, data: { courier: 1, saved: 0, moved: false } }),
      "b-healthy courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "shop", topic: "order.paid" }],
        deliver: async ({ items }) => items.length,
      }), countedKv()),
      "shop courier/outbox": (body) => {
        if (body.topic === "order.shipped") {
          outboxReads += 1;
          return { success: true, data: { courier: 1, items: [item(`s${outboxReads}`)], next: String(outboxReads), more: true } };
        }
        return { success: true, data: { courier: 1, items: [item("p1")], next: "1", more: false } };
      },
    });
    const report = await runCourier(runtime);
    expect(outboxReads).toBe(1);
    expect(report).toMatchObject({ receivers: 2, handoffs: 1, delivered: 1, unfinished: true });
  });

  test("backs off a failing (sender, topic) lane along 1m -> 2m -> 5m -> 15m -> 60m without skipping orders or blocking other lanes", async () => {
    vi.useFakeTimers();
    let nowMs = Date.parse("2026-12-02T12:00:00.000Z");
    vi.setSystemTime(nowMs);

    const katanaStore = countedKv();
    const reviewsStore = countedKv();
    let katanaDown = true;
    const katanaReceived = [];
    const reviewsReceived = [];
    let paidOutboxReads = 0;

    const runtime = fakeRuntime({
      "katana courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "shop", topic: "order.paid" }],
        deliver: async ({ items }) => {
          if (katanaDown) throw new Error("Katana 503");
          for (const it of items) katanaReceived.push(it.id);
          return items.length;
        },
      }), katanaStore),
      "reviews courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "shop", topic: "order.shipped" }],
        deliver: async ({ items }) => {
          for (const it of items) reviewsReceived.push(it.id);
          return items.length;
        },
      }), reviewsStore),
      "shop courier/outbox": (body) => {
        if (body.topic === "order.paid") {
          paidOutboxReads += 1;
          return { success: true, data: { courier: 1, items: [item("ord-1001"), item("ord-1002")], next: "2", more: false } };
        }
        const seq = Number(body.after ?? 0) + 1;
        return { success: true, data: { courier: 1, items: [item(`ship-${seq}`)], next: String(seq), more: false } };
      },
    });

    const expectedMinutes = [1, 2, 5, 15, 60, 60];
    for (let i = 0; i < expectedMinutes.length; i += 1) {
      const report = await runCourier(runtime);
      expect(report.problems).toEqual([
        { plugin: "katana", code: "DELIVERY_FAILED", route: "courier/inbox", from: "shop", topic: "order.paid" },
      ]);
      const status = await courierStatus({ kv: katanaStore }, nowMs);
      expect(status.state).toBe("blocked");
      expect(status.blocked[0]).toMatchObject({
        from: "shop",
        topic: "order.paid",
        after: null,
        failures: i + 1,
        retryAt: new Date(nowMs + expectedMinutes[i] * 60_000).toISOString(),
        error: "Katana 503",
      });

      // Halfway through the backoff window: Katana lane is skipped (0 paid outbox reads), while Reviews still delivers!
      const readsBeforeWait = paidOutboxReads;
      const halfWait = (expectedMinutes[i] * 60_000) / 2;
      vi.setSystemTime(nowMs + halfWait);
      const midReport = await runCourier(runtime);
      expect(midReport.problems).toEqual([]);
      expect(paidOutboxReads).toBe(readsBeforeWait);

      // Advance to exact retryAt for the next attempt.
      nowMs += expectedMinutes[i] * 60_000;
      vi.setSystemTime(nowMs);
    }

    // Reviews kept receiving shipments unhindered across every tick.
    expect(reviewsReceived.length).toBeGreaterThanOrEqual(12);

    // Katana recovers: next retry resumes at bookmark null, delivers ord-1001 & ord-1002 in order, and clears "blocked".
    katanaDown = false;
    const recovered = await runCourier(runtime);
    expect(recovered.problems).toEqual([]);
    expect(katanaReceived).toEqual(["ord-1001", "ord-1002"]);
    expect(katanaStore.raw(INBOX_STATE_KEY).after["shop:order.paid"]).toEqual({ mark: "2", sender: "shop" });
    expect(await courierStatus({ kv: katanaStore }, nowMs)).toMatchObject({ state: "visiting", blocked: [] });
  });

  test("wants-membership guard refuses undeclared (from, topic) or wildcard deliver before running deliver() or reading KV", async () => {
    const store = countedKv();
    const deliver = vi.fn(async ({ items }) => items.length);
    const door = inboxDoor({ wants: [{ from: "shop", topic: "order.paid" }], deliver });

    await expect(door.handler({ input: { courier: 1, op: "deliver", from: "other", topic: "order.paid", items: [item("1")], after: null, next: "1" } }, { kv: store }))
      .rejects.toMatchObject({ code: "UNWANTED_TOPIC", status: 400 });
    await expect(door.handler({ input: { courier: 1, op: "deliver", from: "shop", topic: "order.refunded", items: [item("1")], after: null, next: "1" } }, { kv: store }))
      .rejects.toMatchObject({ code: "UNWANTED_TOPIC", status: 400 });
    await expect(door.handler({ input: { courier: 1, op: "deliver", from: "*", topic: "order.paid", items: [item("1")], after: null, next: "1" } }, { kv: store }))
      .rejects.toMatchObject({ code: "BAD_COURIER_REQUEST", status: 400 });

    expect(deliver).not.toHaveBeenCalled();
    expect(store.stats).toEqual({ reads: 0, writes: 0 });
  });

  test("wildcard from: '*' subscribes across multiple senders with independent cursors and zero SENDER_MISSING / UNKNOWN_TOPIC noise", async () => {
    const katanaStore = countedKv();
    const received = [];
    const katanaDoor = inboxDoor({
      wants: [{ from: "*", topic: "order.paid" }],
      deliver: async ({ from, items }) => {
        for (const it of items) received.push(`${from}:${it.id}`);
        return items.length;
      },
    });

    // Standalone install with no sender (and an unrelated shipping outbox): zero problems.
    const standalone = fakeRuntime({
      "katana courier/inbox": wrapDoor(katanaDoor, katanaStore),
      "shipping courier/outbox": wrapDoor(outboxDoor({ "shipment.created": async () => ({ items: [], next: null, more: false }) }), countedKv()),
    });
    expect(await runCourier(standalone)).toMatchObject({ receivers: 1, handoffs: 0, delivered: 0, problems: [] });

    // Two independent order sources installed side by side keep separate cursors.
    const multi = fakeRuntime({
      "katana courier/inbox": wrapDoor(katanaDoor, katanaStore),
      "shipping courier/outbox": wrapDoor(outboxDoor({ "shipment.created": async () => ({ items: [], next: null, more: false }) }), countedKv()),
      "shop-web courier/outbox": wrapDoor(outboxDoor({
        "order.paid": async ({ after }) => (after === null ? { items: [item("w1")], next: "web-1", more: false } : { items: [], next: after, more: false }),
      }), countedKv()),
      "shop-pos courier/outbox": wrapDoor(outboxDoor({
        "order.paid": async ({ after }) => (after === null ? { items: [item("p1"), item("p2")], next: "pos-9", more: false } : { items: [], next: after, more: false }),
      }), countedKv()),
    });
    expect(await runCourier(multi)).toMatchObject({ receivers: 1, handoffs: 2, delivered: 3, problems: [] });
    expect(received).toEqual(["shop-pos:p1", "shop-pos:p2", "shop-web:w1"]);
    expect(katanaStore.raw(INBOX_STATE_KEY).after).toEqual({
      "shop-pos:order.paid": { mark: "pos-9", sender: "shop-pos" },
      "shop-web:order.paid": { mark: "web-1", sender: "shop-web" },
    });

    // Next tick sends saved per-sender cursors and delivers nothing twice.
    expect(await runCourier(multi)).toMatchObject({ receivers: 1, handoffs: 0, delivered: 0, problems: [] });
  });

  test("wildcard expansion skips a sender already claimed by an explicit want and tolerates malformed KV keys", async () => {
    const store = countedKv({
      [INBOX_STATE_KEY]: {
        lastVisit: "2026-12-02T12:00:00.000Z",
        after: { "%ZZ:order.paid": "bad", "extra:colon:order.paid": "bad" },
        blocked: {},
      },
    });
    const received = [];
    const door = inboxDoor({
      wants: [{ from: "shop", topic: "order.paid" }, { from: "*", topic: "order.paid" }],
      deliver: async ({ from, items }) => {
        for (const it of items) received.push(`${from}:${it.id}`);
        return items.length;
      },
    });
    const runtime = fakeRuntime({
      "katana courier/inbox": wrapDoor(door, store),
      "r_shop123 courier/outbox": () => ({ success: true, data: { courier: 1, items: [item("o1")], next: "1", more: false } }),
    }, {
      sandboxed: ["r_shop123"],
      registryStates: [{ plugin_id: "r_shop123", source: "registry", status: "active", registry_slug: "shop" }],
    });
    const report = await runCourier(runtime);
    expect(report).toMatchObject({ receivers: 1, handoffs: 1, delivered: 1, problems: [] });
    expect(received).toEqual(["shop:o1"]);
  });
});

describe("door helpers in a sandboxed plugin", () => {
  test("refuses a call that carries a person, before reading anything", async () => {
    const read = vi.fn();
    const door = outboxDoor({ "order.shipped": read });
    await expect(door.handler({ input: { courier: 1, op: "since", topic: "order.shipped" }, user: { id: "u", role: 50 } }, { kv: countedKv() }))
      .rejects.toMatchObject({ code: "COURIER_ONLY", status: 403, message: expect.stringMatching(/^COURIER_ONLY: /) });
    expect(read).not.toHaveBeenCalled();
  });

  test("answers the courier with the plugin's batch", async () => {
    const door = outboxDoor({ "order.shipped": async ({ after, limit }) => ({ items: [item("x")], next: `${after}+${limit}`, more: false }) });
    const answer = await door.handler({ input: { courier: 1, op: "since", topic: "order.shipped", after: "5", limit: 80 } }, { kv: countedKv() });
    expect(answer).toEqual({ courier: 1, items: [item("x")], next: "5+80", more: false });
  });

  test("a sender reads 50 unless asked for more, and never more than 100", async () => {
    const door = outboxDoor({ "order.shipped": async ({ limit }) => ({ items: [], next: String(limit), more: false }) });
    const ask = async (extra) => (await door.handler({ input: { courier: 1, op: "since", topic: "order.shipped", ...extra } }, { kv: countedKv() })).next;
    expect(await ask({})).toBe("50");
    expect(await ask({ limit: 500 })).toBe("100");
    expect(await ask({ limit: 0 })).toBe("1");
  });

  test("a reader's answer is never cut short: too many items, or no list, is refused and moves nothing", async () => {
    for (const answer of [{ items: Array.from({ length: 51 }, (_, n) => item(`i${n}`)), next: "51" }, { items: "none", next: "9" }]) {
      const door = outboxDoor({ "order.shipped": async () => answer });
      await expect(door.handler({ input: { courier: 1, op: "since", topic: "order.shipped", after: "0", limit: 50 } }, { kv: countedKv() }))
        .rejects.toMatchObject({ code: "BAD_BATCH", status: 500, message: expect.stringMatching(/^BAD_BATCH: /) });
    }
  });

  test("an unknown topic is refused", async () => {
    const door = outboxDoor({});
    await expect(door.handler({ input: { courier: 1, op: "since", topic: "toString" } }, { kv: countedKv() }))
      .rejects.toMatchObject({ code: "UNKNOWN_TOPIC" });
  });

  test("the inbox checks current === after before calling deliver() and moves the bookmark only forward", async () => {
    const store = countedKv();
    const deliver = vi.fn(async ({ items }) => items.length);
    const door = inboxDoor({ wants: [{ from: "shop", topic: "order.shipped" }], deliver });
    const call = (input) => door.handler({ input: { courier: 1, ...input } }, { kv: store });
    expect(await call({ op: "wants" })).toEqual({
      courier: 1,
      wants: [{ from: "shop", topic: "order.shipped", after: null, sender: null, revision: null, limit: 50 }],
    });
    expect(await call({ op: "deliver", from: "shop", topic: "order.shipped", items: [item("a")], after: null, next: "1" }))
      .toMatchObject({ courier: 1, saved: 1, moved: true });
    // An older run, asked from the empty bookmark, arrives late: pre-deliver CAS skips deliver() completely.
    expect(await call({ op: "deliver", from: "shop", topic: "order.shipped", items: [item("a")], after: null, next: "1" }))
      .toEqual({ courier: 1, saved: 0, moved: false });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await call({ op: "wants" })).wants[0].after).toBe("1");
  });

  test("merges concurrent deliveries on different topics sharing courier:state without losing either cursor", async () => {
    const store = countedKv();
    let releaseFirst;
    const firstEntered = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let unblockFirst;
    const waitFirst = new Promise((resolve) => { unblockFirst = resolve; });

    const door = inboxDoor({
      wants: [{ from: "shop", topic: "order.paid" }, { from: "cms", topic: "product.published" }],
      deliver: async ({ topic, items }) => {
        if (topic === "order.paid") {
          releaseFirst();
          await waitFirst;
        }
        return items.length;
      },
    });
    const call = (input) => door.handler({ input: { courier: 1, ...input } }, { kv: store });
    await call({ op: "wants" });

    const pPaid = call({ op: "deliver", from: "shop", topic: "order.paid", items: [item("o1")], after: null, next: "10" });
    await firstEntered;
    // While order.paid is mid-deliver, product.published completes and bumps courier:state's revision.
    const rCms = await call({ op: "deliver", from: "cms", topic: "product.published", items: [item("p1")], after: null, next: "5" });
    unblockFirst();
    const rPaid = await pPaid;

    expect(rCms).toMatchObject({ courier: 1, saved: 1, moved: true });
    expect(rPaid).toMatchObject({ courier: 1, saved: 1, moved: true });
    expect(store.raw(INBOX_STATE_KEY).after).toEqual({
      "cms:product.published": "5",
      "shop:order.paid": "10",
    });
  });
});

describe("running in a store", () => {
  test("a run already going is shared, not doubled", async () => {
    let started = 0;
    let finish;
    const withEmDashRuntime = (run) => {
      started += 1;
      return new Promise((resolve) => { finish = () => resolve(run(fakeRuntime({}))); });
    };
    const one = courierTick({ withEmDashRuntime });
    const two = courierTick({ withEmDashRuntime });
    expect(one).toBe(two);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    finish();
    expect(await one).toMatchObject({ receivers: 0, handoffs: 0 });
    expect(started).toBe(1);
  });

  test("a senders entry that names an absent plugin is reported and logged with no receiver installed", async () => {
    const opaque = "r_gshdrqaldna3r7sn";
    const answer = () => { throw new Error("no door should be called"); };
    const runtime = fakeRuntime({ [`${opaque} courier/outbox`]: answer }, { sandboxed: [opaque] });
    const senders = { shop: "missing" };
    // The opaque outbox stays unlisted: with no receiver, nobody asked for it by name.
    const wiring = [{ plugin: "missing", code: "SENDER_NOT_MOUNTED", from: "shop" }];
    expect(await runCourier(runtime, { senders })).toEqual({
      receivers: 0, handoffs: 0, delivered: 0, unfinished: false, problems: [], wiring,
    });

    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const withEmDashRuntime = async (run) => run(runtime);
      expect(await courierScheduled({ senders, withEmDashRuntime })()).toMatchObject({ receivers: 0, wiring });
      expect(logged.mock.calls).toEqual([
        ['[courier] SENDER_NOT_MOUNTED: senders["shop"] is "missing", but no installed plugin with that id sends news'],
      ]);
      logged.mockClear();
      expect(await courierKick({ topic: "order.shipped", senders, withEmDashRuntime })).toMatchObject({ wiring: [] });
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
    expect(runtime.calls).toEqual([]);
  });

  test("courierKick filters to the kicked topic/sender, defaults to 2 handoffs, and never hijacks courierTick", async () => {
    const katanaStore = countedKv();
    const reviewsStore = countedKv();
    const runtime = fakeRuntime({
      "katana courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "*", topic: "order.paid" }],
        deliver: async ({ items }) => items.length,
      }), katanaStore),
      "reviews courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "shop", topic: "order.shipped" }],
        deliver: async ({ items }) => items.length,
      }), reviewsStore),
      "r_shop123 courier/outbox": (body) => {
        if (body.topic === "order.paid") {
          const n = Number(body.after ?? 0) + 1;
          return { success: true, data: { courier: 1, items: [item(`o${n}`)], next: String(n), more: true } };
        }
        return { success: true, data: { courier: 1, items: [item("s1")], next: "1", more: false } };
      },
    }, {
      sandboxed: ["r_shop123"],
      registryStates: [{ plugin_id: "r_shop123", source: "registry", status: "active", registry_slug: "shop" }],
    });

    const withEmDashRuntime = async (fn) => fn(runtime);
    const kicked = await courierKick({ from: "shop", topic: "order.paid", withEmDashRuntime });
    expect(kicked).toMatchObject({ receivers: 2, handoffs: 2, delivered: 2, unfinished: true, problems: [] });
    // order.shipped was never polled during the order.paid kick, and lastVisit stays unset.
    expect(runtime.calls.filter((c) => c.route === "courier/outbox").every((c) => c.body.topic === "order.paid")).toBe(true);
    expect((await courierStatus({ kv: katanaStore })).state).toBe("missing");

    // Empty topic returns null without throwing.
    expect(await courierKick({ topic: "" })).toBeNull();
  });

  test("a failed run is logged and never rejects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const report = await courierTick({ withEmDashRuntime: async () => { throw new Error("no database"); } });
    expect(report).toBeNull();
    expect(warn).toHaveBeenCalledWith("[courier] the run failed:", "no database");
    warn.mockRestore();
  });

  test("the Cloudflare timer hands the run to waitUntil", async () => {
    const waitUntil = vi.fn();
    const run = courierScheduled({ withEmDashRuntime: async (fn) => fn(fakeRuntime({})) })({}, {}, { waitUntil });
    expect(waitUntil).toHaveBeenCalledWith(run);
    await run;
  });
});
