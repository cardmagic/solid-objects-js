import {
  createRuntime,
  type CommitActionContext,
  type EffectContext,
  type JsonObject,
  type SolidObjectsRuntime,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"
import { Order } from "./order.js"
import type { ShippingProvider } from "./shipping-provider.js"

const CALLER_OPERATIONS = new Set(["place"])

export function ownsOrder({
  actorId,
  authorizationContext,
}: {
  actorId: string
  authorizationContext: unknown
}): boolean {
  if (typeof authorizationContext !== "object" || authorizationContext === null) return false
  if (!("customerId" in authorizationContext)) return false
  const owner = actorId.split("/")[0]
  return (
    typeof authorizationContext.customerId === "string" && authorizationContext.customerId === owner
  )
}

export async function saveOrder(
  { sku, quantity }: JsonObject,
  context: CommitActionContext,
): Promise<void> {
  await context.connection.run(
    "INSERT INTO orders (id, sku, quantity) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
    [context.actorId, sku, quantity],
  )
}

export function requestShipment({ provider }: { provider: ShippingProvider }) {
  return ({ orderId, sku, quantity }: JsonObject, context: EffectContext) =>
    provider.ship({
      idempotencyKey: context.id,
      orderId: String(orderId),
      sku: String(sku),
      quantity: Number(quantity),
    })
}

export function orderRuntime({
  path,
  provider,
  retryDelayMilliseconds,
}: {
  path: string
  provider: ShippingProvider
  retryDelayMilliseconds?: (attempt: number) => number
}): SolidObjectsRuntime {
  const runtime = createRuntime({
    database: sqlite({ path }),
    ...(retryDelayMilliseconds ? { retryDelayMilliseconds } : {}),
    authorizeMessage: ({ actorType, actorId, operation, authorizationContext }) =>
      actorType === Order.actorType &&
      CALLER_OPERATIONS.has(operation) &&
      ownsOrder({ actorId, authorizationContext }),
    authorizeQuery: ({ actorType, actorId, authorizationContext }) =>
      actorType === Order.actorType && ownsOrder({ actorId, authorizationContext }),
  })
  runtime.register(Order)
  runtime.registerCommitAction("save_order", saveOrder)
  runtime.registerEffect("request_shipment", requestShipment({ provider }))
  return runtime
}
