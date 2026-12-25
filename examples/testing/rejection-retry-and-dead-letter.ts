import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  Actor,
  configure,
  MessageFailed,
  Rejected,
  type DeadLetter,
  type MessageReference,
  type MessageStatus,
  type Outcome,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

let chargeOutage = true

export class Account extends Actor {
  static override readonly actorType = "Account"

  balance = 0

  deposit({ amount }: { amount: number }): number {
    if (amount <= 0) {
      this.reject("invalid_amount", {
        message: "Amount must be positive",
        details: { amount },
      })
    }
    this.balance += amount
    return this.balance
  }

  charge({ amount }: { amount: number }): number {
    this.balance -= amount
    if (chargeOutage) throw new Error("temporary outage")
    return this.balance
  }
}

export interface DirectRejection {
  name: string
  code: string
  details: Readonly<Record<string, unknown>>
}

export interface RejectedDepositOutcome {
  status: MessageStatus
  attempts: number
  rejection: { code: string; message: string; details: Readonly<Record<string, unknown>> }
}

export interface FailedChargeOutcome {
  status: MessageStatus
  attempts: number
  error: { name: string; message: string }
}

export interface CompletedChargeOutcome {
  status: MessageStatus
  attempts: number
  result: number
}

export interface DeadLetterHighlights {
  operation: string
  actorId: string
  attempts: number
  retriedMessageId: string | null
}

export interface RejectionRetryAndDeadLetterSummary {
  directRejection: DirectRejection
  balanceAfterInitialDeposit: number
  drainedFirstPass: number
  refusedDeposit: RejectedDepositOutcome
  refusedDepositResultError: { name: string; code: string; message: string }
  failedCharge: FailedChargeOutcome
  failedChargeResultError: { name: string; message: string; messageIdMatches: boolean }
  laterDeposit: CompletedChargeOutcome
  balanceAfterDrain: number
  deadLettersBeforeRetry: DeadLetterHighlights[]
  retried: { sameReplacementId: boolean; differentFromOriginal: boolean }
  drainedReplacement: number
  replacementOutcome: CompletedChargeOutcome
  originalChargeOutcome: FailedChargeOutcome
  balanceAfterReplacement: number
  deadLetterAfterRetry: {
    operation: string
    actorId: string
    attempts: number
    retriedMessageIdMatchesReplacement: boolean
  }
  temporaryStateRemoved: boolean
}

function rejectionFrom(action: () => Promise<unknown>): Promise<DirectRejection> {
  return captureRejection(action).then((error) => ({
    name: error.name,
    code: error.code,
    details: error.details,
  }))
}

async function captureRejection(action: () => Promise<unknown>): Promise<Rejected> {
  try {
    await action()
  } catch (error) {
    assert.ok(error instanceof Rejected)
    return error
  }
  assert.fail("expected action to throw Rejected")
}

function rejectedDepositOutcome(outcome: Outcome<unknown>): RejectedDepositOutcome {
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

function failedChargeOutcome(outcome: Outcome<unknown>): FailedChargeOutcome {
  assert.equal(outcome.rejection, undefined)
  assert.equal(outcome.result, undefined)
  assert.ok(outcome.error)
  return {
    status: outcome.status,
    attempts: outcome.attempts,
    error: { name: outcome.error.name, message: outcome.error.message },
  }
}

function completedChargeOutcome(outcome: Outcome<unknown>): CompletedChargeOutcome {
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.rejection, undefined)
  assert.equal(outcome.status, "completed")
  assert.ok(typeof outcome.result === "number")
  return {
    status: outcome.status,
    attempts: outcome.attempts,
    result: outcome.result,
  }
}

function deadLetterHighlights(deadLetter: DeadLetter): DeadLetterHighlights {
  return {
    operation: deadLetter.operation,
    actorId: deadLetter.actorId,
    attempts: deadLetter.attempts,
    retriedMessageId: deadLetter.retriedMessageId,
  }
}

async function failedResultError<Result>(
  reference: MessageReference<Result>,
): Promise<{ name: string; message: string; messageIdMatches: boolean }> {
  try {
    await reference.result()
  } catch (error) {
    assert.ok(error instanceof MessageFailed)
    return {
      name: error.name,
      message: error.message,
      messageIdMatches: error.messageId === reference.id,
    }
  }
  assert.fail("expected result() to throw MessageFailed")
}

export async function proveRejectionRetryAndDeadLetter(): Promise<RejectionRetryAndDeadLetterSummary> {
  chargeOutage = true
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-rejection-retry-and-dead-letter-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    maxAttempts: 3,
    // Zero retry delay: drain() runs each retry immediately, proving retries without sleeps.
    retryDelayMilliseconds: () => 0,
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })

  let summary: Omit<RejectionRetryAndDeadLetterSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const account = Account.ref("a")

    const directRejection = await rejectionFrom(() => account.deposit({ amount: -5 }))
    assert.deepEqual(directRejection, {
      name: "Rejected",
      code: "invalid_amount",
      details: { amount: -5 },
    })

    const balanceAfterInitialDeposit = await account.deposit({ amount: 100 })
    assert.equal(balanceAfterInitialDeposit, 100)

    const refusedDeposit = await account.send.deposit({ amount: -5 })
    const charge = await account.send.charge({ amount: 30 })
    const later = await account.send.deposit({ amount: 5 })
    const drainedFirstPass = await runtime.testing.drain()
    assert.equal(drainedFirstPass, 5)

    const refusedOutcome = rejectedDepositOutcome(await refusedDeposit.outcome())
    assert.deepEqual(refusedOutcome, {
      status: "rejected",
      attempts: 1,
      rejection: {
        code: "invalid_amount",
        message: "Amount must be positive",
        details: { amount: -5 },
      },
    })
    assert.equal(await refusedDeposit.status(), "rejected")
    const refusedResult = await captureRejection(() => refusedDeposit.result())
    assert.equal(refusedResult.name, "Rejected")
    assert.equal(refusedResult.code, "invalid_amount")
    assert.equal(refusedResult.message, "Amount must be positive")
    const refusedDepositResultError = {
      name: refusedResult.name,
      code: refusedResult.code,
      message: refusedResult.message,
    }
    assert.deepEqual(refusedDepositResultError, {
      name: "Rejected",
      code: "invalid_amount",
      message: "Amount must be positive",
    })

    const failedCharge = failedChargeOutcome(await charge.outcome())
    assert.deepEqual(failedCharge, {
      status: "dead",
      attempts: 3,
      error: { name: "Error", message: "temporary outage" },
    })
    const failedChargeResultError = await failedResultError(charge)
    assert.deepEqual(failedChargeResultError, {
      name: "MessageFailed",
      message: "actor message failed permanently",
      messageIdMatches: true,
    })

    const laterDeposit = completedChargeOutcome(await later.outcome())
    assert.deepEqual(laterDeposit, { status: "completed", attempts: 1, result: 105 })
    const balanceAfterDrain = await account.balance
    assert.equal(balanceAfterDrain, 105)

    const deadLetters = await runtime.deadLetters.all()
    assert.equal(deadLetters.length, 1)
    const [deadLetter] = deadLetters
    assert.ok(deadLetter)
    assert.equal(deadLetter.messageId, charge.id)
    assert.equal(deadLetter.actorType, Account.actorType)
    assert.equal(deadLetter.actorId, "a")
    assert.equal(deadLetter.operation, "charge")
    assert.equal(deadLetter.deliveryMode, "async")
    assert.deepEqual(deadLetter.arguments, { amount: 30 })
    assert.equal(deadLetter.attempts, 3)
    assert.deepEqual(deadLetter.error, { name: "Error", message: "temporary outage" })
    assert.equal(deadLetter.retriedMessageId, null)
    const deadLettersBeforeRetry = deadLetters.map(deadLetterHighlights)
    assert.deepEqual(deadLettersBeforeRetry, [
      { operation: "charge", actorId: "a", attempts: 3, retriedMessageId: null },
    ])

    chargeOutage = false
    const replacement = await runtime.deadLetters.retry(deadLetter.id)
    const repeatedReplacement = await runtime.deadLetters.retry(deadLetter.id)
    const retried = {
      sameReplacementId: repeatedReplacement.id === replacement.id,
      differentFromOriginal: replacement.id !== charge.id,
    }
    assert.deepEqual(retried, { sameReplacementId: true, differentFromOriginal: true })
    const drainedReplacement = await runtime.testing.drain()
    assert.equal(drainedReplacement, 1)

    const replacementOutcome = completedChargeOutcome(await replacement.outcome())
    assert.deepEqual(replacementOutcome, { status: "completed", attempts: 1, result: 75 })
    const originalChargeOutcome = failedChargeOutcome(await charge.outcome())
    assert.deepEqual(originalChargeOutcome, failedCharge)
    assert.equal(await charge.status(), "dead")
    const balanceAfterReplacement = await account.balance
    assert.equal(balanceAfterReplacement, 75)

    const deadLettersAfterRetry = await runtime.deadLetters.all()
    assert.equal(deadLettersAfterRetry.length, 1)
    const [retriedDeadLetter] = deadLettersAfterRetry
    assert.ok(retriedDeadLetter)
    assert.equal(retriedDeadLetter.id, deadLetter.id)
    assert.equal(retriedDeadLetter.retriedMessageId, replacement.id)
    const deadLetterAfterRetry = {
      operation: retriedDeadLetter.operation,
      actorId: retriedDeadLetter.actorId,
      attempts: retriedDeadLetter.attempts,
      retriedMessageIdMatchesReplacement: retriedDeadLetter.retriedMessageId === replacement.id,
    }
    assert.deepEqual(deadLetterAfterRetry, {
      operation: "charge",
      actorId: "a",
      attempts: 3,
      retriedMessageIdMatchesReplacement: true,
    })

    summary = {
      directRejection,
      balanceAfterInitialDeposit,
      drainedFirstPass,
      refusedDeposit: refusedOutcome,
      refusedDepositResultError,
      failedCharge,
      failedChargeResultError,
      laterDeposit,
      balanceAfterDrain,
      deadLettersBeforeRetry,
      retried,
      drainedReplacement,
      replacementOutcome,
      originalChargeOutcome,
      balanceAfterReplacement,
      deadLetterAfterRetry,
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
  const summary = await proveRejectionRetryAndDeadLetter()
  console.log(JSON.stringify(summary, null, 2))
}
