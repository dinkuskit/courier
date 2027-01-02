import type {
  CourierHealthOptions,
  CourierHealthStatus,
  CourierLaneHealth,
  CourierOptions,
  CourierProblem,
  CourierReport,
  CourierRuntime,
  SenderProblem,
} from "./index.js";

export interface StoreCourierOptions extends CourierOptions {
  /** Pass `withEmDashRuntime` from "emdash/middleware" in Astro server code, or a stand-in for tests. */
  withEmDashRuntime?: <T>(run: (runtime: CourierRuntime) => T | Promise<T>) => Promise<T>;
}

export interface CourierKickOptions extends StoreCourierOptions {
  /** Sender plugin id / Registry slug, or `"*"` (default) for any sender of `topic`. */
  from?: string;
  /** The topic that just produced news, from a sender that gives it out at once. */
  topic: string;
}

export interface CourierRunnerOptions extends StoreCourierOptions {
  /** Tick interval in milliseconds, bounded to [50, 3_600_000] (default 60_000). */
  intervalMs?: number;
  /** Call `.unref()` on the interval timer so Node processes exit cleanly (default `true`). */
  unref?: boolean;
  /** Run one tick immediately on start in addition to the interval (default `false`). */
  immediate?: boolean;
}

export interface CourierReportSummary {
  receivers: number;
  handoffs: number;
  delivered: number;
  unfinished: boolean;
  problems: number;
  wiring: number;
}

export interface CourierRunnerHealth {
  status: CourierHealthStatus;
  running: boolean;
  stopped: boolean;
  inFlight: boolean;
  intervalMs: number;
  tickCount: number;
  lastTickAt: string | null;
  lastSuccessAt: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  lastReport: CourierReportSummary | null;
}

export interface CourierRunner {
  readonly running: boolean;
  readonly inFlight: boolean;
  readonly intervalMs: number;
  tick(): Promise<CourierReport | null>;
  health(): CourierRunnerHealth;
  stop(): Promise<void>;
}

export interface CourierHealthCheckOptions extends StoreCourierOptions, CourierHealthOptions {
  /** Optional runner handle whose tick timing and failure counts should be folded into the snapshot. */
  runner?: Pick<CourierRunner, "health">;
  /** Optional direct runtime instance to inspect instead of calling `withEmDashRuntime`. */
  runtime?: CourierRuntime;
  /** Set `true` to load `emdash/middleware` when neither `runtime` nor `withEmDashRuntime` is passed. */
  inspectRuntime?: boolean;
  /** Optional age threshold in ms after which `lastTickAt` marks the snapshot `"degraded"`. */
  staleAfterMs?: number;
}

export interface CourierStoreHealth {
  status: CourierHealthStatus;
  checkedAt: string;
  inFlight: boolean;
  tickCount: number;
  lastTickAt: string | null;
  lastSuccessAt: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  lastReport: CourierReportSummary | null;
  doors: { outboxes: number; inboxes: number } | null;
  pending: { items: number; lanes: number; more: boolean } | null;
  blocked: { lanes: number } | null;
  problems: CourierProblem[];
  wiring: SenderProblem[];
  lanes: CourierLaneHealth[];
}

/**
 * One courier run. Calls made before this one yields share that run. A later
 * call does not receive the in-flight promise, and a run still unsettled after
 * a minute is abandoned. Never rejects.
 */
export declare function courierTick(options?: StoreCourierOptions): Promise<CourierReport | null>;

/** Best-effort immediate delivery for one emitted topic; meant for `ctx.waitUntil(...)`. Never rejects. */
export declare function courierKick(options: CourierKickOptions): Promise<CourierReport | null>;

/**
 * A Worker `scheduled()` handler for the store's once-a-minute timer.
 * An overlapping minute does not adopt the in-flight promise.
 */
export declare function courierScheduled(
  options?: StoreCourierOptions,
): (controller: unknown, env: unknown, ctx: { waitUntil(promise: Promise<unknown>): void }) => Promise<CourierReport | null>;

/** Starts a local Node interval runner with overlap protection, `.unref()` support, and graceful `stop()`. */
export declare function startCourierRunner(options?: CourierRunnerOptions): CourierRunner;

/** Returns a programmatic store-wide health snapshot without exposing raw payloads, secrets, or PII. */
export declare function courierHealth(options?: CourierHealthCheckOptions): Promise<CourierStoreHealth>;
