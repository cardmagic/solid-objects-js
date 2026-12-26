import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { Actor, configure, MessagePruned, type MessageStatus, type Outcome } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

const DAY_MILLISECONDS = 24 * 60 * 60 * 1000
const MESSAGE_RETENTION_MILLISECONDS = 30 * DAY_MILLISECONDS
const AGED_BY_DAYS = 31
const IDEMPOTENCY_KEY = "deposit-2026-12-24-001"
const NEVER_SENT_KEY = "deposit-2026-12-24-002"

export class Ledger extends Actor {
  static override readonly actorType = "Ledger"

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

export interface PrunedLookupRecord {
  name: string
  message: string
  idempotencyKey: string
}

export interface PrunedIdempotencyKeySummary {
  repeatedSend: { firstStatus: MessageStatus; repeatedStatus: MessageStatus; sameMessage: boolean }
  firstDrainCount: number
  firstOutcome: DepositOutcome
  foundBeforePrune: { found: boolean; sameMessage: boolean }
  retentionWindow: { messageRetentionMilliseconds: number; agedByDays: number }
  retentionPreview: { target: string; count: number }
  retentionPrune: { target: string; count: number }
  remainingMessagesAfterPrune: number
  prunedLookup: PrunedLookupRecord
  neverSentLookup: { found: boolean }
  resendAfterPrune: { status: MessageStatus; sameMessage: boolean }
  resendDrainCount: number
  resendOutcome: DepositOutcome
  foundAfterResend: { found: boolean; sameMessage: boolean }
  finalBalance: { balance: number; deposits: number }
  temporaryStateRemoved: boolean
}

function outcomeHighlights(outcome: Outcome<number>): DepositOutcome {
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.rejection, undefined)
  return { status: outcome.status, result: outcome.result, attempts: outcome.attempts }
}

async function prunedLookupFrom(action: () => Promise<unknown>): Promise<PrunedLookupRecord> {
  try {
    await action()
  } catch (error) {
    assert.ok(error instanceof MessagePruned)
    return { name: error.name, message: error.message, idempotencyKey: error.idempotencyKey }
  }
  assert.fail("expected findBy to throw MessagePruned")
}

function messageRowCount(databasePath: string): number {
  const database = new DatabaseSync(databasePath)
  try {
    const row = database.prepare("SELECT COUNT(*) AS count FROM solid_objects_messages").get() as {
      count: number | bigint
    }
    return Number(row.count)
  } finally {
    database.close()
  }
}

export async function provePrunedIdempotencyKey(): Promise<PrunedIdempotencyKeySummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-pruned-idempotency-key-"))
  const databasePath = join(directory, "state.sqlite3")
  const runtime = configure({
    database: sqlite({ path: databasePath }),
    messageRetentionMilliseconds: MESSAGE_RETENTION_MILLISECONDS,
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })

  let summary: Omit<PrunedIdempotencyKeySummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const ledger = Ledger.ref("a")

    const first = await ledger.send
      .with({ idempotencyKey: IDEMPOTENCY_KEY })
      .deposit({ amount: 25 })
    const repeated = await ledger.send
      .with({ idempotencyKey: IDEMPOTENCY_KEY })
      .deposit({ amount: 25 })
    const repeatedSend = {
      firstStatus: await first.status(),
      repeatedStatus: await repeated.status(),
      sameMessage: repeated.id === first.id,
    }
    assert.deepEqual(repeatedSend, {
      firstStatus: "ready",
      repeatedStatus: "ready",
      sameMessage: true,
    })

    const firstDrainCount = await runtime.testing.drain()
    assert.equal(firstDrainCount, 1)
    const firstOutcome = outcomeHighlights(await first.outcome())
    assert.deepEqual(firstOutcome, { status: "completed", result: 25, attempts: 1 })

    const foundBeforePruneReference = await ledger.findBy({ idempotencyKey: IDEMPOTENCY_KEY })
    assert.ok(foundBeforePruneReference)
    const foundBeforePrune = {
      found: true,
      sameMessage: foundBeforePruneReference.id === first.id,
    }
    assert.deepEqual(foundBeforePrune, { found: true, sameMessage: true })

    // Testing stand-in for waiting out the retention window: backdate finished message rows
    // through a separate node:sqlite connection instead of sleeping for 30 days.
    const agedAt = Date.now() - AGED_BY_DAYS * DAY_MILLISECONDS
    const database = new DatabaseSync(databasePath)
    try {
      database
        .prepare(
          "UPDATE solid_objects_messages SET completed_at_ms = ?, updated_at_ms = ? WHERE completed_at_ms IS NOT NULL",
        )
        .run(agedAt, agedAt)
    } finally {
      database.close()
    }
    const retentionWindow = {
      messageRetentionMilliseconds: MESSAGE_RETENTION_MILLISECONDS,
      agedByDays: AGED_BY_DAYS,
    }

    const retentionPreview = await runtime.retention.preview({ target: "messages" })
    assert.deepEqual(retentionPreview, { target: "messages", count: 1 })
    const retentionPrune = await runtime.retention.prune({ target: "messages" })
    assert.deepEqual(retentionPrune, { target: "messages", count: 1 })
    const remainingMessagesAfterPrune = messageRowCount(databasePath)
    assert.equal(remainingMessagesAfterPrune, 0)

    const prunedLookup = await prunedLookupFrom(() =>
      ledger.findBy({ idempotencyKey: IDEMPOTENCY_KEY }),
    )
    assert.deepEqual(prunedLookup, {
      name: "MessagePruned",
      message: `the message for idempotency key ${JSON.stringify(IDEMPOTENCY_KEY)} was pruned`,
      idempotencyKey: IDEMPOTENCY_KEY,
    })

    const neverSent = await ledger.findBy({ idempotencyKey: NEVER_SENT_KEY })
    const neverSentLookup = { found: neverSent !== undefined }
    assert.deepEqual(neverSentLookup, { found: false })

    const resent = await ledger.send
      .with({ idempotencyKey: IDEMPOTENCY_KEY })
      .deposit({ amount: 25 })
    const resendAfterPrune = {
      status: await resent.status(),
      sameMessage: resent.id === first.id,
    }
    assert.deepEqual(resendAfterPrune, { status: "ready", sameMessage: false })

    const resendDrainCount = await runtime.testing.drain()
    assert.equal(resendDrainCount, 1)
    const resendOutcome = outcomeHighlights(await resent.outcome())
    assert.deepEqual(resendOutcome, { status: "completed", result: 50, attempts: 1 })

    const foundAfterResendReference = await ledger.findBy({ idempotencyKey: IDEMPOTENCY_KEY })
    assert.ok(foundAfterResendReference)
    const foundAfterResend = {
      found: true,
      sameMessage: foundAfterResendReference.id === resent.id,
    }
    assert.deepEqual(foundAfterResend, { found: true, sameMessage: true })

    const finalBalance = { balance: await ledger.balance, deposits: await ledger.deposits }
    assert.deepEqual(finalBalance, { balance: 50, deposits: 2 })

    summary = {
      repeatedSend,
      firstDrainCount,
      firstOutcome,
      foundBeforePrune,
      retentionWindow,
      retentionPreview,
      retentionPrune,
      remainingMessagesAfterPrune,
      prunedLookup,
      neverSentLookup,
      resendAfterPrune,
      resendDrainCount,
      resendOutcome,
      foundAfterResend,
      finalBalance,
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
  const summary = await provePrunedIdempotencyKey()
  console.log(JSON.stringify(summary, null, 2))
}
