import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  Actor,
  NonRetryableError,
  configure,
  type EffectContext,
  type EffectFailurePayload,
  type EffectSuccessPayload,
  type JsonObject,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

const LOST_REPLY_ORDER_ID = "order-lost-reply"
const REJECTED_ORDER_ID = "order-rejected"

type ShipmentArguments = { orderId: string; sku: string; quantity: number }
type ShipmentResult = { shipmentId: string }
type Shipment = { shipmentId: string; orderId: string; sku: string; quantity: number }
type ProviderCall = { orderId: string; contextId: string }

export class Order extends Actor {
  static override readonly actorType = "Order"

  shipmentId: string | null = null
  shipmentFailure: string | null = null

  place({ sku, quantity }: { sku: string; quantity: number }): { status: "placed" } {
    this.emit("request_shipment", {
      arguments: { orderId: this.actorId, sku, quantity },
      onSuccess: "shipmentStarted",
      onFailure: "shipmentFailed",
    })
    return { status: "placed" }
  }

  shipmentStarted({ result }: EffectSuccessPayload<ShipmentArguments, ShipmentResult>): void {
    this.shipmentId = result.shipmentId
  }

  shipmentFailed({ error }: EffectFailurePayload<ShipmentArguments>): void {
    this.shipmentFailure = `${error.name}: ${error.message}`
  }
}

export interface EffectRetryAndDedupSummary {
  lostReply: {
    callsBeforeDrain: number
    drainProcessed: number
    providerCalls: number
    uniqueContextIds: number
    createdShipments: number
    storedShipments: number
    deadEffects: number
    shipmentId: string | null
  }
  nonRetryableFailure: {
    drainProcessed: number
    providerCalls: number
    uniqueContextIds: number
    failureRecorded: string | null
    deadEffects: number
    deadEffectAttemptCount: number | null
    deadEffectError: { name: string; message: string } | null
  }
  temporaryStateRemoved: boolean
}

export async function proveEffectRetryAndDedup(): Promise<EffectRetryAndDedupSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-effect-retry-dedup-"))
  const providerCalls: ProviderCall[] = []
  const shipments = new Map<string, Shipment>()
  let shipmentsCreated = 0
  let replyLost = false

  const requestShipment = async (
    { orderId, sku, quantity }: JsonObject,
    context: EffectContext,
  ): Promise<ShipmentResult> => {
    providerCalls.push({ orderId: String(orderId), contextId: context.id })
    if (orderId === REJECTED_ORDER_ID) {
      throw new NonRetryableError("provider rejected the order")
    }
    // Delivery is at least once: a retry after a lost reply carries the same
    // context.id, so the provider returns the shipment it already stored instead
    // of creating a second one.
    let shipment = shipments.get(context.id)
    if (!shipment) {
      shipmentsCreated += 1
      shipment = {
        shipmentId: `shipment-${shipmentsCreated}`,
        orderId: String(orderId),
        sku: String(sku),
        quantity: Number(quantity),
      }
      shipments.set(context.id, shipment)
    }
    if (!replyLost) {
      replyLost = true
      throw new Error("the reply from the provider was lost")
    }
    return { shipmentId: shipment.shipmentId }
  }

  const callsFor = (orderId: string): ProviderCall[] =>
    providerCalls.filter((call) => call.orderId === orderId)
  const uniqueContextIds = (calls: ProviderCall[]): number =>
    new Set(calls.map((call) => call.contextId)).size

  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    // A zero retry delay proves the whole flow with runtime.testing.drain() and no sleeps.
    retryDelayMilliseconds: () => 0,
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })
  runtime.register(Order)
  runtime.registerEffect("request_shipment", requestShipment)

  let summary: Omit<EffectRetryAndDedupSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const lostReplyOrder = Order.ref(LOST_REPLY_ORDER_ID)
    const rejectedOrder = Order.ref(REJECTED_ORDER_ID)

    // 1. At-least-once retry with context.id deduplication: the first call loses
    // its reply, the retry carries the same context.id, and the provider stores
    // one shipment.
    await lostReplyOrder.place({ sku: "widget", quantity: 2 })
    const callsBeforeDrain = callsFor(LOST_REPLY_ORDER_ID).length
    assert.equal(callsBeforeDrain, 0)

    const lostReplyDrain = await runtime.testing.drain()
    const lostReplyCalls = callsFor(LOST_REPLY_ORDER_ID)
    assert.equal(lostReplyCalls.length, 2)
    assert.equal(uniqueContextIds(lostReplyCalls), 1)
    const storedShipments = shipments.size
    assert.equal(storedShipments, 1)
    const createdShipments = shipmentsCreated
    assert.equal(createdShipments, 1)
    const lostReplyShipmentId = await lostReplyOrder.shipmentId
    assert.equal(lostReplyShipmentId, "shipment-1")
    const lostReplyDeadEffects = await runtime.deadLetters.effects.all()
    assert.equal(lostReplyDeadEffects.length, 0)

    // 2. Non-retryable failure: a NonRetryableError dead-letters the effect after
    // one attempt and wakes the actor's failure callback.
    await rejectedOrder.place({ sku: "gizmo", quantity: 1 })
    const rejectedDrain = await runtime.testing.drain()
    const rejectedCalls = callsFor(REJECTED_ORDER_ID)
    assert.equal(rejectedCalls.length, 1)
    assert.equal(uniqueContextIds(rejectedCalls), 1)
    assert.equal(await rejectedOrder.shipmentId, null)
    const failureRecorded = await rejectedOrder.shipmentFailure
    assert.equal(failureRecorded, "NonRetryableError: provider rejected the order")

    const deadEffects = await runtime.deadLetters.effects.all()
    assert.equal(deadEffects.length, 1)
    const deadEffect = deadEffects[0]
    assert.ok(deadEffect)
    assert.equal(deadEffect.actorType, Order.actorType)
    assert.equal(deadEffect.actorId, REJECTED_ORDER_ID)
    assert.equal(deadEffect.attemptCount, 1)
    assert.deepEqual(deadEffect.error, {
      name: "NonRetryableError",
      message: "provider rejected the order",
    })
    const deadEffectError = deadEffect.error
      ? { name: String(deadEffect.error.name), message: String(deadEffect.error.message) }
      : null

    summary = {
      lostReply: {
        callsBeforeDrain,
        drainProcessed: lostReplyDrain,
        providerCalls: lostReplyCalls.length,
        uniqueContextIds: uniqueContextIds(lostReplyCalls),
        createdShipments,
        storedShipments,
        deadEffects: lostReplyDeadEffects.length,
        shipmentId: lostReplyShipmentId,
      },
      nonRetryableFailure: {
        drainProcessed: rejectedDrain,
        providerCalls: rejectedCalls.length,
        uniqueContextIds: uniqueContextIds(rejectedCalls),
        failureRecorded,
        deadEffects: deadEffects.length,
        deadEffectAttemptCount: deadEffect.attemptCount,
        deadEffectError,
      },
    }
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  return { ...summary, temporaryStateRemoved: true }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveEffectRetryAndDedup()
  console.log(JSON.stringify(summary, null, 2))
}
