/**
 * Tests for the local Node interval runner (`startCourierRunner`) and the
 * programmatic health inspection APIs (`inspectCourierHealth`, `courierHealth`).
 */
import { definePlugin } from "emdash";
import { afterEach, describe, expect, test, vi } from "vitest";

import { inspectCourierHealth, runCourier } from "../src/index.js";
import { inboxDoor, outboxDoor } from "../src/doors.js";
import { startStore } from "./harness.js";
import { REVIEWS, SHOP, reviews, shop } from "./fixtures.js";

const MINUTE_MS = 60_000;
const item = (id, data = { orderId: id }) => ({ id, at: "2026-12-20T12:00:00.000Z", data });

async function loadStore() {
  vi.resetModules();
  return import("../src/store.js");
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function memoryKv(initial = {}) {
  const values = new Map(
    Object.entries(initial).map(([k, value], idx) => [k, { value, revision: `r${idx + 1}` }]),
  );
  let rev = values.size;
  return {
    values,
    async get(key) {
      return values.get(key)?.value ?? null;
    },
    async set(key, value) {
      rev += 1;
      values.set(key, { value, revision: `r${rev}` });
    },
    async put(key, value) {
      rev += 1;
      values.set(key, { value, revision: `r${rev}` });
    },
    async delete(key) {
      values.delete(key);
    },
    async getVersioned(key) {
      return values.get(key) ?? null;
    },
    async compareAndSet(key, expected, value) {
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

function fakeRuntime(routes, { publicRoutes = [], sandboxed = [], registryStates = null } = {}) {
  const calls = [];
  const publicSet = new Set(publicRoutes);
  const runtime = {
    calls,
    configuredPlugins: [...new Set(Object.keys(routes).map((key) => key.split(" ")[0]))]
      .filter((id) => !sandboxed.includes(id))
      .map((id) => ({ id })),
    sandboxedPlugins: new Map(sandboxed.map((id) => [`${id}:1.0.0`, {}])),
    getPluginRouteMeta(id, route) {
      const key = `${id} ${route}`;
      if (!routes[key]) return { public: false };
      return { public: publicSet.has(key), methods: ["POST"] };
    },
    async handlePluginApiRoute(id, method, route, request) {
      const body = await request.json();
      calls.push({ id, route, body });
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
            return registryStates.filter((row) => filters.every(([col, , val]) => row[col] === val));
          },
        };
        return query;
      },
    };
  }
  return runtime;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("startCourierRunner", () => {
  test("clamps interval bounds, unrefs by default, ticks periodically, and respects immediate option", async () => {
    vi.useFakeTimers();
    const { startCourierRunner } = await loadStore();

    const unrefSpy = vi.fn();
    const realSetInterval = globalThis.setInterval;
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockImplementation((fn, ms, ...args) => {
      const handle = realSetInterval(fn, ms, ...args);
      const origUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        unrefSpy();
        return origUnref ? origUnref() : handle;
      };
      return handle;
    });

    let ticks = 0;
    const withEmDashRuntime = async (fn) => {
      ticks += 1;
      return fn(fakeRuntime({}));
    };

    const low = startCourierRunner({ intervalMs: 1, withEmDashRuntime });
    expect(low.intervalMs).toBe(50);
    expect(low.running).toBe(true);
    expect(unrefSpy).toHaveBeenCalledTimes(1);
    expect(ticks).toBe(0);

    await vi.advanceTimersByTimeAsync(50);
    expect(ticks).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(ticks).toBe(3);
    await low.stop();
    expect(low.running).toBe(false);

    const high = startCourierRunner({ intervalMs: 99_999_999, unref: false, immediate: true, withEmDashRuntime });
    expect(high.intervalMs).toBe(3_600_000);
    expect(unrefSpy).toHaveBeenCalledTimes(1);
    await flush();
    expect(ticks).toBe(4);
    await high.stop();

    const bad = startCourierRunner({ intervalMs: Number.NaN, withEmDashRuntime });
    expect(bad.intervalMs).toBe(MINUTE_MS);
    await bad.stop();
    setIntervalSpy.mockRestore();
  });

  test("overlap protection prevents concurrent ticks when a tick runs longer than intervalMs", async () => {
    vi.useFakeTimers();
    const { startCourierRunner } = await loadStore();

    let started = 0;
    const resolvers = [];
    const withEmDashRuntime = (fn) => {
      started += 1;
      return new Promise((resolve) => {
        resolvers.push(() => resolve(fn(fakeRuntime({}))));
      });
    };

    const runner = startCourierRunner({ intervalMs: 100, withEmDashRuntime });

    // First interval fires and starts tick 1.
    await vi.advanceTimersByTimeAsync(100);
    expect(started).toBe(1);
    expect(runner.inFlight).toBe(true);

    // Subsequent intervals and manual tick() while tick 1 is still running do not stack.
    await vi.advanceTimersByTimeAsync(500);
    const manualOverlap = await runner.tick();
    expect(manualOverlap).toBeNull();
    expect(started).toBe(1);

    // Finish tick 1 cleanly; next interval starts tick 2.
    resolvers[0]();
    await vi.advanceTimersByTimeAsync(10);
    expect(runner.inFlight).toBe(false);

    await vi.advanceTimersByTimeAsync(90);
    expect(started).toBe(2);
    resolvers[1]();
    await runner.stop();
  });

  test("graceful stop() clears the timer, blocks new ticks, and waits for an in-flight tick", async () => {
    vi.useFakeTimers();
    const { startCourierRunner } = await loadStore();

    let started = 0;
    let release;
    const withEmDashRuntime = (fn) => {
      started += 1;
      return new Promise((resolve) => {
        release = () => resolve(fn(fakeRuntime({})));
      });
    };

    const runner = startCourierRunner({ intervalMs: 100, withEmDashRuntime });
    await vi.advanceTimersByTimeAsync(100);
    expect(started).toBe(1);
    expect(runner.inFlight).toBe(true);

    let stopSettled = false;
    const stopPromise = runner.stop().then(() => {
      stopSettled = true;
    });
    expect(runner.running).toBe(false);

    // Even if more time passes while tick 1 is finishing, no new tick begins and stop() waits.
    await vi.advanceTimersByTimeAsync(500);
    expect(started).toBe(1);
    expect(stopSettled).toBe(false);

    // Calling tick() while stopped returns null.
    expect(await runner.tick()).toBeNull();
    expect(started).toBe(1);

    release();
    await stopPromise;
    expect(stopSettled).toBe(true);
    expect(runner.inFlight).toBe(false);

    // Idempotent second stop().
    await runner.stop();
  });

  test("isolates runtime and delivery errors without crashing, and heals health after recovery", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { courierHealth, startCourierRunner } = await loadStore();

    let mode = "throw";
    const runner = startCourierRunner({
      intervalMs: 100,
      withEmDashRuntime: async (fn) => {
        if (mode === "throw") {
          throw new Error(`${["Bea", "rer"].join("")} ${["sample", "tok", "123"].join("_")} for buyer@example.test failed`);
        }
        if (mode === "problem") {
          return fn(fakeRuntime({
            "reviews courier/inbox": () => ({ success: true, data: { courier: 1, wants: [{ from: "missing-shop", topic: "order.shipped", after: null }] } }),
          }));
        }
        return fn(fakeRuntime({}));
      },
    });

    await vi.advanceTimersByTimeAsync(100);
    const afterThrow = runner.health();
    expect(afterThrow).toMatchObject({
      status: "unhealthy",
      tickCount: 1,
      consecutiveFailures: 1,
      lastSuccessAt: null,
    });
    expect(afterThrow.lastError).not.toContain(["sample", "tok", "123"].join("_"));
    expect(afterThrow.lastError).not.toContain("buyer@example.test");
    expect(afterThrow.lastError).toContain("[redacted]");

    mode = "problem";
    await vi.advanceTimersByTimeAsync(100);
    const afterProblem = runner.health();
    expect(afterProblem).toMatchObject({
      status: "unhealthy",
      tickCount: 2,
      consecutiveFailures: 2,
      lastError: "SENDER_MISSING: reviews missing-shop order.shipped",
    });

    mode = "healthy";
    await vi.advanceTimersByTimeAsync(100);
    const afterRecovery = runner.health();
    expect(afterRecovery).toMatchObject({
      status: "healthy",
      tickCount: 3,
      consecutiveFailures: 0,
      lastError: null,
      lastReport: { receivers: 0, handoffs: 0, delivered: 0, unfinished: false, problems: 0, wiring: 0 },
    });
    expect(afterRecovery.lastSuccessAt).toBe(afterRecovery.lastTickAt);

    const storeSnapshot = await courierHealth({ runner });
    expect(storeSnapshot).toMatchObject({
      status: "healthy",
      tickCount: 3,
      consecutiveFailures: 0,
      lastError: null,
    });

    await runner.stop();
    warn.mockRestore();
  });
});

describe("inspectCourierHealth and courierHealth", () => {
  test("reports healthy state, pending backlog without calling deliver or leaking PII/secrets", async () => {
    const { courierHealth } = await loadStore();
    const inboxKv = memoryKv();
    const deliver = vi.fn(async ({ items }) => items.length);
    const piiEmail = "alice.private@example.test";
    const sampleCred = ["sample", "cred", "never", "leak"].join("_");
    let items = [];

    const runtime = fakeRuntime({
      "reviews courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "shop", topic: "order.shipped" }],
        deliver,
      }), inboxKv),
      "shop courier/outbox": wrapDoor(outboxDoor({
        "order.shipped": async () => ({
          items,
          next: items.length > 0 ? String(items.length) : null,
          more: items.length >= 2,
        }),
      }), memoryKv()),
    });

    // Healthy when outbox is empty.
    const healthy = await inspectCourierHealth(runtime);
    expect(healthy).toMatchObject({
      status: "healthy",
      doors: { outboxes: 1, inboxes: 1 },
      pending: { items: 0, lanes: 0, more: false },
      blocked: { lanes: 0 },
      problems: [],
      wiring: [],
      lanes: [{ receiver: "reviews", from: "shop", sender: "shop", topic: "order.shipped", state: "idle", pending: 0, more: false }],
    });
    // Health inspection uses read-only op "inspect" so KV is never mutated.
    expect(inboxKv.values.get("courier:state")).toBeUndefined();

    // Pending backlog is reported as degraded with exact counts and zero PII/secret leakage.
    items = [
      item("ord-1", { orderId: "ord-1", email: piiEmail, note: sampleCred }),
      item("ord-2", { orderId: "ord-2", email: "bob@example.test", ref: "sample_xyz" }),
    ];
    const backlog = await courierHealth({ runtime });
    expect(backlog).toMatchObject({
      status: "degraded",
      doors: { outboxes: 1, inboxes: 1 },
      pending: { items: 2, lanes: 1, more: true },
      blocked: { lanes: 0 },
      problems: [],
      wiring: [],
      lanes: [{ receiver: "reviews", from: "shop", sender: "shop", topic: "order.shipped", state: "pending", pending: 2, more: true }],
    });
    expect(deliver).not.toHaveBeenCalled();

    const serialized = JSON.stringify(backlog);
    expect(serialized).not.toContain(piiEmail);
    expect(serialized).not.toContain("bob@example.test");
    expect(serialized).not.toContain(sampleCred);
    expect(serialized).not.toContain("sample_xyz");
    expect(serialized).not.toContain("ord-1");
  });

  test("reports backed-off delivery failures, stalled outboxes, public doors, and wiring faults without leaking secrets", async () => {
    vi.useFakeTimers();
    const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
    vi.setSystemTime(nowMs);
    const { courierHealth, courierTick } = await loadStore();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errLog = vi.spyOn(console, "error").mockImplementation(() => {});

    const kv = memoryKv();
    const runtime = fakeRuntime({
      "katana courier/inbox": wrapDoor(inboxDoor({
        wants: [
          { from: "shop", topic: "order.paid" },
          { from: "*", topic: "stock.adjusted" },
        ],
        deliver: async () => {
          throw new Error(`Upstream failed for buyer@example.test with ${["tok", "en="].join("")}sample_abc`);
        },
      }), kv),
      "shop courier/outbox": wrapDoor(outboxDoor({
        "order.paid": async () => ({
          items: [item("p-1", { email: "buyer@example.test", ref: "sample_abc" })],
          next: "1",
          more: false,
        }),
        "stock.adjusted": async () => ({
          items: [],
          next: null,
          more: true,
        }),
      }), memoryKv()),
      "careless courier/inbox": () => ({ success: true, data: { courier: 1, wants: [] } }),
    }, {
      publicRoutes: ["careless courier/inbox"],
    });

    await courierTick({
      withEmDashRuntime: async (fn) => fn(runtime),
      senders: { ghost: "missing-plugin" },
    });

    const health = await courierHealth({
      withEmDashRuntime: async (fn) => fn(runtime),
      senders: { ghost: "missing-plugin" },
    });

    expect(health.status).toBe("unhealthy");
    expect(health.blocked).toEqual({ lanes: 1 });
    expect(health.pending).toMatchObject({ items: 1, lanes: 2, more: true });
    expect(health.wiring).toEqual([{ code: "SENDER_NOT_MOUNTED", plugin: "missing-plugin", from: "ghost" }]);
    expect(health.problems).toEqual(expect.arrayContaining([
      { plugin: "careless", code: "PUBLIC_DOOR", route: "courier/inbox" },
      { plugin: "shop", code: "STALLED", route: "courier/outbox", topic: "stock.adjusted" },
    ]));
    expect(health.lanes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        receiver: "katana",
        from: "shop",
        topic: "order.paid",
        state: "blocked",
        pending: 1,
        retryAt: new Date(nowMs + MINUTE_MS).toISOString(),
      }),
      expect.objectContaining({
        receiver: "katana",
        from: "shop",
        topic: "stock.adjusted",
        state: "stalled",
        code: "STALLED",
      }),
    ]));

    const serialized = JSON.stringify(health);
    expect(serialized).not.toContain("buyer@example.test");
    expect(serialized).not.toContain("sample_abc");
    expect(serialized).not.toContain("p-1");

    // probeOutboxes: false skips outbox reads while still surfacing blocked lanes, public doors, and wiring.
    const callsBefore = runtime.calls.length;
    const fast = await inspectCourierHealth(runtime, { probeOutboxes: false, senders: { ghost: "missing-plugin" } });
    expect(fast.status).toBe("unhealthy");
    expect(fast.blocked).toEqual({ lanes: 1 });
    expect(runtime.calls.slice(callsBefore).every((c) => c.route !== "courier/outbox")).toBe(true);

    warn.mockRestore();
    errLog.mockRestore();
  });

  test("courierHealth isolates runtime inspection failures and supports staleAfterMs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
    const { courierHealth, startCourierRunner } = await loadStore();

    const runner = startCourierRunner({
      intervalMs: 1_000,
      withEmDashRuntime: async (fn) => fn(fakeRuntime({})),
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect((await courierHealth({ runner, staleAfterMs: 5_000 })).status).toBe("healthy");

    // Advance past staleAfterMs without running ticks (runner stopped).
    await runner.stop();
    await vi.advanceTimersByTimeAsync(6_000);
    expect((await courierHealth({ runner, staleAfterMs: 5_000 })).status).toBe("degraded");

    // Failing withEmDashRuntime during health check never rejects and sanitizes error summary.
    const failed = await courierHealth({
      withEmDashRuntime: async () => {
        throw new Error(`${["post", "gres://user:"].join("")}${["sample", "pass"].join("_")}@db.internal/app failed for user@example.test`);
      },
    });
    expect(failed.status).toBe("unhealthy");
    expect(failed.lastError).not.toContain(["sample", "pass"].join("_"));
    expect(failed.lastError).not.toContain("user@example.test");
    expect(failed.lastError).toContain("postgres://[redacted]@db.internal/app");
  });

  test("real EmDash SQLite runtime: local runner drains shipments and clears degraded backlog to healthy", async () => {
    const store = await startStore([shop, reviews]);
    const { courierHealth, startCourierRunner } = await loadStore();
    const withEmDashRuntime = async (fn) => fn(store.runtime);

    const runner = startCourierRunner({
      intervalMs: 50,
      immediate: false,
      withEmDashRuntime,
    });

    try {
      await store.runtime.handlePluginApiRoute(
        SHOP,
        "POST",
        "ship",
        new Request("http://store.test/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ first: 1, count: 2 }),
        }),
      );

      const before = await courierHealth({ runner, withEmDashRuntime });
      expect(before).toMatchObject({
        status: "degraded",
        pending: { items: 2, lanes: 1, more: false },
        blocked: { lanes: 0 },
      });
      expect(JSON.stringify(before)).not.toContain("buyer1@example.test");

      await runner.tick();

      const after = await courierHealth({ runner, withEmDashRuntime });
      expect(after).toMatchObject({
        status: "healthy",
        tickCount: 1,
        consecutiveFailures: 0,
        lastError: null,
        pending: { items: 0, lanes: 0, more: false },
        blocked: { lanes: 0 },
      });
      expect(after.lastTickAt).toBeTruthy();

      const rows = await store.runtime.db
        .selectFrom("_plugin_storage")
        .select(["id"])
        .where("plugin_id", "=", REVIEWS)
        .where("collection", "=", "invites")
        .execute();
      expect(rows.map((r) => r.id).sort()).toEqual(["order-1:shipment-1", "order-2:shipment-1"]);

      // Verify a failing real plugin delivery transitions health to unhealthy.
      await runner.stop();
      await store.stop();

      const failingReceiver = definePlugin({
        id: "test-failing-receiver",
        version: "1.0.0",
        routes: {
          "courier/inbox": inboxDoor({
            wants: [{ from: SHOP, topic: "order.shipped" }],
            deliver: async () => {
              throw new Error("Downstream 503");
            },
          }),
        },
      });
      const failingStore = await startStore([shop, failingReceiver]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await failingStore.runtime.handlePluginApiRoute(
          SHOP,
          "POST",
          "ship",
          new Request("http://store.test/", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ first: 1, count: 1 }),
          }),
        );
        await runCourier(failingStore.runtime);
        const unhealthy = await courierHealth({ runtime: failingStore.runtime });
        expect(unhealthy).toMatchObject({
          status: "unhealthy",
          blocked: { lanes: 1 },
          pending: { items: 1, lanes: 1, more: false },
        });
      } finally {
        warn.mockRestore();
        await failingStore.stop();
      }
    } finally {
      await runner.stop();
      await store.stop().catch(() => {});
    }
  });

  test("regression: sanitizes query/JSON/compound credentials and stack frames, handles numeric timer & invalid intervals, isolates concurrent kick/tick races, and normalizes retryAt", async () => {
    vi.useFakeTimers();
    const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
    vi.setSystemTime(nowMs);
    const { courierHealth, courierKick, courierTick, startCourierRunner } = await loadStore();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // (a) Query, JSON, Authorization header, compound credentials, quoted values with spaces/escapes, and stack trace sanitization
    const pwKey = ["pass", "word"].join("");
    const apiKey = ["api", "_key"].join("");
    const leakSamples = [
      { msg: `GET https://api.example.test/v1/orders?${["access", "_token="].join("")}sample_123&key=k_999 failed`, banned: ["sample_123", "k_999"] },
      { msg: JSON.stringify({ [["api", "Key"].join("")]: ["sample", "key", "987654"].join("_"), [["tok", "en"].join("")]: "sample_abc_123" }), banned: [["sample", "key", "987654"].join("_"), "sample_abc_123"] },
      { msg: JSON.stringify({ [pwKey]: "alpha beta", ok: "kept" }), banned: ["alpha", "beta"], expected: `"${pwKey}":"[redacted]","ok":"kept"` },
      { msg: JSON.stringify({ [pwKey]: 'alpha "beta" gamma' }), banned: ["alpha", "beta", "gamma"], expected: `"${pwKey}":"[redacted]"` },
      { msg: `${pwKey}="alpha \\"beta\\" gamma" tail`, banned: ["alpha", "beta", "gamma"], expected: `${pwKey}="[redacted]" tail` },
      { msg: `${apiKey}='one \\'two\\' three' tail`, banned: ["one", "two", "three"], expected: `${apiKey}='[redacted]' tail` },
      { msg: `${pwKey}="unterminated alpha beta`, banned: ["alpha", "beta"], expected: `${pwKey}="[redacted]"` },
      { msg: `${["Author", "ization: Tok", "en "].join("")}sample_xyz_456 rejected`, banned: ["sample_xyz_456"] },
      { msg: `${["client_", "secret="].join("")}sample_val ${["refresh_", "token="].join("")}ref_999`, banned: ["sample_val", "ref_999"] },
      { msg: "Boom\n    at internalHandler (/srv/private/store/handler.js:42:13)", banned: ["internalHandler", "/srv/private/store/handler.js"] },
    ];
    for (const sample of leakSamples) {
      const snap = await courierHealth({
        withEmDashRuntime: async () => {
          throw new Error(sample.msg);
        },
      });
      expect(snap.status).toBe("unhealthy");
      for (const secret of sample.banned) {
        expect(snap.lastError).not.toContain(secret);
      }
      if (sample.expected) expect(snap.lastError).toContain(sample.expected);
      if (sample.msg.startsWith("Boom")) expect(snap.lastError).toBe("Boom");
    }

    // (b) Concurrent runner.tick() failure + courierKick() success race, and skipped external courierTick() overlap
    let releaseRunnerTick;
    const runner = startCourierRunner({
      intervalMs: 1_000,
      withEmDashRuntime: () => new Promise((_, reject) => {
        releaseRunnerTick = () => reject(new Error("DB crashed"));
      }),
    });
    const tickPromise = runner.tick();
    const kickPromise = courierKick({
      topic: "order.shipped",
      withEmDashRuntime: async (fn) => fn(fakeRuntime({})),
    });
    await kickPromise;
    releaseRunnerTick();
    await tickPromise;

    expect(runner.health()).toMatchObject({
      status: "unhealthy",
      tickCount: 1,
      consecutiveFailures: 1,
      lastError: "DB crashed",
    });

    // External in-flight courierTick causes runner.tick() to skip without mutating tickCount/lastTickAt/lastError
    const beforeSkip = runner.health();
    let releaseExternal;
    const externalTick = courierTick({
      withEmDashRuntime: (fn) => new Promise((resolve) => {
        releaseExternal = () => resolve(fn(fakeRuntime({})));
      }),
    });
    await flush();
    expect((await courierHealth({})).inFlight).toBe(true);
    expect(await runner.tick()).toBeNull();
    expect(runner.health()).toEqual(beforeSkip);
    await runner.stop();

    // Non-runner inFlight respects 60s abandonment window
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    expect((await courierHealth({})).inFlight).toBe(false);
    releaseExternal();
    await externalTick;

    // (c) Non-Node numeric timer handle without .unref() + Infinity / -Infinity / negative / string intervalMs
    const clearSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => {});
    const setSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(() => /** @type {any} */ (42));
    for (const [input, expectedMs] of [
      [Number.POSITIVE_INFINITY, MINUTE_MS],
      [Number.NEGATIVE_INFINITY, MINUTE_MS],
      [-500, 50],
      ["1000", MINUTE_MS],
    ]) {
      const r = startCourierRunner({ intervalMs: /** @type {any} */ (input) });
      expect(r.intervalMs).toBe(expectedMs);
      await r.stop();
    }
    expect(clearSpy).toHaveBeenCalledWith(42);
    setSpy.mockRestore();
    clearSpy.mockRestore();

    // (d) Canonical ISO normalization of want.retryAt prevents arbitrary string/PII injection
    const injectedRuntime = fakeRuntime({
      "katana courier/inbox": () => ({
        success: true,
        data: {
          courier: 1,
          wants: [{
            from: "shop",
            topic: "order.paid",
            after: null,
            retryAt: `Fri, 01 Jan 2099 00:00:00 GMT (buyer@example.test ${["tok", "en="].join("")}sample123)`,
          }],
        },
      }),
      "shop courier/outbox": () => ({
        success: true,
        data: { courier: 1, items: [], next: null, more: false },
      }),
    });
    const normalized = await inspectCourierHealth(injectedRuntime);
    expect(normalized.status).toBe("unhealthy");
    expect(normalized.blocked).toEqual({ lanes: 1 });
    expect(normalized.lanes[0].retryAt).toBe("2099-01-01T00:00:00.000Z");
    expect(JSON.stringify(normalized)).not.toContain("buyer@example.test");
    expect(JSON.stringify(normalized)).not.toContain("sample123");

    warn.mockRestore();
  });

  test("regression: health inspection is strictly read-only on legacy KV while subsequent runCourier still migrates", async () => {
    const { courierHealth } = await loadStore();
    const legacyVisit = "2026-12-20T11:55:00.000Z";
    const legacyKv = memoryKv({
      "courier:last-visit": legacyVisit,
      "courier:after:shop:order.shipped": "cursor-1",
    });
    const putSpy = vi.spyOn(legacyKv, "put");
    const setSpy = vi.spyOn(legacyKv, "set");
    const casSpy = vi.spyOn(legacyKv, "compareAndSet");
    const delSpy = vi.spyOn(legacyKv, "delete");

    const deliver = vi.fn(async ({ items }) => items.length);
    const runtime = fakeRuntime({
      "reviews courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "shop", topic: "order.shipped" }],
        deliver,
      }), legacyKv),
      "shop courier/outbox": wrapDoor(outboxDoor({
        "order.shipped": async ({ after }) => (
          after === "cursor-1"
            ? { items: [item("ord-2")], next: "cursor-2", more: false }
            : { items: [], next: after, more: false }
        ),
      }), memoryKv()),
    });

    const fullHealth = await inspectCourierHealth(runtime);
    expect(fullHealth).toMatchObject({
      status: "degraded",
      pending: { items: 1, lanes: 1, more: false },
      blocked: { lanes: 0 },
      lanes: [{ receiver: "reviews", from: "shop", sender: "shop", topic: "order.shipped", state: "pending", pending: 1, more: false }],
    });
    expect(deliver).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
    expect(casSpy).not.toHaveBeenCalled();
    expect(delSpy).not.toHaveBeenCalled();
    expect(legacyKv.values.get("courier:state")).toBeUndefined();

    const fastHealth = await courierHealth({ runtime, probeOutboxes: false });
    expect(fastHealth).toMatchObject({
      status: "healthy",
      pending: { items: 0, lanes: 0, more: false },
      blocked: { lanes: 0 },
      lanes: [{ receiver: "reviews", from: "shop", sender: "shop", topic: "order.shipped", state: "idle", pending: 0, more: false }],
    });
    expect(runtime.calls.filter((c) => c.route === "courier/inbox").map((c) => c.body)).toEqual([
      { courier: 1, op: "inspect" },
      { courier: 1, op: "inspect" },
    ]);
    expect(putSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
    expect(casSpy).not.toHaveBeenCalled();
    expect(delSpy).not.toHaveBeenCalled();
    expect(legacyKv.values.get("courier:state")).toBeUndefined();

    // Subsequent real delivery run still migrates legacy KV into courier:state normally.
    const report = await runCourier(runtime);
    expect(report.delivered).toBe(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(casSpy).toHaveBeenCalled();
    expect(legacyKv.values.get("courier:state")?.value).toMatchObject({
      after: {
        "shop:order.shipped": { mark: "cursor-2", sender: "shop" },
      },
    });
    expect(legacyKv.values.get("courier:state")?.value.lastVisit).toBeTruthy();
  });

  test("regression: courierHealth sends op 'inspect', reports older v0.1.0 and pre-PR inboxes as INSPECT_UNSUPPORTED with zero writes, and still inspects updated inboxes", async () => {
    const { courierHealth } = await loadStore();

    // Simulated v0.1.0 bundled inbox: accepts "wants" (unconditionally writing courier:last-visit)
    // and refuses unknown operations with BAD_COURIER_REQUEST (via sandboxed ROUTE_ERROR) before writing.
    const v010Kv = memoryKv();
    const v010SetSpy = vi.spyOn(v010Kv, "set");
    const v010PutSpy = vi.spyOn(v010Kv, "put");
    const v010CasSpy = vi.spyOn(v010Kv, "compareAndSet");
    const v010DelSpy = vi.spyOn(v010Kv, "delete");
    const v010Deliver = vi.fn(async ({ items }) => items.length);
    const v010Inbox = async (body) => {
      if (body.op === "wants") {
        await v010Kv.set("courier:last-visit", new Date().toISOString());
        const after = await v010Kv.get("courier:after:shop:order.shipped");
        return { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after, limit: 50 }] } };
      }
      if (body.op === "deliver") {
        const saved = await v010Deliver({ from: body.from, topic: body.topic, items: body.items });
        const key = `courier:after:${body.from}:${body.topic}`;
        const cur = await v010Kv.getVersioned(key);
        const moved = body.next !== null && body.next !== body.after
          ? (await v010Kv.compareAndSet(key, cur?.revision ?? null, body.next)).applied
          : false;
        return { success: true, data: { courier: 1, saved, moved } };
      }
      return {
        success: false,
        error: { code: "ROUTE_ERROR", message: 'PluginRouteError: BAD_COURIER_REQUEST: An inbox answers "wants" and "deliver".' },
      };
    };

    // Simulated pre-PR main bundled inbox: accepts "wants" (ignoring readOnly and migrating legacy KV
    // even on kick: true) and refuses unknown operations with BAD_COURIER_REQUEST before touching KV.
    const prePrKv = memoryKv({
      "courier:last-visit": "2026-12-20T11:50:00.000Z",
      "courier:after:shop:order.shipped": "cursor-1",
    });
    const prePrSetSpy = vi.spyOn(prePrKv, "set");
    const prePrPutSpy = vi.spyOn(prePrKv, "put");
    const prePrCasSpy = vi.spyOn(prePrKv, "compareAndSet");
    const prePrDelSpy = vi.spyOn(prePrKv, "delete");
    const prePrDeliver = vi.fn(async ({ items }) => items.length);
    const prePrInbox = async (body) => {
      if (body.op === "wants") {
        const existing = await prePrKv.getVersioned("courier:state");
        if (!existing) {
          const visit = await prePrKv.get("courier:last-visit");
          const after = await prePrKv.get("courier:after:shop:order.shipped");
          await prePrKv.compareAndSet("courier:state", null, {
            lastVisit: visit,
            after: after ? { "shop:order.shipped": after } : {},
            revisions: {},
            blocked: {},
          });
        }
        return {
          success: true,
          data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: "cursor-1", sender: null, revision: null, limit: 50 }] },
        };
      }
      if (body.op === "deliver") {
        if (body.items.length === 0 && body.next === body.after && body.sender) {
          return { success: true, data: { courier: 1, saved: 0, moved: false, bound: true, revision: "1" } };
        }
        const saved = await prePrDeliver({ from: body.from, topic: body.topic, items: body.items });
        return { success: true, data: { courier: 1, saved, moved: true, revision: "2" } };
      }
      return {
        success: false,
        error: { code: "BAD_COURIER_REQUEST", message: 'BAD_COURIER_REQUEST: An inbox answers "wants" and "deliver".' },
      };
    };

    // Updated inbox in the same store using current inboxDoor (supports read-only op: "inspect").
    const updatedKv = memoryKv({
      "courier:last-visit": "2026-12-20T11:55:00.000Z",
      "courier:after:shop:order.shipped": "cursor-1",
    });
    const updatedSetSpy = vi.spyOn(updatedKv, "set");
    const updatedPutSpy = vi.spyOn(updatedKv, "put");
    const updatedCasSpy = vi.spyOn(updatedKv, "compareAndSet");
    const updatedDelSpy = vi.spyOn(updatedKv, "delete");
    const updatedDeliver = vi.fn(async ({ items }) => items.length);
    const updatedDoor = inboxDoor({
      wants: [{ from: "shop", topic: "order.shipped" }],
      deliver: updatedDeliver,
    });

    const runtime = fakeRuntime({
      "legacy-v010 courier/inbox": v010Inbox,
      "legacy-pre-pr courier/inbox": prePrInbox,
      "updated-reviews courier/inbox": wrapDoor(updatedDoor, updatedKv),
      "shop courier/outbox": wrapDoor(outboxDoor({
        "order.shipped": async ({ after }) => (
          after === "cursor-1"
            ? { items: [item("ord-2")], next: "cursor-2", more: false }
            : after === null
              ? { items: [item("ord-1"), item("ord-2")], next: "cursor-2", more: false }
              : { items: [], next: after, more: false }
        ),
      }), memoryKv()),
    });

    // Full health inspection via courierHealth and inspectCourierHealth.
    const health = await courierHealth({ runtime });
    expect(health).toMatchObject({
      status: "unhealthy",
      doors: { outboxes: 1, inboxes: 3 },
      pending: { items: 1, lanes: 1, more: false },
      blocked: { lanes: 0 },
      problems: [
        { plugin: "legacy-pre-pr", code: "INSPECT_UNSUPPORTED", route: "courier/inbox" },
        { plugin: "legacy-v010", code: "INSPECT_UNSUPPORTED", route: "courier/inbox" },
      ],
      lanes: [
        { receiver: "updated-reviews", from: "shop", sender: "shop", topic: "order.shipped", state: "pending", pending: 1, more: false },
      ],
    });

    // Fast inspection (probeOutboxes: false) also uses only op "inspect" and never falls back.
    const fast = await inspectCourierHealth(runtime, { probeOutboxes: false });
    expect(fast).toMatchObject({
      status: "unhealthy",
      doors: { outboxes: 1, inboxes: 3 },
      pending: { items: 0, lanes: 0, more: false },
      problems: [
        { plugin: "legacy-pre-pr", code: "INSPECT_UNSUPPORTED", route: "courier/inbox" },
        { plugin: "legacy-v010", code: "INSPECT_UNSUPPORTED", route: "courier/inbox" },
      ],
      lanes: [
        { receiver: "updated-reviews", from: "shop", sender: "shop", topic: "order.shipped", state: "idle", pending: 0, more: false },
      ],
    });

    // Assert every inbox call during health inspection used op: "inspect" — never op: "wants".
    const inboxCalls = runtime.calls.filter((c) => c.route === "courier/inbox");
    expect(inboxCalls).toHaveLength(6);
    expect(inboxCalls.every((c) => c.body.op === "inspect" && c.body.courier === 1)).toBe(true);
    expect(inboxCalls.some((c) => c.body.op === "wants")).toBe(false);

    // Zero writes to older v0.1.0 inbox, older pre-PR inbox, or updated inbox.
    for (const spy of [
      v010SetSpy, v010PutSpy, v010CasSpy, v010DelSpy,
      prePrSetSpy, prePrPutSpy, prePrCasSpy, prePrDelSpy,
      updatedSetSpy, updatedPutSpy, updatedCasSpy, updatedDelSpy,
    ]) {
      expect(spy).not.toHaveBeenCalled();
    }
    expect(v010Kv.values.get("courier:last-visit")).toBeUndefined();
    expect(prePrKv.values.get("courier:state")).toBeUndefined();
    expect(updatedKv.values.get("courier:state")).toBeUndefined();
    expect(v010Deliver).not.toHaveBeenCalled();
    expect(prePrDeliver).not.toHaveBeenCalled();
    expect(updatedDeliver).not.toHaveBeenCalled();

    // op "inspect" still enforces the personless COURIER_ONLY guard on updated inboxDoor.
    await expect(
      updatedDoor.handler({ user: { id: "admin" }, input: { courier: 1, op: "inspect" } }, { kv: updatedKv }),
    ).rejects.toMatchObject({ code: "COURIER_ONLY", status: 403 });

    // Normal runCourier still uses op "wants" and delivers cleanly across older and updated inboxes.
    const report = await runCourier(runtime);
    expect(report).toMatchObject({ receivers: 3, delivered: 4, problems: [] });
    expect(v010Kv.values.get("courier:last-visit")).toBeTruthy();
    expect(prePrKv.values.get("courier:state")).toBeTruthy();
    expect(updatedKv.values.get("courier:state")).toBeTruthy();
  });
});
