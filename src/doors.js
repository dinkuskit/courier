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

/** Items in one handoff: 50 unless the receiver asks for another number, and never more than 100. */
const DEFAULT_ITEMS = 50;
const MAX_ITEMS = 100;
const LAST_VISIT_KEY = "courier:last-visit";
const BOOKMARK_PREFIX = "courier:after:";
/** A run is due every minute; five quiet minutes means the courier is late. */
const LATE_AFTER_MS = 5 * 60_000;

/**
 * A refusal whose message starts with its code. EmDash's sandbox passes only
 * the message across, as ROUTE_ERROR, so the courier reads the code from there.
 *
 * EmDash (1.4 and 1.5) knows a PluginRouteError by its shape: an Error named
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

function bookmarkKey(from, topic) {
  return `${BOOKMARK_PREFIX}${encodeURIComponent(from)}:${encodeURIComponent(topic)}`;
}

/** A stored cursor. Older rows are a plain string; newer rows also name the outbox they belong to. */
function readStoredBookmark(value) {
  if (typeof value === "string") return { mark: value, sender: null };
  if (isRecord(value) && typeof value.mark === "string" && typeof value.sender === "string" && value.sender.length > 0) {
    return { mark: value.mark, sender: value.sender };
  }
  return { mark: null, sender: null };
}

function carriedRevision(input) {
  if (!Object.hasOwn(input, "revision")) return undefined;
  if (input.revision === null) return null;
  if (typeof input.revision === "string" && input.revision.length > 0) return input.revision;
  return undefined;
}

function claimedSender(input) {
  return typeof input.sender === "string" && input.sender.length > 0 ? input.sender : null;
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
 * - `wants`: the topics this plugin listens to, as `[{ from, topic }]`, or a
 *   function of `ctx` returning them. The door adds each one's bookmark.
 * - `deliver({ from, topic, items }, ctx)`: saves the items. It must ignore an
 *   item id it already has. The door moves the bookmark only after it returns,
 *   and only from the bookmark the batch was asked from. The compare-and-set
 *   expects the revision the request carried, or, when the request has none,
 *   the revision read before `deliver` runs.
 */
export function inboxDoor({ wants, deliver }) {
  return door(async (first, second) => {
    const { route, ctx } = parts(first, second);
    const input = onlyTheCourier(route);
    if (input.op === "wants") {
      await ctx.kv.set(LAST_VISIT_KEY, new Date().toISOString());
      const list = typeof wants === "function" ? await wants(ctx) : wants;
      const answer = [];
      for (const want of Array.isArray(list) ? list : []) {
        if (!isRecord(want) || typeof want.from !== "string" || typeof want.topic !== "string") continue;
        const versioned = await ctx.kv.getVersioned(bookmarkKey(want.from, want.topic));
        const stored = readStoredBookmark(versioned?.value);
        const limit = Number.isInteger(want.limit) ? Math.min(Math.max(want.limit, 1), MAX_ITEMS) : DEFAULT_ITEMS;
        answer.push({
          from: want.from,
          topic: want.topic,
          after: stored.mark,
          sender: stored.sender,
          revision: versioned?.revision ?? null,
          limit,
        });
      }
      return { courier: COURIER_VERSION, wants: answer };
    }
    if (input.op === "deliver") {
      const { from, topic, items } = input;
      const after = typeof input.after === "string" ? input.after : null;
      const next = typeof input.next === "string" ? input.next : null;
      if (typeof from !== "string" || typeof topic !== "string" || !Array.isArray(items) || items.length > MAX_ITEMS) {
        throw refuse("BAD_COURIER_REQUEST", "A delivery needs from, topic and at most 100 items.", 400);
      }
      const key = bookmarkKey(from, topic);
      const claimed = claimedSender(input);
      const carried = carriedRevision(input);
      // Record which outbox a pre-upgrade string cursor belongs to, without moving it.
      if (claimed && items.length === 0 && next === after && after !== null) {
        const live = await ctx.kv.getVersioned(key);
        const stored = readStoredBookmark(live?.value);
        const liveRevision = live?.revision ?? null;
        if (stored.mark !== after || (stored.sender !== null && stored.sender !== claimed)) {
          return { courier: COURIER_VERSION, saved: 0, moved: false, bound: false };
        }
        if (stored.sender === claimed) {
          return { courier: COURIER_VERSION, saved: 0, moved: false, bound: true, revision: liveRevision };
        }
        if (carried !== undefined && liveRevision !== carried) {
          return { courier: COURIER_VERSION, saved: 0, moved: false, bound: false };
        }
        const boundWrite = await ctx.kv.compareAndSet(key, carried !== undefined ? carried : liveRevision, { mark: after, sender: claimed });
        return {
          courier: COURIER_VERSION,
          saved: 0,
          moved: false,
          bound: boundWrite.applied === true,
          ...(boundWrite.applied === true && typeof boundWrite.revision === "string" ? { revision: boundWrite.revision } : {}),
        };
      }
      // A legacy delivery carries no revision. Sample the row before `deliver`
      // awaits and expect that revision afterwards. Sampling after `deliver`
      // returns lets a cursor that changed and changed back look current.
      const sampled = carried === undefined ? await ctx.kv.getVersioned(key) : undefined;
      const saved = Number(await deliver({ from, topic, items }, ctx)) || 0;
      const live = await ctx.kv.getVersioned(key);
      const stored = readStoredBookmark(live?.value);
      const liveRevision = live?.revision ?? null;
      const expected = carried !== undefined ? carried : (sampled?.revision ?? null);
      if (liveRevision !== expected) {
        return { courier: COURIER_VERSION, saved, moved: false };
      }
      const rebound = claimed !== null && stored.sender !== null && stored.sender !== claimed;
      let moved = false;
      let revision;
      if (rebound) {
        if (after === null && next !== null && next !== after) {
          const wrote = await ctx.kv.compareAndSet(key, expected, { mark: next, sender: claimed });
          moved = wrote.applied === true;
          if (moved && typeof wrote.revision === "string") revision = wrote.revision;
        }
      } else if (next !== null && next !== after && stored.mark === after) {
        const sender = claimed ?? stored.sender;
        const wrote = await ctx.kv.compareAndSet(key, expected, sender ? { mark: next, sender } : next);
        moved = wrote.applied === true;
        if (moved && typeof wrote.revision === "string") revision = wrote.revision;
      }
      return { courier: COURIER_VERSION, saved, moved, ...(typeof revision === "string" ? { revision } : {}) };
    }
    throw refuse("BAD_COURIER_REQUEST", "An inbox answers \"wants\" and \"deliver\".", 400);
  });
}

/**
 * Whether the courier is visiting this plugin, for its admin page:
 * `{ state: "visiting" | "late" | "missing", lastVisit }`.
 */
export async function courierStatus(ctx, now = Date.now()) {
  const lastVisit = await ctx.kv.get(LAST_VISIT_KEY);
  if (typeof lastVisit !== "string" || Number.isNaN(Date.parse(lastVisit))) return { state: "missing", lastVisit: null };
  return { state: now - Date.parse(lastVisit) > LATE_AFTER_MS ? "late" : "visiting", lastVisit };
}
