import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Actor, Rejected, configure, type MessageStatus, type Outcome } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export class Account extends Actor {
  static override readonly actorType = "Account"

  balance = 0

  deposit({ amount }: { amount: number }): number {
    this.balance += amount
    return this.balance
  }

  withdraw({ amount }: { amount: number }): number {
    if (amount > this.balance) {
      this.reject("insufficient_funds", {
        message: "Insufficient funds",
        details: { requested: amount, balance: this.balance },
      })
    }
    this.balance -= amount
    return this.balance
  }
}

export interface CompletedOutcome {
  status: MessageStatus
  attempts: number
  result: number
}

export interface RejectedOutcome {
  status: MessageStatus
  attempts: number
  rejection: { code: string; message: string; details: Readonly<Record<string, unknown>> }
}

export interface OrderedJobsSummary {
  withdrawThenDeposit: {
    statusesBeforeDrain: MessageStatus[]
    drainCount: number
    withdraw: RejectedOutcome
    withdrawResultError: { name: string; code: string; message: string }
    deposit: CompletedOutcome
    statusesAfterDrain: MessageStatus[]
    balanceAfterDrain: number
  }
  depositThenWithdraw: {
    statusesBeforeDrain: MessageStatus[]
    drainCount: number
    deposit: CompletedOutcome
    withdraw: CompletedOutcome
    statusesAfterDrain: MessageStatus[]
    balanceAfterDrain: number
  }
  temporaryStateRemoved: boolean
}

function rejectedOutcome(outcome: Outcome<unknown>): RejectedOutcome {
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

function completedOutcome(outcome: Outcome<unknown>): CompletedOutcome {
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.rejection, undefined)
  assert.equal(outcome.status, "completed")
  assert.ok(typeof outcome.result === "number")
  return { status: outcome.status, attempts: outcome.attempts, result: outcome.result }
}

async function rejectionFrom(action: () => Promise<unknown>): Promise<{
  name: string
  code: string
  message: string
}> {
  try {
    await action()
  } catch (error) {
    assert.ok(error instanceof Rejected)
    return { name: error.name, code: error.code, message: error.message }
  }
  assert.fail("expected action to throw Rejected")
}

export async function proveOrderedJobs(): Promise<OrderedJobsSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-ordered-jobs-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    // Local demo only: these callbacks allow every call, so replace them before
    // the app accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })

  let summary: Omit<OrderedJobsSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()

    // 1. Withdraw before deposit: the withdraw runs first against a zero balance
    // and is rejected; the later deposit still runs and commits its balance.
    const withdrawFirst = Account.ref("withdraw-first")
    const firstWithdraw = await withdrawFirst.send.withdraw({ amount: 40 })
    const firstDeposit = await withdrawFirst.send.deposit({ amount: 100 })
    const firstStatusesBeforeDrain = [await firstWithdraw.status(), await firstDeposit.status()]
    assert.deepEqual(firstStatusesBeforeDrain, ["ready", "ready"])
    const firstDrainCount = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(firstDrainCount, 2)

    const firstWithdrawOutcome = rejectedOutcome(await firstWithdraw.outcome())
    assert.deepEqual(firstWithdrawOutcome, {
      status: "rejected",
      attempts: 1,
      rejection: {
        code: "insufficient_funds",
        message: "Insufficient funds",
        details: { requested: 40, balance: 0 },
      },
    })
    const firstWithdrawResultError = await rejectionFrom(() => firstWithdraw.result())
    assert.deepEqual(firstWithdrawResultError, {
      name: "Rejected",
      code: "insufficient_funds",
      message: "Insufficient funds",
    })
    const firstDepositOutcome = completedOutcome(await firstDeposit.outcome())
    assert.deepEqual(firstDepositOutcome, { status: "completed", attempts: 1, result: 100 })
    const firstStatusesAfterDrain = [await firstWithdraw.status(), await firstDeposit.status()]
    assert.deepEqual(firstStatusesAfterDrain, ["rejected", "completed"])
    const firstBalanceAfterDrain = await withdrawFirst.balance
    assert.equal(firstBalanceAfterDrain, 100)

    // 2. Deposit before withdraw: the same commands in the opposite enqueue order
    // both complete because the deposit runs first and funds the withdraw.
    const depositFirst = Account.ref("deposit-first")
    const secondDeposit = await depositFirst.send.deposit({ amount: 100 })
    const secondWithdraw = await depositFirst.send.withdraw({ amount: 40 })
    const secondStatusesBeforeDrain = [await secondDeposit.status(), await secondWithdraw.status()]
    assert.deepEqual(secondStatusesBeforeDrain, ["ready", "ready"])
    const secondDrainCount = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(secondDrainCount, 2)

    const secondDepositOutcome = completedOutcome(await secondDeposit.outcome())
    assert.deepEqual(secondDepositOutcome, { status: "completed", attempts: 1, result: 100 })
    const secondWithdrawOutcome = completedOutcome(await secondWithdraw.outcome())
    assert.deepEqual(secondWithdrawOutcome, { status: "completed", attempts: 1, result: 60 })
    const secondStatusesAfterDrain = [await secondDeposit.status(), await secondWithdraw.status()]
    assert.deepEqual(secondStatusesAfterDrain, ["completed", "completed"])
    const secondBalanceAfterDrain = await depositFirst.balance
    assert.equal(secondBalanceAfterDrain, 60)

    summary = {
      withdrawThenDeposit: {
        statusesBeforeDrain: firstStatusesBeforeDrain,
        drainCount: firstDrainCount,
        withdraw: firstWithdrawOutcome,
        withdrawResultError: firstWithdrawResultError,
        deposit: firstDepositOutcome,
        statusesAfterDrain: firstStatusesAfterDrain,
        balanceAfterDrain: firstBalanceAfterDrain,
      },
      depositThenWithdraw: {
        statusesBeforeDrain: secondStatusesBeforeDrain,
        drainCount: secondDrainCount,
        deposit: secondDepositOutcome,
        withdraw: secondWithdrawOutcome,
        statusesAfterDrain: secondStatusesAfterDrain,
        balanceAfterDrain: secondBalanceAfterDrain,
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
