// Compile-time checks that the declared types fit how a plugin and a store use them.
import { INBOX_STATE_KEY, inboxDoor, outboxDoor, courierStatus, type CourierStatus } from "@dinkuskit/courier/doors";
import { courierKick, courierScheduled } from "@dinkuskit/courier/store";
import { runCourier, type CourierReport } from "@dinkuskit/courier";

export const stateKey: "courier:state" = INBOX_STATE_KEY;

const outbox = outboxDoor({
  "order.shipped": async ({ after, limit }) => ({ items: [], next: after, more: limit < 0 }),
});
const inbox = inboxDoor({
  wants: [{ from: "*", topic: "order.shipped" }, { from: "dinkus-commerce", topic: "order.paid" }],
  deliver: async ({ items }) => items.length,
});
export const routes = { "courier/outbox": outbox, "courier/inbox": inbox };
export const scheduled = courierScheduled();
export const pinnedScheduled = courierScheduled({ senders: { "dinkus-commerce": "r_gshdrqaldna3r7sn" } });
export const kick = () => courierKick({ from: "dinkus-commerce", topic: "order.paid" });
export const topicKick = () => courierKick({ topic: "order.paid" });
export async function status(kv: Parameters<typeof courierStatus>[0]["kv"]): Promise<CourierStatus["state"]> {
  const res = await courierStatus({ kv });
  return res.blocked.length > 0 ? res.state : res.state;
}
export async function run(runtime: Parameters<typeof runCourier>[0]): Promise<CourierReport> {
  return runCourier(runtime, { senders: { "dinkus-commerce": "r_gshdrqaldna3r7sn" }, from: "dinkus-commerce", topic: "order.paid" });
}
export const runtimeShape: Parameters<typeof runCourier>[0] = {
  getPluginRouteMeta: () => ({ public: false, methods: ["POST"] }),
  handlePluginApiRoute: async () => ({ success: false, error: { code: "ROUTE_ERROR", message: "PluginRouteError: COURIER_ONLY: no" } }),
};
