# The courier's doors

Status: the owner approved on 22 Nov 2026 (`courier-doors-20261122`,
`courier-limits-20261122`, `courier-install-20261122`), 23 Nov 2026
(`courier-registry-sender-slug-20261123`), 2 Dec 2026
(`courier-budget-fairness-kick-20261202`), and 29 Dec 2026
(`courier-node-runner-and-health-20261229`, superseding
`courier-install-20261122`, and `courier-pre-split-and-oversized-recovery-20261229`). The rule this
follows was locked on 22 Nov 2026 as `plugin-communication-rule-20261122` in
[dinkuskit/dinkuskit](https://github.com/dinkuskit/dinkuskit/blob/main/docs/plugin-communication.md).

EmDash runs each plugin in its own sandbox, and one plugin cannot call another.
The courier is store code that carries news between them. This page is the
contract a plugin implements to take part.

## When to use the courier

Use it for news that may arrive about a minute late: an order shipped, for
Reviews; a scheduled product page published, for Commerce. When a shopper is
waiting, or a minute late costs money, ask inline during the request instead.
A sender may also hold its own news: Commerce gives out `order.shipped`,
`order.tracking_updated`, `order.paid` and `cart.left` only once an item is 60
seconds old, so expect those one to two minutes after the event. For a sender
that gives its news out at once, host store code can pass
`courierKick({ from, topic })` to `ctx.waitUntil(...)`, with the 60-second
timer as the guaranteed durability backstop.

### Commerce shipping topics

| Topic | Item id | Purpose |
| --- | --- | --- |
| `order.shipped` | `<orderId>:shipped` | One-per-order shipment confirmation. Kept one-per-order so Reviews never sends duplicate review requests. |
| `order.tracking_updated` | `<orderId>:tracking:<seq>` | Post-send tracking updates carried to Store emails. Whole item stays `<= 7,500 B` (within the courier's 8 KB limit), held by Commerce for `SETTLED_MS = 60_000`, and `courierKick` eligible. |

## The two doors

Both are private routes that declare `methods: ["POST"]` and the permission
`plugins:manage`. The courier finds a door by its declared methods: EmDash
answers a route lookup for a Registry plugin even for a route the plugin never
declared, so a route that declares no methods is not a door. Every
request body and answer carries `courier: 1`.

A door **refuses any call that carries a person** (error `COURIER_ONLY`). Over
HTTP, EmDash lets a request reach a private route only for a signed-in person
with the route's permission, and every API token belongs to a person. The
courier calls from the store's own code with no person. So a call with no
person is the courier, and anything else is refused, even the store's
administrator.

A door's refusal starts its message with its code, as in
`COURIER_ONLY: Only the store's courier may use this door.` EmDash's sandbox
passes only the message of an error thrown inside a Registry plugin, under the
code `ROUTE_ERROR`, with the error's name in front:
`PluginRouteError: COURIER_ONLY: Only the store's courier may use this door.`
The courier finds the first `CODE: ` anywhere in that message, never only at
its start. A door written without the helpers does the same. The status below is
the one a door sets; a sandboxed door reached over HTTP answers 400 whatever it
set, and the courier never calls over HTTP.

| Code | Status | When |
| --- | --- | --- |
| `COURIER_ONLY` | 403 | The call carries a signed-in person. |
| `BAD_COURIER_REQUEST` | 400 | The call is not a courier request, or names an unknown operation. |
| `UNWANTED_TOPIC` | 400 | The delivery names a `(from, topic)` pair the inbox never asked for in `wants`. |
| `OVERSIZED_BATCH` | 400 | The delivery carries more items than the inbox's declared `maxBatchSize` (refused before any KV read or write). The courier halves its chunk size and adaptive outbox request limit down to 1 and retries. |
| `UNKNOWN_TOPIC` | 404 | The outbox does not send that topic. |
| `BAD_BATCH` | 500 | The topic's reader answered no item list, or more items than asked. The door never cuts an answer short, because its bookmark would pass items nobody was given. |
| `DELIVERY_FAILED` | 500 | The inbox's `deliver` handler threw; its bookmark stays where it was and that `(from, topic)` lane backs off. |

A door must never be public. The courier skips a public door and reports
`PUBLIC_DOOR`.

### `courier/outbox` (a plugin that sends news)

```json
{ "courier": 1, "op": "since", "topic": "order.shipped", "after": "41", "limit": 50 }
```

answers

```json
{
  "courier": 1,
  "items": [{ "id": "order-1042:shipment-1", "at": "2026-11-22T15:01:09Z", "data": { "orderId": "order-1042" } }],
  "next": "42",
  "more": false
}
```

- `after` is the receiver's bookmark, `null` the first time. Its meaning
  belongs to the sender: a sequence number, a time, a cursor.
- `next` is the bookmark after the last item given. `more` is `true` when news
  is still waiting after `next`.
- `id` is unique for the sender and topic, at most 200 characters. A second
  label on the same order is a new id.
- `at` is when it happened. `data` is a JSON object of at most 8 KB.
- An unknown topic answers `UNKNOWN_TOPIC`.
- The same item may be given again. A sender must not change what an id means.

### `courier/inbox` (a plugin that receives news)

```json
{
  "courier": 1,
  "op": "wants",
  "capabilities": ["pre-split-v1", "ack-prefix-v1"],
  "defaultMaxBatchSize": 3
}
```

`capabilities` advertises the courier's sender-side pre-splitting and prefix-ack
readiness (`COURIER_CAPABILITIES = ["pre-split-v1", "ack-prefix-v1"]`), and
`defaultMaxBatchSize` reports the safe per-delivery default (`SAFE_DEFAULT_DELIVER_ITEMS = 3`,
or lower when `limits.deliverItemsPerHandoff` lowers it).

`wants` answers what it listens to. Each entry names the bookmark, the outbox
that bookmark was saved for, the row's stored revision, how many items it takes
at a time, and optionally a verified `maxBatchSize`:

```json
{
  "courier": 1,
  "wants": [{
    "from": "dinkus-commerce",
    "topic": "order.shipped",
    "after": "41",
    "sender": "r_gshdrqaldna3r7sn",
    "revision": "7f3a",
    "limit": 50,
    "maxBatchSize": 3
  }]
}
```

- `from` names one sender (its plugin id or active Registry slug), or `"*"` to
  receive `topic` from **every** installed outbox that offers it:
  `{ "from": "*", "topic": "order.paid", "after": null, "cursors": { "r_shop": "41" }, "revisions": { "r_shop": "7f3a" }, "limit": 50 }`.
  Wildcard wants store bookmarks per concrete `<senderId>:<topic>` so multiple
  senders never clobber one another's cursor, ignore outboxes that answer
  `UNKNOWN_TOPIC`, and never report `SENDER_MISSING` when no sender is
  installed yet.
- `after` is the bookmark, or `null` when the receiver has none. Its meaning
  belongs to the sender.
- `sender` is the outbox id that bookmark was saved for. It is `null` for a
  plain string bookmark, and for no bookmark. A `wants` answer that omits
  `sender` is the older contract: the courier keeps `after` and does not send
  the adoption delivery below.
- `revision` is the per-lane stored revision of the bookmark, or `null` when
  that lane has no revision yet. From `wants`, the courier carries a revision
  only when it is `null` or a string of at most 128 characters. A `wants`
  answer that omits `revision` is the older contract: the delivery omits it
  too.
- `limit` is 1 to 100, and 50 when it is left out. The courier refuses any
  outbox batch with more than `limit` items.
- `maxBatchSize` is an optional verified per-delivery item cap (1 to 100).
  `inboxDoor` enforces `maxBatchSize` before touching KV, rejecting larger
  envelopes with `OVERSIZED_BATCH`.
- **Safe default cap and smaller sender page requests (`SAFE_DEFAULT_DELIVER_ITEMS = 3`):**
  To protect sandboxed receivers running under EmDash's per-route bridge call
  budget during mixed-version rollouts, the courier computes each lane's
  effective chunk ceiling as:
  - `Math.min(limit, maxBatchSize, limits.deliverItemsPerHandoff ?? maxItemsPerHandoff)`
    when the receiver declares `maxBatchSize`;
  - `Math.min(limit, SAFE_DEFAULT_DELIVER_ITEMS, limits.deliverItemsPerHandoff ?? SAFE_DEFAULT_DELIVER_ITEMS)`
    when `maxBatchSize` is omitted (so a store override never raises undeclared
    legacy receivers above `3`).
  The courier passes that effective ceiling as `limit` when requesting pages
  from `courier/outbox`. Compliant senders return cursor-bearing `<= 3`-item
  pages (`after -> next` advances every handoff), so legacy receivers never
  receive pinned `next === after` split chunks—preserving both `moved: false`
  stop-on-refusal and legacy `1m -> 2m -> 5m -> 15m -> 60m` backoff escalation.
- All bookmarks (with outbox sender identity and per-lane revisions), per-lane
  retry backoff, and `lastVisit` live in a single KV JSON record
  (`courier:state`) so an idle scheduled tick spends **1 KV read and 0 KV
  writes** per inbox (refreshing `lastVisit` every 4 minutes inside the
  5-minute `late` window, and migrating legacy `courier:after:*` keys once on
  upgrade). Targeted kicks (`kick: true`) do not write `lastVisit`, so a
  missing 60-second timer still surfaces as `"missing"`.
- Read-only health inspection sends `{ "courier": 1, "op": "inspect" }` instead
  of `"wants"`. It answers the same `wants` snapshot shape while performing zero
  KV writes (no `lastVisit` update and no legacy migration). Older bundled
  inboxes that do not support `"inspect"` refuse it with `BAD_COURIER_REQUEST`
  before touching KV; health inspection never falls back to `"wants"` and
  reports those inboxes as `INSPECT_UNSUPPORTED` in `problems`.

When `sender` is `null` and `after` is a bookmark, the courier adopts that
bookmark before it asks for news. The adoption delivery is empty, and `next`
equals `after`:

```json
{
  "courier": 1, "op": "deliver", "from": "dinkus-commerce", "topic": "order.shipped",
  "items": [], "after": "41", "next": "41",
  "sender": "r_gshdrqaldna3r7sn", "revision": "7f3a"
}
```

The receiver records `sender` on the bookmark and does not move it. It answers

```json
{ "courier": 1, "saved": 0, "moved": false, "bound": true, "revision": "8c1b" }
```

`bound` is `true` only when the bookmark now names that outbox. It is `false`
when the bookmark is no longer `after`, when it already names a different
outbox, or when the compare-and-set loses because the stored revision changed.
The courier then delivers nothing for that topic on this run, and the bookmark
stays where it was. A bookmark that already names this sender answers
`bound: true` with its current `revision` and writes nothing. The courier
carries `revision` from this answer when it is a string or `null`. When the
answer omits `revision`, the courier keeps the one from `wants`.

Then, for each batch:

```json
{
  "courier": 1, "op": "deliver", "from": "dinkus-commerce", "topic": "order.shipped",
  "items": [], "after": "41", "next": "42",
  "sender": "r_gshdrqaldna3r7sn", "revision": "8c1b",
  "deliveryId": "<sha256-hex>", "ackProtocol": 1
}
```

answers `{ "courier": 1, "saved": 1, "moved": true, "revision": "9d02" }`.

- `from` is the name the receiver asked for, so the bookmark key stays stable.
  `sender` is the outbox id that name resolved to. A legacy delivery may omit
  `sender`, `revision`, or both.
- `deliveryId` is a deterministic SHA-256 hex digest of
  `[version, receiver, senderId, from, topic, after, next, itemIds]`, so retries
  of the exact same envelope emit the exact same idempotency ID.
- `ackProtocol: 1` opts updated receivers into explicit prefix acknowledgement.
  When a batch must be split into multiple child envelopes (for example, when a
  non-compliant sender ignores the smaller `limit` and returns more items than
  the effective ceiling, or when a receiver rejects an envelope with
  `OVERSIZED_BATCH`), each child envelope carries `part: { index, count }` and
  non-final chunks pin `next === after` so the bookmark never advances past a
  durably completed prefix.
- **Prefix acknowledgement (`ackProtocol: 1`) and `OVERSIZED_BATCH` recovery:**
  - An `ackProtocol: 1` receiver may acknowledge a prefix or full chunk via
    `{ "courier": 1, "ackProtocol": 1, "consumedCount": N, "saved": M, "moved": false, "stale"?: boolean, "cursor"?: string | null, "maxBatchSize"?: number }`.
    The courier validates `consumedCount` (`0 <= consumedCount <= chunk.length`),
    `moved`, `rejected`, and any returned `cursor` fail-closed (reporting
    `NOT_A_COURIER_ANSWER` and halting the lane on mismatch), and halts on
    `stale: true` without advancing.
  - On a non-final split chunk, if a legacy receiver does not answer with
    `ackProtocol: 1`, the courier advances to the next chunk only when
    `saved > 0`; a plain `{ "courier": 1, "saved": 0, "moved": false }` stops
    the lane immediately (`unfinished: true`) without advancing or skipping items.
  - When a receiver rejects an envelope with `OVERSIZED_BATCH` (or another
    oversized code, `{ "moved": false, "rejected": true, "maxBatchSize": N }`,
    or `ackProtocol: 1` `consumedCount: 0`), the courier halves the lane's
    adaptive `outbox` request `limit` (or uses `maxBatchSize`, down to `1`).
    When nothing from the batch has been consumed yet and the sender respects
    `limit`, the courier discards the oversized batch and immediately refetches
    a smaller cursor-bearing page directly from `courier/outbox` so each
    accepted page advances the bookmark cleanly; it falls back to in-memory
    chunking only when a sender ignores `limit` or after an `ackProtocol: 1`
    prefix has already been consumed. Rejecting a 1-item envelope stops cleanly
    with `unfinished: true` and records the problem.
- Before calling `deliver`, the door verifies that `(from, topic)` matches its
  declared `wants` (`UNWANTED_TOPIC` if not), that its current bookmark matches
  `after` (or `after === null` on a sender rebind), and that its per-lane
  revision matches any carried `revision` (answering `{ "saved": 0, "moved": false }`
  without running `deliver` side effects if another run already moved the
  cursor).
- The receiver ignores an item id it already has. `saved` is how many were new.
- It moves its bookmark to `next` only after `deliver` returns, via
  `compareAndSet`, expecting the `revision` on the request (or, when a request
  omits `revision`, the per-lane revision sampled before `deliver` ran). A
  slower, older run never moves the bookmark back, and a cursor that changes
  and changes back before the compare-and-set does not match so the stale run
  cannot overwrite it. `moved` is `false` when the cursor was not applied; the
  bookmark is unchanged, and that answer omits `revision`. The courier stops
  paging that lane for the rest of the run and does not continue from `next`.
- When `moved` is `true`, the answer includes the lane's new `revision` when
  the receiver has one. The courier sends that revision on the next page. An
  accepted answer that omits `revision` makes the next page omit it too.
- The cursor belongs to the outbox the requested name resolved to. When
  `wants` reports a `sender` other than the outbox just resolved, the courier
  starts that outbox from the beginning (`after` is `null`). A bookmark saved
  as a plain string, from before the outbox id was recorded, still resumes for
  the outbox resolved while that string is adopted.
- If `deliver` throws (for example, an external API such as Katana answers
  `503`), the bookmark stays pinned at `after`—orders are **never** skipped—and
  only that `(from, topic)` lane backs off (`1m -> 2m -> 5m -> 15m -> 60m`),
  answering `retryAt` (or `blocked` for `"*"`) on `wants` so the courier spends
  zero outbox queries on it while waiting. Other topics and plugins keep moving.
  `courierStatus(ctx)` reports `{ state: "blocked", lastVisit, blocked }` until
  a retry succeeds and clears the lane.

## One run

1. List every installed plugin (trusted plugins from the site's config and
   Registry plugins) and keep those whose route list has a courier door. The
   store names no plugin.
2. Ask every inbox for `wants`, building the list of active `(receiver, want)`
   lanes that are not currently in retry backoff.
3. Deliver **round-robin**—at most **1 batch per lane per pass**—adopting any
   plain-string bookmark when `sender` is `null` before polling its outbox, and
   caching identical `(sender, topic, after)` outbox reads within the tick so
   multiple subscribers share a single D1 query. Lanes with `more: true` rejoin
   the back of the queue until `handoffsPerRun` is reached; the next run carries
   the rest.

A batch that is out of shape (an item over 8 KB, a repeated or missing id, a
bad time, more items than were asked for) is not delivered, so the receiver's bookmark
stays where it was. A concrete sender that is not installed is reported as
`SENDER_MISSING`. Any page that says `more: true` without a new cursor, even
an empty page, leaves the run unfinished and is reported as `STALLED`. An
empty page with a new cursor can continue the scan. Empty pages and refused
deliveries do not spend a handoff.

### Targeted post-write kick (`courierKick`)

A Cloudflare Worker's `ctx.waitUntil(...)` shares the HTTP request's **50-D1-query
and 10 ms CPU ceiling**, so running a full sweep after checkout risks blowing
the request's remaining budget. Host store code can instead trigger a narrow
best-effort kick right after a write, when the sender gives that news out at
once:

```ts
import { courierKick } from "@dinkuskit/courier/store";

ctx.waitUntil(courierKick({ from: "my-warehouse", topic: "stock.counted" }));
```

**Commerce's settled topics and `courierKick`.** Commerce holds each item
until it is 60 seconds old (`SETTLED_MS = 60_000` in its outbox), so that one
saved a moment later under an earlier time is never passed by. A kick right
after a payment therefore finds nothing; the 60-second timer carries
`order.paid`. `order.tracking_updated` is `courierKick` eligible as a
best-effort nudge (`courierKick({ from: "dinkus-commerce", topic: "order.tracking_updated" })`),
with the 60-second scheduled timer remaining the guaranteed durability backstop.

`courierKick` filters to that topic (and optional sender), defaults to at most
2 handoffs, skips `lastVisit` writes, coalesces duplicate in-flight kicks for
the same `(from, topic)` without blocking `courierTick()`, and relies on the
60-second `courierScheduled()` timer as the guaranteed durability backstop.

### Local Node runner and health inspection

When running outside Cloudflare Workers (such as local Node development), stores
do not receive minute Cron Triggers. `@dinkuskit/courier/store` provides an
opt-in Node interval runner and a programmatic health snapshot helper.

Start the runner once in your long-lived Astro server. If Node loads the
installed Courier package outside Astro's bundle, its default import of
`emdash/middleware` can fail with `Received protocol 'virtual:'`. Import the
helper in Astro server code instead. Use the same options for inspection:
`runner` supplies timing and results, not the runtime or the sender map.

```ts
import { courierHealth, startCourierRunner } from "@dinkuskit/courier/store";
import { withEmDashRuntime } from "emdash/middleware";

const store = {
  withEmDashRuntime,
  // For a config-mounted sender, also pass the id used to mount it:
  // senders: { "dinkus-commerce": COMMERCE_PLUGIN_ID },
};
const runner = startCourierRunner({
  ...store,
  intervalMs: 60_000, // clamped to [50, 3_600_000]
  unref: true,        // default: true, so Node exits cleanly
  immediate: false,   // set true to run one tick right away
});

export const readHealth = () => courierHealth({ ...store, runner });
export const stopCourier = () => runner.stop(); // Await this on shutdown.
```

- **Overlap & crash protection:** `startCourierRunner` guards ticks with an
  `inFlight` lock so slow ticks never stack, and isolates transient runtime or
  delivery errors so the host process never crashes. Call `runner.tick()` to
  trigger a tick manually or `runner.health()` for synchronous timing/error state.
- **Health inspection (`courierHealth`, `inspectCourierHealth`):**
  `inspectCourierHealth(runtime, options)` (from `@dinkuskit/courier`) and
  `courierHealth(options)` (from `@dinkuskit/courier/store`) report `status`
  (`"healthy" | "degraded" | "unhealthy"`), `doors`, `pending` counts, `blocked`
  lanes, `problems` and `wiring`. `courierHealth` adds `lastTickAt` and a
  sanitized `lastError`. Neither helper calls `deliver`, advances bookmarks,
  writes `lastVisit`, or exposes raw item payloads, secrets, or PII.
- **Reading the result:** An inbox that refuses `op: "inspect"` can still
  accept deliveries. `INSPECT_UNSUPPORTED` makes the snapshot `unhealthy`
  and leaves that inbox out of the pending count. Check `runner.health()`
  for the last run's result. Don't substitute `wants` for `inspect`: it can
  record a visit.

### Inventory & bidirectional sync rule

Plugins that synchronize stock with an external ERP or warehouse system (such as
Katana Inventory alongside Commerce) must preserve two invariants so retry
backoff and concurrent human edits in the warehouse never corrupt stock:

1. **Carry deltas or orders (`-qty`), never overwrite totals (`stock = N`):**
   Outbox events (`order.paid`, `inventory.adjusted`) carry discrete order or
   adjustment deltas keyed by immutable `id`s. When a backed-off lane reconnects
   after a warehouse outage during which staff adjusted damaged stock (`-2`) or
   logged a production batch (`+100`) directly in Katana, replaying the queued
   `-qty` sales orders composes cleanly on top of staff edits instead of
   clobbering them.
2. **Subtract pending unsynced outbox orders (`shelf - pending_unsynced_outbox`):**
   When an inventory plugin syncs an on-hand `shelf` count back to Commerce,
   Commerce computes sellable stock as `shelf - pending_unsynced_outbox`
   (subtracting paid local orders not yet acknowledged by the inventory plugin),
   so a shelf snapshot taken before queued `order.paid` handoffs land cannot
   resurrect already-sold units.

### Registry sender resolution

EmDash's Registry installer assigns each installed plugin an opaque id (such as
`r_gshdrqaldna3r7sn`) while recording its authoritative `registry_slug` (such as
`dinkus-commerce`) in EmDash's own `_plugin_state` table. A receiver may keep
asking for `from: "dinkus-commerce"`:

1. If the store passes `options.senders` (for example,
   `courierScheduled({ senders: { "dinkus-commerce": "r_gshdrqaldna3r7sn" } })`),
   the courier calls that exact outbox id and reports `SENDER_MISSING` if it has
   no installed outbox. **A plugin mounted from the site's config needs this
   entry**: see below.
2. Otherwise the courier matches an installed outbox whose plugin id or active
   Registry `registry_slug` equals `want.from`.
3. If more than one installed outbox matches (for example, two publishers or a
   configured and Registry install sharing the same slug), the courier refuses
   to guess and reports `SENDER_AMBIGUOUS`.
4. The `deliver` call still carries the receiver's requested `from` name so its
   bookmark key stays stable across installs.

### Config-mounted senders (`checkSenders`)

A Registry plugin mounted from the site's config (`sandboxed: [...]`) runs under
its opaque id but has no `_plugin_state.registry_slug` row, so step 2 cannot
match its slug. Without a `senders` entry, a receiver asking for `dinkus-commerce` is
answered `SENDER_MISSING` and its news waits, although both plugins run and the
receiver still sees the courier visiting.

`checkSenders(runtime, { senders })` from `@dinkuskit/courier` compares the map
with what is installed. It calls no plugin and answers a list, empty when the
wiring is sound:

| Code | Fields | Meaning |
| --- | --- | --- |
| `SENDER_NOT_MOUNTED` | `plugin`, `from` | `senders[from]` is `plugin`, but no installed plugin with that id has an outbox. |
| `SENDER_UNMAPPED` | `plugin` | `plugin` is an installed outbox with an opaque Registry id that neither `senders` nor an active slug row names. |

Every scheduled run (`courierScheduled`, `courierTick`) puts the same list in
its report as `wiring` and logs each entry with `console.error`. It lists
`SENDER_UNMAPPED` only when a receiver's sender was `SENDER_MISSING` in that
run, because `"*"` receivers need no name. The run still delivers what it can
and never throws. Bookmarks do not move while a sender is unmapped, so adding
the entry delivers the waiting news. A kick does not check the wiring.

## Limits of one run

| Limit | Value |
| --- | --- |
| Items in one handoff (`limit` ceiling) | 50, or up to 100 when the receiver asks |
| Safe default delivery & outbox page cap (`SAFE_DEFAULT_DELIVER_ITEMS`) | 3 for undeclared receivers; receivers may opt into higher caps via `maxBatchSize` (up to 100), or stores may lower via `limits.deliverItemsPerHandoff` |
| Handoffs in one run, across every receiver (an answer with nothing new is not one) | 20 (`courierKick` defaults to 2) |
| Bytes in one item | 8 KB |
| Topics one receiver may want | 20 |
| Characters in an id | 200 |

Shopify's REST API pages 50 records by default. EmDash's plugin storage reads
give 50 records by default and 100 at most, so a handoff of up to 100 is one
storage read. WordPress runs timed jobs at most once every 60 seconds.

## Helpers

`@dinkuskit/courier/doors` has `outboxDoor`, `inboxDoor`, `courierStatus` and
`INBOX_STATE_KEY`.
They hold the guard, the request checks, the single-record bookmark and backoff
bookkeeping, for sandboxed and trusted plugins. They import nothing: a refusal
is an Error named `PluginRouteError` with a string `code` and a number `status`,
which EmDash treats as its own `PluginRouteError`. They add about 6 KB minified
to a plugin that uses both doors (measured with Rolldown, as the Registry build
bundles)—well inside EmDash's 128 KiB Registry bundle cap. Importing the class
from `emdash` would bring about 12 KB of EmDash with it. A plugin may write its
own doors to this contract instead.

## How the big platforms do it

- Shopify pushes an `orders/fulfilled` webhook to apps, and tells apps to also
  run reconciliation jobs that fetch what changed. The courier is that fetch,
  run by the store.
- WooCommerce fires `woocommerce_order_status_completed` inside the same
  process.
- WordPress runs timed jobs on page load, at most once every 60 seconds.
