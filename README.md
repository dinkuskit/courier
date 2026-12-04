# DinkusKit courier

Carries news between the plugins installed in one EmDash store.

EmDash runs each plugin in its own sandbox, and one plugin cannot call another.
The store's own server code can reach every plugin from the inside, so the
courier runs there, about once a minute: it asks each plugin that listens what
it wants, asks the plugin that sends for news since then, and hands it over.
It keeps nothing. Each receiving plugin keeps its own bookmarks and ignores
news it already has, so a repeated run changes nothing.

It is a stopgap. It retires once EmDash ships plugin events and the plugins
have moved to them.

## Add it to a store

The [DinkusKit store template](https://github.com/dinkuskit/template-store) already
runs the courier from its Cloudflare timer. If you're adding Courier to another
Cloudflare store on EmDash 1.4.0 or later, install the
[v0.1.0 release](https://github.com/dinkuskit/courier/releases/tag/v0.1.0):

```sh
npm install github:dinkuskit/courier#v0.1.0
```

The store and plugin examples below work with that tag. Use the
[tagged door contract](https://github.com/dinkuskit/courier/blob/v0.1.0/docs/doors.md)
when developing against it.

**Cloudflare.** Run it from the Worker's `scheduled()` handler, which a once a
minute Cron Trigger (`"triggers": { "crons": ["* * * * *"] }`) calls:

```ts
import { courierScheduled } from "@dinkuskit/courier/store";

export default {
  // ...your fetch handler
  scheduled: courierScheduled(),
};
```

If the Worker already has a `scheduled()` handler, call
`courierScheduled()(controller, env, ctx)` from it.

**Node.** Not yet: self-hosted stores are not supported, and the way a Node
store runs the courier will be decided when they are.

## Add doors to a plugin

```ts
import { inboxDoor, outboxDoor } from "@dinkuskit/courier/doors";

export default {
  routes: {
    "courier/outbox": outboxDoor({
      "order.shipped": async ({ after, limit }, ctx) => {
        // Read shipments after the bookmark `after`, at most `limit` of them.
        return { items, next, more };
      },
    }),
    "courier/inbox": inboxDoor({
      // Use the installed sender's plugin id.
      wants: [{ from: "dinkus-commerce", topic: "order.shipped" }],
      deliver: async ({ items }, ctx) => {
        // Save each item once, skipping ids already saved; return how many were new.
      },
    }),
  },
};
```

`courierStatus(ctx)` tells a receiving plugin's admin page whether the courier
is `"visiting"`, `"late"`, or `"missing"`.

## Available on `main`, not in v0.1.0

- **Registry sender lookup.** Newer revisions can resolve a requested Registry slug
  to its installed `r_...` id and report `SENDER_AMBIGUOUS` if more than one
  outbox matches. A store can select one explicitly with `courierScheduled({ senders })`.
  The starter's existing pin includes this lookup, but not the features below.
- **Targeted delivery.** Import `courierKick` from `@dinkuskit/courier/store` and
  call `ctx.waitUntil(courierKick({ from: "dinkus-commerce", topic: "order.paid" }))`
  after saving urgent news. Keep the scheduled timer as the backstop.
- **Wildcard subscriptions and retry status.** Receivers can use `from: "*"`
  for a topic and see `"blocked"` with per-lane retry details in `courierStatus(ctx)`.

See the [door contract on `main`](docs/doors.md) for current source behavior.

## Proof

`npm test` runs a real EmDash runtime on Node's built-in SQLite with a sending
plugin, a receiving plugin, a plugin with no doors and one with a wrongly public
door. It shows that:

1. the courier finds the doors without the store naming any plugin;
2. it delivers with nobody signed in, carries only news since the bookmark, and
   a repeated delivery changes nothing;
3. a request from outside the store is refused before it reaches the plugin,
   and even the store's administrator is refused, through EmDash's own
   plugin-route policy code.

CI runs it on EmDash 1.5.0 and 1.6.0.

## Development

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

Product and contract decisions are GrillTrack ledger entries in
`.grilltrack/`. Change them only with `./scripts/grilltrack --project .`.
