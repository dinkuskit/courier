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
 * work outside a request, so a run needs nobody signed in. Local Node stores
 * can run `startCourierRunner()` on a bounded interval and inspect queue/delivery
 * health with `courierHealth()`.
 */

import { inspectCourierHealth, runCourier } from "./index.js";

const DEFAULT_KICK_HANDOFFS = 2;

/** A run still open this long has missed its minute; the next call may start again. */
const ABANDONED_AFTER_MS = 60_000;

const DEFAULT_RUNNER_INTERVAL_MS = 60_000;
const MIN_RUNNER_INTERVAL_MS = 50;
const MAX_RUNNER_INTERVAL_MS = 60 * 60 * 1000;

let flight = null;
const kicking = new Map();

const storeState = {
  tickCount: 0,
  lastTickAt: null,
  lastSuccessAt: null,
  lastDurationMs: null,
  lastError: null,
  lastReport: null,
  consecutiveFailures: 0,
};

const WIRING_HELP = {
  SENDER_NOT_MOUNTED: ({ plugin, from }) => `senders["${from}"] is "${plugin}", but no installed plugin with that id sends news`,
  SENDER_UNMAPPED: ({ plugin }) => `"${plugin}" sends news, but the store does not say which sender it is; add it to senders`,
};

function sanitizeErrorSummary(error) {
  let raw;
  if (error instanceof Error && typeof error.message === "string") {
    raw = error.message;
  } else if (error === null || error === undefined) {
    raw = "Run failed";
  } else {
    try {
      raw = String(error);
    } catch {
      raw = "Run failed";
    }
  }
  const lines = raw.split("\n");
  const firstLine = lines.find((line) => line.trim().length > 0 && !/^\s*at\s+/.test(line)) ?? "";
  const cleaned = firstLine
    .replace(/\s+at\s+[^\s(]+\s*\([^)]*:\d+(?::\d+)?\)/g, "")
    .replace(/\s+at\s+(?:file:\/\/|\/)[^\s]+:\d+(?::\d+)?/g, "")
    .replace(/\s+/g, " ")
    .replace(/:\/\/[^/\s@]+@/g, "://[redacted]@")
    .replace(/(:\/\/[^\s?#]+)\?[^\s#]+/g, "$1?[redacted]")
    .replace(/\b(Authorization)\s*:\s*(?:[A-Za-z0-9._~+/=-]+\s+)?[^\s,;]+/gi, "$1: [redacted]")
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(
      /([A-Za-z0-9_.-]*(?:api[_-]?key|token|secret|password|passwd|pwd|auth|cookie|session|credential|signature))(["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^\s,;'"&}]+)/gi,
      (match, key, sep) => {
        const value = match.slice(key.length + sep.length);
        if (value.startsWith('"')) return `${key}${sep}"[redacted]"`;
        if (value.startsWith("'")) return `${key}${sep}'[redacted]'`;
        return `${key}${sep}[redacted]`;
      },
    )
    .replace(/\b[^\s@:/[\]]+@[^\s@]+\.[^\s@]+\b/g, "[redacted]")
    .trim();
  return (cleaned || "Run failed").slice(0, 200);
}

function summarizeReport(report) {
  if (!report) return null;
  return {
    receivers: report.receivers ?? 0,
    handoffs: report.handoffs ?? 0,
    delivered: report.delivered ?? 0,
    unfinished: report.unfinished === true,
    problems: Array.isArray(report.problems) ? report.problems.length : 0,
    wiring: Array.isArray(report.wiring) ? report.wiring.length : 0,
  };
}

function summarizeReportProblems(report) {
  const parts = [];
  if (Array.isArray(report?.wiring)) {
    for (const problem of report.wiring) {
      parts.push(`${problem.code}: ${problem.from ? `${problem.from} -> ${problem.plugin}` : problem.plugin}`);
    }
  }
  if (Array.isArray(report?.problems)) {
    for (const problem of report.problems) {
      const target = [problem.plugin, problem.route, problem.from, problem.topic].filter(Boolean).join(" ");
      parts.push(target ? `${problem.code}: ${target}` : problem.code);
    }
  }
  return parts.length > 0 ? parts.join("; ").slice(0, 200) : null;
}

function normalizeIntervalMs(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_RUNNER_INTERVAL_MS;
  return Math.min(Math.max(Math.trunc(value), MIN_RUNNER_INTERVAL_MS), MAX_RUNNER_INTERVAL_MS);
}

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

function recordRunOutcome(startedAt, report, errorSummary, isKick) {
  if (isKick) return;
  const finishedAt = Date.now();
  const durationMs = Math.max(0, finishedAt - startedAt);
  const at = new Date(finishedAt).toISOString();

  storeState.tickCount += 1;
  storeState.lastTickAt = at;
  storeState.lastDurationMs = durationMs;
  if (errorSummary !== null) {
    storeState.lastReport = summarizeReport(report);
    storeState.lastError = errorSummary;
    storeState.consecutiveFailures += 1;
    return;
  }
  storeState.lastReport = summarizeReport(report);
  storeState.lastError = null;
  storeState.lastSuccessAt = at;
  storeState.consecutiveFailures = 0;
}

function beginFlight(options, label, clear, isKick = false) {
  const gate = {};
  const startedAt = Date.now();
  const entry = { gate, promise: null, outcomePromise: null, startedAt, share: true };
  Promise.resolve().then(() => {
    entry.share = false;
  });
  entry.outcomePromise = Promise.resolve()
    .then(() => executeRun(options))
    .then((report) => {
      const error = summarizeReportProblems(report);
      recordRunOutcome(startedAt, report, error, isKick);
      return { report, error, skipped: false };
    })
    .catch((error) => {
      const summary = sanitizeErrorSummary(error);
      console.warn(`[courier] ${label} failed:`, summary);
      recordRunOutcome(startedAt, null, summary, isKick);
      return { report: null, error: summary, skipped: false };
    })
    .finally(() => {
      clear(gate);
    });
  entry.promise = entry.outcomePromise.then((outcome) => outcome.report);
  return entry;
}

function startTickFlight(options = {}) {
  const opts = options ?? {};
  if (flight && Date.now() - flight.startedAt >= ABANDONED_AFTER_MS) flight = null;
  if (flight && flight.share) return flight;
  if (flight) {
    return {
      promise: Promise.resolve(null),
      outcomePromise: Promise.resolve({ report: null, error: null, skipped: true }),
    };
  }
  flight = beginFlight(opts, "the run", (gate) => {
    if (flight?.gate === gate) flight = null;
  }, false);
  return flight;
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
  return startTickFlight(options).promise;
}

function startKickFlight(options = {}) {
  const opts = options ?? {};
  const topic = typeof opts.topic === "string" ? opts.topic.trim() : "";
  const from = typeof opts.from === "string" ? opts.from.trim() : "";
  if (!topic) {
    return {
      promise: Promise.resolve(null),
      outcomePromise: Promise.resolve({ report: null, error: null, skipped: true }),
    };
  }
  const fromKey = from || "*";
  let active = kicking.get(fromKey)?.get(topic);
  if (active && Date.now() - active.startedAt >= ABANDONED_AFTER_MS) {
    const byTopic = kicking.get(fromKey);
    byTopic.delete(topic);
    if (byTopic.size === 0) kicking.delete(fromKey);
    active = undefined;
  }
  if (active && active.share) return active;
  if (active) {
    return {
      promise: Promise.resolve(null),
      outcomePromise: Promise.resolve({ report: null, error: null, skipped: true }),
    };
  }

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
  }, true);
  let byTopic = kicking.get(fromKey);
  if (!byTopic) {
    byTopic = new Map();
    kicking.set(fromKey, byTopic);
  }
  byTopic.set(topic, entry);
  return entry;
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
  return startKickFlight(options).promise;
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

/**
 * Starts a local Node interval runner that periodically invokes `courierTick`
 * (or `courierKick` when `kick: true` and `topic` are set) with overlap
 * protection (`inFlight` guard), `.unref()` support so Node processes exit
 * cleanly, error isolation, and graceful `stop()`.
 */
export function startCourierRunner(options = {}) {
  const opts = options ?? {};
  const intervalMs = normalizeIntervalMs(opts.intervalMs);
  const shouldUnref = opts.unref !== false;
  const immediate = opts.immediate === true;
  const { intervalMs: _intervalMs, unref: _unref, immediate: _immediate, ...runOptions } = opts;
  const useKick = opts.kick === true && typeof opts.topic === "string" && opts.topic.trim().length > 0;

  let stopped = false;
  let inFlightPromise = null;
  let tickCount = 0;
  let lastTickAt = null;
  let lastSuccessAt = null;
  let lastDurationMs = null;
  let lastError = null;
  let lastReport = null;
  let consecutiveFailures = 0;
  let timer = null;

  const runOnce = () => {
    if (stopped || inFlightPromise) return Promise.resolve(null);
    const startedAt = Date.now();
    const promise = (async () => {
      try {
        const outcome = useKick ? await startKickFlight(runOptions).outcomePromise : await startTickFlight(runOptions).outcomePromise;
        if (outcome.skipped) return null;
        const finishedAt = Date.now();
        tickCount += 1;
        lastTickAt = new Date(finishedAt).toISOString();
        lastDurationMs = Math.max(0, finishedAt - startedAt);
        if (outcome.report) {
          lastReport = summarizeReport(outcome.report);
          if (outcome.error) {
            lastError = outcome.error;
            consecutiveFailures += 1;
          } else {
            lastError = null;
            lastSuccessAt = lastTickAt;
            consecutiveFailures = 0;
          }
        } else {
          lastReport = null;
          lastError = outcome.error ?? "Run failed";
          consecutiveFailures += 1;
        }
        return outcome.report;
      } catch (error) {
        const finishedAt = Date.now();
        tickCount += 1;
        lastTickAt = new Date(finishedAt).toISOString();
        lastDurationMs = Math.max(0, finishedAt - startedAt);
        lastReport = null;
        lastError = sanitizeErrorSummary(error);
        consecutiveFailures += 1;
        return null;
      } finally {
        if (inFlightPromise === promise) inFlightPromise = null;
      }
    })();
    inFlightPromise = promise;
    return promise;
  };

  timer = setInterval(() => {
    void runOnce();
  }, intervalMs);
  if (shouldUnref && typeof timer?.unref === "function") timer.unref();
  if (immediate) void runOnce();

  return {
    get running() {
      return !stopped;
    },
    get inFlight() {
      return inFlightPromise !== null;
    },
    get intervalMs() {
      return intervalMs;
    },
    tick: runOnce,
    health() {
      const status = lastError !== null || consecutiveFailures > 0
        ? "unhealthy"
        : lastReport?.unfinished
          ? "degraded"
          : "healthy";
      return {
        status,
        running: !stopped,
        stopped,
        inFlight: inFlightPromise !== null,
        intervalMs,
        tickCount,
        lastTickAt,
        lastSuccessAt,
        lastDurationMs,
        lastError,
        consecutiveFailures,
        lastReport,
      };
    },
    async stop() {
      if (!stopped) {
        stopped = true;
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
      }
      if (inFlightPromise) await inFlightPromise;
    },
  };
}

/**
 * Returns a programmatic store-wide courier health snapshot combining runner/tick
 * timing and error state with live door, wiring, backlog, and blocked-lane
 * inspection (when `runtime`, `withEmDashRuntime`, or `inspectRuntime: true` is
 * given). Never exposes raw payloads, secrets, or PII, and never rejects.
 */
export async function courierHealth(options = {}) {
  const opts = options ?? {};
  const runnerHealth = typeof opts.runner?.health === "function" ? opts.runner.health() : null;
  const base = runnerHealth ?? storeState;
  const now = Date.now();
  const checkedAt = new Date(now).toISOString();

  let runtimeReport = null;
  let inspectError = null;
  const hasRuntime = opts.runtime != null;
  const hasWrapper = typeof opts.withEmDashRuntime === "function";

  if (hasRuntime || hasWrapper || opts.inspectRuntime === true) {
    try {
      if (hasRuntime) {
        runtimeReport = await inspectCourierHealth(opts.runtime, opts);
      } else {
        const withRuntime = hasWrapper ? opts.withEmDashRuntime : (await import("emdash/middleware")).withEmDashRuntime;
        runtimeReport = await withRuntime((runtime) => inspectCourierHealth(runtime, opts));
      }
    } catch (error) {
      inspectError = sanitizeErrorSummary(error);
    }
  }

  const lastError = inspectError ?? base.lastError ?? null;
  const stale = typeof opts.staleAfterMs === "number" &&
    Number.isFinite(opts.staleAfterMs) &&
    opts.staleAfterMs > 0 &&
    base.lastTickAt !== null &&
    now - Date.parse(base.lastTickAt) > opts.staleAfterMs;

  const problems = runtimeReport ? runtimeReport.problems : [];
  const wiring = runtimeReport ? runtimeReport.wiring : [];
  const lanes = runtimeReport ? runtimeReport.lanes : [];
  const doors = runtimeReport ? runtimeReport.doors : null;
  const pending = runtimeReport ? runtimeReport.pending : null;
  const blocked = runtimeReport ? runtimeReport.blocked : null;

  const hasFailures =
    lastError !== null ||
    base.consecutiveFailures > 0 ||
    (runtimeReport !== null && runtimeReport.status === "unhealthy");
  const hasDegradation =
    stale ||
    (runtimeReport !== null && runtimeReport.status === "degraded") ||
    (runtimeReport === null && base.lastReport?.unfinished === true);

  const status = hasFailures ? "unhealthy" : hasDegradation ? "degraded" : "healthy";

  const storeInFlight = flight !== null && now - flight.startedAt < ABANDONED_AFTER_MS;

  return {
    status,
    checkedAt,
    inFlight: runnerHealth ? runnerHealth.inFlight : storeInFlight,
    tickCount: base.tickCount,
    lastTickAt: base.lastTickAt,
    lastSuccessAt: base.lastSuccessAt,
    lastDurationMs: base.lastDurationMs,
    lastError,
    consecutiveFailures: base.consecutiveFailures,
    lastReport: base.lastReport,
    doors,
    pending,
    blocked,
    problems,
    wiring,
    lanes,
  };
}
