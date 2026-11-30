# The courier's doors

Status: the owner approved on 22 Nov 2026 (decisions `courier-doors-20261122`
and `courier-limits-20261122`). The rule this
follows was locked on 22 Nov 2026 as `plugin-communication-rule-20261122` in
[dinkuskit/dinkuskit](https://github.com/dinkuskit/dinkuskit/blob/main/docs/plugin-communication.md).

EmDash runs each plugin in its own sandbox, and one plugin cannot call another.
The courier is store code that carries news between them. This page is the
contract a plugin implements to take part.

## When to use the courier

Use it for news that may arrive about a minute late: an order shipped, for
Reviews; a scheduled product page published, for Commerce. When a shopper is
waiting, or a minute late costs money, ask inline during the request instead.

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
| `UNKNOWN_TOPIC` | 404 | The outbox does not send that topic. |
| `BAD_BATCH` | 500 | The topic's reader answered no item list, or more items than asked. The door never cuts an answer short, because its bookmark would pass items nobody was given. |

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

answers what it listens to. Each entry names the bookmark, the outbox that
bookmark was saved for, the row's stored revision, and how many items it takes
at a time:

```json
{
  "courier": 1,
  "wants": [{
    "from": "dinkus-commerce",
    "topic": "order.shipped",
    "after": "41",
    "sender": "r_gshdrqaldna3r7sn",
    "revision": "7f3a",
    "limit": 50
  }]
}
```

- `after` is the bookmark, or `null` when the receiver has none. Its meaning
  belongs to the sender.
- `sender` is the outbox id that bookmark was saved for. It is `null` for a
  plain string bookmark, and for no bookmark. A `wants` answer that omits
  `sender` is the older contract: the courier keeps `after` and does not send
  the adoption delivery below.
- `revision` is the stored revision of the bookmark row, or `null` when that
  row is missing or has no revision. From `wants`, the courier carries a
  revision only when it is `null` or a string of at most 128 characters. A
  `wants` answer that omits `revision` is the older contract: the delivery
  omits it too.
- `limit` is 1 to 100, and 50 when it is left out. The courier asks the sender
  for that many and refuses a batch with more.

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
  "sender": "r_gshdrqaldna3r7sn", "revision": "8c1b"
}
```

answers `{ "courier": 1, "saved": 1, "moved": true, "revision": "9d02" }`.

- `from` is the name the receiver asked for, so the bookmark key stays stable.
  `sender` is the outbox id that name resolved to. A legacy delivery may omit
  `sender`, `revision`, or both.
- The receiver ignores an item id it already has. `saved` is how many were new.
- It moves its bookmark to `next` only after the items are saved, and only
  when the bookmark is still `after`. The compare-and-set expects the
  `revision` on the request. A request that omits `revision` is still
  accepted: the receiver reads the row's revision before saving the items and
  expects that one. A slower, older run never moves the bookmark back. A
  cursor that changes and changes back before the compare-and-set does not
  match, so the stale run does not overwrite it. `moved` is `false` when the
  cursor was not applied; the bookmark is unchanged, and that answer omits
  `revision`. The courier stops paging there and does not continue from
  `next`.
- When `moved` is `true`, the answer includes the bookmark row's new
  `revision` when the receiver has one. The courier sends that revision on
  the next page. An accepted answer that omits `revision` makes the next page
  omit it too.
- The cursor belongs to the outbox the requested name resolved to. When
  `wants` reports a `sender` other than the outbox just resolved, the courier
  starts that outbox from the beginning (`after` is `null`). A bookmark saved
  as a plain string, from before the outbox id was recorded, still resumes
  for the outbox resolved while that string is adopted.
- The receiver keeps the time of the last `wants` call, so its admin page can
  say when the courier last came, or that it is missing.

## One run

1. List every installed plugin (trusted plugins from the site's config and
   Registry plugins) and keep those whose route list has a courier door. The
   store names no plugin.
2. For each inbox: ask `wants`. For each wanted topic, adopt a plain string
   bookmark when `sender` is `null`, then ask the sender's outbox `since` the
   bookmark and `deliver` the batch, until the sender says there is no more.
3. Stop at the run's limits; the next run carries the rest.

A batch that is out of shape (an item over 8 KB, a repeated or missing id, a
bad time, more items than were asked for) is not delivered, so the receiver's bookmark
stays where it was. A sender that is not installed is reported as
`SENDER_MISSING`. A page of items that says `more: true` without a new cursor
leaves the run unfinished and is reported as `STALLED`. An empty page and a
refused delivery do not spend a handoff.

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
| Handoffs in one run, across every receiver (an answer with nothing new is not one) | 20 |
| Bytes in one item | 8 KB |
| Topics one receiver may want | 20 |
| Characters in an id | 200 |

Shopify's REST API pages 50 records by default. EmDash's plugin storage reads
give 50 records by default and 100 at most, so a handoff of up to 100 is one
storage read. WordPress runs timed jobs at most once every 60 seconds.

## Helpers

`@dinkuskit/courier/doors` has `outboxDoor`, `inboxDoor` and `courierStatus`.
They hold the guard, the request checks and the bookmark bookkeeping, for
sandboxed and trusted plugins. They import nothing: a refusal is an Error
named `PluginRouteError` with a string `code` and a number `status`, which
EmDash 1.4 and 1.5 both treat as their own `PluginRouteError`. They add about
2.7 KB minified to a plugin that uses both doors (measured with Rolldown, as
the Registry build bundles). Importing the class from `emdash` would bring
about 12 KB of EmDash with it. A
plugin may write its own doors to this contract instead.

## How the big platforms do it

- Shopify pushes an `orders/fulfilled` webhook to apps, and tells apps to also
  run reconciliation jobs that fetch what changed. The courier is that fetch,
  run by the store.
- WooCommerce fires `woocommerce_order_status_completed` inside the same
  process.
- WordPress runs timed jobs on page load, at most once every 60 seconds.
