import type { CourierOptions, CourierReport, CourierRuntime } from "./index.js";

export interface StoreCourierOptions extends CourierOptions {
  /** For tests: stands in for `withEmDashRuntime` from "emdash/middleware". */
  withEmDashRuntime?: <T>(run: (runtime: CourierRuntime) => T | Promise<T>) => Promise<T>;
}

export interface CourierKickOptions extends StoreCourierOptions {
  /** Sender plugin id / Registry slug, or `"*"` (default) for any sender of `topic`. */
  from?: string;
  /** The topic that just produced news, from a sender that gives it out at once. */
  topic: string;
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
