import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  Actor,
  configure,
  type ErrorRecord,
  type MessageStatus,
  type Outcome,
  type Worker,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export class Device extends Actor {
  static override readonly actorType = "Device"
  static hookEvents: string[] = []

  readings = 0
  #connection: string | undefined

  protected override onActivate(): void {
    this.#connection = "open"
    Device.hookEvents.push(`activate ${this.actorId}`)
  }

  protected override onDeactivate(): void {
    Device.hookEvents.push(`deactivate ${this.actorId} connection=${this.#connection}`)
    this.#connection = undefined
  }

  read(): { readings: number; connection: string | undefined } {
    this.readings += 1
    return { readings: this.readings, connection: this.#connection }
  }

  failAfterTouch(): void {
    this.readings += 100
    throw new Error("boom")
  }
}

export interface DeviceReading {
  readings: number
  connection: string
}

export interface DeviceOutcome {
  status: MessageStatus
  result?: DeviceReading
  error?: ErrorRecord
  attempts: number
}

export interface ActivationLifecycleSummary {
  drainedSends: {
    firstDrain: number
    firstStatus: MessageStatus
    firstOutcome: DeviceOutcome
    secondDrain: number
    secondStatus: MessageStatus
    secondOutcome: DeviceOutcome
    events: string[]
  }
  keptWorker: {
    firstRun: number
    firstOutcome: DeviceOutcome
    secondRun: number
    secondOutcome: DeviceOutcome
    idleRun: number
    events: string[]
  }
  rolledBackFailure: {
    run: number
    outcome: DeviceOutcome
    recoveryRun: number
    recoveryOutcome: DeviceOutcome
    events: string[]
  }
  workerStop: {
    events: string[]
  }
  synchronousCalls: {
    first: DeviceReading
    second: DeviceReading
    events: string[]
  }
  temporaryStateRemoved: boolean
}

function readingView(value: unknown): DeviceReading {
  assert.ok(value !== null && typeof value === "object")
  const reading = value as { readings?: unknown; connection?: unknown }
  const readings = reading.readings
  assert.ok(typeof readings === "number")
  assert.equal(reading.connection, "open")
  return { readings, connection: "open" }
}

function outcomeHighlights(outcome: Outcome<unknown>): DeviceOutcome {
  assert.equal(outcome.rejection, undefined)
  const highlights: DeviceOutcome = { status: outcome.status, attempts: outcome.attempts }
  if (outcome.error !== undefined) {
    highlights.error = { name: outcome.error.name, message: outcome.error.message }
  }
  if (outcome.result !== undefined) highlights.result = readingView(outcome.result)
  return highlights
}

export async function proveActivationLifecycle(): Promise<ActivationLifecycleSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-activation-lifecycle-"))
  const databasePath = join(directory, "state.sqlite3")
  Device.hookEvents = []
  const events = Device.hookEvents
  const runtime = configure({
    database: sqlite({ path: databasePath }),
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    maxAttempts: 1,
    retryDelayMilliseconds: () => 0,
  })
  runtime.register(Device)

  let worker: Worker | undefined
  let summary: Omit<ActivationLifecycleSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()

    // drain() builds a one-shot worker and stops it before returning, so each drain call
    // activates the actor for its drained turn and deactivates before returning (a drain
    // call that spans several turns for one actor reuses one activation until it
    // returns). The operation still sees the private field opened by onActivate().
    const drainStart = events.length
    const drain = Device.ref("drain")
    const firstDrainMessage = await drain.send.read()
    const firstDrain = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(firstDrain, 1)
    const firstDrainStatus = await firstDrainMessage.status()
    assert.equal(firstDrainStatus, "completed")
    const firstDrainOutcome = outcomeHighlights(await firstDrainMessage.outcome())
    assert.deepEqual(firstDrainOutcome, {
      status: "completed",
      result: { readings: 1, connection: "open" },
      attempts: 1,
    })
    const secondDrainMessage = await drain.send.read()
    const secondDrain = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(secondDrain, 1)
    const secondDrainStatus = await secondDrainMessage.status()
    assert.equal(secondDrainStatus, "completed")
    const secondDrainOutcome = outcomeHighlights(await secondDrainMessage.outcome())
    assert.deepEqual(secondDrainOutcome, {
      status: "completed",
      result: { readings: 2, connection: "open" },
      attempts: 1,
    })
    const drainedSendEvents = events.slice(drainStart)
    assert.deepEqual(drainedSendEvents, [
      "activate drain",
      "deactivate drain connection=open",
      "activate drain",
      "deactivate drain connection=open",
    ])

    // A kept worker reuses the hydrated actor, so onActivate() runs once and the private
    // field survives across runOnce() turns. An idle runOnce() processes nothing.
    worker = runtime.worker()
    const workerStart = events.length
    const workerActor = Device.ref("worker")
    const firstWorkerMessage = await workerActor.send.read()
    const firstRun = await worker.runOnce()
    assert.equal(firstRun, 1)
    const firstOutcome = outcomeHighlights(await firstWorkerMessage.outcome())
    assert.deepEqual(firstOutcome, {
      status: "completed",
      result: { readings: 1, connection: "open" },
      attempts: 1,
    })
    const secondWorkerMessage = await workerActor.send.read()
    const secondRun = await worker.runOnce()
    assert.equal(secondRun, 1)
    const secondOutcome = outcomeHighlights(await secondWorkerMessage.outcome())
    assert.deepEqual(secondOutcome, {
      status: "completed",
      result: { readings: 2, connection: "open" },
      attempts: 1,
    })
    const idleRun = await worker.runOnce()
    assert.equal(idleRun, 0)
    const keptWorkerEvents = events.slice(workerStart)
    assert.deepEqual(keptWorkerEvents, ["activate worker"])

    // A dead turn rolls back the public state mutated before the throw, but the kept
    // worker keeps the same activation, so the private field is still open and
    // onActivate() is not called again.
    const failureStart = events.length
    const failingMessage = await workerActor.send.failAfterTouch()
    const failedRun = await worker.runOnce()
    assert.equal(failedRun, 1)
    const failedOutcome = outcomeHighlights(await failingMessage.outcome())
    assert.deepEqual(failedOutcome, {
      status: "dead",
      error: { name: "Error", message: "boom" },
      attempts: 1,
    })
    const recoveryMessage = await workerActor.send.read()
    const recoveryRun = await worker.runOnce()
    assert.equal(recoveryRun, 1)
    const recoveryOutcome = outcomeHighlights(await recoveryMessage.outcome())
    assert.deepEqual(recoveryOutcome, {
      status: "completed",
      result: { readings: 3, connection: "open" },
      attempts: 1,
    })
    const rolledBackFailureEvents = events.slice(failureStart)
    assert.deepEqual(rolledBackFailureEvents, [])
    assert.deepEqual(events.slice(workerStart), ["activate worker"])

    // worker.stop() releases the cached activation and runs onDeactivate() once while
    // the private field is still set.
    const stopStart = events.length
    await worker.stop()
    worker = undefined
    const workerStopEvents = events.slice(stopStart)
    assert.deepEqual(workerStopEvents, ["deactivate worker connection=open"])

    // A synchronous call releases its activation before returning, so consecutive calls
    // do not reuse it: each gets onActivate() then onDeactivate().
    const syncStart = events.length
    const sync = Device.ref("sync")
    const firstSync = readingView(await sync.read())
    assert.deepEqual(firstSync, { readings: 1, connection: "open" })
    const secondSync = readingView(await sync.read())
    assert.deepEqual(secondSync, { readings: 2, connection: "open" })
    const syncCallEvents = events.slice(syncStart)
    assert.deepEqual(syncCallEvents, [
      "activate sync",
      "deactivate sync connection=open",
      "activate sync",
      "deactivate sync connection=open",
    ])

    summary = {
      drainedSends: {
        firstDrain,
        firstStatus: firstDrainStatus,
        firstOutcome: firstDrainOutcome,
        secondDrain,
        secondStatus: secondDrainStatus,
        secondOutcome: secondDrainOutcome,
        events: drainedSendEvents,
      },
      keptWorker: {
        firstRun,
        firstOutcome,
        secondRun,
        secondOutcome,
        idleRun,
        events: keptWorkerEvents,
      },
      rolledBackFailure: {
        run: failedRun,
        outcome: failedOutcome,
        recoveryRun,
        recoveryOutcome,
        events: rolledBackFailureEvents,
      },
      workerStop: { events: workerStopEvents },
      synchronousCalls: {
        first: firstSync,
        second: secondSync,
        events: syncCallEvents,
      },
    }
  } finally {
    await worker?.stop()
    await runtime.close()
    await rm(directory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  return { ...summary, temporaryStateRemoved: true }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveActivationLifecycle()
  console.log(JSON.stringify(summary, null, 2))
}
