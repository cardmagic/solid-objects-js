import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  Actor,
  configure,
  type ActorReference,
  type MessageStatus,
  type Outcome,
  type ReminderHandle,
  type ReminderStatus,
  type SolidObjectsRuntime,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

const AUTHORIZATION_CONTEXT = "operator"
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000
const RENEWAL_INTERVAL_MILLISECONDS = 30 * DAY_MILLISECONDS
const DUE_PASS_OFFSET_MILLISECONDS = 60_000
const LATER_PASS_OFFSET_MILLISECONDS = 90 * DAY_MILLISECONDS
const RESCHEDULED_AT_MILLISECONDS = Date.UTC(2031, 0, 1)
const FAR_FUTURE_MILLISECONDS = 5 * 365 * DAY_MILLISECONDS

export class Subscription extends Actor {
  static override readonly actorType = "Subscription"

  status = "trialing"
  expired = 0
  charges = 0
  renewal: ReminderHandle | null = null

  startTrial(): void {
    this.schedule({ at: new Date(Date.now() - 1_000) }).trialExpired()
  }

  convertToPaid(): void {
    this.status = "active"
    this.unschedule("trialExpired")
    this.renewal = this.schedule({
      at: new Date(Date.now() - 1_000),
      everyMilliseconds: RENEWAL_INTERVAL_MILLISECONDS,
    }).chargeRenewal()
  }

  cancelByHandle(): void {
    if (this.renewal === null) throw new Error("expected a stored renewal handle")
    this.status = "cancelled"
    this.unschedule(this.renewal)
  }

  cancelThenReject(): void {
    this.unschedule("trialExpired")
    this.reject("declined", { message: "turn rejected on purpose" })
  }

  cancelThenReschedule({ at }: { at: number }): void {
    this.unschedule("trialExpired")
    this.schedule({ at: new Date(at) }).trialExpired()
  }

  async reminderGoneAfterStagedCancel(): Promise<boolean> {
    this.unschedule("trialExpired")
    return (await this.reminder("trialExpired")) === undefined
  }

  typoCancel(): void {
    this.unschedule("trialExpire")
  }

  trialExpired(): void {
    this.expired += 1
    this.status = "expired"
  }

  chargeRenewal(): void {
    this.charges += 1
  }
}

export class Shipment extends Actor {
  static override readonly actorType = "Shipment"

  chased: string[] = []

  dispatch({ carrierIds }: { carrierIds: string[] }): void {
    for (const carrierId of carrierIds) {
      this.schedule({ at: new Date(Date.now() - 1_000), key: carrierId }).chaseCarrier({
        carrierId,
      })
    }
    this.schedule({ at: new Date(Date.now() + FAR_FUTURE_MILLISECONDS) }).audit()
  }

  shipped({ carrierId }: { carrierId: string }): void {
    this.unschedule("chaseCarrier", { key: carrierId })
  }

  stopChasing(): void {
    this.unscheduleAll("chaseCarrier")
  }

  async pendingKeys(): Promise<(string | null)[]> {
    return (await this.reminders("chaseCarrier")).map((reminder) => reminder.key).sort()
  }

  chaseCarrier({ carrierId }: { carrierId: string }): void {
    this.chased = [...this.chased, carrierId]
  }

  audit(): void {}
}

export interface ReminderRow {
  name: string
  operation: string
  status: ReminderStatus
}

export interface SubscriptionView {
  status: string
  expired: number
  charges: number
  renewal: ReminderHandle | null
}

export interface RejectedOutcome {
  status: MessageStatus
  attempts: number
  rejection: { code: string; message: string; details: Readonly<Record<string, unknown>> }
}

export interface DeadOutcome {
  status: MessageStatus
  attempts: number
  error: { name: string; message: string }
}

export interface ReminderCancellationSummary {
  rejectedTurn: {
    rowsBefore: ReminderRow[]
    outcome: RejectedOutcome
    rowsAfterReject: ReminderRow[]
    actorAfterReject: SubscriptionView
  }
  conversion: {
    rowsBefore: ReminderRow[]
    rowsAfterConvert: ReminderRow[]
    actorAfterConvert: SubscriptionView
  }
  reschedule: {
    rowsAfterReschedule: ReminderRow[]
    rescheduledTimeKept: boolean
  }
  stagedCancel: {
    reminderGoneInsideTurn: boolean
    rowsAfterCommit: ReminderRow[]
    actorAfterCommit: SubscriptionView
  }
  keyed: {
    initialKeys: (string | null)[]
    keysAfterShipped: (string | null)[]
    keysAfterStopChasing: (string | null)[]
    rowsAfterStopChasing: ReminderRow[]
  }
  keyedOne: {
    initialKeys: (string | null)[]
    keysAfterShipped: (string | null)[]
    rowsAfterShipped: ReminderRow[]
  }
  unknownOperation: {
    rowsBefore: ReminderRow[]
    outcome: DeadOutcome
    rowsAfterDead: ReminderRow[]
  }
  duePass: {
    remindersDue: number
    drained: number
    rejectedTurn: SubscriptionView
    rejectedTurnRows: ReminderRow[]
    converted: SubscriptionView
    convertedRows: ReminderRow[]
    rescheduled: SubscriptionView
    rescheduledRows: ReminderRow[]
    typo: SubscriptionView
    typoRows: ReminderRow[]
    keyedChased: string[]
    keyedOneChased: string[]
    keyedOneRows: ReminderRow[]
  }
  handleCancel: {
    actorAfterCancel: SubscriptionView
    rowsAfterCancel: ReminderRow[]
  }
  laterPass: {
    remindersDue: number
    drained: number
    actorAfterLaterPass: SubscriptionView
    rowsAfterLaterPass: ReminderRow[]
  }
  temporaryStateRemoved: boolean
}

async function subscriptionView(
  reference: ActorReference<Subscription>,
): Promise<SubscriptionView> {
  return {
    status: await reference.status,
    expired: await reference.expired,
    charges: await reference.charges,
    renewal: await reference.renewal,
  }
}

async function reminderRows(
  runtime: SolidObjectsRuntime,
  actorType: string,
  actorId: string,
): Promise<ReminderRow[]> {
  const page = await runtime.reminders.all({
    authorizationContext: AUTHORIZATION_CONTEXT,
    actorType,
    actorId,
  })
  return page.items
    .map((reminder) => ({
      name: reminder.name,
      operation: reminder.operation,
      status: reminder.status,
    }))
    .sort((left, right) => left.name.localeCompare(right.name))
}

function rejectedOutcome(outcome: Outcome<unknown>): RejectedOutcome {
  assert.equal(outcome.status, "rejected")
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.result, undefined)
  assert.ok(outcome.rejection)
  return {
    status: outcome.status,
    attempts: outcome.attempts,
    rejection: {
      code: outcome.rejection.code,
      message: outcome.rejection.message,
      details: outcome.rejection.details,
    },
  }
}

function deadOutcome(outcome: Outcome<unknown>): DeadOutcome {
  assert.equal(outcome.status, "dead")
  assert.equal(outcome.rejection, undefined)
  assert.equal(outcome.result, undefined)
  assert.ok(outcome.error)
  return {
    status: outcome.status,
    attempts: outcome.attempts,
    error: { name: outcome.error.name, message: outcome.error.message },
  }
}

export async function proveReminderCancellation(): Promise<ReminderCancellationSummary> {
  const baseline = Date.now()
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-reminder-cancellation-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    maxAttempts: 1,
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })
  runtime.register(Subscription)
  runtime.register(Shipment)

  let summary: Omit<ReminderCancellationSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()

    // 1. Schedule a due reminder, then stage a cancel in a turn that ends rejected.
    // The rejection rolls back the staged cancel, so the reminder is still due.
    const rollback = Subscription.ref("rollback")
    await rollback.startTrial()
    const rollbackRowsBefore = await reminderRows(runtime, Subscription.actorType, "rollback")
    assert.deepEqual(rollbackRowsBefore, [
      { name: "trialExpired", operation: "trialExpired", status: "scheduled" },
    ])

    const rejectedMessage = await rollback.send.cancelThenReject()
    assert.equal(await runtime.testing.drain({ roles: ["actors"] }), 1)
    const rejectedTurnOutcome = rejectedOutcome(await rejectedMessage.outcome())
    assert.deepEqual(rejectedTurnOutcome, {
      status: "rejected",
      attempts: 1,
      rejection: { code: "declined", message: "turn rejected on purpose", details: {} },
    })
    const rollbackRowsAfterReject = await reminderRows(runtime, Subscription.actorType, "rollback")
    assert.deepEqual(rollbackRowsAfterReject, rollbackRowsBefore)
    const rollbackAfterReject = await subscriptionView(rollback)
    assert.deepEqual(rollbackAfterReject, {
      status: "trialing",
      expired: 0,
      charges: 0,
      renewal: null,
    })

    // 2. Converting cancels the trial reminder by operation name and arms a recurring
    // chargeRenewal reminder, keeping the handle returned by schedule().
    const convert = Subscription.ref("convert")
    await convert.startTrial()
    const convertRowsBefore = await reminderRows(runtime, Subscription.actorType, "convert")
    assert.deepEqual(convertRowsBefore, [
      { name: "trialExpired", operation: "trialExpired", status: "scheduled" },
    ])
    await convert.convertToPaid()
    const convertRowsAfter = await reminderRows(runtime, Subscription.actorType, "convert")
    assert.deepEqual(convertRowsAfter, [
      { name: "chargeRenewal", operation: "chargeRenewal", status: "scheduled" },
    ])
    const convertAfterConvert = await subscriptionView(convert)
    assert.deepEqual(convertAfterConvert, {
      status: "active",
      expired: 0,
      charges: 0,
      renewal: { name: "chargeRenewal" },
    })

    // 3. Cancelling and then scheduling the same name in one turn keeps the new
    // alarm at its later time. Use the 2031-01-01 date while it is past the later
    // due pass, and move the date with the baseline once 2031 is that close.
    const reschedule = Subscription.ref("reschedule")
    await reschedule.startTrial()
    const laterPassAt = baseline + LATER_PASS_OFFSET_MILLISECONDS
    const rescheduledAt = new Date(
      Math.max(RESCHEDULED_AT_MILLISECONDS, laterPassAt + DAY_MILLISECONDS),
    )
    await reschedule.cancelThenReschedule({ at: rescheduledAt.getTime() })
    const rescheduleRowsAfter = await reminderRows(runtime, Subscription.actorType, "reschedule")
    assert.deepEqual(rescheduleRowsAfter, [
      { name: "trialExpired", operation: "trialExpired", status: "scheduled" },
    ])
    const reschedulePage = await runtime.reminders.all({
      authorizationContext: AUTHORIZATION_CONTEXT,
      actorType: Subscription.actorType,
      actorId: "reschedule",
    })
    const rescheduledReminder = reschedulePage.items[0]
    assert.ok(rescheduledReminder)
    assert.equal(rescheduledReminder.runAt.getTime(), rescheduledAt.getTime())
    const rescheduledTimeKept = rescheduledReminder.runAt.getTime() === rescheduledAt.getTime()

    // 4. Inside a turn, reminder() sees a cancel staged earlier in that same turn.
    const stagedCancel = Subscription.ref("stagedCancel")
    await stagedCancel.startTrial()
    const reminderGoneInsideTurn = await stagedCancel.reminderGoneAfterStagedCancel()
    assert.equal(reminderGoneInsideTurn, true)
    const stagedCancelRows = await reminderRows(runtime, Subscription.actorType, "stagedCancel")
    assert.deepEqual(stagedCancelRows, [])
    const stagedCancelAfterCommit = await subscriptionView(stagedCancel)
    assert.deepEqual(stagedCancelAfterCommit, {
      status: "trialing",
      expired: 0,
      charges: 0,
      renewal: null,
    })

    // 5. Keyed reminders: unschedule(operation, { key }) removes only that key, and
    // unscheduleAll(operation) removes every key of the operation while leaving
    // reminders of another operation armed.
    const keyed = Shipment.ref("keyed")
    await keyed.dispatch({ carrierIds: ["dhl", "fedex", "ups"] })
    const keyedInitialKeys = await keyed.pendingKeys()
    assert.deepEqual(keyedInitialKeys, ["dhl", "fedex", "ups"])
    await keyed.shipped({ carrierId: "fedex" })
    const keyedAfterShipped = await keyed.pendingKeys()
    assert.deepEqual(keyedAfterShipped, ["dhl", "ups"])
    await keyed.stopChasing()
    const keyedAfterStopChasing = await keyed.pendingKeys()
    assert.deepEqual(keyedAfterStopChasing, [])
    const keyedRowsAfterStopChasing = await reminderRows(runtime, Shipment.actorType, "keyed")
    assert.deepEqual(keyedRowsAfterStopChasing, [
      { name: "audit", operation: "audit", status: "scheduled" },
    ])

    const keyedOne = Shipment.ref("keyedOne")
    await keyedOne.dispatch({ carrierIds: ["dhl", "ups"] })
    const keyedOneInitialKeys = await keyedOne.pendingKeys()
    assert.deepEqual(keyedOneInitialKeys, ["dhl", "ups"])
    await keyedOne.shipped({ carrierId: "ups" })
    const keyedOneAfterShipped = await keyedOne.pendingKeys()
    assert.deepEqual(keyedOneAfterShipped, ["dhl"])
    const keyedOneRowsAfterShipped = await reminderRows(runtime, Shipment.actorType, "keyedOne")
    assert.deepEqual(keyedOneRowsAfterShipped, [
      { name: "audit", operation: "audit", status: "scheduled" },
      { name: "chaseCarrier:dhl", operation: "chaseCarrier", status: "scheduled" },
    ])

    // 6. An undeclared operation name is a non-retryable error, so the message ends
    // dead without cancelling an armed reminder.
    const typo = Subscription.ref("typo")
    await typo.startTrial()
    const typoRowsBefore = await reminderRows(runtime, Subscription.actorType, "typo")
    assert.deepEqual(typoRowsBefore, [
      { name: "trialExpired", operation: "trialExpired", status: "scheduled" },
    ])
    const typoMessage = await typo.send.typoCancel()
    assert.equal(await runtime.testing.drain({ roles: ["actors"] }), 1)
    const unknownOperationOutcome = deadOutcome(await typoMessage.outcome())
    assert.deepEqual(unknownOperationOutcome, {
      status: "dead",
      attempts: 1,
      error: { name: "UnknownOperation", message: 'unknown operation "trialExpire"' },
    })
    const typoRowsAfterDead = await reminderRows(runtime, Subscription.actorType, "typo")
    assert.deepEqual(typoRowsAfterDead, typoRowsBefore)

    // 7. A due pass runs only the reminders that are still armed and due: the
    // rolled-back trial, the converted subscription's renewal, the one remaining
    // keyed reminder, and the typed-then-rejected actor's trial reminder. The
    // rescheduled alarm and the audit reminders stay armed.
    const dueReminders = await runtime.testing.runDueReminders({
      now: new Date(baseline + DUE_PASS_OFFSET_MILLISECONDS),
    })
    const drained = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(dueReminders, 4)
    assert.equal(drained, 4)

    const rollbackAfterDuePass = await subscriptionView(rollback)
    assert.deepEqual(rollbackAfterDuePass, {
      status: "expired",
      expired: 1,
      charges: 0,
      renewal: null,
    })
    const rollbackRowsAfterDuePass = await reminderRows(runtime, Subscription.actorType, "rollback")
    assert.deepEqual(rollbackRowsAfterDuePass, [
      { name: "trialExpired", operation: "trialExpired", status: "completed" },
    ])

    const convertAfterDuePass = await subscriptionView(convert)
    assert.deepEqual(convertAfterDuePass, {
      status: "active",
      expired: 0,
      charges: 1,
      renewal: { name: "chargeRenewal" },
    })
    const convertRowsAfterDuePass = await reminderRows(runtime, Subscription.actorType, "convert")
    assert.deepEqual(convertRowsAfterDuePass, [
      { name: "chargeRenewal", operation: "chargeRenewal", status: "scheduled" },
    ])

    const rescheduleAfterDuePass = await subscriptionView(reschedule)
    assert.deepEqual(rescheduleAfterDuePass, {
      status: "trialing",
      expired: 0,
      charges: 0,
      renewal: null,
    })
    const rescheduleRowsAfterDuePass = await reminderRows(
      runtime,
      Subscription.actorType,
      "reschedule",
    )
    assert.deepEqual(rescheduleRowsAfterDuePass, [
      { name: "trialExpired", operation: "trialExpired", status: "scheduled" },
    ])

    const typoAfterDuePass = await subscriptionView(typo)
    assert.deepEqual(typoAfterDuePass, {
      status: "expired",
      expired: 1,
      charges: 0,
      renewal: null,
    })
    const typoRowsAfterDuePass = await reminderRows(runtime, Subscription.actorType, "typo")
    assert.deepEqual(typoRowsAfterDuePass, [
      { name: "trialExpired", operation: "trialExpired", status: "completed" },
    ])

    const keyedChased = await keyed.chased
    assert.deepEqual(keyedChased, [])
    const keyedOneChased = await keyedOne.chased
    assert.deepEqual(keyedOneChased, ["dhl"])
    const keyedOneRowsAfterDuePass = await reminderRows(runtime, Shipment.actorType, "keyedOne")
    assert.deepEqual(keyedOneRowsAfterDuePass, [
      { name: "audit", operation: "audit", status: "scheduled" },
      { name: "chaseCarrier:dhl", operation: "chaseCarrier", status: "completed" },
    ])

    // 8. Cancelling the recurring renewal through the stored handle removes it, so a
    // later due pass runs nothing even though the 30-day interval has elapsed.
    await convert.cancelByHandle()
    const convertAfterCancel = await subscriptionView(convert)
    assert.deepEqual(convertAfterCancel, {
      status: "cancelled",
      expired: 0,
      charges: 1,
      renewal: { name: "chargeRenewal" },
    })
    const convertRowsAfterCancel = await reminderRows(runtime, Subscription.actorType, "convert")
    assert.deepEqual(convertRowsAfterCancel, [])

    const laterDueReminders = await runtime.testing.runDueReminders({
      now: new Date(laterPassAt),
    })
    const laterDrained = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(laterDueReminders, 0)
    assert.equal(laterDrained, 0)
    const convertAfterLaterPass = await subscriptionView(convert)
    assert.deepEqual(convertAfterLaterPass, convertAfterCancel)
    const convertRowsAfterLaterPass = await reminderRows(runtime, Subscription.actorType, "convert")
    assert.deepEqual(convertRowsAfterLaterPass, [])

    summary = {
      rejectedTurn: {
        rowsBefore: rollbackRowsBefore,
        outcome: rejectedTurnOutcome,
        rowsAfterReject: rollbackRowsAfterReject,
        actorAfterReject: rollbackAfterReject,
      },
      conversion: {
        rowsBefore: convertRowsBefore,
        rowsAfterConvert: convertRowsAfter,
        actorAfterConvert: convertAfterConvert,
      },
      reschedule: {
        rowsAfterReschedule: rescheduleRowsAfter,
        rescheduledTimeKept,
      },
      stagedCancel: {
        reminderGoneInsideTurn,
        rowsAfterCommit: stagedCancelRows,
        actorAfterCommit: stagedCancelAfterCommit,
      },
      keyed: {
        initialKeys: keyedInitialKeys,
        keysAfterShipped: keyedAfterShipped,
        keysAfterStopChasing: keyedAfterStopChasing,
        rowsAfterStopChasing: keyedRowsAfterStopChasing,
      },
      keyedOne: {
        initialKeys: keyedOneInitialKeys,
        keysAfterShipped: keyedOneAfterShipped,
        rowsAfterShipped: keyedOneRowsAfterShipped,
      },
      unknownOperation: {
        rowsBefore: typoRowsBefore,
        outcome: unknownOperationOutcome,
        rowsAfterDead: typoRowsAfterDead,
      },
      duePass: {
        remindersDue: dueReminders,
        drained,
        rejectedTurn: rollbackAfterDuePass,
        rejectedTurnRows: rollbackRowsAfterDuePass,
        converted: convertAfterDuePass,
        convertedRows: convertRowsAfterDuePass,
        rescheduled: rescheduleAfterDuePass,
        rescheduledRows: rescheduleRowsAfterDuePass,
        typo: typoAfterDuePass,
        typoRows: typoRowsAfterDuePass,
        keyedChased,
        keyedOneChased,
        keyedOneRows: keyedOneRowsAfterDuePass,
      },
      handleCancel: {
        actorAfterCancel: convertAfterCancel,
        rowsAfterCancel: convertRowsAfterCancel,
      },
      laterPass: {
        remindersDue: laterDueReminders,
        drained: laterDrained,
        actorAfterLaterPass: convertAfterLaterPass,
        rowsAfterLaterPass: convertRowsAfterLaterPass,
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
  const summary = await proveReminderCancellation()
  console.log(JSON.stringify(summary, null, 2))
}
