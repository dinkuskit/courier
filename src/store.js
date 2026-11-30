/**
 * Where the courier runs in a store: `courierScheduled()` from the Cloudflare
 * Worker's `scheduled()` handler, which the store's once-a-minute timer calls.
 * It reaches EmDash through `withEmDashRuntime()`, EmDash's own entry point for
 * work outside a request, so a run needs nobody signed in. (A Node store's way
 * to run it waits until self-hosted stores are supported.)
 */

import { runCourier } from "./index.js";

/** A run still open this long has missed its minute; the next call may start again. */
const ABANDONED_AFTER_MS = 60_000;

let flight = null;
let share = false;

function logReport(report) {
  if (!report) return;
  for (const problem of report.problems) {
    const where = [problem.plugin, problem.route, problem.from, problem.topic].filter(Boolean).join(" ");
    console.warn(`[courier] ${problem.code}: ${where}`);
  }
  if (report.unfinished) console.warn("[courier] more news is waiting; the next run carries it");
}

function begin(options) {
  const gate = {};
  const promise = Promise.resolve()
    .then(async () => {
      const withRuntime = options.withEmDashRuntime ?? (await import("emdash/middleware")).withEmDashRuntime;
      const report = await withRuntime((runtime) => runCourier(runtime, options));
      logReport(report);
      return report;
    })
    .catch((error) => {
      console.warn("[courier] the run failed:", error instanceof Error ? error.message : String(error));
      return null;
    })
    .finally(() => {
      if (flight?.gate === gate) flight = null;
    });
  flight = { gate, promise, startedAt: Date.now() };
  return promise;
}

/**
 * One courier run against the store's EmDash runtime. Calls made before this
 * one yields share that run. A call that arrives later, while it is still
 * going, does not receive its promise: a Worker settles a promise only in the
 * invocation that created it, so a later minute awaiting a cancelled run would
 * never finish. A run still unsettled after a minute is abandoned and the next
 * call starts again. Never rejects.
 */
export function courierTick(options = {}) {
  if (flight && Date.now() - flight.startedAt >= ABANDONED_AFTER_MS) flight = null;
  if (flight && share) return flight.promise;
  if (flight) return Promise.resolve(null);
  share = true;
  Promise.resolve().then(() => {
    share = false;
  });
  return begin(options);
}

/**
 * A Worker `scheduled()` handler, or a step to call from one:
 * `scheduled: courierScheduled()`, or `courierScheduled()(controller, env, ctx)`.
 * An overlapping minute does not take the in-flight promise, and does not pass
 * that promise to `waitUntil`.
 */
export function courierScheduled(options = {}) {
  return (_controller, _env, ctx) => {
    const run = courierTick(options);
    if (flight && run === flight.promise && ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(run);
    return run;
  };
}
