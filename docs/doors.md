# The courier's doors

Status: the owner approved on 22 Nov 2026 (`courier-doors-20261122`,
`courier-limits-20261122`, `courier-install-20261122`), 23 Nov 2026
(`courier-registry-sender-slug-20261123`), and 2 Dec 2026
(`courier-budget-fairness-kick-20261202`). The rule this
follows was locked on 22 Nov 2026 as `plugin-communication-rule-20261122` in
[dinkuskit/dinkuskit](https://github.com/dinkuskit/dinkuskit/blob/main/docs/plugin-communication.md).

EmDash runs each plugin in its own sandbox, and one plugin cannot call another.
The courier is store code that carries news between them. This page is the
contract a plugin implements to take part.

## When to use the courier

Use it for news that may arrive about a minute late: an order shipped, for
Reviews; a scheduled product page published, for Commerce. When a shopper is
waiting, or a minute late costs money, ask inline during the request instead.
For low-latency post-write propagation (such as `order.paid` reaching an
inventory or webhook plugin right after checkout), host store code can also
pass `courierKick({ from, topic })` to `ctx.waitUntil(...)` with the 60-second
timer as the guaranteed durability backstop.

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
{ "courier": 1, "op": "wants" }
```

answers what it listens to, from which bookmark, and how many items it takes
at a time:

```json
{ "courier": 1, "wants": [{ "from": "dinkus-commerce", "topic": "order.shipped", "after": "41", "limit": 50 }] }
```

- `from` names one sender (its plugin id or active Registry slug), or `"*"` to
  receive `topic` from **every** installed outbox that offers it:
  `{ "from": "*", "topic": "order.paid", "after": null, "cursors": { "r_shop": "41" }, "limit": 50 }`.
  Wildcard wants store bookmarks per concrete `<senderId>:<topic>` so multiple
  senders never clobber one another's cursor, ignore outboxes that answer
  `UNKNOWN_TOPIC`, and never report `SENDER_MISSING` when no sender is
  installed yet.
- `limit` is 1 to 100, and 50 when it is left out. The courier asks the sender
  for that many and refuses a batch with more.
- All bookmarks, per-lane retry backoff, and `lastVisit` live in a single KV
  JSON record (`courier:state`) so an idle scheduled tick spends **1 KV read
  and 0 KV writes** per inbox (refreshing `lastVisit` every 4 minutes inside
  the 5-minute `late` window, and migrating legacy `courier:after:*` keys once
  on upgrade). Targeted kicks (`kick: true`) do not write `lastVisit`, so a
  missing 60-second timer still surfaces as `"missing"`.

Then, for each batch:

```json
{
  "courier": 1, "op": "deliver", "from": "dinkus-commerce", "topic": "order.shipped",
  "items": [], "after": "41", "next": "42"
}
```

answers `{ "courier": 1, "saved": 1, "moved": true }`.

- Before calling `deliver`, the door verifies that `(from, topic)` matches its
  declared `wants` (`UNWANTED_TOPIC` if not) and that its current bookmark is
  still `after` (answering `{ "saved": 0, "moved": false }` without running
  `deliver` side effects if another run already moved the cursor).
- The receiver ignores an item id it already has.
- It moves its bookmark to `next` only after `deliver` returns, via
  `compareAndSet`. When an inbox answers `moved: false`, the courier stops
  paging that lane for the rest of the run.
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
3. Deliver **round-robin**—at most **1 batch per lane per pass**—while caching
   identical `(sender, topic, after)` outbox reads within the tick so multiple
   subscribers share a single D1 query. Lanes with `more: true` rejoin the back
   of the queue until `handoffsPerRun` is reached; the next run carries the
   rest.

A batch that is out of shape (an item over 8 KB, a repeated or missing id, a
bad time, more items than were asked for) is not delivered, so the receiver's bookmark
stays where it was. A concrete sender that is not installed is reported as
`SENDER_MISSING`.

### Targeted post-write kick (`courierKick`)

A Cloudflare Worker's `ctx.waitUntil(...)` shares the HTTP request's **50-D1-query
and 10 ms CPU ceiling**, so running a full sweep after checkout risks blowing
the request's remaining budget. Host store code can instead trigger a narrow
best-effort kick right after an urgent write:

```ts
import { courierKick } from "@dinkuskit/courier/store";

ctx.waitUntil(courierKick({ from: "dinkus-commerce", topic: "order.paid" }));
```

`courierKick` filters to that topic (and optional sender), defaults to at most
2 handoffs, skips `lastVisit` writes, coalesces duplicate in-flight kicks for
the same `(from, topic)` without blocking `courierTick()`, and relies on the
60-second `courierScheduled()` timer as the guaranteed durability backstop.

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
   no installed outbox.
2. Otherwise the courier matches an installed outbox whose plugin id or active
   Registry `registry_slug` equals `want.from`.
3. If more than one installed outbox matches (for example, two publishers or a
   configured and Registry install sharing the same slug), the courier refuses
   to guess and reports `SENDER_AMBIGUOUS`.
4. The `deliver` call still carries the receiver's requested `from` name so its
   bookmark key stays stable across installs.

## Limits of one run

| Limit | Value |
| --- | --- |
| Items in one handoff | 50, or up to 100 when the receiver asks |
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
