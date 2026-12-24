import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Actor, configure, type ActorDiagnostics } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

const REMINDER_MILLISECONDS = 60 * 1000

export class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  increment(): number {
    this.count += 1
    return this.count
  }

  arm(): void {
    this.schedule({ at: new Date(Date.now() + REMINDER_MILLISECONDS), key: "tick" }).increment()
  }
}

interface InstanceDiagnosticsHighlights {
  paused: boolean
  mailboxSampled: number
  remindersSampled: number
}

export interface InstancePauseAndResumeSummary {
  initialCount: number
  armed: InstanceDiagnosticsHighlights
  firstPause: { paused: boolean; changed: boolean }
  repeatedPause: { paused: boolean; changed: boolean }
  drainedWhilePaused: number
  paused: InstanceDiagnosticsHighlights
  remindersDueWhilePaused: number
  drainedAfterReminderWhilePaused: number
  pausedWithDueReminder: InstanceDiagnosticsHighlights
  resumed: { paused: boolean; changed: boolean }
  drainedAfterResume: number
  finalCount: number
  finalDiagnostics: InstanceDiagnosticsHighlights
  auditEvents: { action: string; kind: string }[]
  temporaryStateRemoved: boolean
}

function highlights(diagnostics: ActorDiagnostics): InstanceDiagnosticsHighlights {
  return {
    paused: diagnostics.activation?.paused ?? false,
    mailboxSampled: diagnostics.mailbox.sampled,
    remindersSampled: diagnostics.reminders.sampled,
  }
}

export async function proveInstancePauseAndResume(): Promise<InstancePauseAndResumeSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-instance-pause-and-resume-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })

  let summary: Omit<InstancePauseAndResumeSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const counter = Counter.ref("a")
    const authorizationContext = "operator"

    const initialCount = await counter.increment()
    assert.equal(initialCount, 1)

    await counter.arm()
    const armed = highlights(await counter.diagnostics({ authorizationContext }))
    assert.deepEqual(armed, { paused: false, mailboxSampled: 0, remindersSampled: 1 })

    const pauseResult = await runtime.administration.pause({
      actorType: Counter.actorType,
      actorId: "a",
      authorizationContext,
    })
    assert.deepEqual(pauseResult, {
      actorType: Counter.actorType,
      actorId: "a",
      paused: true,
      changed: true,
    })
    const firstPause = { paused: pauseResult.paused, changed: pauseResult.changed }

    const repeatedPauseResult = await runtime.administration.pause({
      actorType: Counter.actorType,
      actorId: "a",
      authorizationContext,
    })
    assert.deepEqual(repeatedPauseResult, {
      actorType: Counter.actorType,
      actorId: "a",
      paused: true,
      changed: false,
    })
    const repeatedPause = {
      paused: repeatedPauseResult.paused,
      changed: repeatedPauseResult.changed,
    }

    await counter.send.increment()
    await counter.send.increment()
    const drainedWhilePaused = await runtime.testing.drain()
    assert.equal(drainedWhilePaused, 0)
    const paused = highlights(await counter.diagnostics({ authorizationContext }))
    assert.deepEqual(paused, { paused: true, mailboxSampled: 2, remindersSampled: 1 })

    const armedAt = Date.now()
    const remindersDueWhilePaused = await runtime.testing.runDueReminders({
      now: new Date(armedAt + 2 * REMINDER_MILLISECONDS),
    })
    assert.equal(remindersDueWhilePaused, 1)
    const drainedAfterReminderWhilePaused = await runtime.testing.drain()
    assert.equal(drainedAfterReminderWhilePaused, 0)
    const pausedWithDueReminder = highlights(await counter.diagnostics({ authorizationContext }))
    assert.deepEqual(pausedWithDueReminder, {
      paused: true,
      mailboxSampled: 3,
      remindersSampled: 0,
    })

    const resumeResult = await runtime.administration.resume({
      actorType: Counter.actorType,
      actorId: "a",
      authorizationContext,
    })
    assert.deepEqual(resumeResult, {
      actorType: Counter.actorType,
      actorId: "a",
      paused: false,
      changed: true,
    })
    const resumed = { paused: resumeResult.paused, changed: resumeResult.changed }

    const drainedAfterResume = await runtime.testing.drain()
    assert.equal(drainedAfterResume, 3)
    const finalCount = await counter.count
    assert.equal(finalCount, 4)
    const finalDiagnostics = highlights(await counter.diagnostics({ authorizationContext }))
    assert.deepEqual(finalDiagnostics, { paused: false, mailboxSampled: 0, remindersSampled: 0 })

    const auditEvents = (await runtime.administrationEvents.all({ authorizationContext }))
      .map(({ action, kind }) => ({ action, kind }))
      .sort((left, right) => left.action.localeCompare(right.action))
    assert.deepEqual(auditEvents, [
      { action: "instance.pause", kind: "instance" },
      { action: "instance.resume", kind: "instance" },
    ])

    summary = {
      initialCount,
      armed,
      firstPause,
      repeatedPause,
      drainedWhilePaused,
      paused,
      remindersDueWhilePaused,
      drainedAfterReminderWhilePaused,
      pausedWithDueReminder,
      resumed,
      drainedAfterResume,
      finalCount,
      finalDiagnostics,
      auditEvents,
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
  const summary = await proveInstancePauseAndResume()
  console.log(JSON.stringify(summary, null, 2))
}
