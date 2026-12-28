/**
 * Where the courier runs in a store:
 * - `courierScheduled()` from the Cloudflare Worker's `scheduled()` handler,
 *   which the store's once-a-minute timer calls as the guaranteed backstop;
 * - `courierKick({ from, topic })` inside `ctx.waitUntil(...)` right after a
 *   route writes news its sender gives out at once, carrying only that topic
 *   within a small handoff budget so the request stays under Cloudflare Free's
 *   50-D1-query ceiling. (Commerce holds its news for 60 seconds, so a kick
 *   for `order.paid` finds nothing; the timer carries it.)
 *
 * Both reach EmDash through `withEmDashRuntime()`, EmDash's own entry point for
 * work outside a request, so a run needs nobody signed in. (A Node store's way
 * to run it waits until self-hosted stores are supported.)
 */

import { runCourier } from "./index.js";

const DEFAULT_KICK_HANDOFFS = 2;

/** A run still open this long has missed its minute; the next call may start again. */
const ABANDONED_AFTER_MS = 60_000;

let flight = null;
const kicking = new Map();

const WIRING_HELP = {
  SENDER_NOT_MOUNTED: ({ plugin, from }) => `senders["${from}"] is "${plugin}", but no installed plugin with that id sends news`,
  SENDER_UNMAPPED: ({ plugin }) => `"${plugin}" sends news, but the store does not say which sender it is; add it to senders`,
};

function logReport(report) {
  if (!report) return;
  // These lose news until the store's own code changes, so they are errors, logged on every scheduled run.
  if (Array.isArray(report.wiring)) {
    for (const problem of report.wiring) console.error(`[courier] ${problem.code}: ${WIRING_HELP[problem.code](problem)}`);
  }
  if (Array.isArray(report.problems)) {
    for (const problem of report.problems) {
      const where = [problem.plugin, problem.route, problem.from, problem.topic].filter(Boolean).join(" ");
      console.warn(`[courier] ${problem.code}: ${where}`);
    }
  }
  if (report.unfinished) console.warn("[courier] more news is waiting; the next run carries it");
}

async function executeRun(options) {
  const withRuntime = options.withEmDashRuntime ?? (await import("emdash/middleware")).withEmDashRuntime;
  const report = await withRuntime((runtime) => runCourier(runtime, options));
  logReport(report);
  return report;
}

function beginFlight(options, label, clear) {
  const gate = {};
  const entry = { gate, promise: null, startedAt: Date.now(), share: true };
  Promise.resolve().then(() => {
    entry.share = false;
  });
  entry.promise = Promise.resolve()
    .then(() => executeRun(options))
    .catch((error) => {
      console.warn(`[courier] ${label} failed:`, error instanceof Error ? error.message : String(error));
      return null;
    })
    .finally(() => {
      clear(gate);
    });
  return entry;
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
  const opts = options ?? {};
  if (flight && Date.now() - flight.startedAt >= ABANDONED_AFTER_MS) flight = null;
  if (flight && flight.share) return flight.promise;
  if (flight) return Promise.resolve(null);
  flight = beginFlight(opts, "the run", (gate) => {
    if (flight?.gate === gate) flight = null;
  });
  return flight.promise;
}

/**
 * Best-effort immediate delivery for one emitted topic (and optional sender),
 * meant for `ctx.waitUntil(courierKick({ from, topic }))` right after a write.
 * Defaults to 2 handoffs and never updates `lastVisit` or blocks `courierTick`.
 * Uses the same single-turn sharing and 60-second abandonment rule as
 * `courierTick` so a cancelled Worker invocation never poisons future kicks.
 * Never rejects; the 60s scheduled run remains the durability backstop.
 */
export function courierKick(options = {}) {
  const opts = options ?? {};
  const topic = typeof opts.topic === "string" ? opts.topic.trim() : "";
  const from = typeof opts.from === "string" ? opts.from.trim() : "";
  if (!topic) return Promise.resolve(null);
  const fromKey = from || "*";
  let active = kicking.get(fromKey)?.get(topic);
  if (active && Date.now() - active.startedAt >= ABANDONED_AFTER_MS) {
    const byTopic = kicking.get(fromKey);
    byTopic.delete(topic);
    if (byTopic.size === 0) kicking.delete(fromKey);
    active = undefined;
  }
  if (active && active.share) return active.promise;
  if (active) return Promise.resolve(null);

  const askedHandoffs = opts.limits?.handoffsPerRun;
  const handoffsPerRun = Number.isInteger(askedHandoffs) && askedHandoffs > 0
    ? askedHandoffs
    : DEFAULT_KICK_HANDOFFS;
  const runOptions = {
    ...opts,
    from: from || undefined,
    topic,
    kick: true,
    limits: { ...opts.limits, handoffsPerRun },
  };
  const entry = beginFlight(runOptions, "the kick", (gate) => {
    const byTopic = kicking.get(fromKey);
    if (byTopic?.get(topic)?.gate === gate) {
      byTopic.delete(topic);
      if (byTopic.size === 0) kicking.delete(fromKey);
    }
  });
  let byTopic = kicking.get(fromKey);
  if (!byTopic) {
    byTopic = new Map();
    kicking.set(fromKey, byTopic);
  }
  byTopic.set(topic, entry);
  return entry.promise;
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
