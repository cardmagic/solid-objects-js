import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  Actor,
  configure,
  IdempotencyConflict,
  type MessageStatus,
  type Outcome,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export class Wallet extends Actor {
  static override readonly actorType = "Wallet"

  balance = 0
  deposits = 0

  deposit({ amount }: { amount: number }): number {
    this.balance += amount
    this.deposits += 1
    return this.balance
  }
}

export interface DepositOutcome {
  status: MessageStatus
  result: number | undefined
  attempts: number
}

export interface IdempotencyConflictRecord {
  name: string
  message: string
}

export interface IdempotentSendSummary {
  firstKeyedSend: { status: MessageStatus }
  duplicateKeyedSend: { sameMessageId: boolean; status: MessageStatus }
  conflictingSend: IdempotencyConflictRecord
  unkeyedSend: { differentMessageId: boolean; status: MessageStatus }
  drained: number
  walletAfterDrain: { balance: number; deposits: number }
  firstKeyedOutcome: DepositOutcome
  duplicateKeyedOutcome: DepositOutcome
  unkeyedOutcome: DepositOutcome
  findByKey: { matchedMessageId: boolean }
  findByMissingKey: { found: boolean }
  resendAfterCompletion: { sameMessageId: boolean; outcome: DepositOutcome }
  conflictingResendAfterCompletion: IdempotencyConflictRecord
  drainedAfterCompletion: number
  finalWallet: { balance: number; deposits: number }
  temporaryStateRemoved: boolean
}

function outcomeHighlights(outcome: Outcome<number>): DepositOutcome {
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.rejection, undefined)
  return { status: outcome.status, result: outcome.result, attempts: outcome.attempts }
}

async function conflictFrom(action: () => Promise<unknown>): Promise<IdempotencyConflictRecord> {
  try {
    await action()
  } catch (error) {
    assert.ok(error instanceof IdempotencyConflict)
    return { name: error.name, message: error.message }
  }
  assert.fail("expected send to throw IdempotencyConflict")
}

export async function proveIdempotentSend(): Promise<IdempotentSendSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-idempotent-send-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
  })

  let summary: Omit<IdempotentSendSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const wallet = Wallet.ref("a")
    const idempotencyKey = "deposit-2026-12-24-001"

    const firstKeyed = await wallet.send.with({ idempotencyKey }).deposit({ amount: 25 })
    const duplicateKeyed = await wallet.send.with({ idempotencyKey }).deposit({ amount: 25 })
    const firstKeyedSend = { status: await firstKeyed.status() }
    const duplicateKeyedSend = {
      sameMessageId: duplicateKeyed.id === firstKeyed.id,
      status: await duplicateKeyed.status(),
    }
    assert.deepEqual(firstKeyedSend, { status: "ready" })
    assert.deepEqual(duplicateKeyedSend, { sameMessageId: true, status: "ready" })

    const conflictingSend = await conflictFrom(() =>
      wallet.send.with({ idempotencyKey }).deposit({ amount: 30 }),
    )
    assert.deepEqual(conflictingSend, {
      name: "IdempotencyConflict",
      message: "idempotency key identifies a different invocation",
    })

    const unkeyed = await wallet.send.deposit({ amount: 10 })
    const unkeyedSend = {
      differentMessageId: unkeyed.id !== firstKeyed.id,
      status: await unkeyed.status(),
    }
    assert.deepEqual(unkeyedSend, { differentMessageId: true, status: "ready" })

    const drained = await runtime.testing.drain()
    assert.equal(drained, 2)
    const walletAfterDrain = { balance: await wallet.balance, deposits: await wallet.deposits }
    assert.deepEqual(walletAfterDrain, { balance: 35, deposits: 2 })

    const firstKeyedOutcome = outcomeHighlights(await firstKeyed.outcome())
    const duplicateKeyedOutcome = outcomeHighlights(await duplicateKeyed.outcome())
    const unkeyedOutcome = outcomeHighlights(await unkeyed.outcome())
    assert.deepEqual(firstKeyedOutcome, { status: "completed", result: 25, attempts: 1 })
    assert.deepEqual(duplicateKeyedOutcome, firstKeyedOutcome)
    assert.deepEqual(unkeyedOutcome, { status: "completed", result: 35, attempts: 1 })

    const found = await wallet.findBy({ idempotencyKey })
    assert.ok(found)
    const missing = await wallet.findBy({ idempotencyKey: "deposit-2026-12-24-002" })
    assert.equal(missing, undefined)
    const findByKey = { matchedMessageId: found.id === firstKeyed.id }
    const findByMissingKey = { found: missing !== undefined }
    assert.deepEqual(findByKey, { matchedMessageId: true })
    assert.deepEqual(findByMissingKey, { found: false })

    const resentAfterCompletion = await wallet.send.with({ idempotencyKey }).deposit({ amount: 25 })
    const resentOutcome = outcomeHighlights(await resentAfterCompletion.outcome())
    assert.equal(resentAfterCompletion.id, firstKeyed.id)
    assert.deepEqual(resentOutcome, firstKeyedOutcome)
    const resendAfterCompletion = {
      sameMessageId: resentAfterCompletion.id === firstKeyed.id,
      outcome: resentOutcome,
    }

    const conflictingResendAfterCompletion = await conflictFrom(() =>
      wallet.send.with({ idempotencyKey }).deposit({ amount: 31 }),
    )
    assert.deepEqual(conflictingResendAfterCompletion, conflictingSend)

    const drainedAfterCompletion = await runtime.testing.drain()
    assert.equal(drainedAfterCompletion, 0)
    const finalWallet = { balance: await wallet.balance, deposits: await wallet.deposits }
    assert.deepEqual(finalWallet, { balance: 35, deposits: 2 })

    summary = {
      firstKeyedSend,
      duplicateKeyedSend,
      conflictingSend,
      unkeyedSend,
      drained,
      walletAfterDrain,
      firstKeyedOutcome,
      duplicateKeyedOutcome,
      unkeyedOutcome,
      findByKey,
      findByMissingKey,
      resendAfterCompletion,
      conflictingResendAfterCompletion,
      drainedAfterCompletion,
      finalWallet,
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
  const summary = await proveIdempotentSend()
  console.log(JSON.stringify(summary, null, 2))
}
