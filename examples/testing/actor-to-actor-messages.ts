import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Actor, configure, MessageFailed, type MessageStatus, type Outcome } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export class AuditLog extends Actor {
  static override readonly actorType = "AuditLog"

  entries: string[] = []

  record({ entry }: { entry: string }): number {
    this.entries = [...this.entries, entry]
    return this.entries.length
  }
}

export class Account extends Actor {
  // Typed as string so the variants below can override actorType with their own names.
  static override readonly actorType: string = "Account"

  disabled = false

  disable({ auditLogId }: { auditLogId: string }): void {
    this.disabled = true
    this.sendTo(AuditLog.ref(auditLogId)).record({ entry: `${this.actorId} disabled` })
  }
}

// Each variant needs its own actorType: registering two classes that share one
// actorType in the same runtime throws InvalidActor.
export class AccountThatFailsAfterSending extends Account {
  static override readonly actorType = "FailingAccount"

  override disable(argumentsValue: { auditLogId: string }): void {
    super.disable(argumentsValue)
    throw new Error("the source turn failed after sendTo")
  }
}

export class AccountThatAwaitsTheAuditLog extends Actor {
  static override readonly actorType = "AwaitingAccount"

  async disable({ auditLogId }: { auditLogId: string }): Promise<void> {
    await AuditLog.ref(auditLogId).record({ entry: "direct call" })
  }
}

export class AccountThatSendsWithoutStaging extends Actor {
  static override readonly actorType = "SendingAccount"

  async disable({ auditLogId }: { auditLogId: string }): Promise<void> {
    await AuditLog.ref(auditLogId).send.record({ entry: "send call" })
  }
}

export interface FailedMessageDetails {
  name: string
  message: string
}

export interface FailedMessage {
  name: string
  message: string
  details: FailedMessageDetails
}

export interface DeadSourceOutcome {
  status: MessageStatus
  attempts: number
  error: { name: string; message: string }
}

export interface ActorToActorMessagesSummary {
  sourceDisabledAfterSourceTurn: boolean
  auditEntriesBeforeDrain: string[]
  drainedAfterSourceTurn: number
  auditEntriesAfterDrain: string[]
  drainedFailedSourceMessage: number
  failedSourceStatus: MessageStatus
  failedSourceResult: FailedMessage
  failedSourceOutcome: DeadSourceOutcome
  failedSourceDisabled: boolean
  failedSourceAuditEntries: string[]
  directCallError: FailedMessage
  directCallAuditEntries: string[]
  sendError: FailedMessage
  sendAuditEntries: string[]
  temporaryStateRemoved: boolean
}

function failedMessage(error: unknown): FailedMessage {
  assert.ok(error instanceof MessageFailed)
  const name = error.details.name
  const message = error.details.message
  assert.ok(typeof name === "string")
  assert.ok(typeof message === "string")
  return { name: error.name, message: error.message, details: { name, message } }
}

async function callFailure(action: () => Promise<unknown>): Promise<FailedMessage> {
  try {
    await action()
  } catch (error) {
    return failedMessage(error)
  }
  assert.fail("expected the call to fail with MessageFailed")
}

function deadSourceOutcome(outcome: Outcome<unknown>): DeadSourceOutcome {
  assert.equal(outcome.result, undefined)
  assert.equal(outcome.rejection, undefined)
  assert.ok(outcome.error)
  assert.equal(outcome.status, "dead")
  return {
    status: outcome.status,
    attempts: outcome.attempts,
    error: { name: outcome.error.name, message: outcome.error.message },
  }
}

export async function proveActorToActorMessages(): Promise<ActorToActorMessagesSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-actor-to-actor-messages-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    maxAttempts: 1,
    // Zero retry delay: drain() runs each retry immediately, proving retries without sleeps.
    retryDelayMilliseconds: () => 0,
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
  })

  let summary: Omit<ActorToActorMessagesSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()

    // The staged message stays private to the source turn until it commits and an actors pass runs.
    await Account.ref("account-1").disable({ auditLogId: "audit" })
    const sourceDisabledAfterSourceTurn = (await Account.ref("account-1").snapshot()).disabled
    assert.equal(sourceDisabledAfterSourceTurn, true)
    const auditEntriesBeforeDrain = (await AuditLog.ref("audit").snapshot()).entries
    assert.deepEqual(auditEntriesBeforeDrain, [])
    const drainedAfterSourceTurn = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(drainedAfterSourceTurn, 1)
    const auditEntriesAfterDrain = (await AuditLog.ref("audit").snapshot()).entries
    assert.deepEqual(auditEntriesAfterDrain, ["account-1 disabled"])

    // A source turn that throws after sendTo discards the staged message.
    const failedSource = AccountThatFailsAfterSending.ref("account-2")
    const failedSourceMessage = await failedSource.send.disable({ auditLogId: "audit2" })
    const drainedFailedSourceMessage = await runtime.testing.drain({ roles: ["actors"] })
    const failedSourceStatus = await failedSourceMessage.status()
    assert.equal(failedSourceStatus, "dead")
    const failedSourceResult = await callFailure(() => failedSourceMessage.result())
    assert.deepEqual(failedSourceResult, {
      name: "MessageFailed",
      message: "actor message failed permanently",
      details: { name: "Error", message: "the source turn failed after sendTo" },
    })
    const failedSourceOutcome = deadSourceOutcome(await failedSourceMessage.outcome())
    assert.deepEqual(failedSourceOutcome, {
      status: "dead",
      attempts: 1,
      error: { name: "Error", message: "the source turn failed after sendTo" },
    })
    const failedSourceDisabled = (await failedSource.snapshot()).disabled
    assert.equal(failedSourceDisabled, false)
    const failedSourceAuditEntries = (await AuditLog.ref("audit2").snapshot()).entries
    assert.deepEqual(failedSourceAuditEntries, [])

    // A direct await between actors fails instead of waiting on another actor's turn.
    const directCallError = await callFailure(() =>
      AccountThatAwaitsTheAuditLog.ref("account-3").disable({ auditLogId: "audit3" }),
    )
    assert.deepEqual(directCallError, {
      name: "MessageFailed",
      message: "actor message failed permanently",
      details: {
        name: "ActorCallCycle",
        message: "actors cannot synchronously wait for another actor",
      },
    })
    await runtime.testing.drain({ roles: ["actors"] })
    const directCallAuditEntries = (await AuditLog.ref("audit3").snapshot()).entries
    assert.deepEqual(directCallAuditEntries, [])

    // send from actor code fails instead of delivering outside the transactional sendTo form.
    const sendError = await callFailure(() =>
      AccountThatSendsWithoutStaging.ref("account-4").disable({ auditLogId: "audit4" }),
    )
    assert.deepEqual(sendError, {
      name: "MessageFailed",
      message: "actor message failed permanently",
      details: {
        name: "ActorCallCycle",
        message: "actors must use this.sendTo(reference) for transactional delivery",
      },
    })
    await runtime.testing.drain({ roles: ["actors"] })
    const sendAuditEntries = (await AuditLog.ref("audit4").snapshot()).entries
    assert.deepEqual(sendAuditEntries, [])

    summary = {
      sourceDisabledAfterSourceTurn,
      auditEntriesBeforeDrain,
      drainedAfterSourceTurn,
      auditEntriesAfterDrain,
      drainedFailedSourceMessage,
      failedSourceStatus,
      failedSourceResult,
      failedSourceOutcome,
      failedSourceDisabled,
      failedSourceAuditEntries,
      directCallError,
      directCallAuditEntries,
      sendError,
      sendAuditEntries,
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
  const summary = await proveActorToActorMessages()
  console.log(JSON.stringify(summary, null, 2))
}
