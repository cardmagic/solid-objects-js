import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  Actor,
  type ActorReference,
  configure,
  type MessageStatus,
  type Outcome,
  Rejected,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export class Inventory extends Actor {
  static override readonly actorType = "Inventory"

  available = 0
  sold = 0

  buy({ quantity }: { quantity: number }): number {
    if (quantity > this.available) {
      this.reject("insufficient_stock", {
        message: `only ${this.available} left`,
        details: { available: this.available, requested: quantity },
      })
    }

    this.available -= quantity
    this.sold += quantity
    return this.available
  }

  restock({ quantity }: { quantity: number }): number {
    this.available += quantity
    return this.available
  }
}

export interface BuyAttempt {
  quantity: number
  bought: boolean
  rejectionCode: string | null
}

export interface AsyncBuyAttempt {
  quantity: number
  status: MessageStatus
  rejectionCode: string | null
}

export interface StockSnapshot {
  available: number
  sold: number
}

export interface OversellPreventionSummary {
  concurrentSingleUnitBuys: BuyAttempt[]
  concurrentBuysSucceeded: number
  concurrentBuysRejectedInsufficientStock: number
  snapshotAfterConcurrentBuys: StockSnapshot
  buyBeyondStock: {
    quantity: number
    bought: boolean
    rejectionCode: string | null
    snapshotUnchanged: boolean
    snapshot: StockSnapshot
  }
  restockedSnapshot: StockSnapshot
  multiQuantityBuyThatFits: {
    quantity: number
    bought: boolean
    rejectionCode: string | null
    snapshot: StockSnapshot
  }
  multiQuantityBuyThatDoesNotFit: {
    quantity: number
    bought: boolean
    rejectionCode: string | null
    snapshot: StockSnapshot
  }
  asyncBuys: AsyncBuyAttempt[]
  drainedAsyncMessages: number
  snapshotAfterAsyncBuys: StockSnapshot
  secondSkuIndependent: {
    firstSkuSnapshot: StockSnapshot
    secondSkuBuy: BuyAttempt
    secondSkuSnapshot: StockSnapshot
    firstSkuSnapshotAfterSecondSkuBuy: StockSnapshot
  }
  stockNeverNegative: boolean
  temporaryStateRemoved: boolean
}

const expectedSummary: OversellPreventionSummary = {
  concurrentSingleUnitBuys: [
    { quantity: 1, bought: true, rejectionCode: null },
    { quantity: 1, bought: true, rejectionCode: null },
    { quantity: 1, bought: true, rejectionCode: null },
    { quantity: 1, bought: false, rejectionCode: "insufficient_stock" },
    { quantity: 1, bought: false, rejectionCode: "insufficient_stock" },
  ],
  concurrentBuysSucceeded: 3,
  concurrentBuysRejectedInsufficientStock: 2,
  snapshotAfterConcurrentBuys: { available: 0, sold: 3 },
  buyBeyondStock: {
    quantity: 2,
    bought: false,
    rejectionCode: "insufficient_stock",
    snapshotUnchanged: true,
    snapshot: { available: 0, sold: 3 },
  },
  restockedSnapshot: { available: 5, sold: 3 },
  multiQuantityBuyThatFits: {
    quantity: 2,
    bought: true,
    rejectionCode: null,
    snapshot: { available: 3, sold: 5 },
  },
  multiQuantityBuyThatDoesNotFit: {
    quantity: 4,
    bought: false,
    rejectionCode: "insufficient_stock",
    snapshot: { available: 3, sold: 5 },
  },
  asyncBuys: [
    { quantity: 1, status: "completed", rejectionCode: null },
    { quantity: 5, status: "rejected", rejectionCode: "insufficient_stock" },
    { quantity: 1, status: "completed", rejectionCode: null },
  ],
  drainedAsyncMessages: 3,
  snapshotAfterAsyncBuys: { available: 1, sold: 7 },
  secondSkuIndependent: {
    firstSkuSnapshot: { available: 1, sold: 7 },
    secondSkuBuy: { quantity: 2, bought: true, rejectionCode: null },
    secondSkuSnapshot: { available: 0, sold: 2 },
    firstSkuSnapshotAfterSecondSkuBuy: { available: 1, sold: 7 },
  },
  stockNeverNegative: true,
  temporaryStateRemoved: true,
}

function stockView(snapshot: { readonly available: number; readonly sold: number }): StockSnapshot {
  const view = { available: snapshot.available, sold: snapshot.sold }
  assert.ok(view.available >= 0, `stock must never go negative, saw ${view.available}`)
  assert.ok(view.sold >= 0, `sold count must never go negative, saw ${view.sold}`)
  return view
}

function sameSnapshot(first: StockSnapshot, second: StockSnapshot): boolean {
  return first.available === second.available && first.sold === second.sold
}

function directBuyAttempt(quantity: number, result: PromiseSettledResult<number>): BuyAttempt {
  if (result.status === "fulfilled") {
    assert.ok(result.value >= 0, `stock must never go negative, saw ${result.value}`)
    return { quantity, bought: true, rejectionCode: null }
  }

  assert.ok(result.reason instanceof Rejected)
  assert.equal(result.reason.code, "insufficient_stock")
  return { quantity, bought: false, rejectionCode: result.reason.code }
}

async function attemptBuy(
  reference: ActorReference<Inventory>,
  quantity: number,
): Promise<BuyAttempt> {
  try {
    const remaining = await reference.buy({ quantity })
    assert.ok(remaining >= 0, `stock must never go negative, saw ${remaining}`)
    return { quantity, bought: true, rejectionCode: null }
  } catch (error) {
    assert.ok(error instanceof Rejected)
    assert.equal(error.code, "insufficient_stock")
    return { quantity, bought: false, rejectionCode: error.code }
  }
}

function asyncBuyAttempt(quantity: number, outcome: Outcome<number>): AsyncBuyAttempt {
  assert.equal(outcome.error, undefined)
  if (outcome.status === "rejected") {
    assert.ok(outcome.rejection)
    assert.equal(outcome.rejection.code, "insufficient_stock")
    return {
      quantity,
      status: outcome.status,
      rejectionCode: outcome.rejection.code,
    }
  }

  assert.equal(outcome.status, "completed")
  assert.equal(outcome.rejection, undefined)
  return { quantity, status: outcome.status, rejectionCode: null }
}

export async function proveOversellPrevention(): Promise<OversellPreventionSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-oversell-prevention-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    // Local demo only: these callbacks allow every call, so replace them before
    // the app accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
  })
  runtime.register(Inventory)

  let summary: Omit<OversellPreventionSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const firstSku = Inventory.ref("sku-1")
    const secondSku = Inventory.ref("sku-2")

    // 1. Stock the first SKU with three units, then start five concurrent
    // single-unit buys. The actor handles them one at a time: the first three
    // take stock and the last two reject with insufficient_stock.
    await firstSku.restock({ quantity: 3 })
    const concurrentQuantities = [1, 1, 1, 1, 1]
    const settledConcurrentBuys = await Promise.allSettled(
      concurrentQuantities.map((quantity) => firstSku.buy({ quantity })),
    )
    const concurrentSingleUnitBuys = concurrentQuantities.map((quantity, index) => {
      const result = settledConcurrentBuys[index]
      assert.ok(result)
      return directBuyAttempt(quantity, result)
    })
    assert.deepEqual(concurrentSingleUnitBuys, expectedSummary.concurrentSingleUnitBuys)
    const concurrentBuysSucceeded = concurrentSingleUnitBuys.filter(
      (attempt) => attempt.bought,
    ).length
    const concurrentBuysRejectedInsufficientStock = concurrentSingleUnitBuys.filter(
      (attempt) => attempt.rejectionCode === "insufficient_stock",
    ).length
    assert.equal(concurrentBuysSucceeded, expectedSummary.concurrentBuysSucceeded)
    assert.equal(
      concurrentBuysRejectedInsufficientStock,
      expectedSummary.concurrentBuysRejectedInsufficientStock,
    )
    const snapshotAfterConcurrentBuys = stockView(await firstSku.snapshot())
    assert.deepEqual(snapshotAfterConcurrentBuys, expectedSummary.snapshotAfterConcurrentBuys)

    // 2. A multi-quantity buy against the sold-out SKU rejects and leaves the
    // snapshot unchanged.
    const buyBeyondStockAttempt = await attemptBuy(firstSku, 2)
    const snapshotAfterBeyondStock = stockView(await firstSku.snapshot())
    const buyBeyondStock = {
      ...buyBeyondStockAttempt,
      snapshotUnchanged: sameSnapshot(snapshotAfterConcurrentBuys, snapshotAfterBeyondStock),
      snapshot: snapshotAfterBeyondStock,
    }
    assert.deepEqual(buyBeyondStock, expectedSummary.buyBeyondStock)

    // 3. Restocking five more units lets a multi-quantity buy of two fit.
    await firstSku.restock({ quantity: 5 })
    const restockedSnapshot = stockView(await firstSku.snapshot())
    assert.deepEqual(restockedSnapshot, expectedSummary.restockedSnapshot)

    const buyThatFitsAttempt = await attemptBuy(firstSku, 2)
    const snapshotAfterFittingBuy = stockView(await firstSku.snapshot())
    const multiQuantityBuyThatFits = {
      ...buyThatFitsAttempt,
      snapshot: snapshotAfterFittingBuy,
    }
    assert.deepEqual(multiQuantityBuyThatFits, expectedSummary.multiQuantityBuyThatFits)

    // 4. A buy of four against the three remaining units rejects, so stock
    // stays at three and never goes negative.
    const buyThatDoesNotFitAttempt = await attemptBuy(firstSku, 4)
    const snapshotAfterNonFittingBuy = stockView(await firstSku.snapshot())
    const multiQuantityBuyThatDoesNotFit = {
      ...buyThatDoesNotFitAttempt,
      snapshot: snapshotAfterNonFittingBuy,
    }
    assert.deepEqual(multiQuantityBuyThatDoesNotFit, expectedSummary.multiQuantityBuyThatDoesNotFit)

    // 5. The same guarantee holds for async send.buy messages drained in order:
    // one unit completes, a five-unit buy rejects against two left, and the
    // last unit completes.
    const firstAsyncMessage = await firstSku.send.buy({ quantity: 1 })
    const secondAsyncMessage = await firstSku.send.buy({ quantity: 5 })
    const thirdAsyncMessage = await firstSku.send.buy({ quantity: 1 })
    const drainedAsyncMessages = await runtime.testing.drain()
    assert.equal(drainedAsyncMessages, expectedSummary.drainedAsyncMessages)
    const asyncBuys = [
      asyncBuyAttempt(1, await firstAsyncMessage.outcome()),
      asyncBuyAttempt(5, await secondAsyncMessage.outcome()),
      asyncBuyAttempt(1, await thirdAsyncMessage.outcome()),
    ]
    assert.deepEqual(asyncBuys, expectedSummary.asyncBuys)
    const snapshotAfterAsyncBuys = stockView(await firstSku.snapshot())
    assert.deepEqual(snapshotAfterAsyncBuys, expectedSummary.snapshotAfterAsyncBuys)

    // 6. A second SKU is its own actor with its own stock: it can sell both of
    // its units while the first SKU is nearly sold out.
    await secondSku.restock({ quantity: 2 })
    const firstSkuSnapshot = stockView(await firstSku.snapshot())
    const secondSkuBuy = await attemptBuy(secondSku, 2)
    const secondSkuSnapshot = stockView(await secondSku.snapshot())
    const firstSkuSnapshotAfterSecondSkuBuy = stockView(await firstSku.snapshot())
    const secondSkuIndependent = {
      firstSkuSnapshot,
      secondSkuBuy,
      secondSkuSnapshot,
      firstSkuSnapshotAfterSecondSkuBuy,
    }
    assert.deepEqual(secondSkuIndependent, expectedSummary.secondSkuIndependent)

    summary = {
      concurrentSingleUnitBuys,
      concurrentBuysSucceeded,
      concurrentBuysRejectedInsufficientStock,
      snapshotAfterConcurrentBuys,
      buyBeyondStock,
      restockedSnapshot,
      multiQuantityBuyThatFits,
      multiQuantityBuyThatDoesNotFit,
      asyncBuys,
      drainedAsyncMessages,
      snapshotAfterAsyncBuys,
      secondSkuIndependent,
      stockNeverNegative: true,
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
  const summary = await proveOversellPrevention()
  console.log(JSON.stringify(summary, null, 2))
}
