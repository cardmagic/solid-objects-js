import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import type { Database } from "../src/database/types.js"
import { IdempotencyConflict, Rejected, Unauthorized } from "../src/errors.js"
import { createRuntime, type SolidObjectsRuntime } from "../src/runtime.js"
import {
  createOutbox,
  placeOrder,
  relayOutbox,
} from "../examples/guides/transactional-outbox/outbox.js"
import { Order } from "../examples/guides/transactional-outbox/order.js"
import {
  orderRuntime,
  ownsOrder,
  requestShipment,
  saveOrder,
} from "../examples/guides/transactional-outbox/order-runtime.js"
import {
  openStore,
  saveThenShip,
  shipThenSave,
} from "../examples/guides/transactional-outbox/plain-order.js"
import {
  LocalShippingProvider,
  type ShippingProvider,
} from "../examples/guides/transactional-outbox/shipping-provider.js"
import { openShop } from "../examples/guides/transactional-outbox/shop.js"

const lamp = { id: "ada/1001", sku: "lamp", quantity: 2 }
const asAda = { authorizationContext: { customerId: "ada" } }
const asGrace = { authorizationContext: { customerId: "grace" } }
const stopTrigger = (name: string, event: string) =>
  `CREATE TRIGGER ${name} BEFORE ${event} BEGIN SELECT RAISE(ABORT, 'the process stopped'); END`

let directory: string
let path: string
let provider: LocalShippingProvider
const runtimes: SolidObjectsRuntime[] = []
const stores: DatabaseSync[] = []
const shops: Database[] = []

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "guide-outbox-"))
  path = join(directory, "shop.sqlite3")
  provider = new LocalShippingProvider()
})

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  for (const shop of shops.splice(0)) await shop.close()
  for (const store of stores.splice(0)) store.close()
  await rm(directory, { recursive: true, force: true })
})

function plainStore(): DatabaseSync {
  const store = openStore({ path })
  stores.push(store)
  return store
}

function countRows(store: DatabaseSync, table: "orders" | "outbox"): number {
  return Number(store.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count)
}

async function effectsIn(shop: Database): Promise<number> {
  const rows = await shop.connection((connection) =>
    connection.all<{ count: bigint }>("SELECT COUNT(*) AS count FROM solid_objects_effects"),
  )
  return Number(rows[0]?.count)
}

async function startOrders({
  retryDelayMilliseconds = () => 0,
}: {
  retryDelayMilliseconds?: (attempt: number) => number
} = {}): Promise<{ runtime: SolidObjectsRuntime; shop: Database }> {
  const runtime = orderRuntime({ path, provider, retryDelayMilliseconds })
  runtimes.push(runtime)
  await runtime.install()
  const shop = await openShop({ path })
  shops.push(shop)
  return { runtime, shop }
}

async function ordersIn(shop: Database): Promise<{ id: string; sku: string; quantity: number }[]> {
  const rows = await shop.connection((connection) =>
    connection.all<{ id: string; sku: string; quantity: bigint }>(
      "SELECT id, sku, quantity FROM orders ORDER BY id",
    ),
  )
  return rows.map((row) => ({ ...row, quantity: Number(row.quantity) }))
}

// Keep failed messages out of the retry window while a test inspects what the
// failed turn left behind; makeReadyNow makes the retry due on demand.
const delayedRetry = () => 60_000

async function makeReadyNow(runtime: SolidObjectsRuntime, messageId: string): Promise<void> {
  await runtime.settings.database.connection((connection) =>
    connection.run(
      `UPDATE ${runtime.repository.table("ready_messages")} SET available_at_ms = 0 WHERE message_id = ?`,
      [messageId],
    ),
  )
}

async function runUntil(
  runtime: SolidObjectsRuntime,
  condition: () => Promise<boolean>,
  failure: string,
): Promise<void> {
  const controller = new AbortController()
  const running = runtime.run(controller.signal)
  try {
    const deadline = Date.now() + 10_000
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error(failure)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  } finally {
    controller.abort()
    await running
  }
}

describe("the plain code", () => {
  it("leaves an order and no shipment when the process stops between the save and the call", async () => {
    const store = plainStore()
    const stopped: ShippingProvider = {
      ship: () => Promise.reject(new Error("the process stopped")),
    }

    await expect(saveThenShip({ database: store, provider: stopped, order: lamp })).rejects.toThrow(
      "the process stopped",
    )
    await expect(saveThenShip({ database: store, provider, order: lamp })).rejects.toThrow(
      /UNIQUE constraint failed/,
    )

    expect(countRows(store, "orders")).toBe(1)
    expect(provider.shipments.size).toBe(0)
  })

  it("ships an order that was never saved when the call comes first", async () => {
    const store = plainStore()
    store.exec(stopTrigger("stop_before_order", "INSERT ON orders"))

    await expect(shipThenSave({ database: store, provider, order: lamp })).rejects.toThrow(
      "the process stopped",
    )

    expect(countRows(store, "orders")).toBe(0)
    expect(provider.shipments.size).toBe(1)
  })
})

describe("the plain outbox fix", () => {
  it("leaves neither row when the process stops between the order insert and the outbox insert", () => {
    const store = plainStore()
    createOutbox({ database: store })
    store.exec(stopTrigger("stop_before_outbox", "INSERT ON outbox"))

    expect(() => placeOrder({ database: store, order: lamp })).toThrow("the process stopped")

    expect(countRows(store, "orders")).toBe(0)
    expect(countRows(store, "outbox")).toBe(0)
  })

  it("reports the original error when SQLite rolls back the transaction by itself", () => {
    const store = plainStore()
    createOutbox({ database: store })
    store.exec(
      "CREATE TRIGGER full_disk BEFORE INSERT ON outbox BEGIN SELECT RAISE(ROLLBACK, 'the disk is full'); END",
    )

    expect(() => placeOrder({ database: store, order: lamp })).toThrow("the disk is full")

    expect(countRows(store, "orders")).toBe(0)
    expect(countRows(store, "outbox")).toBe(0)
  })

  it("ships once when the relay loses the mark-sent update and sends again", async () => {
    const store = plainStore()
    createOutbox({ database: store })
    placeOrder({ database: store, order: lamp })
    store.exec(stopTrigger("stop_before_mark", "UPDATE OF sent_at ON outbox"))

    await expect(relayOutbox({ database: store, provider })).rejects.toThrow("the process stopped")
    store.exec("DROP TRIGGER stop_before_mark")
    expect(await relayOutbox({ database: store, provider })).toBe(1)
    expect(await relayOutbox({ database: store, provider })).toBe(0)

    expect(provider.calls).toEqual(["outbox:1", "outbox:1"])
    expect([...provider.shipments.values()]).toEqual([
      { shipmentId: "shipment-1", orderId: "ada/1001", sku: "lamp", quantity: 2 },
    ])
  })
})

describe("the Order actor", () => {
  it("commits the state, one order row, and one effect in one turn", async () => {
    const { runtime, shop } = await startOrders()

    expect(await runtime.ref(Order, lamp.id).with(asAda).place(lamp)).toEqual({ status: "placed" })

    expect(await ordersIn(shop)).toEqual([lamp])
    const placed = await runtime.ref(Order, lamp.id).snapshot(asAda)
    expect(placed).toMatchObject({ status: "placed", sku: "lamp", quantity: 2, shipmentId: null })
    expect(provider.calls).toEqual([])

    await runtime.testing.drain()

    expect(provider.calls).toEqual([placed.shipmentRequestId])
    expect(await runtime.ref(Order, lamp.id).snapshot(asAda)).toMatchObject({
      shipmentId: "shipment-1",
    })
  })

  it("leaves no order row and delivers no effect when the turn fails, then writes once on the rerun", async () => {
    const { runtime, shop } = await startOrders({ retryDelayMilliseconds: delayedRetry })
    await shop.connection((connection) =>
      connection.run(stopTrigger("stop_before_order", "INSERT ON orders")),
    )

    const message = await runtime.ref(Order, lamp.id).send.with(asAda).place(lamp)
    await runtime.testing.drain({ roles: ["actors"], maxPasses: 1 })
    await runtime.testing.drain({ roles: ["effects"] })

    expect(await message.status(asAda)).toBe("ready")
    expect(await ordersIn(shop)).toEqual([])
    expect(provider.shipments.size).toBe(0)
    expect(await runtime.ref(Order, lamp.id).snapshot(asAda)).toMatchObject({ status: "new" })

    await shop.connection((connection) => connection.run("DROP TRIGGER stop_before_order"))
    await makeReadyNow(runtime, message.id)
    await runtime.testing.drain()

    expect(await message.status(asAda)).toBe("completed")
    expect(await ordersIn(shop)).toEqual([lamp])
    expect(provider.shipments.size).toBe(1)
  })

  it("delivers the effect only while a process runs the runtime", async () => {
    const { runtime } = await startOrders()
    await runtime.ref(Order, lamp.id).with(asAda).place(lamp)
    expect(provider.shipments.size).toBe(0)

    await runUntil(
      runtime,
      async () => (await runtime.ref(Order, lamp.id).snapshot(asAda)).shipmentId !== null,
      "the Order did not record a shipment ID within 10 seconds of runtime.run(signal)",
    )

    expect(provider.shipments.size).toBe(1)
  })
})

describe("repeats", () => {
  it("keeps one shipment when the provider reply is lost and the effect runs again", async () => {
    const { runtime } = await startOrders()
    provider.loseNextReply()

    await runtime.ref(Order, lamp.id).with(asAda).place(lamp)
    await runtime.testing.drain()

    const order = await runtime.ref(Order, lamp.id).snapshot(asAda)
    expect(provider.calls).toEqual([order.shipmentRequestId, order.shipmentRequestId])
    expect(provider.shipments.size).toBe(1)
    expect(order.shipmentId).toBe("shipment-1")
  })

  it("applies a turn once when the same key, operation, and arguments arrive twice", async () => {
    const { runtime, shop } = await startOrders()
    const send = runtime.ref(Order, lamp.id).send.with({ ...asAda, idempotencyKey: "checkout:7" })

    const first = await send.place(lamp)
    const second = await send.place(lamp)
    await expect(send.place({ ...lamp, quantity: 3 })).rejects.toBeInstanceOf(IdempotencyConflict)
    await runtime.testing.drain()

    expect(second.id).toBe(first.id)
    expect(await second.result(asAda)).toEqual({ status: "placed" })
    expect(await ordersIn(shop)).toEqual([lamp])
    expect(provider.shipments.size).toBe(1)
  })

  it("fails when the orders table already has the order ID, and stages no effect", async () => {
    const { runtime, shop } = await startOrders()
    const existing = { ...lamp, sku: "chair", quantity: 1 }
    await shop.connection((connection) =>
      connection.run("INSERT INTO orders (id, sku, quantity) VALUES (?, ?, ?)", [
        existing.id,
        existing.sku,
        existing.quantity,
      ]),
    )

    await expect(runtime.ref(Order, lamp.id).with(asAda).place(lamp)).rejects.toMatchObject({
      name: "MessageFailed",
      details: { message: "UNIQUE constraint failed: orders.id" },
    })
    await runtime.testing.drain()

    expect(await ordersIn(shop)).toEqual([existing])
    expect(await effectsIn(shop)).toBe(0)
    expect(provider.calls).toEqual([])
    expect(await runtime.ref(Order, lamp.id).snapshot(asAda)).toMatchObject({ status: "new" })
  })

  it("rejects a second turn for an order that is already placed", async () => {
    const { runtime, shop } = await startOrders()
    const order = runtime.ref(Order, lamp.id).with(asAda)
    await order.place(lamp)

    await expect(order.place({ ...lamp, sku: "chair" })).rejects.toMatchObject({
      code: "order_already_placed",
    })
    await runtime.testing.drain()

    expect(await ordersIn(shop)).toEqual([lamp])
    expect(provider.shipments.size).toBe(1)
  })
})

describe("authorization", () => {
  it("refuses a caller who does not own the order and writes nothing", async () => {
    const { runtime, shop } = await startOrders()

    await expect(runtime.ref(Order, lamp.id).with(asGrace).place(lamp)).rejects.toBeInstanceOf(
      Unauthorized,
    )
    await expect(runtime.ref(Order, lamp.id).place(lamp)).rejects.toBeInstanceOf(Unauthorized)
    await runtime.testing.drain()

    expect(await ordersIn(shop)).toEqual([])
    expect(provider.shipments.size).toBe(0)
  })

  it("binds the caller to the customer part of the order ID", () => {
    expect(ownsOrder({ actorId: "ada/1001", authorizationContext: { customerId: "ada" } })).toBe(
      true,
    )
    expect(ownsOrder({ actorId: "ada/1001", authorizationContext: { customerId: "ad" } })).toBe(
      false,
    )
    expect(
      ownsOrder({ actorId: "ada/1001/2", authorizationContext: { customerId: "ada/1001" } }),
    ).toBe(false)
    expect(ownsOrder({ actorId: "ada/1001", authorizationContext: undefined })).toBe(false)
    expect(ownsOrder({ actorId: "ada", authorizationContext: { customerId: "ada" } })).toBe(false)
    expect(ownsOrder({ actorId: "/1001", authorizationContext: { customerId: "" } })).toBe(false)
  })
})

describe("the rules that test actors break on purpose", () => {
  let shop: Database
  let laterStepFailures = 0
  let ordersSeenBeforeFailure: string[][] = []

  class FailsAfterSavingOrder extends Actor {
    static override readonly actorType = "FailsAfterSavingOrder"

    status = "new"

    place({ sku, quantity }: { sku: string; quantity: number }): void {
      this.status = "placed"
      this.commitAction("save_order", { sku, quantity })
      this.commitAction("later_step", {})
      this.emit("request_shipment", { arguments: { orderId: this.actorId, sku, quantity } })
    }
  }

  class RejectedAfterStagingOrder extends Actor {
    static override readonly actorType = "RejectedAfterStagingOrder"

    status = "new"

    place({ sku, quantity }: { sku: string; quantity: number }): void {
      this.status = "placed"
      this.commitAction("save_order", { sku, quantity })
      this.emit("request_shipment", { arguments: { orderId: this.actorId, sku, quantity } })
      this.reject("out_of_stock", { message: "The lamp sold out" })
    }
  }

  class DirectWriteOrder extends Actor {
    static override readonly actorType = "DirectWriteOrder"

    async place({ sku, quantity }: { sku: string; quantity: number }): Promise<void> {
      await shop.connection((connection) =>
        connection.run("INSERT INTO orders (id, sku, quantity) VALUES (?, ?, ?)", [
          this.actorId,
          sku,
          quantity,
        ]),
      )
    }
  }

  async function startTestActors(): Promise<SolidObjectsRuntime> {
    laterStepFailures = 0
    ordersSeenBeforeFailure = []
    const runtime = createRuntime({
      database: sqlite({ path }),
      retryDelayMilliseconds: delayedRetry,
      authorizeMessage: ({ actorId, authorizationContext }) =>
        ownsOrder({ actorId, authorizationContext }),
      authorizeQuery: ({ actorId, authorizationContext }) =>
        ownsOrder({ actorId, authorizationContext }),
    })
    runtimes.push(runtime)
    runtime.register(FailsAfterSavingOrder)
    runtime.register(RejectedAfterStagingOrder)
    runtime.register(DirectWriteOrder)
    runtime.registerCommitAction("save_order", saveOrder)
    runtime.registerCommitAction("later_step", async (_argumentsValue, context) => {
      if (laterStepFailures === 0) return
      laterStepFailures -= 1
      const orders = await context.connection.all<{ id: string }>("SELECT id FROM orders")
      ordersSeenBeforeFailure.push(orders.map((order) => order.id))
      throw new Error("a later step of the turn failed")
    })
    runtime.registerEffect("request_shipment", requestShipment({ provider }))
    await runtime.install()
    shop = await openShop({ path })
    shops.push(shop)
    return runtime
  }

  it("rolls back the saved order row when a later step of the turn fails, then writes once on the rerun", async () => {
    const runtime = await startTestActors()
    laterStepFailures = 1

    const message = await runtime.ref(FailsAfterSavingOrder, lamp.id).send.with(asAda).place(lamp)
    await runtime.testing.drain({ roles: ["actors"], maxPasses: 1 })
    await runtime.testing.drain({ roles: ["effects"] })

    expect(ordersSeenBeforeFailure).toEqual([[lamp.id]])
    expect(await message.status(asAda)).toBe("ready")
    expect(await ordersIn(shop)).toEqual([])
    expect(provider.shipments.size).toBe(0)
    expect(await runtime.ref(FailsAfterSavingOrder, lamp.id).snapshot(asAda)).toMatchObject({
      status: "new",
    })

    await makeReadyNow(runtime, message.id)
    await runtime.testing.drain()

    expect(await message.status(asAda)).toBe("completed")
    expect(await ordersIn(shop)).toEqual([lamp])
    expect(provider.calls).toHaveLength(1)
    expect(await runtime.ref(FailsAfterSavingOrder, lamp.id).snapshot(asAda)).toMatchObject({
      status: "placed",
    })
  })

  it("leaves no order row and delivers no effect when the turn is rejected after it staged both", async () => {
    const runtime = await startTestActors()

    await expect(
      runtime.ref(RejectedAfterStagingOrder, lamp.id).with(asAda).place(lamp),
    ).rejects.toBeInstanceOf(Rejected)
    await runtime.testing.drain()

    expect(await ordersIn(shop)).toEqual([])
    expect(provider.shipments.size).toBe(0)
    expect(await runtime.ref(RejectedAfterStagingOrder, lamp.id).snapshot(asAda)).toMatchObject({
      status: "new",
    })
  })

  it("rejects a direct write to the orders table through the wrapped handle", async () => {
    const runtime = await startTestActors()

    await expect(
      runtime.ref(DirectWriteOrder, lamp.id).with(asAda).place(lamp),
    ).rejects.toMatchObject({ details: { name: "ApplicationWriteForbidden" } })

    expect(await ordersIn(shop)).toEqual([])
  })

  it("does not stop a write through a handle that the application did not wrap", async () => {
    const unwrapped = sqlite({ path })
    shops.push(unwrapped)
    const runtime = await startTestActors()
    shop = unwrapped

    await runtime.ref(DirectWriteOrder, lamp.id).with(asAda).place(lamp)

    expect(await ordersIn(unwrapped)).toEqual([lamp])
  })
})
