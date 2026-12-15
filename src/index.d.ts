export declare const COURIER_VERSION: 1;
export declare const OUTBOX_ROUTE: "courier/outbox";
export declare const INBOX_ROUTE: "courier/inbox";

export interface CourierLimits {
  itemsPerHandoff: number;
  maxItemsPerHandoff: number;
  handoffsPerRun: number;
  wantsPerReceiver: number;
  idLength: number;
  nameLength: number;
  bookmarkLength: number;
  itemBytes: number;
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

export interface CourierReport {
  receivers: number;
  handoffs: number;
  delivered: number;
  /** True when news is still waiting: the run hit its limit, a sender stalled, or a cursor write was refused while more news remained. */
  unfinished: boolean;
  problems: CourierProblem[];
}

/** The part of EmDash's runtime the courier uses. */
export interface CourierRuntime {
  configuredPlugins?: ReadonlyArray<{ id: string }>;
  sandboxedPlugins?: { keys(): Iterable<string> };
  sandboxedPluginEntries?: ReadonlyArray<{ id: string }>;
  /** EmDash's Kysely database, used read-only for `_plugin_state.registry_slug` resolution. */
  db?: { selectFrom?(table: never): unknown };
  getPluginRouteMeta(pluginId: string, path: string): { public?: boolean; methods?: ReadonlyArray<string> } | null;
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

export declare function installedPluginIds(runtime: CourierRuntime): string[];
export declare function findDoors(
  runtime: CourierRuntime,
  ids?: string[],
): { outboxes: string[]; inboxes: string[]; problems: CourierProblem[] };
export declare function runCourier(runtime: CourierRuntime, options?: CourierOptions): Promise<CourierReport>;
