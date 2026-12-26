import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { Actor, NonRetryableError, configure } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export class Order extends Actor {
  static override readonly actorType = "Order"

  placed = false

  place(): void {
    this.placed = true
    this.emit("charge_payment", { arguments: { order: this.actorId } })
  }
}

export interface RedriveBatchSnapshot {
  moved: number
  remaining: number
  deadEffects: number
  status: string
}

export interface RevivedEffectRow {
  status: string
  attemptCount: number
}

export interface DeadEffectRedriveSummary {
  firstOutage: {
    drained: number
    deadEffects: number
    deadEffectAttemptCounts: number[]
    deadEffectError: { name: string; message: string } | null
    effectCalls: number
  }
  fullRedrive: {
    firstTask: {
      kind: string
      status: string
      moved: number
      remaining: number
      filters: { actorType: string | null; failedAfter: number | null; limit: number | null }
      finished: boolean
    }
    sameTaskOnRepeat: boolean
    batches: RedriveBatchSnapshot[]
    advanceAfterBatches: boolean
    finishedTask: { status: string; moved: number; remaining: number; finished: boolean }
    completedTasks: number
    deadEffectsAfterRedrive: number
    revivedEffectRows: RevivedEffectRow[]
    drainedAfterRedrive: number
    effectCallsAfterRevivedDrain: number
    deadEffectsAfterDrain: number
  }
  limitedRedrive: {
    deadEffectsAfterSecondOutage: number
    firstTask: {
      status: string
      moved: number
      remaining: number
      filters: { actorType: string | null; failedAfter: number | null; limit: number | null }
      finished: boolean
    }
    firstAdvance: RedriveBatchSnapshot
    drainedAfterAdvance: number
    taskAfterDrain: { status: string; moved: number; remaining: number; deadEffects: number }
    cancelledTask: { status: string; moved: number; remaining: number; finished: boolean }
    advanceAfterCancel: boolean
    deadEffectsAfterCancel: number
    backlogCheck: { status: string; message: string }
  }
  temporaryStateRemoved: boolean
}

function effectRows(path: string): RevivedEffectRow[] {
  const database = new DatabaseSync(path)
  try {
    const rows = database
      .prepare("SELECT status, attempt_count FROM solid_objects_effects ORDER BY id")
      .all() as { status: string; attempt_count: number }[]
    return rows.map((row) => ({ status: row.status, attemptCount: Number(row.attempt_count) }))
  } finally {
    database.close()
  }
}

export async function proveDeadEffectRedrive(): Promise<DeadEffectRedriveSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-dead-effect-redrive-"))
  const databasePath = join(directory, "state.sqlite3")
  let effectCalls = 0
  let providerDown = true

  const runtime = configure({
    database: sqlite({ path: databasePath }),
    // Two-row batches prove the redrive moves dead effects in bounded batches.
    redriveBatchSize: 2,
    redriveBatchPauseMilliseconds: 0,
    // A zero retry delay proves the whole flow with runtime.testing.drain() and no sleeps.
    retryDelayMilliseconds: () => 0,
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })
  runtime.register(Order)
  runtime.registerEffect("charge_payment", () => {
    effectCalls += 1
    if (providerDown) throw new NonRetryableError("payment provider unavailable")
  })

  let summary: Omit<DeadEffectRedriveSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()

    // 1. During a provider outage, five charge_payment effects dead-letter after one
    // attempt.
    for (let index = 1; index <= 5; index += 1) {
      await Order.ref(`o${index}`).place()
    }
    const firstOutageDrain = await runtime.testing.drain()
    assert.equal(firstOutageDrain, 5)
    const deadEffects = await runtime.deadLetters.effects.all()
    assert.equal(deadEffects.length, 5)
    for (const deadEffect of deadEffects) {
      assert.equal(deadEffect.status, "dead")
      assert.equal(deadEffect.attemptCount, 1)
      assert.equal(deadEffect.actorType, Order.actorType)
      assert.deepEqual(deadEffect.error, {
        name: "NonRetryableError",
        message: "payment provider unavailable",
      })
    }
    const deadEffectAttemptCounts = deadEffects.map((deadEffect) => deadEffect.attemptCount)
    const firstDeadEffect = deadEffects[0]
    assert.ok(firstDeadEffect)
    const deadEffectError = firstDeadEffect.error
      ? { name: String(firstDeadEffect.error.name), message: String(firstDeadEffect.error.message) }
      : null
    const effectCallsAfterFirstOutage = effectCalls
    assert.equal(effectCallsAfterFirstOutage, 5)

    // 2. Once the provider recovers, one durable task moves the dead effects; asking
    // for the same redrive again returns that task instead of starting a second one.
    providerDown = false
    const firstTask = await runtime.deadLetters.effects.redrive()
    assert.equal(firstTask.kind, "effect")
    assert.equal(firstTask.status, "running")
    assert.equal(firstTask.moved, 0)
    assert.equal(firstTask.remaining, 5)
    assert.deepEqual(firstTask.filters, { actorType: null, failedAfter: null, limit: null })
    assert.equal(firstTask.finishedAt, null)
    const repeatedTask = await runtime.deadLetters.effects.redrive()
    const sameTaskOnRepeat = repeatedTask.id === firstTask.id
    assert.equal(sameTaskOnRepeat, true)

    // 3. Each advance moves one batch of two; the task completes once no dead effects
    // match, and the revived rows are pending again with their attempt count reset.
    const batches: RedriveBatchSnapshot[] = []
    while (await runtime.redrives.advance()) {
      const current = await runtime.redrives.find(firstTask.id)
      batches.push({
        moved: current.moved,
        remaining: current.remaining,
        deadEffects: (await runtime.deadLetters.effects.all()).length,
        status: current.status,
      })
    }
    assert.deepEqual(batches, [
      { moved: 2, remaining: 3, deadEffects: 3, status: "running" },
      { moved: 4, remaining: 1, deadEffects: 1, status: "running" },
      { moved: 5, remaining: 0, deadEffects: 0, status: "running" },
    ])
    const advanceAfterBatches = await runtime.redrives.advance()
    assert.equal(advanceAfterBatches, false)
    const finishedTask = await runtime.redrives.find(firstTask.id)
    assert.equal(finishedTask.status, "completed")
    assert.equal(finishedTask.moved, 5)
    assert.equal(finishedTask.remaining, 0)
    const finished = finishedTask.finishedAt !== null
    assert.equal(finished, true)
    const completedTasks = await runtime.redrives.all({ status: "completed" })
    assert.equal(completedTasks.length, 1)
    assert.equal(completedTasks[0]?.id, firstTask.id)
    const deadEffectsAfterRedrive = await runtime.deadLetters.effects.all()
    assert.equal(deadEffectsAfterRedrive.length, 0)
    const revivedEffectRows = effectRows(databasePath)
    assert.equal(revivedEffectRows.length, 5)
    for (const row of revivedEffectRows) {
      assert.equal(row.status, "pending")
      assert.equal(row.attemptCount, 0)
    }
    const drainedAfterRedrive = await runtime.testing.drain()
    assert.equal(drainedAfterRedrive, 5)
    const effectCallsAfterRevivedDrain = effectCalls
    assert.equal(effectCallsAfterRevivedDrain, 10)
    const deadEffectsAfterDrain = await runtime.deadLetters.effects.all()
    assert.equal(deadEffectsAfterDrain.length, 0)

    // 4. A limited redrive moves at most three dead effects. Draining the revived
    // effects does not advance the redrive; cancelling it leaves the other three dead.
    providerDown = true
    for (let index = 1; index <= 5; index += 1) {
      await Order.ref(`p${index}`).place()
    }
    const secondOutageDrain = await runtime.testing.drain()
    assert.equal(secondOutageDrain, 5)
    const deadEffectsAfterSecondOutage = await runtime.deadLetters.effects.all()
    assert.equal(deadEffectsAfterSecondOutage.length, 5)

    const limitedTask = await runtime.deadLetters.effects.redrive({ limit: 3 })
    assert.equal(limitedTask.status, "running")
    assert.equal(limitedTask.moved, 0)
    assert.equal(limitedTask.remaining, 3)
    assert.deepEqual(limitedTask.filters, { actorType: null, failedAfter: null, limit: 3 })
    assert.equal(limitedTask.finishedAt, null)

    const advancedLimited = await runtime.redrives.advance()
    assert.equal(advancedLimited, true)
    const afterFirstAdvance = await runtime.redrives.find(limitedTask.id)
    assert.equal(afterFirstAdvance.status, "running")
    assert.equal(afterFirstAdvance.moved, 2)
    assert.equal(afterFirstAdvance.remaining, 1)
    const deadEffectsAfterFirstAdvance = await runtime.deadLetters.effects.all()
    assert.equal(deadEffectsAfterFirstAdvance.length, 3)
    const firstAdvance: RedriveBatchSnapshot = {
      moved: afterFirstAdvance.moved,
      remaining: afterFirstAdvance.remaining,
      deadEffects: deadEffectsAfterFirstAdvance.length,
      status: afterFirstAdvance.status,
    }

    providerDown = false
    const drainedAfterAdvance = await runtime.testing.drain()
    assert.equal(drainedAfterAdvance, 2)
    const taskAfterDrain = await runtime.redrives.find(limitedTask.id)
    const deadEffectsWhileRunning = await runtime.deadLetters.effects.all()
    assert.equal(taskAfterDrain.status, "running")
    assert.equal(taskAfterDrain.moved, 2)
    assert.equal(taskAfterDrain.remaining, 1)
    assert.equal(deadEffectsWhileRunning.length, 3)

    const cancelledTask = await limitedTask.cancel()
    assert.equal(cancelledTask.status, "cancelled")
    assert.equal(cancelledTask.moved, 2)
    assert.equal(cancelledTask.remaining, 0)
    const cancelledFinished = cancelledTask.finishedAt !== null
    assert.equal(cancelledFinished, true)
    const advanceAfterCancel = await runtime.redrives.advance()
    assert.equal(advanceAfterCancel, false)
    const deadEffectsAfterCancel = await runtime.deadLetters.effects.all()
    assert.equal(deadEffectsAfterCancel.length, 3)

    const report = await runtime.doctor.run({ roundTrip: "skip" })
    const backlogCheck = report.checks.find((check) => check.name === "backlog")
    assert.ok(backlogCheck)
    assert.equal(backlogCheck.status, "warn")
    assert.equal(backlogCheck.message, "backlog: 3 dead effects")

    summary = {
      firstOutage: {
        drained: firstOutageDrain,
        deadEffects: deadEffects.length,
        deadEffectAttemptCounts,
        deadEffectError,
        effectCalls: effectCallsAfterFirstOutage,
      },
      fullRedrive: {
        firstTask: {
          kind: firstTask.kind,
          status: firstTask.status,
          moved: firstTask.moved,
          remaining: firstTask.remaining,
          filters: {
            actorType: firstTask.filters.actorType,
            failedAfter: firstTask.filters.failedAfter,
            limit: firstTask.filters.limit,
          },
          finished: firstTask.finishedAt !== null,
        },
        sameTaskOnRepeat,
        batches,
        advanceAfterBatches,
        finishedTask: {
          status: finishedTask.status,
          moved: finishedTask.moved,
          remaining: finishedTask.remaining,
          finished,
        },
        completedTasks: completedTasks.length,
        deadEffectsAfterRedrive: deadEffectsAfterRedrive.length,
        revivedEffectRows,
        drainedAfterRedrive,
        effectCallsAfterRevivedDrain,
        deadEffectsAfterDrain: deadEffectsAfterDrain.length,
      },
      limitedRedrive: {
        deadEffectsAfterSecondOutage: deadEffectsAfterSecondOutage.length,
        firstTask: {
          status: limitedTask.status,
          moved: limitedTask.moved,
          remaining: limitedTask.remaining,
          filters: {
            actorType: limitedTask.filters.actorType,
            failedAfter: limitedTask.filters.failedAfter,
            limit: limitedTask.filters.limit,
          },
          finished: limitedTask.finishedAt !== null,
        },
        firstAdvance,
        drainedAfterAdvance,
        taskAfterDrain: {
          status: taskAfterDrain.status,
          moved: taskAfterDrain.moved,
          remaining: taskAfterDrain.remaining,
          deadEffects: deadEffectsWhileRunning.length,
        },
        cancelledTask: {
          status: cancelledTask.status,
          moved: cancelledTask.moved,
          remaining: cancelledTask.remaining,
          finished: cancelledFinished,
        },
        advanceAfterCancel,
        deadEffectsAfterCancel: deadEffectsAfterCancel.length,
        backlogCheck: { status: backlogCheck.status, message: backlogCheck.message },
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
  const summary = await proveDeadEffectRedrive()
  console.log(JSON.stringify(summary, null, 2))
}
