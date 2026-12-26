import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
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
  firstSend: { status: MessageStatus }
  firstOutcome: DepositOutcome
  balanceAfterFirst: { balance: number; deposits: number }
  foundBeforePrune: { matchedFirstMessage: boolean }
  retentionWindow: { messageRetentionMilliseconds: number; agedByDays: number }
  retentionPreview: { target: string; count: number }
  retentionPrune: { target: string; count: number }
  prunedLookup: PrunedLookupRecord
  neverSentLookup: { found: boolean }
  resendAfterPrune: { status: MessageStatus; sameMessageId: boolean }
  drainedAfterResend: number
  resendOutcome: DepositOutcome
  foundAfterResend: { matchedResentMessage: boolean }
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

export async function provePrunedIdempotencyKey(): Promise<PrunedIdempotencyKeySummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-pruned-idempotency-key-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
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
    const firstSend = { status: await first.status() }
    assert.deepEqual(firstSend, { status: "ready" })

    const drainedFirst = await runtime.testing.drain()
    assert.equal(drainedFirst, 1)
    const firstOutcome = outcomeHighlights(await first.outcome())
    assert.deepEqual(firstOutcome, { status: "completed", result: 25, attempts: 1 })
    const balanceAfterFirst = { balance: await ledger.balance, deposits: await ledger.deposits }
    assert.deepEqual(balanceAfterFirst, { balance: 25, deposits: 1 })

    const foundBeforePrune = await ledger.findBy({ idempotencyKey: IDEMPOTENCY_KEY })
    assert.ok(foundBeforePrune)
    const foundBeforePruneSummary = { matchedFirstMessage: foundBeforePrune.id === first.id }
    assert.deepEqual(foundBeforePruneSummary, { matchedFirstMessage: true })

    // Testing stand-in for waiting out the retention window: age the finished message row,
    // then let message retention preview and prune it.
    const agedCompletedAt = Date.now() - AGED_BY_DAYS * DAY_MILLISECONDS
    await runtime.settings.database.connection((connection) =>
      connection.run(
        `UPDATE ${runtime.repository.table("messages")} SET completed_at_ms = ? WHERE id = ?`,
        [agedCompletedAt, first.id],
      ),
    )
    const retentionWindow = {
      messageRetentionMilliseconds: MESSAGE_RETENTION_MILLISECONDS,
      agedByDays: AGED_BY_DAYS,
    }
    const retentionPreview = await runtime.retention.preview({ target: "messages" })
    assert.deepEqual(retentionPreview, { target: "messages", count: 1 })
    const retentionPrune = await runtime.retention.prune({ target: "messages" })
    assert.deepEqual(retentionPrune, { target: "messages", count: 1 })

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
      sameMessageId: resent.id === first.id,
    }
    assert.deepEqual(resendAfterPrune, { status: "ready", sameMessageId: false })

    const drainedAfterResend = await runtime.testing.drain()
    assert.equal(drainedAfterResend, 1)
    const resendOutcome = outcomeHighlights(await resent.outcome())
    assert.deepEqual(resendOutcome, { status: "completed", result: 50, attempts: 1 })

    const foundAfterResend = await ledger.findBy({ idempotencyKey: IDEMPOTENCY_KEY })
    assert.ok(foundAfterResend)
    const foundAfterResendSummary = { matchedResentMessage: foundAfterResend.id === resent.id }
    assert.deepEqual(foundAfterResendSummary, { matchedResentMessage: true })

    const finalBalance = { balance: await ledger.balance, deposits: await ledger.deposits }
    assert.deepEqual(finalBalance, { balance: 50, deposits: 2 })

    summary = {
      firstSend,
      firstOutcome,
      balanceAfterFirst,
      foundBeforePrune: foundBeforePruneSummary,
      retentionWindow,
      retentionPreview,
      retentionPrune,
      prunedLookup,
      neverSentLookup,
      resendAfterPrune,
      drainedAfterResend,
      resendOutcome,
      foundAfterResend: foundAfterResendSummary,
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
