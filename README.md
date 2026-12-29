# DinkusKit courier

Carries news between the plugins installed in one EmDash store.

EmDash runs each plugin in its own sandbox, and one plugin cannot call another.
The store's own server code can reach every plugin from the inside, so the
courier runs there, about once a minute: it asks each plugin that listens what
it wants, asks the plugin that sends for news since then, and hands it over in
round-robin passes while sharing duplicate outbox reads.
It keeps nothing. Each receiving plugin keeps its bookmarks, per-lane retry
backoff, and visit timestamp in one KV record (`courier:state`) and ignores
news it already has, so a repeated run changes nothing.

It is a stopgap. It retires once EmDash ships plugin events and the plugins
have moved to them.

The contract a plugin implements is in [docs/doors.md](docs/doors.md).

## Add it to a store

The DinkusKit store template runs the courier from its existing timer. For
other Cloudflare stores using EmDash `>=1.4.0 <2`, install the package in the
store project:

```sh
npm install @dinkuskit/courier
# or
pnpm add @dinkuskit/courier
```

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

Expect order news one to two minutes after the event: Commerce gives an item
out only once it is 60 seconds old, and the timer's next run carries it.
`courierKick` does not shorten that. A kick right after a payment finds nothing,
so use it only for a sender that gives its news out at once
([docs/doors.md](docs/doors.md#targeted-post-write-kick-courierkick)).

### Name the senders you mount yourself

For EmDash Registry installs (whose runtime ids are opaque `r_...` hashes), the
courier resolves a receiver's requested sender slug (such as `dinkus-commerce`)
from EmDash's active `_plugin_state.registry_slug` rows and fails closed with
`SENDER_AMBIGUOUS` if more than one installed outbox matches.

A plugin mounted from the site's config (`sandboxed: [...]`) runs under the same
kind of id but has **no `registry_slug` row**, so nothing says which sender it
is, and receivers that ask for `dinkus-commerce` get no news: no order emails.
Pass `senders`, using the same constant that mounts the plugin so the two cannot
drift:

```ts
scheduled: courierScheduled({ senders: { "dinkus-commerce": COMMERCE_PLUGIN_ID } }),
```

A store running two installs side by side pins one the same way. When the map is
missing or wrong, each scheduled run logs an error with the exact plugin id
(`SENDER_UNMAPPED` or `SENDER_NOT_MOUNTED`) and returns it in the report's
`wiring`; it never throws from `scheduled()`. To show it elsewhere, such as an
admin notice, call `checkSenders`:

```ts
import { withEmDashRuntime } from "emdash/middleware";
import { checkSenders } from "@dinkuskit/courier";

const problems = await withEmDashRuntime((runtime) => checkSenders(runtime, { senders }));
```

**Node (local / self-hosted).** Use `@dinkuskit/courier` 0.3.0 or later for
the runner and health helpers. Start one runner in long-lived Astro server
code, not per request or in a standalone Node script. Import `withEmDashRuntime`
there so Astro resolves EmDash's virtual modules. Pass it and any `senders`
map to both calls:

```ts
import { courierHealth, startCourierRunner } from "@dinkuskit/courier/store";
import { withEmDashRuntime } from "emdash/middleware";

const store = { withEmDashRuntime }; // Add senders here for a config-mounted outbox.
const runner = startCourierRunner({ ...store, intervalMs: 60_000, immediate: true });

export const readHealth = () => courierHealth({ ...store, runner });
export const stopCourier = () => runner.stop(); // Await this on shutdown.
```

The timer skips overlapping ticks and lets Node exit by default.
`courierHealth` reports `status` (`"healthy" | "degraded" | "unhealthy"`),
`lastTickAt`, sanitized `lastError`, pending backlog counts, blocked lanes,
`problems`, and `wiring` without exposing raw item payloads, secrets, or PII.
Check `problems` before trusting a zero count: `INSPECT_UNSUPPORTED` means
the inbox couldn't be checked, not that delivery failed or it caught up.
See [docs/doors.md](docs/doors.md#local-node-runner-and-health-inspection) for
the full options.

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
      // Name a sender slug/id, or "*" to accept the topic from any installed outbox.
      wants: [{ from: "*", topic: "order.shipped" }],
      deliver: async ({ items }, ctx) => {
        // Save each item once, skipping ids already saved; return how many were new.
        return items.length;
      },
    }),
  },
};
```

`courierStatus(ctx)` tells a receiving plugin's admin page whether the courier
is `"visiting"`, `"late"`, `"missing"`, or `"blocked"` (with per-lane retry
details when `deliver` threw).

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

CI runs the suite on EmDash 1.5.0, 1.7.1 and 1.8.0 (the lockfile version).

## Development

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```
