/**
 * Unit and regression tests for door request/auth validation, retry backoff
 * bounds, blocked-lane state transitions, revision boundaries, and store
 * kick/tick flight lifecycle.
 */
import { afterEach, describe, expect, test, vi } from "vitest";

import { runCourier } from "../src/index.js";
import { INBOX_STATE_KEY, courierStatus, inboxDoor, outboxDoor } from "../src/doors.js";

const MINUTE_MS = 60_000;
const item = (id) => ({ id, at: "2026-12-14T12:00:00.000Z", data: { orderId: id } });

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

async function loadStore() {
  vi.resetModules();
  return import("../src/store.js");
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

describe("door auth guard and request validation", () => {
  test("refuses any call carrying a person on route.user or ctx.user across trusted and sandboxed shapes", async () => {
    const read = vi.fn();
    const deliver = vi.fn();
    const outbox = outboxDoor({ "order.paid": read });
    const inbox = inboxDoor({ wants: [{ from: "shop", topic: "order.paid" }], deliver });
    const kv = memoryKv();
    const person = { id: "u1", role: 50 };

    // Trusted 1-arg shape with user
    await expect(outbox.handler({ input: { courier: 1, op: "since", topic: "order.paid" }, user: person, kv }))
      .rejects.toMatchObject({ code: "COURIER_ONLY", status: 403 });
    await expect(inbox.handler({ input: { courier: 1, op: "wants" }, user: person, kv }))
      .rejects.toMatchObject({ code: "COURIER_ONLY", status: 403 });

    // Sandboxed 2-arg shape with user on ctx
    await expect(outbox.handler({ input: { courier: 1, op: "since", topic: "order.paid" } }, { kv, user: person }))
      .rejects.toMatchObject({ code: "COURIER_ONLY", status: 403 });
    await expect(inbox.handler({ input: { courier: 1, op: "wants" } }, { kv, user: person }))
      .rejects.toMatchObject({ code: "COURIER_ONLY", status: 403 });

    expect(read).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(kv.stats).toEqual({ reads: 0, writes: 0 });
  });

  test("refuses malformed courier envelopes and unknown operations on both doors", async () => {
    const outbox = outboxDoor({ "order.paid": async () => ({ items: [], next: null, more: false }) });
    const inbox = inboxDoor({ wants: [{ from: "shop", topic: "order.paid" }], deliver: async () => 0 });
    const kv = memoryKv();

    for (const badRoute of [
      null,
      {},
      { input: null },
      { input: { courier: 2, op: "since", topic: "order.paid" } },
      { input: { courier: "1", op: "since", topic: "order.paid" } },
      { input: { courier: 1, op: 42 } },
      { input: { courier: 1, op: "unknown" } },
    ]) {
      await expect(outbox.handler(badRoute, { kv })).rejects.toMatchObject({ code: "BAD_COURIER_REQUEST", status: 400 });
      await expect(inbox.handler(badRoute, { kv })).rejects.toMatchObject({ code: "BAD_COURIER_REQUEST", status: 400 });
    }
  });

  test("outboxDoor validates topic, after cursor type, and reader next cursor type", async () => {
    const read = vi.fn(async ({ after }) => ({ items: [], next: after, more: false }));
    const outbox = outboxDoor({ "order.paid": read });
    const kv = memoryKv();

    for (const badInput of [
      { courier: 1, op: "since", topic: "" },
      { courier: 1, op: "since", topic: 123 },
      { courier: 1, op: "since", topic: "order.paid", after: 123 },
      { courier: 1, op: "since", topic: "order.paid", after: {} },
      { courier: 1, op: "since", topic: "order.paid", after: true },
    ]) {
      await expect(outbox.handler({ input: badInput }, { kv }))
        .rejects.toMatchObject({ code: "BAD_COURIER_REQUEST", status: 400 });
    }
    expect(read).not.toHaveBeenCalled();

    // Defensive handling when topics map is missing
    const brokenTopicsDoor = outboxDoor(null);
    await expect(brokenTopicsDoor.handler({ input: { courier: 1, op: "since", topic: "order.paid" } }, { kv }))
      .rejects.toMatchObject({ code: "UNKNOWN_TOPIC", status: 404 });

    // Non-string/non-null batch.next is refused as BAD_BATCH
    for (const badNext of [42, {}, true]) {
      const badReaderDoor = outboxDoor({ "order.paid": async () => ({ items: [], next: badNext, more: false }) });
      await expect(badReaderDoor.handler({ input: { courier: 1, op: "since", topic: "order.paid" } }, { kv }))
        .rejects.toMatchObject({ code: "BAD_BATCH", status: 500 });
    }

    // Undefined next defaults to after; null next is preserved
    const defaultNextDoor = outboxDoor({ "order.paid": async () => ({ items: [] }) });
    expect(await defaultNextDoor.handler({ input: { courier: 1, op: "since", topic: "order.paid", after: "9" } }, { kv }))
      .toEqual({ courier: 1, items: [], next: "9", more: false });
  });

  test("inboxDoor validates deliver fields and normalizes wants (dedupe, limit clamping, 20-want cap)", async () => {
    const kv = memoryKv();
    const deliver = vi.fn(async ({ items }) => items.length);
    const door = inboxDoor({
      wants: () => [
        null,
        { from: "", topic: "order.paid" },
        { from: "shop", topic: "" },
        { from: "shop", topic: "order.paid", limit: 0 },
        { from: "shop", topic: "order.paid", limit: 99 }, // duplicate ignored
        { from: "shop", topic: "order.shipped", limit: 500 },
        { from: "shop", topic: "order.refunded", limit: 1.5 },
        ...Array.from({ length: 25 }, (_, i) => ({ from: "shop", topic: `extra.${i}` })),
      ],
      deliver,
    });

    const wantsRes = await door.handler({ input: { courier: 1, op: "wants" } }, { kv });
    expect(wantsRes.wants).toHaveLength(20);
    expect(wantsRes.wants.slice(0, 3).map(({ topic, limit }) => ({ topic, limit }))).toEqual([
      { topic: "order.paid", limit: 1 },
      { topic: "order.shipped", limit: 100 },
      { topic: "order.refunded", limit: 50 },
    ]);

    for (const badDeliver of [
      { from: "", topic: "order.paid", items: [] },
      { from: "*", topic: "order.paid", items: [] },
      { from: "shop", topic: "", items: [] },
      { from: "shop", topic: "order.paid", items: "not-array" },
      { from: "shop", topic: "order.paid", items: Array.from({ length: 101 }, (_, i) => item(`i${i}`)) },
      { from: "shop", topic: "order.paid", items: [], after: 123 },
      { from: "shop", topic: "order.paid", items: [], next: 456 },
    ]) {
      await expect(door.handler({ input: { courier: 1, op: "deliver", ...badDeliver } }, { kv }))
        .rejects.toMatchObject({ code: "BAD_COURIER_REQUEST", status: 400 });
    }
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe("retry backoff bounds and blocked-lane state transitions", () => {
  test("exact retryAt boundary, 60m cap, and failure counter reset on a new cursor", async () => {
    vi.useFakeTimers();
    let nowMs = Date.parse("2026-12-14T12:00:00.000Z");
    vi.setSystemTime(nowMs);

    const kv = memoryKv();
    let shouldFail = true;
    let outboxReads = 0;
    let cursor = 0;

    const runtime = fakeRuntime({
      "katana courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "shop", topic: "order.paid" }],
        deliver: async ({ items }) => {
          if (shouldFail) throw new Error("Upstream 503");
          return items.length;
        },
      }), kv),
      "shop courier/outbox": (body) => {
        outboxReads += 1;
        const next = String(cursor + 1);
        return { success: true, data: { courier: 1, items: [item(`o-${next}`)], next, more: false } };
      },
    });

    // Fail 7 times: 1m, 2m, 5m, 15m, 60m, 60m, 60m
    const expectedMinutes = [1, 2, 5, 15, 60, 60, 60];
    for (let i = 0; i < expectedMinutes.length; i += 1) {
      const report = await runCourier(runtime);
      expect(report.problems[0]?.code).toBe("DELIVERY_FAILED");
      const status = await courierStatus({ kv }, nowMs);
      expect(status.state).toBe("blocked");
      expect(status.blocked[0].failures).toBe(i + 1);
      const retryAtMs = nowMs + expectedMinutes[i] * MINUTE_MS;
      expect(status.blocked[0].retryAt).toBe(new Date(retryAtMs).toISOString());

      // 1ms before retryAt: still backed off (0 outbox reads)
      const readsBefore = outboxReads;
      vi.setSystemTime(retryAtMs - 1);
      expect((await runCourier(runtime)).problems).toEqual([]);
      expect(outboxReads).toBe(readsBefore);

      // At exact retryAt: eligible for retry
      nowMs = retryAtMs;
      vi.setSystemTime(nowMs);
    }

    // Heal once so cursor advances to "1" and clears blocked state
    shouldFail = false;
    const healed = await runCourier(runtime);
    expect(healed).toMatchObject({ handoffs: 1, delivered: 1, problems: [] });
    expect(await courierStatus({ kv }, nowMs)).toMatchObject({ state: "visiting", blocked: [] });

    // Next batch fails at new cursor "1": failures must reset to 1 (1m backoff, not 60m)
    cursor = 1;
    shouldFail = true;
    const nextFail = await runCourier(runtime);
    expect(nextFail.problems[0]?.code).toBe("DELIVERY_FAILED");
    const statusAfterReset = await courierStatus({ kv }, nowMs);
    expect(statusAfterReset.blocked[0]).toMatchObject({
      after: "1",
      failures: 1,
      retryAt: new Date(nowMs + MINUTE_MS).toISOString(),
    });
  });

  test("handles non-coercible thrown values, empty errors, and >200-char messages without skipping backoff", async () => {
    vi.useFakeTimers();
    const nowMs = Date.parse("2026-12-14T12:00:00.000Z");
    vi.setSystemTime(nowMs);

    const longMessage = "E".repeat(350);
    const cases = [
      { thrown: Object.create(null), expectedError: "Delivery failed" },
      { thrown: null, expectedError: "Delivery failed" },
      { thrown: undefined, expectedError: "Delivery failed" },
      { thrown: new Error(""), expectedError: "" },
      { thrown: new Error(longMessage), expectedError: "E".repeat(200) },
      { thrown: "plain string failure", expectedError: "plain string failure" },
    ];

    for (const { thrown, expectedError } of cases) {
      const kv = memoryKv();
      const door = inboxDoor({
        wants: [{ from: "shop", topic: "order.paid" }],
        deliver: async () => { throw thrown; },
      });
      await expect(
        door.handler(
          { input: { courier: 1, op: "deliver", from: "shop", topic: "order.paid", items: [item("x")], after: null, next: "1" } },
          { kv },
        ),
      ).rejects.toMatchObject({ name: "PluginRouteError", code: "DELIVERY_FAILED", status: 500 });

      const status = await courierStatus({ kv }, nowMs);
      expect(status.state).toBe("blocked");
      expect(status.blocked).toHaveLength(1);
      expect(status.blocked[0]).toMatchObject({
        from: "shop",
        topic: "order.paid",
        after: null,
        failures: 1,
        retryAt: new Date(nowMs + MINUTE_MS).toISOString(),
        error: expectedError,
      });
    }
  });

  test("wildcard lane backs off only the failing sender while sibling senders keep delivering and no-move recovery clears blocked", async () => {
    vi.useFakeTimers();
    let nowMs = Date.parse("2026-12-14T12:00:00.000Z");
    vi.setSystemTime(nowMs);

    const kv = memoryKv();
    let senderADown = true;
    const delivered = [];
    let senderAReads = 0;
    let senderBSeq = 0;

    const inbox = inboxDoor({
      wants: [{ from: "*", topic: "order.paid" }],
      deliver: async ({ from, items }) => {
        if (from === "sender-a" && senderADown) throw new Error("sender-a downstream 503");
        for (const entry of items) delivered.push(`${from}:${entry.id}`);
        return items.length;
      },
    });

    const runtime = fakeRuntime({
      "katana courier/inbox": wrapDoor(inbox, kv),
      "sender-a courier/outbox": (body) => {
        senderAReads += 1;
        return { success: true, data: { courier: 1, items: [item("a1")], next: body.after === null ? "a-1" : body.after, more: false } };
      },
      "sender-b courier/outbox": () => {
        senderBSeq += 1;
        return { success: true, data: { courier: 1, items: [item(`b${senderBSeq}`)], next: `b-${senderBSeq}`, more: false } };
      },
    });

    const first = await runCourier(runtime);
    expect(first.problems).toEqual([
      { plugin: "katana", code: "DELIVERY_FAILED", route: "courier/inbox", from: "sender-a", topic: "order.paid" },
    ]);
    expect(delivered).toEqual(["sender-b:b1"]);
    expect(await courierStatus({ kv }, nowMs)).toMatchObject({
      state: "blocked",
      blocked: [{ from: "sender-a", topic: "order.paid", failures: 1 }],
    });

    // Mid-backoff: sender-a is in wants.blocked (0 outbox reads), while sender-b still delivers
    vi.setSystemTime(nowMs + 30_000);
    const mid = await runCourier(runtime);
    expect(mid.problems).toEqual([]);
    expect(senderAReads).toBe(1);
    expect(delivered).toEqual(["sender-b:b1", "sender-b:b2"]);

    // Direct no-move recovery (next === after) after backoff still clears state.blocked
    nowMs += MINUTE_MS;
    vi.setSystemTime(nowMs);
    senderADown = false;
    const recovered = await inbox.handler(
      { input: { courier: 1, op: "deliver", from: "sender-a", topic: "order.paid", items: [item("a1")], after: null, next: null, sender: "sender-a" } },
      { kv },
    );
    expect(recovered).toEqual({ courier: 1, saved: 1, moved: false });
    expect(await courierStatus({ kv }, nowMs)).toMatchObject({ state: "visiting", blocked: [] });
  });

  test("stale concurrent delivery failure does not block a lane already advanced by another delivery", async () => {
    const kv = memoryKv();
    let releaseStale;
    const staleEntered = new Promise((resolve) => { releaseStale = resolve; });
    let failStale;
    const waitStale = new Promise((resolve) => { failStale = resolve; });

    let callCount = 0;
    const door = inboxDoor({
      wants: [{ from: "shop", topic: "order.paid" }],
      deliver: async () => {
        callCount += 1;
        if (callCount === 1) {
          releaseStale();
          await waitStale;
          throw new Error("stale timeout");
        }
        return 1;
      },
    });

    const call = (input) => door.handler({ input: { courier: 1, ...input } }, { kv });
    await call({ op: "wants" });

    // Stale run starts at after: null, revision: null
    const stalePromise = call({ op: "deliver", from: "shop", topic: "order.paid", items: [item("o1")], after: null, next: "1", revision: null });
    await staleEntered;

    // Concurrent healthy run advances the cursor to "1" and bumps revision
    const winner = await call({ op: "deliver", from: "shop", topic: "order.paid", items: [item("o1")], after: null, next: "1", revision: null });
    expect(winner).toMatchObject({ saved: 1, moved: true });

    // Stale run now fails: it still throws DELIVERY_FAILED, but must NOT mark the lane blocked
    failStale();
    await expect(stalePromise).rejects.toMatchObject({ code: "DELIVERY_FAILED", status: 500 });
    expect(await courierStatus({ kv })).toMatchObject({ state: "visiting", blocked: [] });
    expect(kv.raw(INBOX_STATE_KEY).after["shop:order.paid"]).toBe("1");
  });

  test("sanitizes non-finite or negative saved counts and handles courierStatus state boundaries and corrupt KV", async () => {
    const nowMs = Date.parse("2026-12-14T12:00:00.000Z");

    // Non-finite / negative / fractional saved values
    for (const [returned, expected] of [[-5, 0], [Number.NaN, 0], [Number.POSITIVE_INFINITY, 0], [2.9, 2]]) {
      const kv = memoryKv();
      const door = inboxDoor({ wants: [{ from: "shop", topic: "order.paid" }], deliver: async () => returned });
      const res = await door.handler(
        { input: { courier: 1, op: "deliver", from: "shop", topic: "order.paid", items: [item("x")], after: null, next: "1" } },
        { kv },
      );
      expect(res.saved).toBe(expected);
      expect(res.moved).toBe(true);
    }

    // Exact 5-minute late boundary: 5m is visiting, 5m + 1ms is late
    const visitIso = new Date(nowMs).toISOString();
    const boundaryKv = memoryKv({ [INBOX_STATE_KEY]: { lastVisit: visitIso, after: {}, revisions: {}, blocked: {} } });
    expect((await courierStatus({ kv: boundaryKv }, nowMs + 5 * MINUTE_MS)).state).toBe("visiting");
    expect((await courierStatus({ kv: boundaryKv }, nowMs + 5 * MINUTE_MS + 1)).state).toBe("late");

    // Corrupt blocked entries (empty from/topic, bad failures, bad retryAt) are dropped by parseState
    const corruptKv = memoryKv({
      [INBOX_STATE_KEY]: {
        lastVisit: visitIso,
        after: {},
        revisions: {},
        blocked: {
          "bad1": { from: "", topic: "order.paid", after: null, failures: 1, retryAt: visitIso },
          "bad2": { from: "shop", topic: "", after: null, failures: 1, retryAt: visitIso },
          "bad3": { from: "shop", topic: "order.paid", after: null, failures: 0, retryAt: visitIso },
          "bad4": { from: "shop", topic: "order.paid", after: null, failures: 1, retryAt: "not-a-date" },
        },
      },
    });
    expect(await courierStatus({ kv: corruptKv }, nowMs)).toEqual({ state: "visiting", lastVisit: visitIso, blocked: [] });

    // KV returning undefined for courier:state falls back to legacy courier:last-visit
    const undefinedKv = {
      async get(key) {
        if (key === INBOX_STATE_KEY) return undefined;
        if (key === "courier:last-visit") return visitIso;
        return null;
      },
    };
    expect(await courierStatus({ kv: undefinedKv }, nowMs)).toEqual({ state: "visiting", lastVisit: visitIso, blocked: [] });
  });
});

describe("revision precision, length ceiling, and adoption edge cases", () => {
  test("revisions >= Number.MAX_SAFE_INTEGER and at the 128-char ceiling always strictly change and remain <= 128 chars", async () => {
    const laneKey = "shop:order.paid";
    const trickyRevisions = [
      "9007199254740992",
      "rev:9007199254740992",
      `${"a".repeat(126)}:9`,
      "9".repeat(128),
      "b".repeat(128),
    ];

    for (const prevRev of trickyRevisions) {
      const kv = memoryKv({
        [INBOX_STATE_KEY]: {
          lastVisit: "2026-12-14T12:00:00.000Z",
          after: { [laneKey]: { mark: "1", sender: "shop" } },
          revisions: { [laneKey]: prevRev },
          blocked: {},
        },
      });
      const door = inboxDoor({
        wants: [{ from: "shop", topic: "order.paid" }],
        deliver: async ({ items }) => items.length,
      });
      const call = (input) => door.handler({ input: { courier: 1, ...input } }, { kv });

      const moved = await call({
        op: "deliver",
        from: "shop",
        topic: "order.paid",
        items: [item("o2")],
        after: "1",
        next: "2",
        sender: "shop",
        revision: prevRev,
      });
      expect(moved.moved).toBe(true);
      expect(typeof moved.revision).toBe("string");
      expect(moved.revision.length).toBeGreaterThan(0);
      expect(moved.revision.length).toBeLessThanOrEqual(128);
      expect(moved.revision).not.toBe(prevRev);

      // Must survive round-trip through parseState and wants
      const wantsRes = await call({ op: "wants" });
      expect(wantsRes.wants[0].revision).toBe(moved.revision);

      // Replaying with the old revision is rejected even if bookmark were reset back to "1"
      kv.raw(INBOX_STATE_KEY).after[laneKey] = { mark: "1", sender: "shop" };
      const stale = await call({
        op: "deliver",
        from: "shop",
        topic: "order.paid",
        items: [item("stale")],
        after: "1",
        next: "9",
        sender: "shop",
        revision: prevRev,
      });
      expect(stale).toEqual({ courier: 1, saved: 0, moved: false });
    }
  });

  test("adoption delivery is a zero-write no-op when already bound to the same sender, and refuses mismatched sender", async () => {
    const laneKey = "shop:order.paid";
    const kv = memoryKv({
      [INBOX_STATE_KEY]: {
        lastVisit: "2026-12-14T12:00:00.000Z",
        after: { [laneKey]: { mark: "7", sender: "outbox-a" } },
        revisions: { [laneKey]: "5" },
        blocked: {},
      },
    });
    const door = inboxDoor({ wants: [{ from: "shop", topic: "order.paid" }], deliver: async () => 0 });
    const call = (input) => door.handler({ input: { courier: 1, ...input } }, { kv });

    kv.resetStats();
    const same = await call({ op: "deliver", from: "shop", topic: "order.paid", items: [], after: "7", next: "7", sender: "outbox-a" });
    expect(same).toEqual({ courier: 1, saved: 0, moved: false, bound: true, revision: "5" });
    expect(kv.stats.writes).toBe(0);

    const other = await call({ op: "deliver", from: "shop", topic: "order.paid", items: [], after: "7", next: "7", sender: "outbox-b" });
    expect(other).toEqual({ courier: 1, saved: 0, moved: false, bound: false });
  });
});

describe("store courierKick and courierTick flight safety", () => {
  test("same-turn courierKick coalesces, later invocation does not adopt in-flight promise, and 60s abandonment recovers cleanly", async () => {
    vi.useFakeTimers();
    const { courierKick } = await loadStore();

    let started = 0;
    const release = [];
    const withEmDashRuntime = (run) => {
      const idx = started;
      started += 1;
      return new Promise((resolve) => {
        release[idx] = () => resolve(run(fakeRuntime({})));
      });
    };

    // Two synchronous calls in the same turn share one run
    const a1 = courierKick({ from: "shop", topic: "order.paid", withEmDashRuntime });
    const a2 = courierKick({ from: "shop", topic: "order.paid", withEmDashRuntime });
    expect(a1).toBe(a2);
    await flush();
    expect(started).toBe(1);

    // A call in a later invocation while a1 is still in-flight does NOT adopt a1's promise
    const overlapped = courierKick({ from: "shop", topic: "order.paid", withEmDashRuntime });
    expect(overlapped).not.toBe(a1);
    await expect(overlapped).resolves.toBeNull();
    expect(started).toBe(1);

    // Different topic runs independently without waiting on order.paid
    const otherTopic = courierKick({ from: "shop", topic: "order.shipped", withEmDashRuntime });
    await flush();
    expect(started).toBe(2);
    release[1]();
    await expect(otherTopic).resolves.toMatchObject({ receivers: 0, handoffs: 0 });

    // After 60s, hung a1 is abandoned and a fresh kick starts
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    const fresh = courierKick({ from: "shop", topic: "order.paid", withEmDashRuntime });
    await flush();
    expect(started).toBe(3);
    expect(fresh).not.toBe(a1);

    // When abandoned a1 finally settles, its finally-gate must NOT clear fresh's active slot
    release[0]();
    await a1;
    const duringFresh = courierKick({ from: "shop", topic: "order.paid", withEmDashRuntime });
    await expect(duringFresh).resolves.toBeNull();
    expect(started).toBe(3);

    release[2]();
    await expect(fresh).resolves.toMatchObject({ receivers: 0, handoffs: 0 });
  });

  test("courierKick trims whitespace-only from to wildcard and keeps default 2-handoff ceiling on invalid/undefined limits", async () => {
    const { courierKick, courierTick } = await loadStore();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const makeManyRuntime = () => fakeRuntime({
      "katana courier/inbox": wrapDoor(inboxDoor({
        wants: [{ from: "*", topic: "order.paid" }],
        deliver: async ({ items }) => items.length,
      }), memoryKv()),
      "shop courier/outbox": (body) => {
        const n = Number(body.after ?? 0) + 1;
        return { success: true, data: { courier: 1, items: [item(`o${n}`)], next: String(n), more: true } };
      },
    });

    // Whitespace-only from must NOT leak through as SENDER_MISSING
    const whitespaceFrom = await courierKick({
      from: "   ",
      topic: "order.paid",
      withEmDashRuntime: async (fn) => fn(makeManyRuntime()),
    });
    expect(whitespaceFrom).toMatchObject({ receivers: 1, handoffs: 2, delivered: 2, unfinished: true, problems: [] });

    // Invalid or undefined limits.handoffsPerRun must keep DEFAULT_KICK_HANDOFFS (2), not escalate to 20
    for (const badHandoffs of [undefined, 0, -3, 1.5, Number.NaN]) {
      const report = await courierKick({
        from: "shop",
        topic: "order.paid",
        limits: { handoffsPerRun: badHandoffs },
        withEmDashRuntime: async (fn) => fn(makeManyRuntime()),
      });
      expect(report).toMatchObject({ handoffs: 2, delivered: 2, unfinished: true, problems: [] });
    }

    // Explicit positive integer override still works
    const custom = await courierKick({
      from: "shop",
      topic: "order.paid",
      limits: { handoffsPerRun: 4 },
      withEmDashRuntime: async (fn) => fn(makeManyRuntime()),
    });
    expect(custom).toMatchObject({ handoffs: 4, delivered: 4, unfinished: true, problems: [] });

    // Kick error is logged and never rejects; null options never throw
    const failed = await courierKick({
      topic: "order.paid",
      withEmDashRuntime: async () => { throw new Error("D1 unavailable"); },
    });
    expect(failed).toBeNull();
    expect(warn).toHaveBeenCalledWith("[courier] the kick failed:", "D1 unavailable");
    expect(await courierKick(null)).toBeNull();
    expect(await courierTick(null)).toBeNull();

    warn.mockRestore();
  });
});
