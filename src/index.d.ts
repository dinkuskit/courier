export declare const COURIER_VERSION: 1;
export declare const OUTBOX_ROUTE: "courier/outbox";
export declare const INBOX_ROUTE: "courier/inbox";
export declare const SAFE_DEFAULT_DELIVER_ITEMS: 3;
export declare const COURIER_CAPABILITIES: readonly ["pre-split-v1", "ack-prefix-v1"];

export interface CourierLimits {
  itemsPerHandoff: number;
  maxItemsPerHandoff: number;
  handoffsPerRun: number;
  wantsPerReceiver: number;
  idLength: number;
  nameLength: number;
  bookmarkLength: number;
  itemBytes: number;
  /** Optional ceiling on items per outgoing delivery envelope. */
  deliverItemsPerHandoff?: number;
}
export declare const DEFAULT_LIMITS: Readonly<CourierLimits>;

/** One item of news. `id` is unique per sender and topic; a receiver ignores an id it has. */
export interface CourierItem {
  id: string;
  /** When it happened, as an ISO 8601 time. */
  at: string;
  data: Record<string, unknown>;
}

export interface CourierProblem {
  plugin: string;
  code: string;
  route?: string;
  from?: string;
  topic?: string;
}

/** One fault in the store's `senders` map; `plugin` is the exact plugin id. */
export type SenderProblem =
  /** `senders[from]` names `plugin`, which has no installed outbox. */
  | { code: "SENDER_NOT_MOUNTED"; plugin: string; from: string }
  /** `plugin` is an installed outbox with an opaque Registry id that nothing names. */
  | { code: "SENDER_UNMAPPED"; plugin: string };

export interface CourierReport {
  receivers: number;
  handoffs: number;
  delivered: number;
  /** True when news is still waiting: the run hit its limit, a sender stalled, or a cursor write was refused while more news remained. */
  unfinished: boolean;
  problems: CourierProblem[];
  /**
   * What `checkSenders` finds wrong with the store's `senders` map, for an admin notice. Always empty on a kick.
   * `SENDER_UNMAPPED` is listed only when a receiver's sender was also `SENDER_MISSING` in this run.
   */
  wiring: SenderProblem[];
}

/** The part of EmDash's runtime the courier uses. */
export interface CourierRuntime {
  configuredPlugins?: ReadonlyArray<{ id: string }>;
  sandboxedPlugins?: { keys(): Iterable<string> };
  sandboxedPluginEntries?: ReadonlyArray<{ id: string }>;
  /** EmDash's Kysely database, used read-only for `_plugin_state.registry_slug` resolution. */
  db?: { selectFrom?(table: never): unknown };
  getPluginRouteMeta(pluginId: string, path: string): { public?: boolean; methods?: readonly string[] } | null;
  handlePluginApiRoute(
    pluginId: string,
    method: string,
    path: string,
    request: Request,
  ): Promise<{ success: boolean; data?: unknown; error?: { code?: string; message?: string } }>;
}

export interface CourierOptions {
  /** Lower limits for this run; each is capped at its locked value in `DEFAULT_LIMITS`. */
  limits?: Partial<CourierLimits>;
  /** Optional explicit mapping from a requested sender name (`want.from`) to an installed outbox plugin id. */
  senders?: Readonly<Record<string, string>>;
  /** Optional sender filter for targeted kicks. */
  from?: string;
  /** Optional topic filter for targeted kicks. */
  topic?: string;
  /** Marks a targeted best-effort kick so inboxes do not treat it as a scheduled timer visit. */
  kick?: boolean;
}

export type CourierHealthStatus = "healthy" | "degraded" | "unhealthy";

export interface CourierLaneHealth {
  receiver: string;
  from: string;
  sender: string | null;
  topic: string;
  state: "idle" | "pending" | "blocked" | "stalled" | "error";
  pending: number;
  more: boolean;
  retryAt?: string;
  code?: string;
}

export interface CourierHealthSnapshot {
  status: CourierHealthStatus;
  checkedAt: string;
  doors: {
    outboxes: number;
    inboxes: number;
  };
  pending: {
    items: number;
    lanes: number;
    more: boolean;
  };
  blocked: {
    lanes: number;
  };
  problems: CourierProblem[];
  wiring: SenderProblem[];
  lanes: CourierLaneHealth[];
}

export interface CourierHealthOptions extends Pick<CourierOptions, "limits" | "senders"> {
  /** Whether to probe installed outboxes for pending item counts (default `true`). */
  probeOutboxes?: boolean;
}

export declare function installedPluginIds(runtime: CourierRuntime): string[];
export declare function findDoors(
  runtime: CourierRuntime,
  ids?: string[],
): { outboxes: string[]; inboxes: string[]; problems: CourierProblem[] };
/** Checks `options.senders` against the installed outboxes. An empty list means the wiring is sound. */
export declare function checkSenders(
  runtime: CourierRuntime,
  options?: Pick<CourierOptions, "senders">,
): Promise<SenderProblem[]>;
/** Inspects doors, wiring, backed-off lanes, and pending backlog without delivering or exposing payloads/PII. */
export declare function inspectCourierHealth(
  runtime: CourierRuntime,
  options?: CourierHealthOptions,
): Promise<CourierHealthSnapshot>;
export declare function runCourier(runtime: CourierRuntime, options?: CourierOptions): Promise<CourierReport>;
