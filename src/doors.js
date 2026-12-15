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
const MAX_REVISION_LENGTH = 128;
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

function onlyTheCourier(route, ctx) {
  if (route?.user || ctx?.user) throw refuse("COURIER_ONLY", "Only the store's courier may use this door.", 403);
  const input = isRecord(route) ? route.input : null;
  if (!isRecord(input) || input.courier !== COURIER_VERSION || typeof input.op !== "string") {
    throw refuse("BAD_COURIER_REQUEST", "This is not a courier request.", 400);
  }
  return input;
}

function errorMessage(error) {
  if (error instanceof Error && typeof error.message === "string") return error.message.slice(0, 200);
  if (error === null || error === undefined) return "Delivery failed";
  try {
    return String(error).slice(0, 200);
  } catch {
    return "Delivery failed";
  }
}

const laneKey = (from, topic) => `${encodeURIComponent(from)}:${encodeURIComponent(topic)}`;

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
  if (typeof input.revision === "string" && input.revision.length > 0 && input.revision.length <= MAX_REVISION_LENGTH) {
    return input.revision;
  }
  return undefined;
}

function claimedSender(input) {
  return typeof input.sender === "string" && input.sender.length > 0 ? input.sender : null;
}

function laneRevision(state, key) {
  return Object.hasOwn(state.revisions, key) ? state.revisions[key] : null;
}

function nextLaneRevision(prev) {
  if (typeof prev !== "string" || prev.length === 0) return "1";
  let candidate;
  if (/^\d+$/.test(prev)) {
    candidate = String(BigInt(prev) + 1n);
  } else {
    const match = /^(.*):(\d+)$/.exec(prev);
    if (match) {
      candidate = `${match[1]}:${BigInt(match[2]) + 1n}`;
    } else if (prev.length + 2 <= MAX_REVISION_LENGTH) {
      candidate = `${prev}:1`;
    } else {
      candidate = "1";
    }
  }
  if (candidate.length <= MAX_REVISION_LENGTH && candidate !== prev) return candidate;
  return prev === "1" ? "2" : "1";
}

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
      if (k === "__proto__") continue;
      const parsed = readStoredBookmark(v);
      if (parsed.mark !== null) {
        after[k] = parsed.sender ? { mark: parsed.mark, sender: parsed.sender } : parsed.mark;
      }
    }
  }
  const revisions = {};
  if (isRecord(record.revisions)) {
    for (const [k, v] of Object.entries(record.revisions)) {
      if (k !== "__proto__" && typeof v === "string" && v.length > 0 && v.length <= MAX_REVISION_LENGTH) {
        revisions[k] = v;
      }
    }
  }
  const blocked = {};
  if (isRecord(record.blocked)) {
    for (const [k, v] of Object.entries(record.blocked)) {
      if (
        k !== "__proto__" &&
        isRecord(v) &&
        typeof v.from === "string" &&
        v.from.length > 0 &&
        typeof v.topic === "string" &&
        v.topic.length > 0 &&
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
  return { lastVisit, after, revisions, blocked };
}

async function loadState(ctx, migrationWants, forceLegacyCheck) {
  const snap = await ctx.kv.getVersioned(INBOX_STATE_KEY);
  if (snap != null) return { state: parseState(snap.value), revision: snap.revision, migrated: false };
  const state = { lastVisit: null, after: {}, revisions: {}, blocked: {} };
  const legacyVisit = await ctx.kv.get(LAST_VISIT_KEY);
  if (typeof legacyVisit === "string" && !Number.isNaN(Date.parse(legacyVisit))) state.lastVisit = legacyVisit;
  if (state.lastVisit !== null || forceLegacyCheck) {
    for (const want of migrationWants) {
      if (want.from === "*") continue;
      const key = laneKey(want.from, want.topic);
      const legacy = await ctx.kv.getVersioned(`${BOOKMARK_PREFIX}${key}`);
      const parsed = readStoredBookmark(legacy?.value);
      if (parsed.mark !== null) {
        state.after[key] = parsed.sender ? { mark: parsed.mark, sender: parsed.sender } : parsed.mark;
        if (typeof legacy?.revision === "string" && legacy.revision.length > 0 && legacy.revision.length <= MAX_REVISION_LENGTH) {
          state.revisions[key] = legacy.revision;
        }
      }
    }
  }
  return { state, revision: null, migrated: true };
}

async function commitLaneState(ctx, loaded, migrationPair, key, after, claimed, expectedRev, apply) {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
    const base = attempt === 0 ? loaded : await loadState(ctx, migrationPair, true);
    const curStored = readStoredBookmark(base.state.after[key]);
    const curRev = laneRevision(base.state, key);
    const curRebound = claimed !== null && curStored.sender !== null && curStored.sender !== claimed;
    if (curRev !== expectedRev) return false;
    if (curRebound ? after !== null : curStored.mark !== after) return false;
    if ((await ctx.kv.compareAndSet(INBOX_STATE_KEY, base.revision, apply(base.state, curStored, curRev, curRebound))).applied) {
      return true;
    }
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
    const input = onlyTheCourier(route, ctx);
    if (
      input.op !== "since" ||
      typeof input.topic !== "string" ||
      !input.topic ||
      (input.after !== undefined && input.after !== null && typeof input.after !== "string")
    ) {
      throw refuse("BAD_COURIER_REQUEST", "An outbox only answers \"since\".", 400);
    }
    const read = isRecord(topics) && Object.hasOwn(topics, input.topic) ? topics[input.topic] : undefined;
    if (typeof read !== "function") throw refuse("UNKNOWN_TOPIC", "This plugin does not send that topic.", 404);
    const after = typeof input.after === "string" ? input.after : null;
    const asked = Number.isInteger(input.limit) ? input.limit : DEFAULT_ITEMS;
    const limit = Math.min(Math.max(asked, 1), MAX_ITEMS);
    const batch = (await read({ after, limit }, ctx)) ?? {};
    // Never cut a reader's answer short: its bookmark would then pass items nobody was given.
    if (
      !Array.isArray(batch.items) ||
      batch.items.length > limit ||
      (batch.next !== undefined && batch.next !== null && typeof batch.next !== "string")
    ) {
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
 *   them. Bookmarks (with outbox sender identity and per-lane revisions),
 *   per-lane retry backoff, and `lastVisit` live in one KV JSON record
 *   (`courier:state`).
 * - `deliver({ from, topic, items }, ctx)`: saves the items. It must ignore an
 *   item id it already has. The door checks `wants` membership, bookmark
 *   freshness, and per-lane revision before calling `deliver`, moves the
 *   bookmark only from the bookmark the batch was asked from (expecting the
 *   carried revision or the revision sampled before `deliver` runs), and backs
 *   off only that `(from, topic)` lane if `deliver` throws.
 */
export function inboxDoor({ wants, deliver }) {
  return door(async (first, second) => {
    const { route, ctx } = parts(first, second);
    const input = onlyTheCourier(route, ctx);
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
          const revisions = {};
          let hasCursors = false;
          let hasRevisions = false;
          for (const [k, v] of Object.entries(state.after)) {
            const sep = k.indexOf(":");
            if (sep <= 0 || k.slice(sep) !== suffix) continue;
            try {
              const sender = decodeURIComponent(k.slice(0, sep));
              if (sender && sender !== "__proto__") {
                const stored = readStoredBookmark(v);
                if (stored.mark !== null) {
                  cursors[sender] = stored.mark;
                  hasCursors = true;
                  if (Object.hasOwn(state.revisions, k)) {
                    revisions[sender] = state.revisions[k];
                    hasRevisions = true;
                  }
                }
              }
            } catch {
              // Ignore a malformed manual KV key rather than failing `wants`.
            }
          }
          const blocked = [];
          const seenBlocked = new Set();
          for (const entry of Object.values(state.blocked)) {
            if (entry.topic === want.topic && Date.parse(entry.retryAt) > now && !seenBlocked.has(entry.from)) {
              seenBlocked.add(entry.from);
              blocked.push(entry.from);
            }
          }
          const item = { from: "*", topic: want.topic, after: null, limit: want.limit };
          if (hasCursors) item.cursors = cursors;
          if (hasRevisions) item.revisions = revisions;
          if (blocked.length > 0) item.blocked = blocked;
          answer.push(item);
        } else {
          const key = laneKey(want.from, want.topic);
          const stored = readStoredBookmark(state.after[key]);
          const item = {
            from: want.from,
            topic: want.topic,
            after: stored.mark,
            sender: stored.sender,
            revision: laneRevision(state, key),
            limit: want.limit,
          };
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
      const claimed = claimedSender(input);
      const carried = carriedRevision(input);

      // Record which outbox a pre-upgrade plain-string cursor belongs to, without moving it.
      if (claimed && items.length === 0 && next === after && after !== null) {
        let expectedRev = carried;
        for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
          const base = await loadState(ctx, migrationWants, true);
          const stored = readStoredBookmark(base.state.after[key]);
          const liveRev = laneRevision(base.state, key);
          if (expectedRev === undefined) expectedRev = liveRev;
          if (stored.mark !== after || (stored.sender !== null && stored.sender !== claimed)) {
            return { courier: COURIER_VERSION, saved: 0, moved: false, bound: false };
          }
          if (stored.sender === claimed) {
            return { courier: COURIER_VERSION, saved: 0, moved: false, bound: true, revision: liveRev };
          }
          if (liveRev !== expectedRev) {
            return { courier: COURIER_VERSION, saved: 0, moved: false, bound: false };
          }
          const newRev = nextLaneRevision(liveRev);
          const nextState = {
            lastVisit: base.state.lastVisit,
            after: { ...base.state.after, [key]: { mark: after, sender: claimed } },
            revisions: { ...base.state.revisions, [key]: newRev },
            blocked: { ...base.state.blocked },
          };
          if ((await ctx.kv.compareAndSet(INBOX_STATE_KEY, base.revision, nextState)).applied) {
            return { courier: COURIER_VERSION, saved: 0, moved: false, bound: true, revision: newRev };
          }
        }
        return { courier: COURIER_VERSION, saved: 0, moved: false, bound: false };
      }

      // Sample the lane state and revision before `deliver` awaits so a cursor
      // that changes and changes back while `deliver` runs cannot be overwritten.
      const loaded = await loadState(ctx, migrationWants, true);
      const initialStored = readStoredBookmark(loaded.state.after[key]);
      const initialRev = laneRevision(loaded.state, key);
      const expectedRev = carried !== undefined ? carried : initialRev;
      const initialRebound = claimed !== null && initialStored.sender !== null && initialStored.sender !== claimed;
      // Check bookmark freshness and revision before running `deliver` side effects.
      if (initialRev !== expectedRev || (initialRebound ? after !== null : initialStored.mark !== after)) {
        return { courier: COURIER_VERSION, saved: 0, moved: false };
      }

      let saved = 0;
      try {
        const rawSaved = Number(await deliver({ from, topic, items }, ctx));
        saved = Number.isFinite(rawSaved) && rawSaved > 0 ? Math.trunc(rawSaved) : 0;
      } catch (error) {
        const now = Date.now();
        const reason = errorMessage(error);
        await commitLaneState(ctx, loaded, migrationWants, key, after, claimed, expectedRev, (state) => {
          const prev = Object.hasOwn(state.blocked, key) ? state.blocked[key] : null;
          const failures = prev && prev.after === after ? prev.failures + 1 : 1;
          const delay = BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)];
          return {
            lastVisit: state.lastVisit,
            after: { ...state.after },
            revisions: { ...state.revisions },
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
      let revision;
      if (shouldMove || hadBlocked || loaded.migrated) {
        const applied = await commitLaneState(
          ctx,
          loaded,
          migrationWants,
          key,
          after,
          claimed,
          expectedRev,
          (state, curStored, curRev, curRebound) => {
            const nextAfter = { ...state.after };
            const nextRevisions = { ...state.revisions };
            if (shouldMove) {
              delete nextAfter[key];
              const sender = curRebound ? claimed : (claimed ?? curStored.sender);
              nextAfter[key] = sender ? { mark: next, sender } : next;
              const newRev = nextLaneRevision(curRev);
              nextRevisions[key] = newRev;
              revision = newRev;
            }
            const nextBlocked = { ...state.blocked };
            delete nextBlocked[key];
            return { lastVisit: state.lastVisit, after: nextAfter, revisions: nextRevisions, blocked: nextBlocked };
          },
        );
        moved = shouldMove && applied;
        if (!moved) revision = undefined;
      }
      return { courier: COURIER_VERSION, saved, moved, ...(typeof revision === "string" ? { revision } : {}) };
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
  if (raw != null) {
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
