import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Actor, configure } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

const WAREHOUSE_ID = "warehouse"
const PAYMENTS_ID = "payments"

export type PaymentOutcome = "accepted" | "declined"

export class Order extends Actor {
  static override readonly actorType = "Order"

  status = "pending"
  events: string[] = []
  quantity = 0
  paymentOutcome: PaymentOutcome = "accepted"

  place({ quantity, paymentOutcome }: { quantity: number; paymentOutcome: PaymentOutcome }): void {
    if (this.status !== "pending") return
    if (!Number.isInteger(quantity) || quantity < 1) return
    this.quantity = quantity
    this.paymentOutcome = paymentOutcome
    this.status = "reserving"
    this.sendTo(Warehouse.ref(WAREHOUSE_ID)).reserve({
      orderId: this.actorId,
      quantity,
    })
  }

  stockReserved(): void {
    if (this.status !== "reserving") return
    this.events = [...this.events, "stock reserved"]
    this.status = "awaiting_payment"
    this.sendTo(Payments.ref(PAYMENTS_ID)).charge({
      orderId: this.actorId,
      paymentOutcome: this.paymentOutcome,
    })
  }

  stockUnavailable(): void {
    if (this.status !== "reserving") return
    this.events = [...this.events, "stock unavailable"]
    this.status = "unavailable"
  }

  paymentAccepted(): void {
    if (this.status !== "awaiting_payment") return
    this.events = [...this.events, "payment accepted"]
    this.status = "confirmed"
  }

  paymentDeclined(): void {
    if (this.status !== "awaiting_payment") return
    this.events = [...this.events, "payment declined"]
    this.status = "releasing"
    this.sendTo(Warehouse.ref(WAREHOUSE_ID)).release({ orderId: this.actorId })
  }

  cancel(): void {
    if (this.status !== "confirmed") return
    this.status = "releasing"
    this.sendTo(Warehouse.ref(WAREHOUSE_ID)).release({ orderId: this.actorId })
  }

  stockReleased(): void {
    if (this.status !== "releasing") return
    this.events = [...this.events, "stock released"]
    this.status = "cancelled"
  }
}

export class Warehouse extends Actor {
  static override readonly actorType = "Warehouse"

  stock = 2
  reserved: string[] = []
  reservedQuantities: Record<string, number> = {}
  // Order IDs whose reservation is finished, either released or rejected.
  handled: string[] = []

  reserve({ orderId, quantity }: { orderId: string; quantity: number }): void {
    if (this.reserved.includes(orderId) || this.handled.includes(orderId)) return
    if (!Number.isInteger(quantity) || quantity < 1) return
    if (quantity > this.stock) {
      this.handled = [...this.handled, orderId]
      this.sendTo(Order.ref(orderId)).stockUnavailable()
      return
    }
    this.stock -= quantity
    this.reserved = [...this.reserved, orderId]
    this.reservedQuantities = { ...this.reservedQuantities, [orderId]: quantity }
    this.sendTo(Order.ref(orderId)).stockReserved()
  }

  release({ orderId }: { orderId: string }): void {
    const quantity = Object.hasOwn(this.reservedQuantities, orderId)
      ? this.reservedQuantities[orderId]
      : undefined
    if (quantity === undefined) return
    this.reserved = this.reserved.filter((reservedOrderId) => reservedOrderId !== orderId)
    const remainingQuantities = { ...this.reservedQuantities }
    delete remainingQuantities[orderId]
    this.reservedQuantities = remainingQuantities
    this.handled = [...this.handled, orderId]
    this.stock += quantity
    this.sendTo(Order.ref(orderId)).stockReleased()
  }
}

export class Payments extends Actor {
  static override readonly actorType = "Payments"

  charged: string[] = []

  charge({ orderId, paymentOutcome }: { orderId: string; paymentOutcome: PaymentOutcome }): void {
    if (paymentOutcome === "declined") {
      this.sendTo(Order.ref(orderId)).paymentDeclined()
      return
    }
    if (this.charged.includes(orderId)) return
    this.charged = [...this.charged, orderId]
    this.sendTo(Order.ref(orderId)).paymentAccepted()
  }
}

export interface OrderView {
  status: string
  events: string[]
}

export interface WarehouseView {
  stock: number
  reserved: string[]
}

export interface OrderSagaCompensationSummary {
  multiUnitOrder: OrderView
  warehouseAfterMultiUnitOrder: WarehouseView
  confirmedOrder: OrderView
  warehouseAfterConfirmedOrder: WarehouseView
  declinedOrder: OrderView
  warehouseAfterDeclinedOrder: WarehouseView
  lastUnitOrder: OrderView
  warehouseAfterLastUnitOrder: WarehouseView
  unavailableOrder: OrderView
  warehouseAfterUnavailableOrder: WarehouseView
  duplicateRelease: {
    orderAfterFirstRelease: OrderView
    orderAfterRepeatedRelease: OrderView
    warehouseAfterFirstRelease: WarehouseView
    warehouseAfterRepeatedRelease: WarehouseView
    stockRestoredOnce: boolean
  }
  payments: { charged: string[] }
  temporaryStateRemoved: boolean
}

const expectedSummary: OrderSagaCompensationSummary = {
  multiUnitOrder: {
    status: "cancelled",
    events: ["stock reserved", "payment declined", "stock released"],
  },
  warehouseAfterMultiUnitOrder: { stock: 2, reserved: [] },
  confirmedOrder: { status: "confirmed", events: ["stock reserved", "payment accepted"] },
  warehouseAfterConfirmedOrder: { stock: 1, reserved: ["ok"] },
  declinedOrder: {
    status: "cancelled",
    events: ["stock reserved", "payment declined", "stock released"],
  },
  warehouseAfterDeclinedOrder: { stock: 1, reserved: ["ok"] },
  lastUnitOrder: { status: "confirmed", events: ["stock reserved", "payment accepted"] },
  warehouseAfterLastUnitOrder: { stock: 0, reserved: ["ok", "second"] },
  unavailableOrder: { status: "unavailable", events: ["stock unavailable"] },
  warehouseAfterUnavailableOrder: { stock: 0, reserved: ["ok", "second"] },
  duplicateRelease: {
    orderAfterFirstRelease: {
      status: "cancelled",
      events: ["stock reserved", "payment accepted", "stock released"],
    },
    orderAfterRepeatedRelease: {
      status: "cancelled",
      events: ["stock reserved", "payment accepted", "stock released"],
    },
    warehouseAfterFirstRelease: { stock: 1, reserved: ["second"] },
    warehouseAfterRepeatedRelease: { stock: 1, reserved: ["second"] },
    stockRestoredOnce: true,
  },
  payments: { charged: ["ok", "second"] },
  temporaryStateRemoved: true,
}

function orderView(snapshot: {
  readonly status: string
  readonly events: readonly string[]
}): OrderView {
  return { status: snapshot.status, events: [...snapshot.events] }
}

function warehouseView(snapshot: {
  readonly stock: number
  readonly reserved: readonly string[]
}): WarehouseView {
  return { stock: snapshot.stock, reserved: [...snapshot.reserved] }
}

export async function proveOrderSagaCompensation(): Promise<OrderSagaCompensationSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-order-saga-compensation-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    // Local demo only: these callbacks allow every call, so replace them before
    // the app accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
  })
  runtime.register(Order)
  runtime.register(Warehouse)
  runtime.register(Payments)

  let summary: Omit<OrderSagaCompensationSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const warehouse = Warehouse.ref(WAREHOUSE_ID)
    const payments = Payments.ref(PAYMENTS_ID)
    const multiUnitOrder = Order.ref("bulk")
    const confirmedOrder = Order.ref("ok")
    const declinedOrder = Order.ref("declined")
    const lastUnitOrder = Order.ref("second")
    const unavailableOrder = Order.ref("empty")

    // 1. An order for both units reserves them together. When payment is
    // declined, the compensating release restores both recorded units.
    await multiUnitOrder.place({ quantity: 2, paymentOutcome: "declined" })
    assert.equal(await runtime.testing.drain(), 6)
    const multiUnitOrderView = orderView(await multiUnitOrder.snapshot())
    assert.deepEqual(multiUnitOrderView, expectedSummary.multiUnitOrder)
    const warehouseAfterMultiUnitOrder = warehouseView(await warehouse.snapshot())
    assert.deepEqual(warehouseAfterMultiUnitOrder, expectedSummary.warehouseAfterMultiUnitOrder)

    // 2. A paid order reserves one of the two units and becomes confirmed.
    await confirmedOrder.place({ quantity: 1, paymentOutcome: "accepted" })
    assert.equal(await runtime.testing.drain(), 4)
    const confirmedOrderView = orderView(await confirmedOrder.snapshot())
    assert.deepEqual(confirmedOrderView, expectedSummary.confirmedOrder)
    const warehouseAfterConfirmedOrder = warehouseView(await warehouse.snapshot())
    assert.deepEqual(warehouseAfterConfirmedOrder, expectedSummary.warehouseAfterConfirmedOrder)

    // Invalid quantities are rejected before the order reserves anything.
    const invalidOrder = Order.ref("invalid")
    await invalidOrder.place({ quantity: 0, paymentOutcome: "accepted" })
    assert.equal((await invalidOrder.snapshot()).status, "pending")

    // Duplicate place, reserve, charge, and stockReleased messages are harmless:
    // each operation checks the state it already recorded.
    await confirmedOrder.send.place({ quantity: 1, paymentOutcome: "accepted" })
    await warehouse.send.reserve({ orderId: "ok", quantity: 1 })
    await payments.send.charge({ orderId: "ok", paymentOutcome: "accepted" })
    await confirmedOrder.send.stockReleased()
    assert.equal(await runtime.testing.drain(), 4)
    assert.deepEqual(orderView(await confirmedOrder.snapshot()), expectedSummary.confirmedOrder)
    assert.deepEqual(
      warehouseView(await warehouse.snapshot()),
      expectedSummary.warehouseAfterConfirmedOrder,
    )

    // 3. A declined payment sends a compensating release to the warehouse, which
    // restores the unit, and the order ends cancelled.
    await declinedOrder.place({ quantity: 1, paymentOutcome: "declined" })
    assert.equal(await runtime.testing.drain(), 6)
    const declinedOrderView = orderView(await declinedOrder.snapshot())
    assert.deepEqual(declinedOrderView, expectedSummary.declinedOrder)
    const warehouseAfterDeclinedOrder = warehouseView(await warehouse.snapshot())
    assert.deepEqual(warehouseAfterDeclinedOrder, expectedSummary.warehouseAfterDeclinedOrder)

    // 4. Another paid order takes the last unit.
    await lastUnitOrder.place({ quantity: 1, paymentOutcome: "accepted" })
    assert.equal(await runtime.testing.drain(), 4)
    const lastUnitOrderView = orderView(await lastUnitOrder.snapshot())
    assert.deepEqual(lastUnitOrderView, expectedSummary.lastUnitOrder)
    const warehouseAfterLastUnitOrder = warehouseView(await warehouse.snapshot())
    assert.deepEqual(warehouseAfterLastUnitOrder, expectedSummary.warehouseAfterLastUnitOrder)

    // 5. With no stock left, the order becomes unavailable and never contacts payment.
    const paymentsBeforeUnavailable = { charged: [...(await payments.snapshot()).charged] }
    await unavailableOrder.place({ quantity: 1, paymentOutcome: "accepted" })
    assert.equal(await runtime.testing.drain(), 2)
    const unavailableOrderView = orderView(await unavailableOrder.snapshot())
    assert.deepEqual(unavailableOrderView, expectedSummary.unavailableOrder)
    const warehouseAfterUnavailableOrder = warehouseView(await warehouse.snapshot())
    assert.deepEqual(warehouseAfterUnavailableOrder, expectedSummary.warehouseAfterUnavailableOrder)
    const paymentsAfterUnavailable = { charged: [...(await payments.snapshot()).charged] }
    assert.deepEqual(paymentsAfterUnavailable, paymentsBeforeUnavailable)

    // 6. Cancelling the confirmed order releases its unit. Repeating the release
    // message for that already released order changes nothing.
    await confirmedOrder.cancel()
    assert.equal(await runtime.testing.drain(), 2)
    const orderAfterFirstRelease = orderView(await confirmedOrder.snapshot())
    assert.deepEqual(
      orderAfterFirstRelease,
      expectedSummary.duplicateRelease.orderAfterFirstRelease,
    )
    const warehouseAfterFirstRelease = warehouseView(await warehouse.snapshot())
    assert.deepEqual(
      warehouseAfterFirstRelease,
      expectedSummary.duplicateRelease.warehouseAfterFirstRelease,
    )
    await warehouse.send.release({ orderId: "ok" })
    assert.equal(await runtime.testing.drain(), 1)
    const orderAfterRepeatedRelease = orderView(await confirmedOrder.snapshot())
    assert.deepEqual(
      orderAfterRepeatedRelease,
      expectedSummary.duplicateRelease.orderAfterRepeatedRelease,
    )
    const warehouseAfterRepeatedRelease = warehouseView(await warehouse.snapshot())
    assert.deepEqual(
      warehouseAfterRepeatedRelease,
      expectedSummary.duplicateRelease.warehouseAfterRepeatedRelease,
    )
    const duplicateRelease = {
      orderAfterFirstRelease,
      orderAfterRepeatedRelease,
      warehouseAfterFirstRelease,
      warehouseAfterRepeatedRelease,
      stockRestoredOnce:
        warehouseAfterFirstRelease.stock === 1 && warehouseAfterRepeatedRelease.stock === 1,
    }
    assert.deepEqual(duplicateRelease, expectedSummary.duplicateRelease)

    // A late replay of a reserve message for a released or unavailable order
    // is ignored instead of reserving stock for a finished order.
    await warehouse.send.reserve({ orderId: "ok", quantity: 1 })
    await warehouse.send.reserve({ orderId: "empty", quantity: 1 })
    assert.equal(await runtime.testing.drain(), 2)
    assert.deepEqual(
      orderView(await confirmedOrder.snapshot()),
      expectedSummary.duplicateRelease.orderAfterRepeatedRelease,
    )
    assert.deepEqual(
      warehouseView(await warehouse.snapshot()),
      expectedSummary.duplicateRelease.warehouseAfterRepeatedRelease,
    )
    assert.deepEqual(orderView(await unavailableOrder.snapshot()), expectedSummary.unavailableOrder)

    const paymentsSnapshot = { charged: [...(await payments.snapshot()).charged] }
    assert.deepEqual(paymentsSnapshot, expectedSummary.payments)

    summary = {
      multiUnitOrder: multiUnitOrderView,
      warehouseAfterMultiUnitOrder,
      confirmedOrder: confirmedOrderView,
      warehouseAfterConfirmedOrder,
      declinedOrder: declinedOrderView,
      warehouseAfterDeclinedOrder,
      lastUnitOrder: lastUnitOrderView,
      warehouseAfterLastUnitOrder,
      unavailableOrder: unavailableOrderView,
      warehouseAfterUnavailableOrder,
      duplicateRelease,
      payments: paymentsSnapshot,
    }
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  const fullSummary = { ...summary, temporaryStateRemoved: true }
  assert.deepEqual(fullSummary, expectedSummary)
  return fullSummary
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveOrderSagaCompensation()
  console.log(JSON.stringify(summary, null, 2))
}
