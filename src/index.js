/**
 * The DinkusKit courier: carries news between the plugins installed in one
 * EmDash store.
 *
 * EmDash runs each plugin in its own sandbox, and one plugin cannot call
 * another. The store's own server code can reach every plugin from the inside,
 * so the courier runs there. Each plugin that takes part offers two private
 * doors:
 *
 * - `courier/outbox` answers "what happened since this bookmark?" for a topic;
 * - `courier/inbox` says what it wants and from which bookmark, and takes a
 *   batch of news together with the new bookmark.
 *
 * The courier keeps nothing: every bookmark stays with the plugin that receives
 * the news, and every item carries an id, so a repeated delivery changes
 * nothing. One run is safe to repeat at any time.
 *
 * The courier calls the doors with no person attached. Over HTTP, EmDash only
 * lets a signed-in person with the route's permission reach a private route,
 * and every API token belongs to a person, so a door refuses any call that
 * carries a person (see `./doors.js`).
 */

export const COURIER_VERSION = 1;
export const OUTBOX_ROUTE = "courier/outbox";
export const INBOX_ROUTE = "courier/inbox";

/** The default limits of one run. */
export const DEFAULT_LIMITS = Object.freeze({
  /** Items in one handoff when the receiver asks for no other number. */
  itemsPerHandoff: 50,
  /** The most items a receiver may ask for in one handoff. */
  maxItemsPerHandoff: 100,
  /** Handoffs (nonempty batches the receiver accepts) in one run, across every receiver. An empty answer or a refused delivery is no handoff. */
  handoffsPerRun: 20,
  /** Topics one receiver may ask for. */
  wantsPerReceiver: 20,
  /** Characters in an item id. */
  idLength: 200,
  /** Characters in a topic name or a plugin id. */
  nameLength: 100,
  /** Characters in a bookmark. */
  bookmarkLength: 500,
  /** Bytes of one item's JSON. */
  itemBytes: 8192,
});

const ORIGIN = "http://courier.internal";
const MAX_REVISION_LENGTH = 128;
/** The id EmDash derives for a Registry plugin (`REGISTRY_PLUGIN_ID_PATTERN` in emdash). It is a hash, so it does not say which plugin it is. */
const REGISTRY_ID = /^r_[a-z2-7]{16}$/;
const encoder = new TextEncoder();
const JSON_HEADERS = new Headers({ "Content-Type": "application/json" });

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isName(value, limits) {
  return typeof value === "string" && value.length > 0 && value.length <= limits.nameLength;
}

function isBookmark(value, limits) {
  return value === null || (typeof value === "string" && value.length <= limits.bookmarkLength);
}

function isRevision(value) {
  return value === null || (typeof value === "string" && value.length > 0 && value.length <= MAX_REVISION_LENGTH);
}

/**
 * Every plugin id the runtime has loaded: trusted plugins from the site's
 * config and sandboxed plugins (Registry or marketplace), whose runtime keys
 * are `id:version`.
 */
export function installedPluginIds(runtime) {
  const ids = new Set();
  for (const plugin of runtime.configuredPlugins ?? []) {
    if (typeof plugin?.id === "string") ids.add(plugin.id);
  }
  for (const entry of runtime.sandboxedPluginEntries ?? []) {
    if (typeof entry?.id === "string") ids.add(entry.id);
  }
  const sandboxed = runtime.sandboxedPlugins;
  if (sandboxed && typeof sandboxed.keys === "function") {
    for (const key of sandboxed.keys()) {
      if (typeof key !== "string") continue;
      const at = key.lastIndexOf(":");
      if (at > 0) ids.add(key.slice(0, at));
    }
  }
  return [...ids].sort();
}

/**
 * The plugins offering each door. A door must be private: a public courier door
 * would let anyone on the internet post news, so the courier skips it and
 * reports it.
 *
 * A door is a route the plugin declares as `POST`. EmDash answers a route
 * lookup for a Registry plugin with `{ public: false }` even for a route the
 * plugin never declared, so an answer that names no methods is no door.
 */
export function findDoors(runtime, ids = installedPluginIds(runtime)) {
  const outboxes = [];
  const inboxes = [];
  const problems = [];
  for (const id of ids) {
    for (const [route, list] of [[OUTBOX_ROUTE, outboxes], [INBOX_ROUTE, inboxes]]) {
      let meta = null;
      try {
        meta = runtime.getPluginRouteMeta(id, route);
      } catch {
        meta = null;
      }
      if (!meta || !Array.isArray(meta.methods) || !meta.methods.includes("POST")) continue;
      if (meta.public === true) {
        problems.push({ plugin: id, code: "PUBLIC_DOOR", route });
        continue;
      }
      list.push(id);
    }
  }
  return { outboxes, inboxes, problems };
}

/** Calls one door as the store, with no person attached. `body` is the request's JSON text. */
async function knock(runtime, pluginId, route, body) {
  const request = new Request(`${ORIGIN}/_emdash/api/plugins/${encodeURIComponent(pluginId)}/${route}`, {
    method: "POST",
    headers: JSON_HEADERS,
    body,
  });
  let result;
  try {
    result = await runtime.handlePluginApiRoute(pluginId, "POST", route, request);
  } catch {
    return { ok: false, code: "DOOR_FAILED" };
  }
  if (!result?.success) {
    let code = typeof result?.error?.code === "string" ? result.error.code : "DOOR_FAILED";
    // A sandboxed plugin's refusal arrives as ROUTE_ERROR; its message starts with the door's own code.
    if (code === "ROUTE_ERROR") code = /\b([A-Z][A-Z0-9_]{2,}): /.exec(String(result.error.message ?? ""))?.[1] ?? code;
    return { ok: false, code };
  }
  const data = result.data;
  if (!isRecord(data) || data.courier !== COURIER_VERSION) return { ok: false, code: "NOT_A_COURIER_ANSWER" };
  return { ok: true, data };
}

/** A wildcard want's per-sender values, keeping only well-formed entries. */
function readSenders(value, limits, isValid) {
  const kept = new Map();
  if (isRecord(value)) {
    for (const [sender, entry] of Object.entries(value)) {
      if (isName(sender, limits) && isValid(entry, limits)) kept.set(sender, entry);
    }
  }
  return kept;
}

/** Gets or creates a nested Map slot at `key` inside `map`. */
function getOrCreateMap(map, key) {
  let inner = map.get(key);
  if (!inner) {
    inner = new Map();
    map.set(key, inner);
  }
  return inner;
}

/** Returns whether `(first, second)` exists in a two-level `Map<K1, Set<K2>>`. */
function hasPair(pairSet, first, second) {
  return pairSet.get(first)?.has(second) ?? false;
}

/** Inserts `(first, second)` into a two-level `Map<K1, Set<K2>>`, returning true if newly added. */
function addPair(pairSet, first, second) {
  let seconds = pairSet.get(first);
  if (!seconds) {
    seconds = new Set();
    pairSet.set(first, seconds);
  }
  if (seconds.has(second)) return false;
  seconds.add(second);
  return true;
}

/** A receiver's list of wanted topics, keeping only well-formed entries. */
function readWants(data, limits, now) {
  if (!Array.isArray(data.wants)) return null;
  const wants = [];
  const seen = new Map();
  for (const want of data.wants.slice(0, limits.wantsPerReceiver)) {
    if (!isRecord(want) || !isName(want.from, limits) || !isName(want.topic, limits)) continue;
    const after = want.after === undefined ? null : want.after;
    if (!isBookmark(after, limits)) continue;
    const asked = Number.isInteger(want.limit) ? want.limit : limits.itemsPerHandoff;
    const limit = Math.min(Math.max(asked, 1), limits.maxItemsPerHandoff);
    if (!addPair(seen, want.from, want.topic)) continue;

    const entry = { from: want.from, topic: want.topic, after, limit };
    if (want.from === "*") {
      entry.cursors = readSenders(want.cursors, limits, isBookmark);
      // Undefined when the receiver keeps no revisions, so its deliveries carry none.
      entry.revisions = isRecord(want.revisions) ? readSenders(want.revisions, limits, isRevision) : undefined;
      entry.blocked = new Set(Array.isArray(want.blocked) ? want.blocked.filter((sender) => isName(sender, limits)) : []);
    } else {
      const retryAtMs = typeof want.retryAt === "string" ? Date.parse(want.retryAt) : Number.NaN;
      entry.backedOff = Number.isFinite(retryAtMs) && retryAtMs > now;
      if (entry.backedOff) entry.retryAt = new Date(retryAtMs).toISOString();
      if (Object.hasOwn(want, "sender")) entry.sender = isName(want.sender, limits) ? want.sender : null;
      if (Object.hasOwn(want, "revision") && isRevision(want.revision)) entry.revision = want.revision;
    }
    wants.push(entry);
  }
  return wants;
}

/**
 * A delivery's JSON text. `items` are the JSON texts `readBatch` measured, so
 * an item is serialized once however many receivers it goes to. An undefined
 * `revision` is left out.
 */
function handoffBody(from, topic, sender, after, next, items, revision) {
  const head = JSON.stringify({ courier: COURIER_VERSION, op: "deliver", from, topic });
  const tail = JSON.stringify({ after, next, sender, revision });
  return `${head.slice(0, -1)},"items":[${items.join()}],${tail.slice(1)}`;
}

/**
 * A sender's batch, or null when any part of it is out of shape. A bad batch is
 * never delivered, so the receiver's bookmark stays where it was. Each item
 * comes back as its JSON text.
 */
function readBatch(data, limits, limit) {
  if (!Array.isArray(data.items) || data.items.length > limit) return null;
  if (!isBookmark(data.next ?? null, limits) || typeof (data.more ?? false) !== "boolean") return null;
  const items = [];
  const ids = new Set();
  for (const item of data.items) {
    if (!isRecord(item)) return null;
    if (typeof item.id !== "string" || item.id.length === 0 || item.id.length > limits.idLength) return null;
    if (ids.has(item.id)) return null;
    if (typeof item.at !== "string" || item.at.length > 40 || Number.isNaN(Date.parse(item.at))) return null;
    if (!isRecord(item.data)) return null;
    const clean = JSON.stringify({ id: item.id, at: item.at, data: item.data });
    // One UTF-16 unit is at most 3 bytes of UTF-8, so a short text needs no encoding to be measured.
    if (clean.length * 3 > limits.itemBytes && encoder.encode(clean).byteLength > limits.itemBytes) return null;
    ids.add(item.id);
    items.push(clean);
  }
  return { items, next: data.next ?? null, more: data.more === true };
}

/**
 * Reads active EmDash Registry slug bindings (`plugin_id -> registry_slug`) from
 * EmDash's own `_plugin_state` table. Never reads any plugin's private storage.
 * Databases or minimal test runtimes without `_plugin_state.registry_slug` fall
 * back to direct plugin ids.
 */
async function readRegistrySlugs(runtime) {
  const slugs = new Map();
  if (typeof runtime.db?.selectFrom !== "function") return slugs;
  try {
    const rows = await runtime.db
      .selectFrom("_plugin_state")
      .select(["plugin_id", "registry_slug"])
      .where("source", "=", "registry")
      .where("status", "=", "active")
      .execute();
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = typeof row?.plugin_id === "string" ? row.plugin_id : "";
      const slug = typeof row?.registry_slug === "string" ? row.registry_slug.trim() : "";
      if (id && slug) slugs.set(id, slug);
    }
  } catch {
    // Databases or runtimes without `_plugin_state.registry_slug` use direct plugin ids.
  }
  return slugs;
}

/**
 * Every name an installed outbox answers to: its plugin id and its active
 * Registry slug. A name shared by more than one outbox maps to null.
 */
function nameSenders(outboxSet, registrySlugs) {
  const names = new Map();
  for (const id of outboxSet) names.set(id, id);
  for (const [id, slug] of registrySlugs) {
    if (outboxSet.has(id)) names.set(slug, names.has(slug) && names.get(slug) !== id ? null : id);
  }
  return names;
}

/**
 * Resolves a receiver's requested sender name (`want.from`) to one installed
 * outbox plugin id.
 *
 * 1. Explicit `options.senders[name]` pins one outbox id (fails closed as
 *    `SENDER_MISSING` if that id has no installed outbox).
 * 2. Otherwise matches either an exact outbox plugin id or an active EmDash
 *    Registry outbox whose authoritative `registry_slug` equals `name`.
 * 3. Fails closed as `SENDER_AMBIGUOUS` when more than one installed outbox
 *    matches `name`.
 */
function resolveSender(name, outboxSet, names, explicitSenders) {
  if (isRecord(explicitSenders) && Object.hasOwn(explicitSenders, name)) {
    const pinned = explicitSenders[name];
    return typeof pinned === "string" && pinned.length > 0 && outboxSet.has(pinned)
      ? { ok: true, id: pinned }
      : { ok: false, code: "SENDER_MISSING" };
  }
  const id = names.get(name);
  if (id) return { ok: true, id };
  return { ok: false, code: id === null ? "SENDER_AMBIGUOUS" : "SENDER_MISSING" };
}

function unmountedSenders(outboxes, explicitSenders) {
  return Object.entries(isRecord(explicitSenders) ? explicitSenders : {})
    .filter(([, id]) => !outboxes.includes(id))
    .map(([name, id]) => ({ plugin: String(id), code: "SENDER_NOT_MOUNTED", from: name }));
}

function unmappedSenders(outboxes, registrySlugs, explicitSenders) {
  const mapped = new Set(Object.values(isRecord(explicitSenders) ? explicitSenders : {}));
  return outboxes
    .filter((id) => REGISTRY_ID.test(id) && !mapped.has(id) && !registrySlugs.has(id))
    .map((id) => ({ plugin: id, code: "SENDER_UNMAPPED" }));
}

/**
 * Checks the store's own `senders` map against what is installed. A Registry
 * plugin mounted from the site's config has no `registry_slug` row, so only
 * `options.senders` can say which sender its opaque id is.
 *
 * - `SENDER_NOT_MOUNTED`: `senders[from]` names `plugin`, which has no
 *   installed outbox.
 * - `SENDER_UNMAPPED`: `plugin` is an installed outbox with an opaque Registry
 *   id that neither `senders` nor a Registry slug row names, so a receiver that
 *   asks for it by name gets nothing.
 *
 * An empty list means the wiring is sound. Calls no plugin and never throws for
 * a bad map.
 */
export async function checkSenders(runtime, options = {}) {
  const { outboxes } = findDoors(runtime);
  const registrySlugs = await readRegistrySlugs(runtime);
  return [...unmountedSenders(outboxes, options?.senders), ...unmappedSenders(outboxes, registrySlugs, options?.senders)];
}

function peekCachedOutbox(cache, unknownTopics, senderId, topic, after, limit) {
  if (hasPair(unknownTopics, senderId, topic)) return { ok: false, code: "UNKNOWN_TOPIC" };
  const entries = cache.get(senderId)?.get(topic)?.get(after);
  if (!entries) return null;
  for (const entry of entries) {
    if (!entry.outcome.ok) {
      // A rejected page can include an oversized item beyond another receiver's limit.
      if (entry.outcome.code === "BAD_BATCH" && entry.limit !== limit) continue;
      return entry.outcome;
    }
    const { batch } = entry.outcome;
    if (entry.limit === limit || (entry.limit >= limit && batch.items.length <= limit) || (entry.limit < limit && !batch.more)) {
      return entry.outcome;
    }
  }
  return null;
}

/**
 * Fetches one outbox batch, deduplicating identical `(senderId, topic, after)`
 * reads within the same courier run so multiple listeners share one D1 read.
 */
async function pollOutbox(runtime, cache, unknownTopics, limits, senderId, topic, after, limit) {
  const cached = peekCachedOutbox(cache, unknownTopics, senderId, topic, after, limit);
  if (cached !== null) return cached;

  const sent = await knock(runtime, senderId, OUTBOX_ROUTE, JSON.stringify({
    courier: COURIER_VERSION,
    op: "since",
    topic,
    after,
    limit,
  }));
  let outcome;
  if (!sent.ok) {
    if (sent.code === "UNKNOWN_TOPIC") addPair(unknownTopics, senderId, topic);
    outcome = { ok: false, code: sent.code };
  } else {
    const batch = readBatch(sent.data, limits, limit);
    outcome = batch ? { ok: true, batch } : { ok: false, code: "BAD_BATCH" };
  }
  const byAfter = getOrCreateMap(getOrCreateMap(cache, senderId), topic);
  let entries = byAfter.get(after);
  if (!entries) {
    entries = [];
    byAfter.set(after, entries);
  }
  entries.push({ limit, outcome });
  return outcome;
}

function resolveLimits(options) {
  // The locked limits are ceilings: a store may only lower them.
  return Object.fromEntries(Object.entries(DEFAULT_LIMITS).map(([name, ceiling]) => {
    const asked = options?.limits?.[name];
    return [name, Number.isInteger(asked) && asked > 0 ? Math.min(asked, ceiling) : ceiling];
  }));
}

function planReceiverSlots(wants, {
  outboxes,
  senders,
  names,
  explicitSenders,
  receiver,
  filterTopic = null,
  filterFrom = null,
  targetSenderId = null,
  includeBlocked = false,
  problems,
  onUnresolved = null,
}) {
  const explicitPairs = new Map();
  const receiverWants = wants.filter((want) => filterTopic === null || want.topic === filterTopic);
  const receiverSlots = [];

  // Resolve explicit sender names first so a sibling wildcard want on the same topic skips them.
  for (const want of receiverWants) {
    if (want.from === "*") continue;
    want.resolved = resolveSender(want.from, senders, names, explicitSenders);
    if (want.resolved.ok) addPair(explicitPairs, want.resolved.id, want.topic);
  }

  for (const want of receiverWants) {
    if (want.from === "*") {
      const candidates = targetSenderId !== null ? [targetSenderId] : outboxes;
      const eligible = new Set();
      for (const senderId of candidates) {
        if (senderId === receiver || hasPair(explicitPairs, senderId, want.topic)) continue;
        if (!includeBlocked && want.blocked.has(senderId)) continue;
        eligible.add(senderId);
      }
      // Check unseen senders first, then least-recently-moved senders from `want.cursors` so tail senders never starve across runs.
      const ordered = [];
      for (const senderId of eligible) {
        if (!want.cursors.has(senderId)) ordered.push(senderId);
      }
      for (const senderId of want.cursors.keys()) {
        if (eligible.has(senderId)) ordered.push(senderId);
      }
      const slotSenders = ordered.map((senderId) => ({
        senderId,
        deliverFrom: senderId,
        after: want.cursors.has(senderId) ? want.cursors.get(senderId) : want.after,
        revision: want.revisions && (want.revisions.get(senderId) ?? null),
        needsAdoption: false,
        barePages: 0,
        wildcard: true,
        blocked: want.blocked.has(senderId),
        retryAt: null,
      }));
      if (slotSenders.length > 0) {
        receiverSlots.push({ receiver, topic: want.topic, limit: want.limit, senders: slotSenders });
      }
    } else {
      const { resolved, revision } = want;
      if (!resolved.ok) {
        if (targetSenderId === null || want.from === filterFrom) {
          problems.push({ plugin: receiver, code: resolved.code, from: want.from, topic: want.topic });
          if (onUnresolved) onUnresolved(want, resolved.code);
        }
        continue;
      }
      if (targetSenderId !== null && resolved.id !== targetSenderId) continue;
      if (!includeBlocked && want.backedOff) continue;
      let after = want.after;
      let needsAdoption = false;
      if (typeof want.sender === "string" && want.sender !== resolved.id) {
        // This cursor was saved for a different outbox. The new one starts from the beginning.
        after = null;
      } else if (want.sender === null && after !== null) {
        needsAdoption = true;
      }
      receiverSlots.push({
        receiver,
        topic: want.topic,
        limit: want.limit,
        senders: [{
          senderId: resolved.id,
          deliverFrom: want.from,
          after,
          revision,
          needsAdoption,
          barePages: 0,
          wildcard: false,
          blocked: want.backedOff,
          retryAt: want.backedOff ? want.retryAt : null,
        }],
      });
    }
  }
  return receiverSlots;
}

/**
 * Inspects store-wide courier health read-only (doors, wiring, backed-off
 * lanes, and pending outbox backlog) without calling `deliver`, advancing
 * bookmarks, writing `lastVisit`, or exposing item payloads or PII.
 */
export async function inspectCourierHealth(runtime, options = {}) {
  const limits = resolveLimits(options);
  const { outboxes, inboxes, problems } = findDoors(runtime);
  const wiring = unmountedSenders(outboxes, options?.senders);
  const now = Date.now();
  const checkedAt = new Date(now).toISOString();
  const lanes = [];
  let blockedLanes = 0;
  let pendingItems = 0;
  let pendingLanes = 0;
  let pendingMore = false;

  if (inboxes.length === 0) {
    const status = problems.length > 0 || wiring.length > 0 ? "unhealthy" : "healthy";
    return {
      status,
      checkedAt,
      doors: { outboxes: outboxes.length, inboxes: 0 },
      pending: { items: 0, lanes: 0, more: false },
      blocked: { lanes: 0 },
      problems,
      wiring,
      lanes,
    };
  }

  const senders = new Set(outboxes);
  const registrySlugs = outboxes.length > 0 ? await readRegistrySlugs(runtime) : new Map();
  const names = nameSenders(senders, registrySlugs);
  const inspectBody = JSON.stringify({ courier: COURIER_VERSION, op: "inspect" });
  const slots = [];

  for (const receiver of inboxes) {
    const asked = await knock(runtime, receiver, INBOX_ROUTE, inspectBody);
    if (!asked.ok) {
      if (asked.code !== "NOT_FOUND") {
        // Older bundled inboxes refuse unknown op "inspect" with BAD_COURIER_REQUEST before writing KV.
        // Never fall back to mutating "wants"; report the inbox as unsupported instead.
        const code = asked.code === "BAD_COURIER_REQUEST" ? "INSPECT_UNSUPPORTED" : asked.code;
        problems.push({ plugin: receiver, code, route: INBOX_ROUTE });
      }
      continue;
    }
    const wants = readWants(asked.data, limits, now);
    if (!wants) {
      problems.push({ plugin: receiver, code: "BAD_WANTS", route: INBOX_ROUTE });
      continue;
    }
    slots.push(...planReceiverSlots(wants, {
      outboxes,
      senders,
      names,
      explicitSenders: options?.senders,
      receiver,
      includeBlocked: true,
      problems,
      onUnresolved: (want, code) => {
        lanes.push({
          receiver,
          from: want.from,
          sender: null,
          topic: want.topic,
          state: "error",
          pending: 0,
          more: false,
          code,
        });
      },
    }));
  }

  if (problems.some((problem) => problem.code === "SENDER_MISSING")) {
    wiring.push(...unmappedSenders(outboxes, registrySlugs, options?.senders));
  }

  const probeOutboxes = options?.probeOutboxes !== false;
  const outboxCache = new Map();
  const unknownTopics = new Map();

  for (const slot of slots) {
    for (const sub of slot.senders) {
      if (!probeOutboxes) {
        if (sub.blocked) blockedLanes += 1;
        lanes.push({
          receiver: slot.receiver,
          from: sub.deliverFrom,
          sender: sub.senderId,
          topic: slot.topic,
          state: sub.blocked ? "blocked" : "idle",
          pending: 0,
          more: false,
          ...(sub.retryAt ? { retryAt: sub.retryAt } : {}),
        });
        continue;
      }

      const polled = await pollOutbox(
        runtime,
        outboxCache,
        unknownTopics,
        limits,
        sub.senderId,
        slot.topic,
        sub.after,
        slot.limit,
      );
      if (!polled.ok) {
        if (sub.wildcard && polled.code === "UNKNOWN_TOPIC" && !sub.blocked) continue;
        if (sub.blocked) blockedLanes += 1;
        problems.push({ plugin: sub.senderId, code: polled.code, route: OUTBOX_ROUTE, topic: slot.topic });
        lanes.push({
          receiver: slot.receiver,
          from: sub.deliverFrom,
          sender: sub.senderId,
          topic: slot.topic,
          state: sub.blocked ? "blocked" : "error",
          pending: 0,
          more: false,
          code: polled.code,
          ...(sub.retryAt ? { retryAt: sub.retryAt } : {}),
        });
        continue;
      }

      const { batch } = polled;
      const advanced = batch.next !== null && batch.next !== sub.after;
      const stalled = (batch.items.length === 0 && !advanced && batch.more) ||
        (batch.items.length > 0 && batch.more === true && !advanced);
      if (stalled) problems.push({ plugin: sub.senderId, code: "STALLED", route: OUTBOX_ROUTE, topic: slot.topic });
      if (sub.blocked) blockedLanes += 1;

      const count = batch.items.length;
      const hasPending = count > 0 || (advanced && batch.more) || stalled;
      if (hasPending) {
        pendingItems += count;
        pendingLanes += 1;
      }
      if (batch.more) pendingMore = true;

      const state = stalled ? "stalled" : sub.blocked ? "blocked" : hasPending ? "pending" : "idle";
      lanes.push({
        receiver: slot.receiver,
        from: sub.deliverFrom,
        sender: sub.senderId,
        topic: slot.topic,
        state,
        pending: count,
        more: batch.more === true,
        ...(sub.retryAt ? { retryAt: sub.retryAt } : {}),
        ...(stalled ? { code: "STALLED" } : {}),
      });
    }
  }

  const hasFailures = blockedLanes > 0 || problems.length > 0 || wiring.length > 0;
  const hasBacklog = pendingItems > 0 || pendingMore;
  const status = hasFailures ? "unhealthy" : hasBacklog ? "degraded" : "healthy";

  return {
    status,
    checkedAt,
    doors: { outboxes: outboxes.length, inboxes: inboxes.length },
    pending: { items: pendingItems, lanes: pendingLanes, more: pendingMore },
    blocked: { lanes: blockedLanes },
    problems,
    wiring,
    lanes,
  };
}

/**
 * One courier run: ask every receiver what it wants, then round-robin one batch
 * per `(receiver, want)` lane per pass while sharing identical outbox reads.
 * Never throws for a plugin's answer; every problem is in the report.
 */
export async function runCourier(runtime, options = {}) {
  const limits = resolveLimits(options);
  const { outboxes, inboxes, problems } = findDoors(runtime);
  const report = { receivers: 0, handoffs: 0, delivered: 0, unfinished: false, problems, wiring: [] };
  const filterTopic = typeof options.topic === "string" && options.topic.length > 0 ? options.topic : null;
  const filterFrom = typeof options.from === "string" && options.from.length > 0 && options.from !== "*" ? options.from : null;
  const isKick = filterTopic !== null || filterFrom !== null || options.kick === true;

  // A kick is one narrow delivery; the timer's run is the one that reports the store's wiring.
  // A map that names an absent plugin is wrong whether or not a receiver is installed yet.
  if (!isKick) report.wiring = unmountedSenders(outboxes, options.senders);
  if (inboxes.length === 0) return report;

  const senders = new Set(outboxes);
  const registrySlugs = outboxes.length > 0 ? await readRegistrySlugs(runtime) : new Map();
  const names = nameSenders(senders, registrySlugs);

  let targetSenderId = null;
  if (filterFrom !== null) {
    const target = resolveSender(filterFrom, senders, names, options.senders);
    if (!target.ok) {
      problems.push({ plugin: filterFrom, code: target.code, ...(filterTopic ? { topic: filterTopic } : {}) });
      return report;
    }
    targetSenderId = target.id;
  }

  const now = Date.now();
  const slotsByReceiver = [];
  const wantsBody = JSON.stringify({ courier: COURIER_VERSION, op: "wants", kick: isKick || undefined });

  for (const receiver of inboxes) {
    const asked = await knock(runtime, receiver, INBOX_ROUTE, wantsBody);
    if (!asked.ok) {
      // EmDash answers NOT_FOUND for a sandboxed plugin whose route list it has not read; that plugin takes no part.
      if (asked.code !== "NOT_FOUND") problems.push({ plugin: receiver, code: asked.code, route: INBOX_ROUTE });
      continue;
    }
    const wants = readWants(asked.data, limits, now);
    if (!wants) {
      problems.push({ plugin: receiver, code: "BAD_WANTS", route: INBOX_ROUTE });
      continue;
    }
    report.receivers += 1;

    const receiverSlots = planReceiverSlots(wants, {
      outboxes,
      senders,
      names,
      explicitSenders: options.senders,
      receiver,
      filterTopic,
      filterFrom,
      targetSenderId,
      includeBlocked: false,
      problems,
    });
    if (receiverSlots.length > 0) slotsByReceiver.push(receiverSlots);
  }

  // An unmapped outbox does harm only when a receiver asked for a name nothing answers to.
  if (!isKick && problems.some((problem) => problem.code === "SENDER_MISSING")) {
    report.wiring.push(...unmappedSenders(outboxes, registrySlugs, options.senders));
  }

  // Interleave declared wants across receivers so no single receiver monopolizes the front of the queue.
  const queue = [];
  for (let depth = 0; slotsByReceiver.some((slots) => depth < slots.length); depth += 1) {
    for (const slots of slotsByReceiver) {
      if (depth < slots.length) queue.push(slots[depth]);
    }
  }

  let budget = limits.handoffsPerRun;
  const outboxCache = new Map();
  const unknownTopics = new Map();

  for (let index = 0; index < queue.length; index += 1) {
    const slot = queue[index];
    while (slot.senders.length > 0) {
      const sub = slot.senders.shift();
      // Only a nonempty accepted handoff spends the budget; if budget is 0, still clear already-cached empty senders in memory.
      if (budget <= 0) {
        const cached = sub.needsAdoption
          ? null
          : peekCachedOutbox(outboxCache, unknownTopics, sub.senderId, slot.topic, sub.after, slot.limit);
        if (
          cached !== null &&
          ((cached.ok && cached.batch.items.length === 0 && (cached.batch.next === null || cached.batch.next === sub.after)) ||
            (!cached.ok && sub.wildcard && cached.code === "UNKNOWN_TOPIC"))
        ) {
          continue;
        }
        report.unfinished = true;
        return report;
      }

      if (sub.needsAdoption) {
        sub.needsAdoption = false;
        const stamp = await knock(
          runtime,
          slot.receiver,
          INBOX_ROUTE,
          handoffBody(sub.deliverFrom, slot.topic, sub.senderId, sub.after, sub.after, [], sub.revision),
        );
        if (!stamp.ok) {
          problems.push({ plugin: slot.receiver, code: stamp.code, route: INBOX_ROUTE, from: sub.deliverFrom, topic: slot.topic });
          continue;
        }
        if (stamp.data.bound !== true) {
          report.unfinished = true;
          continue;
        }
        if (isRevision(stamp.data.revision)) sub.revision = stamp.data.revision;
      }

      const polled = await pollOutbox(
        runtime,
        outboxCache,
        unknownTopics,
        limits,
        sub.senderId,
        slot.topic,
        sub.after,
        slot.limit,
      );
      if (!polled.ok) {
        if (!(sub.wildcard && polled.code === "UNKNOWN_TOPIC")) {
          problems.push({ plugin: sub.senderId, code: polled.code, route: OUTBOX_ROUTE, topic: slot.topic });
        }
        continue;
      }
      const { batch } = polled;
      const advanced = batch.next !== null && batch.next !== sub.after;
      if (batch.items.length === 0 && !advanced) {
        if (batch.more) {
          report.unfinished = true;
          problems.push({ plugin: sub.senderId, code: "STALLED", route: OUTBOX_ROUTE, topic: slot.topic });
        }
        continue;
      }
      if (batch.items.length === 0 && sub.barePages >= limits.handoffsPerRun) {
        report.unfinished = true;
        continue;
      }

      const stalled = batch.items.length > 0 && batch.more === true && !advanced;
      const given = await knock(
        runtime,
        slot.receiver,
        INBOX_ROUTE,
        handoffBody(sub.deliverFrom, slot.topic, sub.senderId, sub.after, batch.next, batch.items, sub.revision),
      );
      if (!given.ok) {
        problems.push({ plugin: slot.receiver, code: given.code, route: INBOX_ROUTE, from: sub.deliverFrom, topic: slot.topic });
      } else {
        const rejected = given.data.moved === false;
        let carried = batch.items.length;
        // A refused cursor counts only the items the receiver says it saved.
        if (rejected) carried = Number.isInteger(given.data.saved) ? Math.min(given.data.saved, carried) : 0;
        if (carried > 0) {
          budget -= 1;
          report.handoffs += 1;
          report.delivered += carried;
        }
        if (stalled) {
          report.unfinished = true;
          problems.push({ plugin: sub.senderId, code: "STALLED", route: OUTBOX_ROUTE, topic: slot.topic });
        } else if (rejected || !advanced) {
          // `{ moved: false }` is the inbox refusing the cursor. Do not keep paging from `next`.
          if (rejected && batch.more && advanced) report.unfinished = true;
        } else {
          if (batch.items.length === 0) sub.barePages += 1;
          sub.after = batch.next;
          sub.revision = isRevision(given.data.revision) ? given.data.revision : undefined;
          if (batch.more) slot.senders.push(sub);
        }
      }
      // Yield after one handoff on this `(receiver, want)` slot so later subscriptions get their turn.
      if (slot.senders.length > 0) queue.push(slot);
      break;
    }
  }
  return report;
}
