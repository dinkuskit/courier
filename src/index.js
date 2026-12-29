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
/** Safe default outgoing delivery envelope cap so downstream 30-call receivers never overflow during mixed-version rollout. */
export const SAFE_DEFAULT_DELIVER_ITEMS = 3;
/** Capabilities advertised on `wants` so receivers can verify sender pre-splitting readiness. */
export const COURIER_CAPABILITIES = Object.freeze(["pre-split-v1", "ack-prefix-v1"]);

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
const OVERSIZED_ERROR_CODES = new Set([
  "OVERSIZED_BATCH",
  "BATCH_TOO_LARGE",
  "PAYLOAD_TOO_LARGE",
  "TOO_MANY_ITEMS",
  "BAD_BATCH",
]);
const encoder = new TextEncoder();
const JSON_HEADERS = new Headers({ "Content-Type": "application/json" });

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Synchronous pure-JS SHA-256 hex digest for deterministic delivery idempotency IDs across Node and Workers. */
function sha256Hex(text) {
  const bytes = encoder.encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
  let out = "";
  for (let i = 0; i < 8; i += 1) out += h[i].toString(16).padStart(8, "0");
  return out;
}

function makeDeliveryId(receiver, senderId, deliverFrom, topic, after, next, itemIds) {
  return sha256Hex(JSON.stringify([COURIER_VERSION, receiver, senderId, deliverFrom, topic, after, next, itemIds]));
}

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
    const hasDeclaredMax = Number.isInteger(want.maxBatchSize) && want.maxBatchSize > 0;
    const declaredMax = hasDeclaredMax ? Math.min(want.maxBatchSize, limits.maxItemsPerHandoff) : null;
    const deliverCap = declaredMax !== null
      ? Math.min(limit, declaredMax, limits.deliverItemsPerHandoff ?? limits.maxItemsPerHandoff)
      : Math.min(limit, SAFE_DEFAULT_DELIVER_ITEMS, limits.deliverItemsPerHandoff ?? SAFE_DEFAULT_DELIVER_ITEMS);
    if (!addPair(seen, want.from, want.topic)) continue;

    const entry = { from: want.from, topic: want.topic, after, limit, deliverLimit: Math.max(1, deliverCap) };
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
 * an item is serialized once however many receivers it goes to. Undefined
 * optional fields (`revision`, `deliveryId`, `part`, `ackProtocol`) are left out.
 */
function handoffBody(from, topic, sender, after, next, items, revision, extra = undefined) {
  const head = JSON.stringify({ courier: COURIER_VERSION, op: "deliver", from, topic });
  const tail = JSON.stringify({ after, next, sender, revision, ...extra });
  return `${head.slice(0, -1)},"items":[${items.join()}],${tail.slice(1)}`;
}

/**
 * A sender's batch, or null when any part of it is out of shape. A bad batch is
 * never delivered, so the receiver's bookmark stays where it was. Each item
 * comes back as its JSON text alongside its id.
 */
function readBatch(data, limits, limit) {
  if (!Array.isArray(data.items) || data.items.length > limit) return null;
  if (!isBookmark(data.next ?? null, limits) || typeof (data.more ?? false) !== "boolean") return null;
  const items = [];
  const itemIds = [];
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
    itemIds.push(item.id);
  }
  return { items, itemIds, next: data.next ?? null, more: data.more === true };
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

function peekCachedOutbox(cache, unknownTopics, senderId, topic, after, limit, maxAcceptLimit = limit) {
  if (hasPair(unknownTopics, senderId, topic)) return { ok: false, code: "UNKNOWN_TOPIC" };
  const entries = cache.get(senderId)?.get(topic)?.get(after);
  if (!entries) return null;
  for (const entry of entries) {
    if (!entry.outcome.ok) {
      // A rejected page can include an oversized item beyond another receiver's limit.
      if (entry.outcome.code === "BAD_BATCH" && (entry.limit !== limit || entry.maxAcceptLimit !== maxAcceptLimit)) continue;
      return entry.outcome;
    }
    const { batch } = entry.outcome;
    if (batch.items.length > maxAcceptLimit) continue;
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
async function pollOutbox(runtime, cache, unknownTopics, limits, senderId, topic, after, limit, maxAcceptLimit = limit) {
  const cached = peekCachedOutbox(cache, unknownTopics, senderId, topic, after, limit, maxAcceptLimit);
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
    const batch = readBatch(sent.data, limits, maxAcceptLimit);
    outcome = batch ? { ok: true, batch } : { ok: false, code: "BAD_BATCH" };
  }
  const byAfter = getOrCreateMap(getOrCreateMap(cache, senderId), topic);
  let entries = byAfter.get(after);
  if (!entries) {
    entries = [];
    byAfter.set(after, entries);
  }
  entries.push({ limit, maxAcceptLimit, outcome });
  return outcome;
}

function resolveLimits(options) {
  // The locked limits are ceilings: a store may only lower them.
  const resolved = Object.fromEntries(Object.entries(DEFAULT_LIMITS).map(([name, ceiling]) => {
    const asked = options?.limits?.[name];
    return [name, Number.isInteger(asked) && asked > 0 ? Math.min(asked, ceiling) : ceiling];
  }));
  const askedDeliver = options?.limits?.deliverItemsPerHandoff;
  if (Number.isInteger(askedDeliver) && askedDeliver > 0) {
    resolved.deliverItemsPerHandoff = Math.min(askedDeliver, resolved.maxItemsPerHandoff);
  }
  return resolved;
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
        deliverLimit: want.deliverLimit,
        pendingBatch: null,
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
          deliverLimit: want.deliverLimit,
          pendingBatch: null,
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
  const wantsBody = JSON.stringify({
    courier: COURIER_VERSION,
    op: "wants",
    kick: isKick || undefined,
    capabilities: COURIER_CAPABILITIES,
    defaultMaxBatchSize: Math.min(limits.deliverItemsPerHandoff ?? SAFE_DEFAULT_DELIVER_ITEMS, SAFE_DEFAULT_DELIVER_ITEMS),
  });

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
        const cached = sub.needsAdoption || sub.pendingBatch
          ? null
          : peekCachedOutbox(outboxCache, unknownTopics, sub.senderId, slot.topic, sub.after, sub.deliverLimit, slot.limit);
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

      if (!sub.pendingBatch) {
        const polled = await pollOutbox(
          runtime,
          outboxCache,
          unknownTopics,
          limits,
          sub.senderId,
          slot.topic,
          sub.after,
          sub.deliverLimit,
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
        sub.pendingBatch = {
          after: sub.after,
          next: batch.next,
          more: batch.more,
          items: batch.items,
          itemIds: batch.itemIds,
          offset: 0,
          chunkSize: Math.max(1, Math.min(sub.deliverLimit, batch.items.length)),
          sentParts: 0,
          senderIgnoredLimit: batch.items.length > sub.deliverLimit,
        };
      }

      const pending = sub.pendingBatch;
      const chunkSize = Math.max(1, Math.min(pending.chunkSize, sub.deliverLimit));
      const end = Math.min(pending.items.length, pending.offset + chunkSize);
      const chunk = pending.items.slice(pending.offset, end);
      const chunkIds = pending.itemIds.slice(pending.offset, end);
      const isFinalChunk = end >= pending.items.length;
      const advanced = pending.next !== null && pending.next !== pending.after;
      const chunkNext = isFinalChunk ? pending.next : pending.after;
      const stalled = isFinalChunk && pending.items.length > 0 && pending.more === true && !advanced;
      const deliveryId = makeDeliveryId(
        slot.receiver,
        sub.senderId,
        sub.deliverFrom,
        slot.topic,
        pending.after,
        chunkNext,
        chunkIds,
      );
      const isSplit = pending.items.length > chunk.length || pending.offset > 0;
      const part = isSplit
        ? { index: pending.sentParts, count: pending.sentParts + Math.ceil((pending.items.length - pending.offset) / chunkSize) }
        : undefined;
      const given = await knock(
        runtime,
        slot.receiver,
        INBOX_ROUTE,
        handoffBody(sub.deliverFrom, slot.topic, sub.senderId, pending.after, chunkNext, chunk, sub.revision, {
          deliveryId,
          ackProtocol: 1,
          ...(part ? { part } : {}),
        }),
      );
      if (!given.ok) {
        if (OVERSIZED_ERROR_CODES.has(given.code) && chunk.length > 1) {
          const nextSize = Math.max(1, Math.floor(chunk.length / 2));
          sub.deliverLimit = Math.max(1, Math.min(sub.deliverLimit, nextSize));
          if (pending.offset === 0 && !pending.senderIgnoredLimit) {
            // Discard the oversized batch so the next turn refetches a smaller cursor-bearing page directly from the outbox.
            sub.pendingBatch = null;
          } else {
            pending.chunkSize = nextSize;
          }
          slot.senders.unshift(sub);
          queue.push(slot);
          break;
        }
        if (OVERSIZED_ERROR_CODES.has(given.code)) sub.deliverLimit = 1;
        sub.pendingBatch = null;
        if (OVERSIZED_ERROR_CODES.has(given.code) || isSplit || pending.more) report.unfinished = true;
        problems.push({ plugin: slot.receiver, code: given.code, route: INBOX_ROUTE, from: sub.deliverFrom, topic: slot.topic });
      } else {
        const hintedMax = Number.isInteger(given.data.maxBatchSize) && given.data.maxBatchSize > 0
          ? given.data.maxBatchSize
          : null;
        const explicitOversized = given.data.moved === false &&
          (given.data.rejected === true ||
            OVERSIZED_ERROR_CODES.has(given.data.code) ||
            (hintedMax !== null && hintedMax < chunk.length && (given.data.saved === 0 || given.data.saved === undefined)));

        if (given.data.ackProtocol === 1) {
          const consumed = given.data.consumedCount;
          const hasCursor = Object.hasOwn(given.data, "cursor") && given.data.cursor !== undefined;
          const movedFlag = given.data.moved;
          const movedValid = movedFlag === undefined || typeof movedFlag === "boolean";
          const isMoved = movedFlag === true;
          const isRejected = given.data.rejected === true;
          const isUnaccepted = given.data.accepted === false;
          const newOffset = Number.isInteger(consumed) ? pending.offset + consumed : -1;
          const completesBatch = newOffset === pending.items.length;
          const cursorValid = !hasCursor || isBookmark(given.data.cursor, limits);
          const badMove =
            !movedValid ||
            (isMoved && (!completesBatch || (consumed === 0 && chunk.length > 0) || !advanced)) ||
            ((isRejected || isUnaccepted) && consumed > 0);
          const badCursor =
            !cursorValid ||
            (hasCursor && (!completesBatch || !isMoved) && given.data.cursor !== pending.after) ||
            (isMoved && completesBatch && hasCursor && given.data.cursor !== pending.next);

          if (
            !Number.isInteger(consumed) ||
            consumed < 0 ||
            consumed > chunk.length ||
            badMove ||
            badCursor
          ) {
            sub.pendingBatch = null;
            report.unfinished = true;
            problems.push({ plugin: slot.receiver, code: "NOT_A_COURIER_ANSWER", route: INBOX_ROUTE, from: sub.deliverFrom, topic: slot.topic });
          } else if (given.data.stale === true || isUnaccepted) {
            sub.pendingBatch = null;
            if (isSplit || pending.more) report.unfinished = true;
          } else {
            const rawSaved = Number.isInteger(given.data.saved) && given.data.saved >= 0 ? given.data.saved : consumed;
            const carried = Math.min(rawSaved, consumed);
            if (carried > 0) {
              budget -= 1;
              report.handoffs += 1;
              report.delivered += carried;
            }
            if (!isRejected) pending.offset = newOffset;
            if (pending.offset < pending.items.length) {
              const remaining = pending.items.length - pending.offset;
              if (consumed === 0 && chunk.length <= 1) {
                sub.deliverLimit = 1;
                sub.pendingBatch = null;
                report.unfinished = true;
                problems.push({
                  plugin: slot.receiver,
                  code: typeof given.data.code === "string" ? given.data.code : "OVERSIZED_BATCH",
                  route: INBOX_ROUTE,
                  from: sub.deliverFrom,
                  topic: slot.topic,
                });
              } else {
                if (consumed === 0) {
                  const nextSize = hintedMax ? Math.max(1, Math.min(hintedMax, chunk.length - 1)) : Math.max(1, Math.floor(chunk.length / 2));
                  sub.deliverLimit = Math.max(1, Math.min(sub.deliverLimit, nextSize));
                  if (pending.offset === 0 && !pending.senderIgnoredLimit) {
                    sub.pendingBatch = null;
                  } else {
                    pending.chunkSize = nextSize;
                  }
                } else if (hintedMax) {
                  const nextLimit = Math.max(1, Math.min(sub.deliverLimit, hintedMax));
                  pending.chunkSize = Math.min(nextLimit, remaining);
                  sub.deliverLimit = nextLimit;
                } else {
                  const nextLimit = Math.max(1, Math.min(sub.deliverLimit, consumed));
                  pending.chunkSize = Math.min(nextLimit, pending.chunkSize, remaining);
                  sub.deliverLimit = nextLimit;
                }
                if (consumed > 0) pending.sentParts += 1;
                slot.senders.unshift(sub);
              }
            } else {
              if (hintedMax !== null) sub.deliverLimit = Math.max(1, Math.min(sub.deliverLimit, hintedMax));
              sub.pendingBatch = null;
              if (stalled) {
                report.unfinished = true;
                problems.push({ plugin: sub.senderId, code: "STALLED", route: OUTBOX_ROUTE, topic: slot.topic });
              } else if (!isMoved || !advanced) {
                if (!isMoved && (pending.more || isSplit) && advanced) report.unfinished = true;
              } else {
                if (pending.items.length === 0) sub.barePages += 1;
                sub.after = pending.next;
                sub.revision = isRevision(given.data.revision) ? given.data.revision : undefined;
                if (pending.more) slot.senders.push(sub);
              }
            }
          }
        } else if (given.data.stale === true || given.data.accepted === false) {
          sub.pendingBatch = null;
          if (isSplit || pending.more) report.unfinished = true;
        } else if (explicitOversized) {
          if (chunk.length > 1) {
            const nextSize = hintedMax ? Math.max(1, Math.min(hintedMax, chunk.length - 1)) : Math.max(1, Math.floor(chunk.length / 2));
            sub.deliverLimit = Math.max(1, Math.min(sub.deliverLimit, nextSize));
            if (pending.offset === 0 && !pending.senderIgnoredLimit) {
              sub.pendingBatch = null;
            } else {
              pending.chunkSize = nextSize;
            }
            slot.senders.unshift(sub);
          } else {
            sub.deliverLimit = 1;
            sub.pendingBatch = null;
            report.unfinished = true;
            problems.push({
              plugin: slot.receiver,
              code: typeof given.data.code === "string" ? given.data.code : "OVERSIZED_BATCH",
              route: INBOX_ROUTE,
              from: sub.deliverFrom,
              topic: slot.topic,
            });
          }
        } else if (!isFinalChunk) {
          // Non-final split chunks intentionally keep `next === after` so the bookmark never advances past the durably completed prefix.
          // Without `ackProtocol: 1`, only `saved > 0` proves durable progress; `{ saved: 0, moved: false }` may be a legacy refusal, so fail closed.
          const carried = Number.isInteger(given.data.saved) && given.data.saved > 0
            ? Math.min(given.data.saved, chunk.length)
            : 0;
          if (carried > 0) {
            budget -= 1;
            report.handoffs += 1;
            report.delivered += carried;
            pending.offset = end;
            pending.sentParts += 1;
            slot.senders.unshift(sub);
          } else {
            sub.pendingBatch = null;
            report.unfinished = true;
          }
        } else {
          if (hintedMax !== null) sub.deliverLimit = Math.max(1, Math.min(sub.deliverLimit, hintedMax));
          const rejected = given.data.moved === false;
          let carried = chunk.length;
          // A refused cursor counts only the items the receiver says it saved.
          if (rejected) carried = Number.isInteger(given.data.saved) && given.data.saved >= 0 ? Math.min(given.data.saved, carried) : 0;
          if (carried > 0) {
            budget -= 1;
            report.handoffs += 1;
            report.delivered += carried;
          }
          sub.pendingBatch = null;
          if (stalled) {
            report.unfinished = true;
            problems.push({ plugin: sub.senderId, code: "STALLED", route: OUTBOX_ROUTE, topic: slot.topic });
          } else if (rejected || !advanced) {
            // `{ moved: false }` is the inbox refusing the cursor. Do not keep paging from `next`.
            if (rejected && (pending.more || isSplit) && advanced) report.unfinished = true;
          } else {
            if (pending.items.length === 0) sub.barePages += 1;
            sub.after = pending.next;
            sub.revision = isRevision(given.data.revision) ? given.data.revision : undefined;
            if (pending.more) slot.senders.push(sub);
          }
        }
      }
      // Yield after one handoff on this `(receiver, want)` slot so later subscriptions get their turn.
      if (slot.senders.length > 0) queue.push(slot);
      break;
    }
  }
  return report;
}
