import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import {
  Actor,
  configure,
  MessageFailed,
  type CommitActionContext,
  type JsonObject,
  type MessageStatus,
  type Outcome,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export class Ledger extends Actor {
  static override readonly actorType = "Ledger"

  total = 0
  entries = 0

  record({ amount, failAfter = false }: { amount: number; failAfter?: boolean }): number {
    this.total += amount
    this.entries += 1
    this.commitAction("write_ledger_row", { amount, failAfter })
    return this.total
  }
}

export interface LedgerEntryRow {
  actorId: string
  entry: number
  amount: number
}

export interface LedgerState {
  total: number
  entries: number
}

export interface FailedRecordError {
  name: string
  message: string
}

export interface DeadRecordOutcome {
  status: MessageStatus
  attempts: number
  error: { name: string; message: string }
}

export interface CommitActionTransactionSummary {
  firstRecordTotal: number
  rowsAfterFirstRecord: LedgerEntryRow[]
  stateAfterFirstRecord: LedgerState
  failedRecordError: FailedRecordError
  rowsAfterFailedRecord: LedgerEntryRow[]
  stateAfterFailedRecord: LedgerState
  drainedDeadRecord: number
  deadRecordOutcome: DeadRecordOutcome
  rowsAfterDeadRecord: LedgerEntryRow[]
  stateAfterDeadRecord: LedgerState
  laterRecordTotal: number
  rowsAfterLaterRecord: LedgerEntryRow[]
  stateAfterLaterRecord: LedgerState
  temporaryStateRemoved: boolean
}

async function writeLedgerRow(
  { amount, failAfter }: JsonObject,
  context: CommitActionContext,
): Promise<void> {
  const next = await context.connection.get<{ entry: number }>(
    "SELECT COALESCE(MAX(entry), 0) + 1 AS entry FROM ledger_entries WHERE actor_id = ?",
    [context.actorId],
  )
  assert.ok(next, "expected the next ledger entry number")
  await context.connection.run(
    "INSERT INTO ledger_entries (actor_id, entry, amount) VALUES (?, ?, ?)",
    [context.actorId, next.entry, amount],
  )
  if (failAfter === true) throw new Error("ledger write aborted")
}

function ledgerRows(path: string, actorId: string): LedgerEntryRow[] {
  const database = new DatabaseSync(path)
  try {
    const rows = database
      .prepare(
        "SELECT actor_id, entry, amount FROM ledger_entries WHERE actor_id = ? ORDER BY entry",
      )
      .all(actorId) as { actor_id: string; entry: number; amount: number }[]
    return rows.map((row) => ({
      actorId: row.actor_id,
      entry: row.entry,
      amount: row.amount,
    }))
  } finally {
    database.close()
  }
}

function storedLedgerState(path: string, actorId: string): LedgerState {
  const database = new DatabaseSync(path)
  try {
    const row = database
      .prepare("SELECT state FROM solid_objects_instances WHERE actor_type = ? AND actor_id = ?")
      .get(Ledger.actorType, actorId) as { state: string } | undefined
    assert.ok(row, `expected a stored row for ${actorId}`)
    return JSON.parse(row.state) as LedgerState
  } finally {
    database.close()
  }
}

async function failedRecord(action: () => Promise<unknown>): Promise<FailedRecordError> {
  try {
    await action()
  } catch (error) {
    assert.ok(error instanceof MessageFailed)
    return { name: error.name, message: error.message }
  }
  assert.fail("expected record to throw MessageFailed")
}

function deadOutcome(outcome: Outcome<unknown>): DeadRecordOutcome {
  assert.equal(outcome.rejection, undefined)
  assert.equal(outcome.result, undefined)
  assert.ok(outcome.error)
  return {
    status: outcome.status,
    attempts: outcome.attempts,
    error: { name: outcome.error.name, message: outcome.error.message },
  }
}

export async function proveCommitActionTransaction(): Promise<CommitActionTransactionSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-commit-action-transaction-"))
  const databasePath = join(directory, "state.sqlite3")
  const setup = new DatabaseSync(databasePath)
  try {
    setup.exec(`
      CREATE TABLE ledger_entries (
        actor_id TEXT NOT NULL,
        entry INTEGER NOT NULL,
        amount INTEGER NOT NULL,
        PRIMARY KEY (actor_id, entry)
      )
    `)
  } finally {
    setup.close()
  }

  const runtime = configure({
    database: sqlite({ path: databasePath }),
    // Zero retry delay: drain() runs each retry immediately, proving retries without sleeps.
    retryDelayMilliseconds: () => 0,
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
  })
  runtime.registerCommitAction("write_ledger_row", writeLedgerRow)

  let summary: Omit<CommitActionTransactionSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const ledger = Ledger.ref("a")

    const firstRecordTotal = await ledger.record({ amount: 5 })
    assert.equal(firstRecordTotal, 5)
    const rowsAfterFirstRecord = ledgerRows(databasePath, "a")
    assert.deepEqual(rowsAfterFirstRecord, [{ actorId: "a", entry: 1, amount: 5 }])
    const stateAfterFirstRecord = storedLedgerState(databasePath, "a")
    assert.deepEqual(stateAfterFirstRecord, { total: 5, entries: 1 })

    const failedRecordError = await failedRecord(() =>
      ledger.record({ amount: 7, failAfter: true }),
    )
    assert.deepEqual(failedRecordError, {
      name: "MessageFailed",
      message: "actor message failed permanently",
    })
    const rowsAfterFailedRecord = ledgerRows(databasePath, "a")
    assert.deepEqual(rowsAfterFailedRecord, rowsAfterFirstRecord)
    const stateAfterFailedRecord = storedLedgerState(databasePath, "a")
    assert.deepEqual(stateAfterFailedRecord, stateAfterFirstRecord)

    const deadRecord = await ledger.send.record({ amount: 7, failAfter: true })
    const drainedDeadRecord = await runtime.testing.drain()
    assert.equal(drainedDeadRecord, 5)
    const deadRecordOutcome = deadOutcome(await deadRecord.outcome())
    assert.deepEqual(deadRecordOutcome, {
      status: "dead",
      attempts: 5,
      error: { name: "Error", message: "ledger write aborted" },
    })
    const rowsAfterDeadRecord = ledgerRows(databasePath, "a")
    assert.deepEqual(rowsAfterDeadRecord, rowsAfterFailedRecord)
    const stateAfterDeadRecord = storedLedgerState(databasePath, "a")
    assert.deepEqual(stateAfterDeadRecord, stateAfterFailedRecord)

    const laterRecordTotal = await ledger.record({ amount: 3 })
    assert.equal(laterRecordTotal, 8)
    const rowsAfterLaterRecord = ledgerRows(databasePath, "a")
    assert.deepEqual(rowsAfterLaterRecord, [
      { actorId: "a", entry: 1, amount: 5 },
      { actorId: "a", entry: 2, amount: 3 },
    ])
    const stateAfterLaterRecord = storedLedgerState(databasePath, "a")
    assert.deepEqual(stateAfterLaterRecord, { total: 8, entries: 2 })

    summary = {
      firstRecordTotal,
      rowsAfterFirstRecord,
      stateAfterFirstRecord,
      failedRecordError,
      rowsAfterFailedRecord,
      stateAfterFailedRecord,
      drainedDeadRecord,
      deadRecordOutcome,
      rowsAfterDeadRecord,
      stateAfterDeadRecord,
      laterRecordTotal,
      rowsAfterLaterRecord,
      stateAfterLaterRecord,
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
  const summary = await proveCommitActionTransaction()
  console.log(JSON.stringify(summary, null, 2))
}
