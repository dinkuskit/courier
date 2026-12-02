import type { CourierOptions, CourierReport, CourierRuntime } from "./index.js";

export interface StoreCourierOptions extends CourierOptions {
  /** For tests: stands in for `withEmDashRuntime` from "emdash/middleware". */
  withEmDashRuntime?: <T>(run: (runtime: CourierRuntime) => T | Promise<T>) => Promise<T>;
}

export interface CourierKickOptions extends StoreCourierOptions {
  /** Sender plugin id / Registry slug, or `"*"` (default) for any sender of `topic`. */
  from?: string;
  /** The topic that just produced news (for example, `"order.paid"`). */
  topic: string;
}

/** One courier run; a run already going in this process is shared. Never rejects. */
export declare function courierTick(options?: StoreCourierOptions): Promise<CourierReport | null>;

/** Best-effort immediate delivery for one emitted topic; meant for `ctx.waitUntil(...)`. Never rejects. */
export declare function courierKick(options: CourierKickOptions): Promise<CourierReport | null>;

/** A Worker `scheduled()` handler for the store's once-a-minute timer. */
export declare function courierScheduled(
  options?: StoreCourierOptions,
): (controller: unknown, env: unknown, ctx: { waitUntil(promise: Promise<unknown>): void }) => Promise<CourierReport | null>;
