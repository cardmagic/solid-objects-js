import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import {
  Actor,
  SyncTimeout,
  configure,
  type MessageStatus,
  type SyncTimeoutWaitingOn,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

const FUTURE_MILLISECONDS = 60_000
const TIMEOUT_MILLISECONDS = 400
const PAST_DATE = new Date(Date.UTC(2020, 0, 1))

export class Report extends Actor {
  static override readonly actorType = "Report"

  delivered: string[] = []

  deliver({ name }: { name: string }): string[] {
    this.delivered.push(name)
    return [...this.delivered]
  }
}

export interface ReportSnapshotView {
  delivered: string[]
}

export interface SyncTimeoutSummary {
  name: string
  messagePattern: string
  waitingOn: SyncTimeoutWaitingOn
  status: string
  sequence: string
  blocker: { sequence: string; operation: string; status: string }
  statusAfterTimeout: MessageStatus
}

export interface DelayedSendSummary {
  delayedSend: {
    statusAfterSend: MessageStatus
    drainCount: number
    statusAfterDrain: MessageStatus
  }
  heldImmediateSend: {
    status: MessageStatus
    drainCount: number
    snapshot: ReportSnapshotView
    statusAfterDrain: MessageStatus
  }
  syncTimeout: SyncTimeoutSummary
  differentActor: {
    drainCount: number
    blockedDelayedStatus: MessageStatus
    otherStatus: MessageStatus
  }
  pastSend: {
    drainCount: number
    snapshot: ReportSnapshotView
  }
  finalDrain: {
    drainCount: number
    snapshot: ReportSnapshotView
    delayedStatus: MessageStatus
    immediateStatus: MessageStatus
    timedOutStatus: MessageStatus
  }
  temporaryStateRemoved: boolean
}

function snapshotView(snapshot: { readonly delivered: readonly string[] }): ReportSnapshotView {
  return { delivered: [...snapshot.delivered] }
}

async function syncTimeoutFrom(operation: () => Promise<unknown>): Promise<SyncTimeout> {
  try {
    await operation()
  } catch (error) {
    assert.ok(error instanceof SyncTimeout)
    return error
  }
  assert.fail("expected the call to time out with SyncTimeout")
}

export async function proveDelayedSend(): Promise<DelayedSendSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-delayed-send-"))
  const databasePath = join(directory, "state.sqlite3")
  const runtime = configure({
    database: sqlite({ path: databasePath }),
    // Local demo only: these callbacks allow every call, so replace them before
    // the app accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })

  let summary: Omit<DelayedSendSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const report = Report.ref("r1")

    // 1. A future availableAt enqueues a ready message that an actors drain skips.
    const later = await report.send
      .with({ availableAt: new Date(Date.now() + FUTURE_MILLISECONDS) })
      .deliver({ name: "later" })
    const delayedStatusAfterSend = await later.status()
    assert.equal(delayedStatusAfterSend, "ready")
    const delayedDrainCount = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(delayedDrainCount, 0)
    const delayedStatusAfterDrain = await later.status()
    assert.equal(delayedStatusAfterDrain, "ready")

    // 2. A later immediate send on the same actor stays ready behind the delayed
    // message: an actors drain runs nothing and snapshot() shows the last committed
    // state, which is still empty.
    const immediate = await report.send.deliver({ name: "now" })
    const immediateStatus = await immediate.status()
    assert.equal(immediateStatus, "ready")
    const heldDrainCount = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(heldDrainCount, 0)
    const heldSnapshot = await report.snapshot()
    assert.deepEqual(heldSnapshot, { delivered: [] })
    const immediateStatusAfterDrain = await immediate.status()
    assert.equal(immediateStatusAfterDrain, "ready")

    // 3. A synchronous call behind the delayed message times out with SyncTimeout
    // and names the earlier message at sequence 1 as its blocker. The timed-out
    // call stays queued as a ready message at sequence 3.
    const timeoutError = await syncTimeoutFrom(() =>
      report.with({ timeoutMilliseconds: TIMEOUT_MILLISECONDS }).deliver({ name: "sync" }),
    )
    const blocker = timeoutError.details.blocker
    assert.ok(blocker)
    const timeout = {
      name: timeoutError.name,
      messagePattern: timeoutError.message.replaceAll(
        timeoutError.details.messageId,
        "<messageId>",
      ),
      waitingOn: timeoutError.details.waitingOn,
      status: timeoutError.details.status,
      sequence: String(timeoutError.details.sequence),
      blocker: {
        sequence: String(blocker.sequence),
        operation: blocker.operation,
        status: blocker.status,
      },
    }
    assert.deepEqual(timeout, {
      name: "SyncTimeout",
      messagePattern:
        'actor invocation timed out after 400ms for Report("r1").deliver messageId=<messageId> sequence=3 status=ready waitingOn=earlierMessage',
      waitingOn: "earlierMessage",
      status: "ready",
      sequence: "3",
      blocker: { sequence: "1", operation: "deliver", status: "ready" },
    })
    const timedOutStatusAfterTimeout = await timeoutError.messageReference.status()
    assert.equal(timedOutStatusAfterTimeout, "ready")

    // 4. A different actor is not blocked: one actors drain completes the other
    // actor's immediate send while the blocked actor's delayed message stays ready.
    const blockedActor = Report.ref("blocked")
    const blockedDelayed = await blockedActor.send
      .with({ availableAt: new Date(Date.now() + FUTURE_MILLISECONDS) })
      .deliver({ name: "blocked" })
    const otherActor = Report.ref("other")
    const otherImmediate = await otherActor.send.deliver({ name: "other" })
    const differentActorDrainCount = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(differentActorDrainCount, 1)
    const blockedDelayedStatus = await blockedDelayed.status()
    assert.equal(blockedDelayedStatus, "ready")
    const otherStatus = await otherImmediate.status()
    assert.equal(otherStatus, "completed")

    // 5. A past availableAt runs on the next actors drain.
    const pastActor = Report.ref("past")
    const pastSend = await pastActor.send.with({ availableAt: PAST_DATE }).deliver({ name: "past" })
    const pastDrainCount = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(pastDrainCount, 1)
    const pastSnapshot = await pastActor.snapshot()
    assert.deepEqual(pastSnapshot, { delivered: ["past"] })
    assert.equal(await pastSend.status(), "completed")

    // 6. Testing stand-in for waiting until availableAt: backdate the delayed ready
    // row through a separate node:sqlite connection instead of sleeping. One actors
    // drain then runs the delayed message, the later immediate message, and the
    // timed-out sync call in sequence order.
    const database = new DatabaseSync(databasePath)
    try {
      database
        .prepare("UPDATE solid_objects_ready_messages SET available_at_ms = ? WHERE message_id = ?")
        .run(Date.now() - 1_000, later.id)
    } finally {
      database.close()
    }
    const finalDrainCount = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(finalDrainCount, 3)
    const finalSnapshot = await report.snapshot()
    assert.deepEqual(finalSnapshot, { delivered: ["later", "now", "sync"] })
    const delayedStatus = await later.status()
    const immediateStatusAfterFinal = await immediate.status()
    const timedOutStatus = await timeoutError.messageReference.status()
    assert.equal(delayedStatus, "completed")
    assert.equal(immediateStatusAfterFinal, "completed")
    assert.equal(timedOutStatus, "completed")

    summary = {
      delayedSend: {
        statusAfterSend: delayedStatusAfterSend,
        drainCount: delayedDrainCount,
        statusAfterDrain: delayedStatusAfterDrain,
      },
      heldImmediateSend: {
        status: immediateStatus,
        drainCount: heldDrainCount,
        snapshot: snapshotView(heldSnapshot),
        statusAfterDrain: immediateStatusAfterDrain,
      },
      syncTimeout: { ...timeout, statusAfterTimeout: timedOutStatusAfterTimeout },
      differentActor: { drainCount: differentActorDrainCount, blockedDelayedStatus, otherStatus },
      pastSend: { drainCount: pastDrainCount, snapshot: snapshotView(pastSnapshot) },
      finalDrain: {
        drainCount: finalDrainCount,
        snapshot: snapshotView(finalSnapshot),
        delayedStatus,
        immediateStatus: immediateStatusAfterFinal,
        timedOutStatus,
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
  const summary = await proveDelayedSend()
  console.log(JSON.stringify(summary, null, 2))
}
