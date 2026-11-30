import type { CourierOptions, CourierReport, CourierRuntime } from "./index.js";

export interface StoreCourierOptions extends CourierOptions {
  /** For tests: stands in for `withEmDashRuntime` from "emdash/middleware". */
  withEmDashRuntime?: <T>(run: (runtime: CourierRuntime) => T | Promise<T>) => Promise<T>;
}

/**
 * One courier run. Calls made before this one yields share that run. A later
 * call does not receive the in-flight promise, and a run still unsettled after
 * a minute is abandoned. Never rejects.
 */
export declare function courierTick(options?: StoreCourierOptions): Promise<CourierReport | null>;

/**
 * A Worker `scheduled()` handler for the store's once-a-minute timer.
 * An overlapping minute does not adopt the in-flight promise.
 */
export declare function courierScheduled(
  options?: StoreCourierOptions,
): (controller: unknown, env: unknown, ctx: { waitUntil(promise: Promise<unknown>): void }) => Promise<CourierReport | null>;
