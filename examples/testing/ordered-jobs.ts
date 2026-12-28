import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Actor, configure, type MessageStatus, type Outcome } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export class Account extends Actor {
  static override readonly actorType = "Account"

  balance = 0
  applied: string[] = []

  deposit({ amount }: { amount: number }): number {
    this.balance += amount
    this.applied.push(`deposit ${amount}`)
    return this.balance
  }

  withdraw({ amount }: { amount: number }): number {
    if (amount > this.balance) {
      throw new Error("insufficient funds")
    }
    this.balance -= amount
    this.applied.push(`withdraw ${amount}`)
    return this.balance
  }
}

export interface AccountSnapshotView {
  balance: number
  applied: string[]
}

export interface DeadOutcome {
  status: MessageStatus
  attempts: number
  error: { name: string; message: string }
}

export interface CompletedOutcome {
  status: MessageStatus
  attempts: number
  result: number
}

export interface OrderedJobsSummary {
  withdrawThenDeposit: {
    statusesBeforeDrain: MessageStatus[]
    drainCount: number
    withdraw: DeadOutcome
    deposit: CompletedOutcome
    statusesAfterDrain: MessageStatus[]
    snapshot: AccountSnapshotView
  }
  depositThenWithdraw: {
    statusesBeforeDrain: MessageStatus[]
    drainCount: number
    deposit: CompletedOutcome
    withdraw: CompletedOutcome
    statusesAfterDrain: MessageStatus[]
    snapshot: AccountSnapshotView
  }
  temporaryStateRemoved: boolean
}

function deadOutcome(outcome: Outcome<unknown>): DeadOutcome {
  assert.equal(outcome.result, undefined)
  assert.equal(outcome.rejection, undefined)
  assert.equal(outcome.status, "dead")
  assert.ok(outcome.error)
  return {
    status: outcome.status,
    attempts: outcome.attempts,
    error: { name: outcome.error.name, message: outcome.error.message },
  }
}

function completedOutcome(outcome: Outcome<unknown>): CompletedOutcome {
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.rejection, undefined)
  assert.equal(outcome.status, "completed")
  assert.ok(typeof outcome.result === "number")
  return { status: outcome.status, attempts: outcome.attempts, result: outcome.result }
}

function snapshotView(snapshot: {
  readonly balance: number
  readonly applied: readonly string[]
}): AccountSnapshotView {
  return { balance: snapshot.balance, applied: [...snapshot.applied] }
}

export async function proveOrderedJobs(): Promise<OrderedJobsSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-ordered-jobs-"))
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

  let summary: Omit<OrderedJobsSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()

    // 1. Withdraw before deposit: the withdraw runs first against a zero balance,
    // fails every attempt, and ends dead. The later deposit still runs and commits.
    const withdrawFirst = Account.ref("cust-1")
    const withdrawBeforeDeposit = await withdrawFirst.send.withdraw({ amount: 80 })
    const depositAfterWithdraw = await withdrawFirst.send.deposit({ amount: 100 })
    const firstStatusesBeforeDrain = [
      await withdrawBeforeDeposit.status(),
      await depositAfterWithdraw.status(),
    ]
    assert.deepEqual(firstStatusesBeforeDrain, ["ready", "ready"])
    // The failed withdraw is retried twice, so this drain runs 3 withdraw attempts
    // plus the deposit: 4 drained messages.
    const firstDrainCount = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(firstDrainCount, 4)

    const firstWithdrawOutcome = deadOutcome(await withdrawBeforeDeposit.outcome())
    assert.deepEqual(firstWithdrawOutcome, {
      status: "dead",
      attempts: 3,
      error: { name: "Error", message: "insufficient funds" },
    })
    const firstDepositOutcome = completedOutcome(await depositAfterWithdraw.outcome())
    assert.deepEqual(firstDepositOutcome, { status: "completed", attempts: 1, result: 100 })
    const firstStatusesAfterDrain = [
      await withdrawBeforeDeposit.status(),
      await depositAfterWithdraw.status(),
    ]
    assert.deepEqual(firstStatusesAfterDrain, ["dead", "completed"])
    const firstSnapshot = snapshotView(await withdrawFirst.snapshot())
    assert.deepEqual(firstSnapshot, { balance: 100, applied: ["deposit 100"] })

    // 2. Deposit before withdraw: the same commands in the opposite enqueue order
    // both complete because the deposit runs first and funds the withdraw.
    const depositFirst = Account.ref("cust-2")
    const depositBeforeWithdraw = await depositFirst.send.deposit({ amount: 100 })
    const withdrawAfterDeposit = await depositFirst.send.withdraw({ amount: 80 })
    const secondStatusesBeforeDrain = [
      await depositBeforeWithdraw.status(),
      await withdrawAfterDeposit.status(),
    ]
    assert.deepEqual(secondStatusesBeforeDrain, ["ready", "ready"])
    const secondDrainCount = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(secondDrainCount, 2)

    const secondDepositOutcome = completedOutcome(await depositBeforeWithdraw.outcome())
    assert.deepEqual(secondDepositOutcome, { status: "completed", attempts: 1, result: 100 })
    const secondWithdrawOutcome = completedOutcome(await withdrawAfterDeposit.outcome())
    assert.deepEqual(secondWithdrawOutcome, { status: "completed", attempts: 1, result: 20 })
    const secondStatusesAfterDrain = [
      await depositBeforeWithdraw.status(),
      await withdrawAfterDeposit.status(),
    ]
    assert.deepEqual(secondStatusesAfterDrain, ["completed", "completed"])
    const secondSnapshot = snapshotView(await depositFirst.snapshot())
    assert.deepEqual(secondSnapshot, {
      balance: 20,
      applied: ["deposit 100", "withdraw 80"],
    })

    summary = {
      withdrawThenDeposit: {
        statusesBeforeDrain: firstStatusesBeforeDrain,
        drainCount: firstDrainCount,
        withdraw: firstWithdrawOutcome,
        deposit: firstDepositOutcome,
        statusesAfterDrain: firstStatusesAfterDrain,
        snapshot: firstSnapshot,
      },
      depositThenWithdraw: {
        statusesBeforeDrain: secondStatusesBeforeDrain,
        drainCount: secondDrainCount,
        deposit: secondDepositOutcome,
        withdraw: secondWithdrawOutcome,
        statusesAfterDrain: secondStatusesAfterDrain,
        snapshot: secondSnapshot,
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
  const summary = await proveOrderedJobs()
  console.log(JSON.stringify(summary, null, 2))
}
