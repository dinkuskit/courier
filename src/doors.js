/**
 * Courier doors for a plugin: small helpers a plugin bundles to offer
 * `courier/outbox` and `courier/inbox` without writing the guard and the
 * bookmark bookkeeping itself. Works for sandboxed (Registry) plugins, whose
 * route handlers take `(routeCtx, ctx)`, and for trusted plugins, whose
 * handlers take one merged `ctx`.
 *
 * Every door refuses a call that carries a person. EmDash lets a request from
 * outside reach a private route only for a signed-in person with the route's
 * permission, and every API token belongs to a person; the courier calls from
 * the store's own code with no person. So "no person" means "the courier".
 */

export const COURIER_VERSION = 1;
export const OUTBOX_ROUTE = "courier/outbox";
export const INBOX_ROUTE = "courier/inbox";
export const INBOX_STATE_KEY = "courier:state";

/** Items in one handoff: 50 unless the receiver asks for another number, and never more than 100. */
const DEFAULT_ITEMS = 50;
const MAX_ITEMS = 100;
const MAX_WANTS = 20;
const LAST_VISIT_KEY = "courier:last-visit";
const BOOKMARK_PREFIX = "courier:after:";
/** A run is due every minute; five quiet minutes means the courier is late. */
const LATE_AFTER_MS = 5 * 60_000;
/** Idle runs refresh `lastVisit` every 4 minutes (inside the 5-minute late window) to spare D1 writes. */
const VISIT_REFRESH_MS = 4 * 60_000;
/** Option B per-lane retry backoff: 1m -> 2m -> 5m -> 15m -> 60m. */
const BACKOFF_MS = [60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
const CAS_ATTEMPTS = 3;

/**
 * A refusal whose message starts with its code. EmDash's sandbox passes only
 * the message across, as ROUTE_ERROR, so the courier reads the code from there.
 *
 * EmDash (1.4+) knows a PluginRouteError by its shape: an Error named
 * "PluginRouteError" with a string code and a number status. Building one by
 * shape keeps `emdash` out of a Registry bundle, which would otherwise carry
 * about 12 KB of EmDash's own code along with the class.
 */
function refuse(code, words, status) {
  const error = new Error(`${code}: ${words}`);
  error.name = "PluginRouteError";
  return Object.assign(error, { code, status });
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parts(first, second) {
  return second ? { route: first, ctx: second } : { route: first, ctx: first };
}

function onlyTheCourier(route) {
  if (route.user) throw refuse("COURIER_ONLY", "Only the store's courier may use this door.", 403);
  const input = route.input;
  if (!isRecord(input) || input.courier !== COURIER_VERSION || typeof input.op !== "string") {
    throw refuse("BAD_COURIER_REQUEST", "This is not a courier request.", 400);
  }
  return input;
}

const laneKey = (from, topic) => `${encodeURIComponent(from)}:${encodeURIComponent(topic)}`;

function normalizeWants(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const want of list) {
    if (!isRecord(want) || typeof want.from !== "string" || !want.from || typeof want.topic !== "string" || !want.topic) continue;
    const key = `${want.from}\u0000${want.topic}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const limit = Number.isInteger(want.limit) ? Math.min(Math.max(want.limit, 1), MAX_ITEMS) : DEFAULT_ITEMS;
    out.push({ from: want.from, topic: want.topic, limit });
    if (out.length >= MAX_WANTS) break;
  }
  return out;
}

function parseState(raw) {
  const record = isRecord(raw) ? raw : {};
  const lastVisit = typeof record.lastVisit === "string" && !Number.isNaN(Date.parse(record.lastVisit)) ? record.lastVisit : null;
  const after = {};
  if (isRecord(record.after)) {
    for (const [k, v] of Object.entries(record.after)) {
      if (k !== "__proto__" && typeof v === "string") after[k] = v;
    }
  }
  const blocked = {};
  if (isRecord(record.blocked)) {
    for (const [k, v] of Object.entries(record.blocked)) {
      if (
        k !== "__proto__" &&
        isRecord(v) &&
        typeof v.from === "string" &&
        typeof v.topic === "string" &&
        (v.after === null || typeof v.after === "string") &&
        Number.isInteger(v.failures) &&
        v.failures > 0 &&
        typeof v.retryAt === "string" &&
        !Number.isNaN(Date.parse(v.retryAt))
      ) {
        blocked[k] = {
          from: v.from,
          topic: v.topic,
          after: v.after,
          failures: v.failures,
          retryAt: v.retryAt,
          error: typeof v.error === "string" ? v.error : "",
        };
      }
    }
  }
  return { lastVisit, after, blocked };
}

async function loadState(ctx, migrationWants, forceLegacyCheck) {
  const snap = await ctx.kv.getVersioned(INBOX_STATE_KEY);
  if (snap !== null) return { state: parseState(snap.value), revision: snap.revision, migrated: false };
  const state = { lastVisit: null, after: {}, blocked: {} };
  const legacyVisit = await ctx.kv.get(LAST_VISIT_KEY);
  if (typeof legacyVisit === "string" && !Number.isNaN(Date.parse(legacyVisit))) state.lastVisit = legacyVisit;
  if (state.lastVisit !== null || forceLegacyCheck) {
    for (const want of migrationWants) {
      if (want.from === "*") continue;
      const legacy = await ctx.kv.get(`${BOOKMARK_PREFIX}${laneKey(want.from, want.topic)}`);
      if (typeof legacy === "string") state.after[laneKey(want.from, want.topic)] = legacy;
    }
  }
  return { state, revision: null, migrated: true };
}

async function commitLaneState(ctx, loaded, migrationPair, key, after, apply) {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
    const base = attempt === 0 ? loaded : await loadState(ctx, migrationPair, true);
    const cur = Object.hasOwn(base.state.after, key) ? base.state.after[key] : null;
    if (cur !== after) return false;
    if ((await ctx.kv.compareAndSet(INBOX_STATE_KEY, base.revision, apply(base.state))).applied) return true;
  }
  return false;
}

const door = (handler) => ({ public: false, permission: "plugins:manage", methods: ["POST"], handler });

/**
 * The `courier/outbox` route. `topics` maps a topic name to a reader:
 * `({ after, limit }, ctx) => ({ items: [{ id, at, data }], next, more })`.
 * `after` is the receiver's bookmark (null the first time); `next` is the
 * bookmark after the last item given. Items must be safe to give again.
 */
export function outboxDoor(topics) {
  return door(async (first, second) => {
    const { route, ctx } = parts(first, second);
    const input = onlyTheCourier(route);
    if (input.op !== "since" || typeof input.topic !== "string") {
      throw refuse("BAD_COURIER_REQUEST", "An outbox only answers \"since\".", 400);
    }
    const read = Object.hasOwn(topics, input.topic) ? topics[input.topic] : undefined;
    if (typeof read !== "function") throw refuse("UNKNOWN_TOPIC", "This plugin does not send that topic.", 404);
    const after = typeof input.after === "string" ? input.after : null;
    const asked = Number.isInteger(input.limit) ? input.limit : DEFAULT_ITEMS;
    const limit = Math.min(Math.max(asked, 1), MAX_ITEMS);
    const batch = (await read({ after, limit }, ctx)) ?? {};
    // Never cut a reader's answer short: its bookmark would then pass items nobody was given.
    if (!Array.isArray(batch.items) || batch.items.length > limit) {
      throw refuse("BAD_BATCH", `The topic's reader must answer a list of at most ${limit} items.`, 500);
    }
    const next = batch.next === undefined ? after : batch.next;
    return { courier: COURIER_VERSION, items: batch.items, next, more: batch.more === true };
  });
}

/**
 * The `courier/inbox` route.
 *
 * - `wants`: the topics this plugin listens to, as `[{ from, topic }]` (`from`
 *   may be `"*"` for any sender of `topic`), or a function of `ctx` returning
 *   them. Bookmarks, per-lane retry backoff, and `lastVisit` live in one KV
 *   JSON record (`courier:state`).
 * - `deliver({ from, topic, items }, ctx)`: saves the items. It must ignore an
 *   item id it already has. The door checks `wants` membership and bookmark
 *   freshness before calling `deliver`, moves the bookmark only forward, and
 *   backs off only that `(from, topic)` lane if `deliver` throws.
 */
export function inboxDoor({ wants, deliver }) {
  return door(async (first, second) => {
    const { route, ctx } = parts(first, second);
    const input = onlyTheCourier(route);
    if (input.op === "wants") {
      const now = Date.now();
      const list = normalizeWants(typeof wants === "function" ? await wants(ctx) : wants);
      const loaded = await loadState(ctx, list, false);
      const { state } = loaded;
      if (input.kick === true) {
        if (loaded.migrated && (state.lastVisit !== null || Object.keys(state.after).length > 0)) {
          await ctx.kv.compareAndSet(INBOX_STATE_KEY, loaded.revision, state);
        }
      } else if (loaded.migrated || !state.lastVisit || now - Date.parse(state.lastVisit) >= VISIT_REFRESH_MS) {
        const updated = { ...state, lastVisit: new Date(now).toISOString() };
        if ((await ctx.kv.compareAndSet(INBOX_STATE_KEY, loaded.revision, updated)).applied) {
          state.lastVisit = updated.lastVisit;
        }
      }
      const answer = [];
      for (const want of list) {
        if (want.from === "*") {
          const suffix = `:${encodeURIComponent(want.topic)}`;
          const cursors = {};
          let hasCursors = false;
          for (const [k, v] of Object.entries(state.after)) {
            const sep = k.indexOf(":");
            if (sep <= 0 || k.slice(sep) !== suffix) continue;
            try {
              const sender = decodeURIComponent(k.slice(0, sep));
              if (sender && sender !== "__proto__") {
                cursors[sender] = v;
                hasCursors = true;
              }
            } catch {
              // Ignore a malformed manual KV key rather than failing `wants`.
            }
          }
          const blocked = [];
          for (const entry of Object.values(state.blocked)) {
            if (entry.topic === want.topic && Date.parse(entry.retryAt) > now) blocked.push(entry.from);
          }
          const item = { from: "*", topic: want.topic, after: null, limit: want.limit };
          if (hasCursors) item.cursors = cursors;
          if (blocked.length > 0) item.blocked = blocked;
          answer.push(item);
        } else {
          const key = laneKey(want.from, want.topic);
          const after = Object.hasOwn(state.after, key) ? state.after[key] : null;
          const item = { from: want.from, topic: want.topic, after, limit: want.limit };
          const block = Object.hasOwn(state.blocked, key) ? state.blocked[key] : null;
          if (block && Date.parse(block.retryAt) > now) item.retryAt = block.retryAt;
          answer.push(item);
        }
      }
      return { courier: COURIER_VERSION, wants: answer };
    }
    if (input.op === "deliver") {
      const { from, topic, items } = input;
      if (
        typeof from !== "string" ||
        !from ||
        from === "*" ||
        typeof topic !== "string" ||
        !topic ||
        !Array.isArray(items) ||
        items.length > MAX_ITEMS ||
        (input.after !== undefined && input.after !== null && typeof input.after !== "string") ||
        (input.next !== undefined && input.next !== null && typeof input.next !== "string")
      ) {
        throw refuse("BAD_COURIER_REQUEST", "A delivery needs from, topic and at most 100 items.", 400);
      }
      const after = typeof input.after === "string" ? input.after : null;
      const next = typeof input.next === "string" ? input.next : null;

      const declared = normalizeWants(typeof wants === "function" ? await wants(ctx) : wants);
      if (!declared.some((w) => w.topic === topic && (w.from === from || w.from === "*"))) {
        throw refuse("UNWANTED_TOPIC", "This inbox did not ask for that sender and topic.", 400);
      }

      const key = laneKey(from, topic);
      const migrationWants = declared.some((w) => w.from === from && w.topic === topic)
        ? declared
        : [...declared, { from, topic, limit: DEFAULT_ITEMS }];
      const loaded = await loadState(ctx, migrationWants, true);
      const current = Object.hasOwn(loaded.state.after, key) ? loaded.state.after[key] : null;
      // Check bookmark freshness before running `deliver` side effects.
      if (current !== after) return { courier: COURIER_VERSION, saved: 0, moved: false };

      let saved = 0;
      try {
        saved = Number(await deliver({ from, topic, items }, ctx)) || 0;
      } catch (error) {
        const now = Date.now();
        const reason = (error instanceof Error ? error.message : String(error ?? "Delivery failed")).slice(0, 200);
        await commitLaneState(ctx, loaded, migrationWants, key, after, (state) => {
          const prev = Object.hasOwn(state.blocked, key) ? state.blocked[key] : null;
          const failures = prev && prev.after === after ? prev.failures + 1 : 1;
          const delay = BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)];
          return {
            lastVisit: state.lastVisit,
            after: { ...state.after },
            blocked: {
              ...state.blocked,
              [key]: { from, topic, after, failures, retryAt: new Date(now + delay).toISOString(), error: reason },
            },
          };
        });
        throw refuse("DELIVERY_FAILED", reason || "The inbox failed to save the batch.", 500);
      }

      const shouldMove = next !== null && next !== after;
      const hadBlocked = Object.hasOwn(loaded.state.blocked, key);
      let moved = false;
      if (shouldMove || hadBlocked || loaded.migrated) {
        const applied = await commitLaneState(ctx, loaded, migrationWants, key, after, (state) => {
          const nextAfter = { ...state.after };
          if (shouldMove) {
            delete nextAfter[key];
            nextAfter[key] = next;
          }
          const nextBlocked = { ...state.blocked };
          delete nextBlocked[key];
          return { lastVisit: state.lastVisit, after: nextAfter, blocked: nextBlocked };
        });
        moved = shouldMove && applied;
      }
      return { courier: COURIER_VERSION, saved, moved };
    }
    throw refuse("BAD_COURIER_REQUEST", "An inbox answers \"wants\" and \"deliver\".", 400);
  });
}

/**
 * Whether the courier is visiting this plugin, or a lane is backed off, for its
 * admin page: `{ state: "visiting" | "late" | "missing" | "blocked", lastVisit, blocked }`.
 */
export async function courierStatus(ctx, now = Date.now()) {
  const raw = await ctx.kv.get(INBOX_STATE_KEY);
  if (raw !== null) {
    const state = parseState(raw);
    const blocked = Object.values(state.blocked);
    if (blocked.length > 0) return { state: "blocked", lastVisit: state.lastVisit, blocked };
    if (!state.lastVisit) return { state: "missing", lastVisit: null, blocked: [] };
    return {
      state: now - Date.parse(state.lastVisit) > LATE_AFTER_MS ? "late" : "visiting",
      lastVisit: state.lastVisit,
      blocked: [],
    };
  }
  const lastVisit = await ctx.kv.get(LAST_VISIT_KEY);
  if (typeof lastVisit !== "string" || Number.isNaN(Date.parse(lastVisit))) {
    return { state: "missing", lastVisit: null, blocked: [] };
  }
  return {
    state: now - Date.parse(lastVisit) > LATE_AFTER_MS ? "late" : "visiting",
    lastVisit,
    blocked: [],
  };
}
