/**
 * Where the courier runs in a store:
 * - `courierScheduled()` from the Cloudflare Worker's `scheduled()` handler,
 *   which the store's once-a-minute timer calls as the guaranteed backstop;
 * - `courierKick({ from, topic })` inside `ctx.waitUntil(...)` right after a
 *   route writes urgent news (such as `order.paid`), carrying only that topic
 *   within a small handoff budget so the request stays under Cloudflare Free's
 *   50-D1-query ceiling.
 *
 * Both reach EmDash through `withEmDashRuntime()`, EmDash's own entry point for
 * work outside a request, so a run needs nobody signed in. (A Node store's way
 * to run it waits until self-hosted stores are supported.)
 */

import { runCourier } from "./index.js";

const DEFAULT_KICK_HANDOFFS = 2;

let running = null;
const kicking = new Map();

function logReport(report) {
  if (!report) return;
  for (const problem of report.problems) {
    const where = [problem.plugin, problem.route, problem.from, problem.topic].filter(Boolean).join(" ");
    console.warn(`[courier] ${problem.code}: ${where}`);
  }
  if (report.unfinished) console.warn("[courier] more news is waiting; the next run carries it");
}

async function executeRun(options) {
  const withRuntime = options.withEmDashRuntime ?? (await import("emdash/middleware")).withEmDashRuntime;
  const report = await withRuntime((runtime) => runCourier(runtime, options));
  logReport(report);
  return report;
}

/**
 * One courier run against the store's EmDash runtime. A run already going in
 * this process is shared instead of starting a second one. Never rejects.
 */
export function courierTick(options = {}) {
  if (running) return running;
  running = executeRun(options)
    .catch((error) => {
      console.warn("[courier] the run failed:", error instanceof Error ? error.message : String(error));
      return null;
    })
    .finally(() => {
      running = null;
    });
  return running;
}

/**
 * Best-effort immediate delivery for one emitted topic (and optional sender),
 * meant for `ctx.waitUntil(courierKick({ from, topic }))` right after a write.
 * Defaults to 2 handoffs and never updates `lastVisit` or blocks `courierTick`.
 * Never rejects; the 60s scheduled run remains the durability backstop.
 */
export function courierKick(options = {}) {
  const topic = typeof options?.topic === "string" ? options.topic.trim() : "";
  const from = typeof options?.from === "string" ? options.from.trim() : "";
  if (!topic) return Promise.resolve(null);
  const key = `${from || "*"}\u0000${topic}`;
  const active = kicking.get(key);
  if (active) return active;

  const run = executeRun({
    ...options,
    ...(from ? { from } : {}),
    topic,
    kick: true,
    limits: { handoffsPerRun: DEFAULT_KICK_HANDOFFS, ...options.limits },
  })
    .catch((error) => {
      console.warn("[courier] the kick failed:", error instanceof Error ? error.message : String(error));
      return null;
    })
    .finally(() => {
      kicking.delete(key);
    });
  kicking.set(key, run);
  return run;
}

/**
 * A Worker `scheduled()` handler, or a step to call from one:
 * `scheduled: courierScheduled()`, or `courierScheduled()(controller, env, ctx)`.
 */
export function courierScheduled(options = {}) {
  return (_controller, _env, ctx) => {
    const run = courierTick(options);
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(run);
    return run;
  };
}
