/**
 * Regressions for bookmark identity, cursor acknowledgement, stalled pages,
 * and the handoff budget. Each case failed on the previous run loop.
 */
import { describe, expect, test } from "vitest";

import { runCourier } from "../src/index.js";
import { INBOX_STATE_KEY, inboxDoor } from "../src/doors.js";

const item = (id) => ({ id, at: "2026-11-22T12:00:00.000Z", data: { orderId: id } });

function memoryKv() {
  const values = new Map();
  let n = 0;
  const revision = () => {
    n += 1;
    return `r${n}`;
  };
  return {
    values,
    async get(key) {
      return values.get(key)?.value ?? null;
    },
    async set(key, value) {
      values.set(key, { value, revision: revision() });
    },
    async getVersioned(key) {
      return values.get(key) ?? null;
    },
    async compareAndSet(key, expected, value) {
      if ((values.get(key)?.revision ?? null) !== expected) return { applied: false };
      const next = revision();
      values.set(key, { value, revision: next });
      return { applied: true, revision: next };
    },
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

function mount(door, ctx) {
  return async (body) => {
    try {
      return { success: true, data: await door.handler({ input: body }, ctx) };
    } catch (error) {
      return { success: false, error: { code: error.code ?? "DOOR_FAILED", message: error.message } };
    }
  };
}

const laneKey = "shop:order.shipped";
const legacyVisitKey = "courier:last-visit";
const legacyBookmarkKey = "courier:after:shop:order.shipped";

function storedBookmark(kv) {
  return kv.values.get(INBOX_STATE_KEY)?.value?.after?.[laneKey] ?? null;
}

function storedRevision(kv) {
  return kv.values.get(INBOX_STATE_KEY)?.value?.revisions?.[laneKey] ?? null;
}

function markOf(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.mark === "string") return value.mark;
  return null;
}

describe("sender rebind and saved bookmarks", () => {
  test("rebinding a sender name does not hand the previous outbox cursor to the new outbox", async () => {
    const kv = memoryKv();
    const seen = [];
    const door = inboxDoor({
      wants: [{ from: "shop", topic: "order.shipped" }],
      deliver: async ({ items }) => items.length,
    });
    const inbox = mount(door, { kv });
    const runtime = fakeRuntime({
      "reviews courier/inbox": inbox,
      "outbox-a courier/outbox": () => ({ success: true, data: { courier: 1, items: [item("from-a")], next: "1", more: false } }),
      "outbox-b courier/outbox": (body) => {
        seen.push(body.after);
        if (body.after === null) return { success: true, data: { courier: 1, items: [item("b-early"), item("b-late")], next: "2", more: false } };
        return { success: true, data: { courier: 1, items: [item("b-late")], next: "2", more: false } };
      },
    });

    const first = await runCourier(runtime, { senders: { shop: "outbox-a" } });
    expect(first).toMatchObject({ delivered: 1, problems: [] });
    expect(markOf(storedBookmark(kv))).toBe("1");

    const second = await runCourier(runtime, { senders: { shop: "outbox-b" } });
    expect(seen).toEqual([null]);
    expect(second.delivered).toBe(2);
    expect(second.problems).toEqual([]);
    expect(storedBookmark(kv)).toMatchObject({ mark: "2", sender: "outbox-b" });
  });

  test("a plain string bookmark still resumes for the same sender and then advances", async () => {
    const kv = memoryKv();
    kv.values.set(legacyVisitKey, { value: "2026-12-02T11:58:00.000Z", revision: "legacy-visit" });
    kv.values.set(legacyBookmarkKey, { value: "4", revision: "legacy" });
    const seen = [];
    const door = inboxDoor({
      wants: [{ from: "shop", topic: "order.shipped" }],
      deliver: async ({ items }) => items.length,
    });
    const runtime = fakeRuntime({
      "reviews courier/inbox": mount(door, { kv }),
      "outbox-a courier/outbox": (body) => {
        seen.push(body.after);
        if (body.after === "4") return { success: true, data: { courier: 1, items: [item("after-legacy")], next: "5", more: false } };
        return { success: true, data: { courier: 1, items: [item("from-start")], next: "1", more: false } };
      },
    });

    const report = await runCourier(runtime, { senders: { shop: "outbox-a" } });
    expect(seen).toEqual(["4"]);
    expect(report).toMatchObject({ delivered: 1, problems: [] });
    expect(storedBookmark(kv)).toEqual({ mark: "5", sender: "outbox-a" });
  });

  test("a resumed plain string bookmark is not reused after the name is pinned to another outbox", async () => {
    const kv = memoryKv();
    kv.values.set(legacyVisitKey, { value: "2026-12-02T11:58:00.000Z", revision: "legacy-visit" });
    kv.values.set(legacyBookmarkKey, { value: "4", revision: "legacy" });
    const door = inboxDoor({
      wants: [{ from: "shop", topic: "order.shipped" }],
      deliver: async ({ items }) => items.length,
    });
    const inbox = mount(door, { kv });
    const seenB = [];
    const runtime = fakeRuntime({
      "reviews courier/inbox": inbox,
      "outbox-a courier/outbox": (body) => ({
        success: true,
        data: body.after === "4"
          ? { courier: 1, items: [], next: "4", more: false }
          : { courier: 1, items: [item("a-new")], next: "1", more: false },
      }),
      "outbox-b courier/outbox": (body) => {
        seenB.push(body.after);
        return { success: true, data: { courier: 1, items: [item("b-early")], next: "1", more: false } };
      },
    });

    const adopted = await runCourier(runtime, { senders: { shop: "outbox-a" } });
    expect(adopted).toMatchObject({ delivered: 0, problems: [] });
    expect(storedBookmark(kv)).toEqual({ mark: "4", sender: "outbox-a" });

    const rebound = await runCourier(runtime, { senders: { shop: "outbox-b" } });
    expect(seenB).toEqual([null]);
    expect(rebound.delivered).toBe(1);
    expect(storedBookmark(kv)).toEqual({ mark: "1", sender: "outbox-b" });
  });

  test("a v0.1.0 plain string bookmark with no sender or revision is adopted, then delivery continues without loss or duplicates", async () => {
    const kv = memoryKv();
    kv.values.set(legacyVisitKey, { value: "2026-12-02T11:58:00.000Z" });
    kv.values.set(legacyBookmarkKey, { value: "2" });
    const saved = [];
    const writes = [];
    const compareAndSet = kv.compareAndSet;
    kv.compareAndSet = async (key, expected, value) => {
      const result = await compareAndSet(key, expected, value);
      writes.push({ key, expected, value, applied: result.applied, revision: result.revision });
      return result;
    };
    const door = inboxDoor({
      wants: [{ from: "shop", topic: "order.shipped" }],
      deliver: async ({ items }) => {
        for (const entry of items) saved.push(entry.id);
        return items.length;
      },
    });
    const asked = [];
    let more = false;
    const runtime = fakeRuntime({
      "reviews courier/inbox": mount(door, { kv }),
      "shop courier/outbox": (body) => {
        asked.push(body.after);
        if (body.after === "2") return { success: true, data: { courier: 1, items: [item("order-3")], next: "3", more: false } };
        if (body.after === "3" && more) return { success: true, data: { courier: 1, items: [item("order-4")], next: "4", more: false } };
        if (body.after === "3" || body.after === "4") return { success: true, data: { courier: 1, items: [], next: body.after, more: false } };
        return { success: true, data: { courier: 1, items: [item("order-1"), item("order-2")], next: "2", more: false } };
      },
    });

    const adopted = await runCourier(runtime);
    expect(adopted).toMatchObject({ delivered: 1, unfinished: false, problems: [] });
    expect(asked).toEqual(["2"]);
    expect(saved).toEqual(["order-3"]);
    // Write 0: wants migrates legacy row into courier:state; Write 1: adoption binds sender; Write 2: delivery advances cursor.
    expect(writes).toHaveLength(3);
    expect(writes[0]).toMatchObject({ key: INBOX_STATE_KEY, expected: null, applied: true });
    expect(writes[0].value.after[laneKey]).toBe("2");
    expect(writes[1]).toMatchObject({ key: INBOX_STATE_KEY, expected: writes[0].revision, applied: true });
    expect(writes[1].value.after[laneKey]).toEqual({ mark: "2", sender: "shop" });
    expect(writes[2]).toMatchObject({ key: INBOX_STATE_KEY, expected: writes[1].revision, applied: true });
    expect(writes[2].value.after[laneKey]).toEqual({ mark: "3", sender: "shop" });
    expect(storedBookmark(kv)).toEqual({ mark: "3", sender: "shop" });

    more = true;
    const continued = await runCourier(runtime);
    expect(continued).toMatchObject({ delivered: 1, unfinished: false, problems: [] });
    expect(saved).toEqual(["order-3", "order-4"]);
    expect(storedBookmark(kv)).toEqual({ mark: "4", sender: "shop" });

    const quiet = await runCourier(runtime);
    expect(quiet).toMatchObject({ delivered: 0, unfinished: false, problems: [] });
    expect(saved).toEqual(["order-3", "order-4"]);
    expect(asked).toEqual(["2", "3", "4"]);
    expect(writes).toHaveLength(4);
    expect(writes[3].value.after[laneKey]).toEqual({ mark: "4", sender: "shop" });
    expect(writes[3].expected).toBe(writes[2].revision);
  });
});

describe("cursor acknowledgement and stalled pages", () => {
  test("a negative cursor acknowledgement with saved work counts saved items and charges a handoff while stopping paging", async () => {
    const afters = [];
    const secondDelivered = [];
    const runtime = fakeRuntime({
      "a-reviews courier/inbox": (body) => (body.op === "wants"
        ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null }] } }
        : { success: true, data: { courier: 1, saved: body.items.length, moved: false } }),
      "b-later courier/inbox": (body) => {
        if (body.op === "deliver") secondDelivered.push(body.items.map((entry) => entry.id));
        return body.op === "wants"
          ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.paid", after: null }] } }
          : { success: true, data: { courier: 1, saved: body.items.length, moved: true } };
      },
      "shop courier/outbox": (body) => {
        if (body.topic === "order.paid") {
          return { success: true, data: { courier: 1, items: [item("paid-1")], next: "1", more: false } };
        }
        afters.push(body.after);
        const n = afters.length;
        return { success: true, data: { courier: 1, items: [item(`p${n}`)], next: String(n), more: true } };
      },
    });
    const report = await runCourier(runtime, { limits: { handoffsPerRun: 1 } });
    expect(afters).toEqual([null]);
    expect(secondDelivered).toEqual([]);
    expect(report).toMatchObject({ handoffs: 1, delivered: 1, unfinished: true });
  });

  test("a negative cursor acknowledgement with saved: 0 stops paging without spending a handoff", async () => {
    const afters = [];
    const secondDelivered = [];
    const runtime = fakeRuntime({
      "a-reviews courier/inbox": (body) => (body.op === "wants"
        ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null }] } }
        : { success: true, data: { courier: 1, saved: 0, moved: false } }),
      "b-later courier/inbox": (body) => {
        if (body.op === "deliver") secondDelivered.push(body.items.map((entry) => entry.id));
        return body.op === "wants"
          ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.paid", after: null }] } }
          : { success: true, data: { courier: 1, saved: body.items.length, moved: true } };
      },
      "shop courier/outbox": (body) => {
        if (body.topic === "order.paid") {
          return { success: true, data: { courier: 1, items: [item("paid-1")], next: "1", more: false } };
        }
        afters.push(body.after);
        const n = afters.length;
        return { success: true, data: { courier: 1, items: [item(`p${n}`)], next: String(n), more: true } };
      },
    });
    const report = await runCourier(runtime, { limits: { handoffsPerRun: 1 } });
    expect(afters).toEqual([null]);
    expect(secondDelivered).toEqual([["paid-1"]]);
    expect(report).toMatchObject({ handoffs: 1, delivered: 1, unfinished: true });

    // Standalone check: a single lane returning { saved: 0, moved: false } reports 0 handoffs and 0 delivered.
    const soloAfters = [];
    const solo = fakeRuntime({
      "reviews courier/inbox": (body) => (body.op === "wants"
        ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null }] } }
        : { success: true, data: { courier: 1, saved: 0, moved: false } }),
      "shop courier/outbox": (body) => {
        soloAfters.push(body.after);
        const n = soloAfters.length;
        return { success: true, data: { courier: 1, items: [item(`p${n}`)], next: String(n), more: true } };
      },
    });
    const soloReport = await runCourier(solo, { limits: { handoffsPerRun: 5 } });
    expect(soloAfters).toEqual([null]);
    expect(soloReport).toMatchObject({ handoffs: 0, delivered: 0, unfinished: true });
  });

  test("the courier carries the bookmark revision from wants through each accepted page", async () => {
    const revisions = [];
    let n = 0;
    const runtime = fakeRuntime({
      "reviews courier/inbox": (body) => {
        if (body.op === "wants") {
          return { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: "1", revision: "rev-wants", sender: "shop" }] } };
        }
        revisions.push(body.revision);
        n += 1;
        return { success: true, data: { courier: 1, saved: body.items.length, moved: true, revision: n === 1 ? "rev-2" : "rev-3" } };
      },
      "shop courier/outbox": (body) => ({
        success: true,
        data: body.after === "1"
          ? { courier: 1, items: [item("a")], next: "2", more: true }
          : { courier: 1, items: [item("b")], next: "3", more: false },
      }),
    });
    const report = await runCourier(runtime);
    expect(revisions).toEqual(["rev-wants", "rev-2"]);
    expect(report).toMatchObject({ handoffs: 2, delivered: 2, unfinished: false, problems: [] });
  });

  test("a bookmark that changes and changes back is not overwritten with the stale revision", async () => {
    const kv = memoryKv();
    kv.values.set(INBOX_STATE_KEY, {
      value: { lastVisit: "2026-12-02T12:00:00.000Z", after: { [laneKey]: "1" }, revisions: { [laneKey]: "r1" }, blocked: {} },
      revision: "r1",
    });
    const door = inboxDoor({
      wants: [{ from: "shop", topic: "order.shipped" }],
      deliver: async ({ items }) => items.length,
    });
    const call = (input) => door.handler({ input: { courier: 1, ...input } }, { kv });
    const wants = await call({ op: "wants" });
    expect(wants.wants[0]).toMatchObject({ after: "1", revision: "r1" });
    kv.values.set(INBOX_STATE_KEY, {
      value: { lastVisit: "2026-12-02T12:00:00.000Z", after: { [laneKey]: "2" }, revisions: { [laneKey]: "r2" }, blocked: {} },
      revision: "r2",
    });
    kv.values.set(INBOX_STATE_KEY, {
      value: { lastVisit: "2026-12-02T12:00:00.000Z", after: { [laneKey]: "1" }, revisions: { [laneKey]: "r3" }, blocked: {} },
      revision: "r3",
    });
    const delivered = await call({
      op: "deliver",
      from: "shop",
      topic: "order.shipped",
      items: [item("stale")],
      after: "1",
      next: "9",
      revision: wants.wants[0].revision,
      sender: "shop",
    });
    expect(delivered.moved).toBe(false);
    expect(storedBookmark(kv)).toBe("1");
    expect(storedRevision(kv)).toBe("r3");
  });

  test("a revision-less delivery does not overwrite a bookmark that changes and changes back while deliver awaits", async () => {
    const kv = memoryKv();
    kv.values.set(INBOX_STATE_KEY, {
      value: { lastVisit: "2026-12-02T12:00:00.000Z", after: { [laneKey]: "A" }, revisions: { [laneKey]: "r1" }, blocked: {} },
      revision: "r1",
    });
    const door = inboxDoor({
      wants: [{ from: "shop", topic: "order.shipped" }],
      deliver: async () => {
        kv.values.set(INBOX_STATE_KEY, {
          value: { lastVisit: "2026-12-02T12:00:00.000Z", after: { [laneKey]: "B" }, revisions: { [laneKey]: "r2" }, blocked: {} },
          revision: "r2",
        });
        kv.values.set(INBOX_STATE_KEY, {
          value: { lastVisit: "2026-12-02T12:00:00.000Z", after: { [laneKey]: "A" }, revisions: { [laneKey]: "r3" }, blocked: {} },
          revision: "r3",
        });
        await Promise.resolve();
        return 1;
      },
    });
    const delivered = await door.handler({
      input: {
        courier: 1,
        op: "deliver",
        from: "shop",
        topic: "order.shipped",
        items: [item("stale")],
        after: "A",
        next: "9",
        sender: "shop",
      },
    }, { kv });
    expect(delivered.moved).toBe(false);
    expect(storedBookmark(kv)).toBe("A");
    expect(storedRevision(kv)).toBe("r3");
  });

  test("more news with no new cursor is unfinished instead of a normal completion", async () => {
    for (const next of ["same", undefined]) {
      let asked = 0;
      const runtime = fakeRuntime({
        "reviews courier/inbox": (body) => (body.op === "wants"
          ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: "same" }] } }
          : { success: true, data: { courier: 1, saved: body.items.length, moved: body.next !== body.after && body.next !== null } }),
        "shop courier/outbox": () => {
          asked += 1;
          const data = { courier: 1, items: [item("stuck")], more: true };
          if (next !== undefined) data.next = next;
          return { success: true, data };
        },
      });
      const report = await runCourier(runtime, { limits: { handoffsPerRun: 5 } });
      expect(asked).toBe(1);
      expect(report.unfinished).toBe(true);
      expect(report.problems).toEqual([{ plugin: "shop", code: "STALLED", route: "courier/outbox", topic: "order.shipped" }]);
    }
  });
});

describe("handoff budget", () => {
  test("an empty advancing page does not spend the handoff that the next page needs", async () => {
    const afters = [];
    const runtime = fakeRuntime({
      "reviews courier/inbox": (body) => (body.op === "wants"
        ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null }] } }
        : { success: true, data: { courier: 1, saved: body.items.length, moved: body.next !== body.after } }),
      "shop courier/outbox": (body) => {
        afters.push(body.after);
        if (body.after === null) return { success: true, data: { courier: 1, items: [], next: "1", more: true } };
        return { success: true, data: { courier: 1, items: [item("news")], next: "2", more: false } };
      },
    });
    const report = await runCourier(runtime, { limits: { handoffsPerRun: 1 } });
    expect(afters).toEqual([null, "1"]);
    expect(report).toMatchObject({ handoffs: 1, delivered: 1, unfinished: false, problems: [] });
  });

  test("an empty page does not crowd out a later receiver", async () => {
    const deliveredTo = [];
    const runtime = fakeRuntime({
      "a-gap courier/inbox": (body) => (body.op === "wants"
        ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "quiet", after: null }] } }
        : { success: true, data: { courier: 1, saved: 0, moved: body.next !== body.after } }),
      "b-news courier/inbox": (body) => {
        if (body.op === "deliver") deliveredTo.push(body.items.map((entry) => entry.id));
        return body.op === "wants"
          ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null }] } }
          : { success: true, data: { courier: 1, saved: body.items.length, moved: true } };
      },
      "shop courier/outbox": (body) => (body.topic === "quiet"
        ? { success: true, data: { courier: 1, items: [], next: "skip", more: false } }
        : { success: true, data: { courier: 1, items: [item("news")], next: "1", more: false } }),
    });
    const report = await runCourier(runtime, { limits: { handoffsPerRun: 1 } });
    expect(deliveredTo).toEqual([["news"]]);
    expect(report).toMatchObject({ handoffs: 1, delivered: 1, unfinished: false, problems: [] });
  });

  test("a refused delivery does not spend a handoff the next receiver needs", async () => {
    const deliveredTo = [];
    const runtime = fakeRuntime({
      "a-no courier/inbox": (body) => (body.op === "wants"
        ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null }] } }
        : { success: false, error: { code: "DOOR_FAILED" } }),
      "b-yes courier/inbox": (body) => {
        if (body.op === "deliver") deliveredTo.push(body.id ?? body.items[0]?.id);
        return body.op === "wants"
          ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null }] } }
          : { success: true, data: { courier: 1, saved: body.items.length, moved: true } };
      },
      "shop courier/outbox": () => ({ success: true, data: { courier: 1, items: [item("news")], next: "1", more: false } }),
    });
    const report = await runCourier(runtime, { limits: { handoffsPerRun: 1 } });
    expect(deliveredTo).toEqual(["news"]);
    expect(report.problems).toEqual([{ plugin: "a-no", code: "DOOR_FAILED", route: "courier/inbox", from: "shop", topic: "order.shipped" }]);
    expect(report).toMatchObject({ handoffs: 1, delivered: 1, unfinished: false });
  });

  test("empty cursor advances stop at the run ceiling", async () => {
    let asked = 0;
    const runtime = fakeRuntime({
      "reviews courier/inbox": (body) => (body.op === "wants"
        ? { success: true, data: { courier: 1, wants: [{ from: "shop", topic: "order.shipped", after: null }] } }
        : { success: true, data: { courier: 1, saved: 0, moved: true } }),
      "shop courier/outbox": () => {
        asked += 1;
        return { success: true, data: { courier: 1, items: [], next: `c${asked}`, more: true } };
      },
    });
    const report = await runCourier(runtime, { limits: { handoffsPerRun: 2 } });
    expect(asked).toBe(3);
    expect(report).toMatchObject({ handoffs: 0, delivered: 0, unfinished: true, problems: [] });
  });
});
