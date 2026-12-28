import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Actor, MailboxFull, configure, type MessageStatus, type Outcome } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

const MAILBOX_LIMIT = 2

export class Queue extends Actor {
  static override readonly actorType = "Queue"

  handled = 0

  add(): number {
    this.handled += 1
    return this.handled
  }
}

export interface QueueSnapshotView {
  handled: number
}

export interface MailboxFullErrorRecord {
  name: string
  message: string
}

export interface CompletedOutcome {
  status: MessageStatus
  attempts: number
  result: number
}

export interface MailboxFullSummary {
  maxMailboxLength: number
  acceptedBeforeFull: MessageStatus[]
  rejectedSend: MailboxFullErrorRecord
  rejectedDirectCall: MailboxFullErrorRecord
  otherActorWhileFull: {
    status: MessageStatus
    snapshot: QueueSnapshotView
  }
  firstDrain: {
    count: number
    statuses: MessageStatus[]
    snapshot: QueueSnapshotView
  }
  otherActorAfterDrain: {
    status: MessageStatus
    snapshot: QueueSnapshotView
  }
  sendAfterDrain: {
    statusAfterSend: MessageStatus
    drainCount: number
    statusAfterDrain: MessageStatus
    outcome: CompletedOutcome
    snapshot: QueueSnapshotView
  }
  temporaryStateRemoved: boolean
}

const expectedSummary: MailboxFullSummary = {
  maxMailboxLength: MAILBOX_LIMIT,
  acceptedBeforeFull: ["ready", "ready"],
  rejectedSend: {
    name: "MailboxFull",
    message: 'mailbox is full for Queue("a")',
  },
  rejectedDirectCall: {
    name: "MailboxFull",
    message: 'mailbox is full for Queue("a")',
  },
  otherActorWhileFull: {
    status: "ready",
    snapshot: { handled: 0 },
  },
  firstDrain: {
    count: 3,
    statuses: ["completed", "completed"],
    snapshot: { handled: 2 },
  },
  otherActorAfterDrain: {
    status: "completed",
    snapshot: { handled: 1 },
  },
  sendAfterDrain: {
    statusAfterSend: "ready",
    drainCount: 1,
    statusAfterDrain: "completed",
    outcome: { status: "completed", attempts: 1, result: 3 },
    snapshot: { handled: 3 },
  },
  temporaryStateRemoved: true,
}

function snapshotView(snapshot: { readonly handled: number }): QueueSnapshotView {
  return { handled: snapshot.handled }
}

function completedOutcome(outcome: Outcome<unknown>): CompletedOutcome {
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.rejection, undefined)
  assert.equal(outcome.status, "completed")
  assert.ok(typeof outcome.result === "number")
  return { status: outcome.status, attempts: outcome.attempts, result: outcome.result }
}

async function mailboxFullFrom(operation: () => Promise<unknown>): Promise<MailboxFullErrorRecord> {
  try {
    await operation()
  } catch (error) {
    assert.ok(error instanceof MailboxFull)
    return { name: error.name, message: error.message }
  }
  assert.fail("expected the call to reject with MailboxFull")
}

export async function proveMailboxFull(): Promise<MailboxFullSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-mailbox-full-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    maxMailboxLength: MAILBOX_LIMIT,
    // Local demo only: these callbacks allow every call, so replace them before
    // the app accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })

  let summary: Omit<MailboxFullSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const queue = Queue.ref("a")
    const other = Queue.ref("b")

    // 1. Fill one actor's mailbox up to maxMailboxLength with queued sends. The
    // messages stay ready because nothing drains them yet.
    const first = await queue.send.add()
    const second = await queue.send.add()
    const acceptedBeforeFull = [await first.status(), await second.status()]
    assert.deepEqual(acceptedBeforeFull, ["ready", "ready"])

    // 2. The next send to the full actor rejects with MailboxFull, and a direct
    // call to the same actor rejects the same way.
    const rejectedSend = await mailboxFullFrom(() => queue.send.add())
    const rejectedDirectCall = await mailboxFullFrom(() => queue.add())
    assert.deepEqual(rejectedSend, {
      name: "MailboxFull",
      message: 'mailbox is full for Queue("a")',
    })
    assert.deepEqual(rejectedDirectCall, rejectedSend)

    // 3. The limit is per actor: a different actor's mailbox still accepts a send
    // while the first actor's mailbox is full.
    const otherMessage = await other.send.add()
    const otherStatusWhileFull = await otherMessage.status()
    assert.equal(otherStatusWhileFull, "ready")
    const otherSnapshotWhileFull = snapshotView(await other.snapshot())
    assert.deepEqual(otherSnapshotWhileFull, { handled: 0 })
    const otherActorWhileFull = {
      status: otherStatusWhileFull,
      snapshot: otherSnapshotWhileFull,
    }

    // 4. Draining runs the two queued messages for the full actor and the one
    // message for the other actor.
    const firstDrainCount = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(firstDrainCount, 3)
    const statusesAfterDrain = [await first.status(), await second.status()]
    assert.deepEqual(statusesAfterDrain, ["completed", "completed"])
    const snapshotAfterDrain = snapshotView(await queue.snapshot())
    assert.deepEqual(snapshotAfterDrain, { handled: 2 })
    const firstDrain = {
      count: firstDrainCount,
      statuses: statusesAfterDrain,
      snapshot: snapshotAfterDrain,
    }
    const otherStatusAfterDrain = await otherMessage.status()
    assert.equal(otherStatusAfterDrain, "completed")
    const otherSnapshotAfterDrain = snapshotView(await other.snapshot())
    assert.deepEqual(otherSnapshotAfterDrain, { handled: 1 })
    const otherActorAfterDrain = {
      status: otherStatusAfterDrain,
      snapshot: otherSnapshotAfterDrain,
    }

    // 5. After the drain empties the mailbox, a new send to the first actor is
    // accepted again and completes on the next actors drain.
    const afterDrain = await queue.send.add()
    const statusAfterSend = await afterDrain.status()
    assert.equal(statusAfterSend, "ready")
    const secondDrainCount = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(secondDrainCount, 1)
    const statusAfterDrain = await afterDrain.status()
    assert.equal(statusAfterDrain, "completed")
    const outcome = completedOutcome(await afterDrain.outcome())
    assert.deepEqual(outcome, { status: "completed", attempts: 1, result: 3 })
    const finalSnapshot = snapshotView(await queue.snapshot())
    assert.deepEqual(finalSnapshot, { handled: 3 })
    const sendAfterDrain = {
      statusAfterSend,
      drainCount: secondDrainCount,
      statusAfterDrain,
      outcome,
      snapshot: finalSnapshot,
    }

    summary = {
      maxMailboxLength: MAILBOX_LIMIT,
      acceptedBeforeFull,
      rejectedSend,
      rejectedDirectCall,
      otherActorWhileFull,
      firstDrain,
      otherActorAfterDrain,
      sendAfterDrain,
    }
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  const fullSummary = { ...summary, temporaryStateRemoved: true }
  assert.deepEqual(fullSummary, expectedSummary)
  return fullSummary
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveMailboxFull()
  console.log(JSON.stringify(summary, null, 2))
}
