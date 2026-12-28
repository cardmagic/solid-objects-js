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
  IdempotencyConflict,
  type MessageStatus,
  type Outcome,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export class Account extends Actor {
  static override readonly actorType = "Account"

  balance = 0
  payments = 0

  paymentReceived({ amount }: { amount: number }): number {
    this.balance += amount
    this.payments += 1
    return this.balance
  }
}

export interface WebhookEvent {
  id: string
  amount: number
}

export interface PaymentOutcome {
  status: MessageStatus
  result: number | undefined
  attempts: number
}

export interface AccountSnapshotView {
  balance: number
  payments: number
}

export interface IdempotencyConflictRecord {
  name: string
  message: string
}

export interface DuplicateWebhookSummary {
  firstDelivery: {
    status: MessageStatus
    drainCount: number
    outcome: PaymentOutcome
  }
  duplicateDelivery: {
    sameMessageId: boolean
    status: MessageStatus
    drainCount: number
    outcome: PaymentOutcome
  }
  keyedAccountAfterDuplicate: AccountSnapshotView
  conflictingEvent: IdempotencyConflictRecord
  newEventDelivery: {
    differentMessageId: boolean
    status: MessageStatus
    drainCount: number
    outcome: PaymentOutcome
  }
  keyedAccountAfterNewEvent: AccountSnapshotView
  unkeyedDeliveries: {
    distinctMessageIds: boolean
    statusesBeforeDrain: MessageStatus[]
    drainCount: number
    statusesAfterDrain: MessageStatus[]
  }
  unkeyedAccountAfterDuplicate: AccountSnapshotView
  concurrentDuplicateDeliveries: {
    sameMessageId: boolean
    statusesBeforeDrain: MessageStatus[]
    drainCount: number
    outcome: PaymentOutcome
  }
  concurrentAccountAfterDuplicate: AccountSnapshotView
  temporaryStateRemoved: boolean
}

const expectedSummary: DuplicateWebhookSummary = {
  firstDelivery: {
    status: "ready",
    drainCount: 1,
    outcome: { status: "completed", result: 20, attempts: 1 },
  },
  duplicateDelivery: {
    sameMessageId: true,
    status: "completed",
    drainCount: 0,
    outcome: { status: "completed", result: 20, attempts: 1 },
  },
  keyedAccountAfterDuplicate: { balance: 20, payments: 1 },
  conflictingEvent: {
    name: "IdempotencyConflict",
    message: "idempotency key identifies a different invocation",
  },
  newEventDelivery: {
    differentMessageId: true,
    status: "ready",
    drainCount: 1,
    outcome: { status: "completed", result: 50, attempts: 1 },
  },
  keyedAccountAfterNewEvent: { balance: 50, payments: 2 },
  unkeyedDeliveries: {
    distinctMessageIds: true,
    statusesBeforeDrain: ["ready", "ready"],
    drainCount: 2,
    statusesAfterDrain: ["completed", "completed"],
  },
  unkeyedAccountAfterDuplicate: { balance: 40, payments: 2 },
  concurrentDuplicateDeliveries: {
    sameMessageId: true,
    statusesBeforeDrain: ["ready", "ready"],
    drainCount: 1,
    outcome: { status: "completed", result: 15, attempts: 1 },
  },
  concurrentAccountAfterDuplicate: { balance: 15, payments: 1 },
  temporaryStateRemoved: true,
}

function outcomeHighlights(outcome: Outcome<number>): PaymentOutcome {
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.rejection, undefined)
  return { status: outcome.status, result: outcome.result, attempts: outcome.attempts }
}

function accountSnapshot(snapshot: {
  readonly balance: number
  readonly payments: number
}): AccountSnapshotView {
  return { balance: snapshot.balance, payments: snapshot.payments }
}

async function conflictFrom(action: () => Promise<unknown>): Promise<IdempotencyConflictRecord> {
  try {
    await action()
  } catch (error) {
    assert.ok(error instanceof IdempotencyConflict)
    return { name: error.name, message: error.message }
  }
  assert.fail("expected the send to reject with IdempotencyConflict")
}

// Webhook handlers key each send by the provider event id, so a retried
// delivery returns the original message instead of paying twice.
function deliverWebhook(account: ActorReference<Account>, event: WebhookEvent) {
  return account.send.with({ idempotencyKey: event.id }).paymentReceived({ amount: event.amount })
}

export async function proveDuplicateWebhook(): Promise<DuplicateWebhookSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-duplicate-webhook-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    // Local demo only: these callbacks allow every call. Replace them before
    // accepting actor IDs from an untrusted caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
  })

  let summary: Omit<DuplicateWebhookSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const keyedAccount = Account.ref("keyed")
    const unkeyedAccount = Account.ref("unkeyed")
    const concurrentAccount = Account.ref("concurrent")
    const event: WebhookEvent = { id: "evt_123", amount: 20 }

    // The provider delivers the event once. The handler sends paymentReceived
    // with the event id as idempotency key, and a drain runs the payment.
    const firstDeliveryMessage = await deliverWebhook(keyedAccount, event)
    const firstDeliveryStatus = await firstDeliveryMessage.status()
    const firstDrainCount = await runtime.testing.drain()
    const firstDeliveryOutcome = outcomeHighlights(await firstDeliveryMessage.outcome())
    const firstDelivery = {
      status: firstDeliveryStatus,
      drainCount: firstDrainCount,
      outcome: firstDeliveryOutcome,
    }
    assert.deepEqual(firstDelivery, expectedSummary.firstDelivery)

    // The provider retries the same event. The send returns the first message
    // id, queues nothing new, and the payment stays applied once.
    const duplicateDeliveryMessage = await deliverWebhook(keyedAccount, event)
    const duplicateDeliveryStatus = await duplicateDeliveryMessage.status()
    const duplicateDrainCount = await runtime.testing.drain()
    const duplicateDeliveryOutcome = outcomeHighlights(await duplicateDeliveryMessage.outcome())
    const duplicateDelivery = {
      sameMessageId: duplicateDeliveryMessage.id === firstDeliveryMessage.id,
      status: duplicateDeliveryStatus,
      drainCount: duplicateDrainCount,
      outcome: duplicateDeliveryOutcome,
    }
    assert.deepEqual(duplicateDelivery, expectedSummary.duplicateDelivery)
    const keyedAccountAfterDuplicate = accountSnapshot(await keyedAccount.snapshot())
    assert.deepEqual(keyedAccountAfterDuplicate, expectedSummary.keyedAccountAfterDuplicate)

    // A webhook that reuses the event id with different data is refused before
    // it can change the account.
    const conflictingEvent = await conflictFrom(() =>
      deliverWebhook(keyedAccount, { id: event.id, amount: 99 }),
    )
    assert.deepEqual(conflictingEvent, expectedSummary.conflictingEvent)

    // A new event id is a new payment and applies.
    const newEvent: WebhookEvent = { id: "evt_124", amount: 30 }
    const newEventMessage = await deliverWebhook(keyedAccount, newEvent)
    const newEventStatus = await newEventMessage.status()
    const newEventDrainCount = await runtime.testing.drain()
    const newEventOutcome = outcomeHighlights(await newEventMessage.outcome())
    const newEventDelivery = {
      differentMessageId: newEventMessage.id !== firstDeliveryMessage.id,
      status: newEventStatus,
      drainCount: newEventDrainCount,
      outcome: newEventOutcome,
    }
    assert.deepEqual(newEventDelivery, expectedSummary.newEventDelivery)
    const keyedAccountAfterNewEvent = accountSnapshot(await keyedAccount.snapshot())
    assert.deepEqual(keyedAccountAfterNewEvent, expectedSummary.keyedAccountAfterNewEvent)

    // A handler that does not pass an idempotency key applies each delivery:
    // two sends of the same event queue two messages and pay twice.
    const unkeyedFirst = await unkeyedAccount.send.paymentReceived({ amount: event.amount })
    const unkeyedSecond = await unkeyedAccount.send.paymentReceived({ amount: event.amount })
    const unkeyedStatusesBeforeDrain = [await unkeyedFirst.status(), await unkeyedSecond.status()]
    const unkeyedDrainCount = await runtime.testing.drain()
    const unkeyedStatusesAfterDrain = [await unkeyedFirst.status(), await unkeyedSecond.status()]
    const unkeyedDeliveries = {
      distinctMessageIds: unkeyedFirst.id !== unkeyedSecond.id,
      statusesBeforeDrain: unkeyedStatusesBeforeDrain,
      drainCount: unkeyedDrainCount,
      statusesAfterDrain: unkeyedStatusesAfterDrain,
    }
    assert.deepEqual(unkeyedDeliveries, expectedSummary.unkeyedDeliveries)
    const unkeyedAccountAfterDuplicate = accountSnapshot(await unkeyedAccount.snapshot())
    assert.deepEqual(unkeyedAccountAfterDuplicate, expectedSummary.unkeyedAccountAfterDuplicate)

    // Two concurrent deliveries of the same keyed event return the same message
    // id, and the single queued payment applies once.
    const [firstConcurrentMessage, secondConcurrentMessage] = await Promise.all([
      deliverWebhook(concurrentAccount, { id: "evt_555", amount: 15 }),
      deliverWebhook(concurrentAccount, { id: "evt_555", amount: 15 }),
    ])
    const concurrentStatusesBeforeDrain = [
      await firstConcurrentMessage.status(),
      await secondConcurrentMessage.status(),
    ]
    const concurrentDrainCount = await runtime.testing.drain()
    const concurrentOutcome = outcomeHighlights(await firstConcurrentMessage.outcome())
    const concurrentDuplicateDeliveries = {
      sameMessageId: firstConcurrentMessage.id === secondConcurrentMessage.id,
      statusesBeforeDrain: concurrentStatusesBeforeDrain,
      drainCount: concurrentDrainCount,
      outcome: concurrentOutcome,
    }
    assert.deepEqual(concurrentDuplicateDeliveries, expectedSummary.concurrentDuplicateDeliveries)
    const concurrentAccountAfterDuplicate = accountSnapshot(await concurrentAccount.snapshot())
    assert.deepEqual(
      concurrentAccountAfterDuplicate,
      expectedSummary.concurrentAccountAfterDuplicate,
    )

    summary = {
      firstDelivery,
      duplicateDelivery,
      keyedAccountAfterDuplicate,
      conflictingEvent,
      newEventDelivery,
      keyedAccountAfterNewEvent,
      unkeyedDeliveries,
      unkeyedAccountAfterDuplicate,
      concurrentDuplicateDeliveries,
      concurrentAccountAfterDuplicate,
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
  const summary = await proveDuplicateWebhook()
  console.log(JSON.stringify(summary, null, 2))
}
