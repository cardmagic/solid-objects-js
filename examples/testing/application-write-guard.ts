import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  Actor,
  ApplicationWriteForbidden,
  MessageFailed,
  configure,
  guardApplicationDatabase,
  type CommitActionContext,
  type Database,
  type InstrumentationEvent,
  type JsonObject,
  type MessageStatus,
  type PayloadBroadcasts,
  type RealtimeConnectionOptions,
  type RealtimeSession,
} from "solid-objects"
import { sqlite, type SQLiteDatabase } from "solid-objects/database/sqlite"

type RealtimeEnvelope = Parameters<RealtimeConnectionOptions<string>["send"]>[0]

// The guarded facade is shared by the actors and commit actions below, the same
// way an application exposes its own database wrapper to actor modules.
let applicationDatabase: Database

async function applicationRow(): Promise<string> {
  const row = await applicationDatabase.connection((connection) =>
    connection.get<{ value: string }>("SELECT value FROM records WHERE id = 1"),
  )
  assert.ok(row, "expected the application records row")
  return row.value
}

async function writeCommittedRecord(
  { value }: JsonObject,
  context: CommitActionContext,
): Promise<void> {
  await context.connection.run("UPDATE committed_records SET value = ? WHERE id = 1", [value])
}

async function writeApplicationRecord({ value }: JsonObject): Promise<void> {
  await applicationDatabase.connection((connection) =>
    connection.run("UPDATE records SET value = ? WHERE id = 1", [value]),
  )
}

export class GuardedActor extends Actor {
  static override readonly actorType = "GuardedActor"
  static override readonly payloads = {
    writing: async () => {
      await applicationDatabase.connection((connection) =>
        connection.run("UPDATE records SET value = 'payload' WHERE id = 1"),
      )
      return { written: true }
    },
    reading: async (actor) => ({
      value: await applicationRow(),
      turns: actor.turns,
    }),
  } satisfies PayloadBroadcasts<GuardedActor, unknown>

  turns = 0

  async readValue(): Promise<{ value: string; turns: number }> {
    this.turns += 1
    return { value: await applicationRow(), turns: this.turns }
  }

  async writeDirectly(): Promise<void> {
    this.turns += 1
    await applicationDatabase.connection((connection) =>
      connection.run("UPDATE records SET value = 'unsafe' WHERE id = 1"),
    )
  }

  async writeDisguised(): Promise<void> {
    this.turns += 1
    await applicationDatabase.connection((connection) =>
      connection.get("UPDATE records SET value = 'unsafe' WHERE id = 1 RETURNING value"),
    )
  }

  async writeAfterTimer(): Promise<void> {
    this.turns += 1
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 0))
    await applicationDatabase.connection((connection) =>
      connection.run("UPDATE records SET value = 'unsafe' WHERE id = 1"),
    )
  }

  async writeCommittedRow(): Promise<number> {
    this.turns += 1
    this.commitAction("write_committed_record", { value: "committed" })
    return this.turns
  }

  async writeOutsideFence(): Promise<number> {
    this.turns += 1
    this.commitAction("write_application_record", { value: "unsafe" })
    return this.turns
  }
}

export class ActivatingActor extends Actor {
  static override readonly actorType = "ActivatingActor"

  protected override async onActivate(): Promise<void> {
    await applicationDatabase.connection((connection) =>
      connection.run("UPDATE records SET value = 'activation' WHERE id = 1"),
    )
  }

  run(): void {}
}

export interface ErrorRecord {
  name: string
  message: string
}

export interface GuardedWriteFailure {
  error: ErrorRecord
  details: ErrorRecord
}

export interface RejectedWrite {
  failure: GuardedWriteFailure
  rowValue: string
  actorTurns: number
}

export interface DeadWriteOutcome {
  status: MessageStatus
  attempts: number
  error: ErrorRecord
}

export interface InvalidationRecord {
  version: 1
  kind: "invalidation"
  actorType: string
  actorId: string
  revision: string
  observables: JsonObject
  invalidations: string[]
}

export interface PayloadRecord {
  name: string
  payload: unknown
}

export interface ApplicationWriteGuardSummary {
  outsideActorWrite: { wrote: string; restored: string }
  readInsideOperation: { value: string; turns: number }
  directWrite: RejectedWrite
  disguisedWrite: RejectedWrite
  awaitedWrite: RejectedWrite
  asyncDeadWrite: {
    drained: number
    outcome: DeadWriteOutcome
    rowValue: string
    actorTurns: number
  }
  commitActionWrite: {
    committedValue: string
    actorTurns: number
  }
  rejectedCommitActionWrite: RejectedWrite & { committedValue: string }
  activationWrite: {
    error: ErrorRecord
    messageStatus: MessageStatus
    rowValue: string
  }
  payloadProjection: {
    invalidation: InvalidationRecord
    payloads: PayloadRecord[]
    failedEvent: { name: string; payload: string; errorName: string }
    rowValue: string
  }
  temporaryStateRemoved: boolean
}

function guardedWriteFailure(error: unknown): GuardedWriteFailure {
  assert.ok(error instanceof MessageFailed, "expected MessageFailed")
  assert.equal(error.name, "MessageFailed")
  assert.equal(error.message, "actor message failed permanently")
  const details = error.details as { name?: unknown; message?: unknown }
  assert.deepEqual(Object.keys(details).sort(), ["message", "name"])
  const record = { name: String(details.name), message: String(details.message) }
  assert.equal(record.name, "ApplicationWriteForbidden")
  return { error: { name: error.name, message: error.message }, details: record }
}

async function rejectedWrite(
  action: () => Promise<unknown>,
  expectedDetailsMessage: string,
  rowValue: string,
  actorTurns: number,
): Promise<RejectedWrite> {
  let failure: GuardedWriteFailure | undefined
  try {
    await action()
  } catch (error) {
    failure = guardedWriteFailure(error)
  }
  assert.ok(failure, "expected the guarded write to be rejected")
  assert.deepEqual(failure, {
    error: { name: "MessageFailed", message: "actor message failed permanently" },
    details: {
      name: "ApplicationWriteForbidden",
      message: expectedDetailsMessage,
    },
  })
  assert.equal(await applicationRow(), rowValue)
  const snapshot = await GuardedActor.ref("guarded").snapshot()
  assert.equal(snapshot.turns, actorTurns)
  return { failure, rowValue, actorTurns }
}

function recordInvalidation(envelope: RealtimeEnvelope): InvalidationRecord {
  assert.ok(envelope.kind === "invalidation", "expected an invalidation envelope")
  return {
    version: envelope.version,
    kind: envelope.kind,
    actorType: envelope.actorType,
    actorId: envelope.actorId,
    revision: envelope.revision,
    observables: envelope.observables as JsonObject,
    invalidations: [...(envelope.invalidations ?? [])],
  }
}

export async function proveApplicationWriteGuard(): Promise<ApplicationWriteGuardSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-application-write-guard-"))
  const rawApplicationDatabase: SQLiteDatabase = sqlite({
    path: join(directory, "application.sqlite3"),
  })
  applicationDatabase = guardApplicationDatabase(rawApplicationDatabase)
  await applicationDatabase.connection(async (connection) => {
    await connection.run("CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT NOT NULL)")
    await connection.run("INSERT INTO records (id, value) VALUES (1, 'initial')")
  })

  const events: InstrumentationEvent[] = []
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    maxAttempts: 1,
    instrumentation: (event) => {
      events.push(event)
    },
    // Local demo only: allow every message, query, and subscription, so the guard
    // rather than authorization produces each rejection. Replace these callbacks
    // before the application accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeSubscription: () => true,
  })
  runtime.register(GuardedActor)
  runtime.register(ActivatingActor)
  runtime.registerCommitAction("write_committed_record", writeCommittedRecord)
  runtime.registerCommitAction("write_application_record", writeApplicationRecord)

  const sessions: RealtimeSession[] = []
  let summary: Omit<ApplicationWriteGuardSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    await runtime.settings.database.connection(async (connection) => {
      await connection.run(
        "CREATE TABLE committed_records (id INTEGER PRIMARY KEY, value TEXT NOT NULL)",
      )
      await connection.run("INSERT INTO committed_records (id, value) VALUES (1, 'initial')")
    })

    // 1. Outside actor execution the guarded facade is a normal writable database.
    await applicationDatabase.connection((connection) =>
      connection.run("UPDATE records SET value = 'outside' WHERE id = 1"),
    )
    assert.equal(await applicationRow(), "outside")
    await applicationDatabase.connection((connection) =>
      connection.run("UPDATE records SET value = 'initial' WHERE id = 1"),
    )
    assert.equal(await applicationRow(), "initial")

    // 2. Inside an operation, reads through the guarded facade succeed and commit.
    const guard = GuardedActor.ref("guarded")
    const readInsideOperation = await guard.readValue()
    assert.deepEqual(readInsideOperation, { value: "initial", turns: 1 })

    // 3. Direct writes inside an operation fail, roll back actor state, and leave
    // the application row untouched.
    const writeForbiddenMessage = "application database writes are forbidden during actor execution"
    const readPrefixMessage =
      "application database reads must begin with SELECT during actor execution"
    const directWrite = await rejectedWrite(
      () => guard.writeDirectly(),
      writeForbiddenMessage,
      "initial",
      1,
    )

    // 4. A write disguised as a row-returning get() is rejected by the SELECT prefix rule.
    const disguisedWrite = await rejectedWrite(
      () => guard.writeDisguised(),
      readPrefixMessage,
      "initial",
      1,
    )

    // 5. The guard survives an awaited timer inside the operation.
    const awaitedWrite = await rejectedWrite(
      () => guard.writeAfterTimer(),
      writeForbiddenMessage,
      "initial",
      1,
    )

    // 6. An asynchronous send of a direct write becomes dead after one actors drain.
    const deadMessage = await guard.send.writeDirectly()
    const drained = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(drained, 1)
    const outcome = await deadMessage.outcome()
    assert.equal(outcome.status, "dead")
    assert.equal(outcome.attempts, 1)
    assert.equal(outcome.result, undefined)
    assert.equal(outcome.rejection, undefined)
    assert.ok(outcome.error)
    const asyncDeadWrite = {
      drained,
      outcome: {
        status: outcome.status,
        attempts: outcome.attempts,
        error: { name: outcome.error.name, message: outcome.error.message },
      },
      rowValue: await applicationRow(),
      actorTurns: (await guard.snapshot()).turns,
    }
    assert.deepEqual(asyncDeadWrite, {
      drained: 1,
      outcome: {
        status: "dead",
        attempts: 1,
        error: { name: "ApplicationWriteForbidden", message: writeForbiddenMessage },
      },
      rowValue: "initial",
      actorTurns: 1,
    })

    // 7. A commit action can write only through its fenced connection.
    const commitActionTurns = await guard.writeCommittedRow()
    assert.equal(commitActionTurns, 2)
    const committedRow = await runtime.settings.database.connection((connection) =>
      connection.get<{ value: string }>("SELECT value FROM committed_records WHERE id = 1"),
    )
    assert.ok(committedRow)
    assert.equal(committedRow.value, "committed")
    const rejectedCommitActionWrite = {
      ...(await rejectedWrite(
        () => guard.writeOutsideFence(),
        writeForbiddenMessage,
        "initial",
        2,
      )),
      committedValue: committedRow.value,
    }

    // 8. An onActivate() write rejects wait() directly and returns the message to ready.
    const activationMessage = await ActivatingActor.ref("activation").send.run()
    let activationError: ErrorRecord | undefined
    try {
      await activationMessage.wait()
    } catch (error) {
      assert.ok(error instanceof ApplicationWriteForbidden, "expected ApplicationWriteForbidden")
      activationError = { name: error.name, message: error.message }
    }
    assert.ok(activationError, "expected activation to reject")
    assert.deepEqual(activationError, {
      name: "ApplicationWriteForbidden",
      message: writeForbiddenMessage,
    })
    const activationWrite = {
      error: activationError,
      messageStatus: await activationMessage.status(),
      rowValue: await applicationRow(),
    }
    assert.deepEqual(activationWrite, {
      error: { name: "ApplicationWriteForbidden", message: writeForbiddenMessage },
      messageStatus: "ready",
      rowValue: "initial",
    })

    // 9. A payload projection that writes is omitted and reported, while its
    // read-only sibling is delivered unchanged.
    const delivered: RealtimeEnvelope[] = []
    const session = runtime.realtime.connect({
      authorizationContext: "viewer",
      send: (envelope) => {
        delivered.push(envelope)
      },
    })
    sessions.push(session)
    await session.receive({
      version: 1,
      action: "subscribe",
      actorType: GuardedActor.actorType,
      actorId: "guarded",
      payloads: ["writing", "reading"],
    })
    assert.equal(delivered.length, 2)
    const invalidation = recordInvalidation(delivered[0]!)
    assert.deepEqual(invalidation, {
      version: 1,
      kind: "invalidation",
      actorType: GuardedActor.actorType,
      actorId: "guarded",
      // The commit action message is sequence 6; failed attempts do not advance it.
      revision: "6",
      observables: {},
      invalidations: [],
    })
    const payloadEnvelope = delivered[1]!
    assert.ok(payloadEnvelope.kind === "payload", "expected a payload envelope")
    assert.equal(payloadEnvelope.version, 1)
    assert.equal(payloadEnvelope.actorType, GuardedActor.actorType)
    assert.equal(payloadEnvelope.actorId, "guarded")
    assert.equal(payloadEnvelope.revision, invalidation.revision)
    assert.equal(payloadEnvelope.name, "reading")
    const payloads: PayloadRecord[] = [
      { name: payloadEnvelope.name, payload: payloadEnvelope.payload },
    ]
    assert.deepEqual(payloads, [{ name: "reading", payload: { value: "initial", turns: 2 } }])
    const failedEvents = events.filter(
      (event) => event.name === "solid_objects.payload_broadcast.failed",
    )
    assert.equal(failedEvents.length, 1)
    assert.equal(failedEvents[0]!.attributes.payload, "writing")
    assert.equal(failedEvents[0]!.attributes.errorName, "ApplicationWriteForbidden")
    const payloadProjection = {
      invalidation,
      payloads,
      failedEvent: {
        name: failedEvents[0]!.name,
        payload: String(failedEvents[0]!.attributes.payload),
        errorName: String(failedEvents[0]!.attributes.errorName),
      },
      rowValue: await applicationRow(),
    }

    summary = {
      outsideActorWrite: { wrote: "outside", restored: "initial" },
      readInsideOperation,
      directWrite,
      disguisedWrite,
      awaitedWrite,
      asyncDeadWrite,
      commitActionWrite: { committedValue: committedRow.value, actorTurns: commitActionTurns },
      rejectedCommitActionWrite,
      activationWrite,
      payloadProjection,
    }
  } finally {
    for (const session of sessions) session.close()
    runtime.realtime.close()
    await runtime.close()
    await rawApplicationDatabase.close()
    await rm(directory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  return { ...summary, temporaryStateRemoved: true }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveApplicationWriteGuard()
  console.log(JSON.stringify(summary, null, 2))
}
