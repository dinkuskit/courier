// Compile-time checks that the declared types fit how a plugin and a store use them.
import { INBOX_STATE_KEY, inboxDoor, outboxDoor, courierStatus, type CourierStatus } from "@dinkuskit/courier/doors";
import {
  courierHealth,
  courierKick,
  courierScheduled,
  startCourierRunner,
  type CourierRunner,
  type CourierStoreHealth,
} from "@dinkuskit/courier/store";
import {
  COURIER_CAPABILITIES,
  SAFE_DEFAULT_DELIVER_ITEMS,
  checkSenders,
  inspectCourierHealth,
  runCourier,
  type CourierHealthSnapshot,
  type CourierReport,
  type SenderProblem,
} from "@dinkuskit/courier";

export const stateKey: "courier:state" = INBOX_STATE_KEY;
export const defaultDeliverCap: 3 = SAFE_DEFAULT_DELIVER_ITEMS;
export const capabilities: readonly ["pre-split-v1", "ack-prefix-v1"] = COURIER_CAPABILITIES;

const outbox = outboxDoor({
  "order.shipped": async ({ after, limit }) => ({ items: [], next: after, more: limit < 0 }),
});
const inbox = inboxDoor({
  wants: [{ from: "*", topic: "order.shipped", maxBatchSize: 3 }, { from: "dinkus-commerce", topic: "order.paid" }],
  deliver: async ({ items }) => items.length,
});
export const routes = { "courier/outbox": outbox, "courier/inbox": inbox };
export const scheduled = courierScheduled();
export const pinnedScheduled = courierScheduled({ senders: { "dinkus-commerce": "r_gshdrqaldna3r7sn" } });
export const kick = () => courierKick({ from: "test-shop", topic: "order.shipped" });
export const topicKick = () => courierKick({ topic: "order.shipped" });
export async function status(kv: Parameters<typeof courierStatus>[0]["kv"]): Promise<CourierStatus["state"]> {
  const res = await courierStatus({ kv });
  return res.blocked.length > 0 ? res.state : res.state;
}
export async function run(runtime: Parameters<typeof runCourier>[0]): Promise<CourierReport> {
  return runCourier(runtime, { senders: { "dinkus-commerce": "r_gshdrqaldna3r7sn" }, from: "dinkus-commerce", topic: "order.paid" });
}
export async function wiring(runtime: Parameters<typeof checkSenders>[0]): Promise<string[]> {
  const problems: SenderProblem[] = await checkSenders(runtime, { senders: { "dinkus-commerce": "r_gshdrqaldna3r7sn" } });
  return problems.map((problem) => (problem.code === "SENDER_NOT_MOUNTED" ? problem.from : problem.plugin));
}

export async function health(runtime: Parameters<typeof inspectCourierHealth>[0]): Promise<{
  snapshot: CourierHealthSnapshot;
  store: CourierStoreHealth;
  runner: CourierRunner;
}> {
  const runner = startCourierRunner({ intervalMs: 60_000, unref: true, immediate: false });
  const snapshot = await inspectCourierHealth(runtime, { senders: { "dinkus-commerce": "r_gshdrqaldna3r7sn" } });
  const store = await courierHealth({ runner, runtime });
  await runner.stop();
  return { snapshot, store, runner };
}

export const customRuntime: Parameters<typeof runCourier>[0] = {
  configuredPlugins: [{ id: "dinkus-commerce" }],
  getPluginRouteMeta: () => ({ public: false, methods: ["POST"] }),
  handlePluginApiRoute: async () => ({
    success: false,
    error: { code: "ROUTE_ERROR", message: "COURIER_ONLY: Only the store's courier may use this door." },
  }),
};
