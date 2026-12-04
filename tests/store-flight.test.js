/**
 * A later minute must not wait on a promise created by an earlier one, and a
 * run that never settles must not block the minute after it.
 */
import { afterEach, describe, expect, test, vi } from "vitest";

const MINUTE_MS = 60_000;

async function loadStore() {
  vi.resetModules();
  return import("../src/store.js");
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

function deferredRuntime() {
  let started = 0;
  /** @type {Array<() => void>} */
  const release = [];
  const withEmDashRuntime = (run) => {
    const n = started;
    started += 1;
    return new Promise((resolve) => {
      release[n] = () => resolve(run({}));
    });
  };
  return {
    withEmDashRuntime,
    started: () => started,
    finish: (n) => release[n](),
  };
}

describe("store timer flight", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
  });

  test("a later minute does not adopt the in-flight run", async () => {
    const runtime = deferredRuntime();
    const { courierScheduled } = await loadStore();
    const handler = courierScheduled({ withEmDashRuntime: runtime.withEmDashRuntime });
    const wait1 = vi.fn();
    const wait2 = vi.fn();
    const first = handler({}, {}, { waitUntil: wait1 });
    await flush();
    const second = handler({}, {}, { waitUntil: wait2 });

    expect(runtime.started()).toBe(1);
    expect(second).not.toBe(first);
    expect(wait1).toHaveBeenCalledTimes(1);
    expect(wait1).toHaveBeenCalledWith(first);
    expect(wait2).not.toHaveBeenCalled();
    const outcome = await Promise.race([
      second.then((value) => ({ settled: true, value })),
      new Promise((resolve) => setTimeout(() => resolve({ settled: false }), 40)),
    ]);
    expect(outcome).toEqual({ settled: true, value: null });

    runtime.finish(0);
    await expect(first).resolves.toMatchObject({ receivers: 0, handoffs: 0, delivered: 0 });
  });

  test("a run still unsettled after a minute is abandoned and the next minute starts", async () => {
    vi.useFakeTimers();
    const runtime = deferredRuntime();
    const { courierScheduled } = await loadStore();
    const handler = courierScheduled({ withEmDashRuntime: runtime.withEmDashRuntime });
    const first = handler({}, {}, { waitUntil() {} });
    await flush();
    expect(runtime.started()).toBe(1);

    const overlapped = handler({}, {}, { waitUntil() {} });
    await flush();
    expect(runtime.started()).toBe(1);
    expect(overlapped).not.toBe(first);

    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    const second = handler({}, {}, { waitUntil: vi.fn() });
    await flush();
    expect(runtime.started()).toBe(2);
    expect(second).not.toBe(first);

    runtime.finish(0);
    await first;
    const third = handler({}, {}, { waitUntil() {} });
    await flush();
    expect(runtime.started()).toBe(2);
    expect(third).not.toBe(second);
  });
});
