import { expect, it } from "vitest"
import type { ActorRuntime } from "../../src/core.js"
import type { ScheduledReminder } from "../../src/core.js"
import { PortableReminders, type SchedulingMissed } from "./portable-reminders.js"

const authorizationContext = "allowed"
const INTERVAL = 60_000

export interface PortableSchedulingHooks {
  driveDueWork(actorId: string): Promise<void>
  pauseArmedReminder(actorId: string): Promise<void>
  interruptClaim(actorId: string): Promise<void>
  assertAlarmContract(actorId: string): Promise<void>
  resumePausedReminder(actorId: string, runAt: Date): Promise<void>
  allowReplaceOfPausedReminder(actorId: string): Promise<void>
}

export function portableSchedulingContract(
  runtime: () => ActorRuntime,
  hooks: PortableSchedulingHooks,
): void {
  const referenceOf = (actorId: string) =>
    runtime().ref(PortableReminders, actorId).with({ authorizationContext })

  const inspect = async (actorId: string): Promise<ScheduledReminder | null> => {
    const snapshot = await runtime()
      .ref(PortableReminders, actorId)
      .snapshot({ authorizationContext })
    return snapshot.scheduledTick
  }

  const countOf = async (actorId: string): Promise<number> => {
    const snapshot = await runtime()
      .ref(PortableReminders, actorId)
      .snapshot({ authorizationContext })
    return snapshot.count
  }

  it("arms one reminder, requires an operation, and round-trips missed policies", async () => {
    const actorId = "scheduling-create"
    const reference = referenceOf(actorId)
    const at = Date.now() + INTERVAL

    await expect(
      referenceOf(`${actorId}-without-operation`).armWithoutOperation({ at }),
    ).rejects.toMatchObject({
      details: { name: "ScheduleWithoutOperation" },
    })

    await reference.arm({ at })
    const defaulted = await inspect(actorId)
    expect(defaulted).toMatchObject({
      name: "tick",
      operation: "tick",
      runAtMilliseconds: at,
      intervalMilliseconds: null,
      missedPolicy: "latest",
      status: "scheduled",
      lastRunAtMilliseconds: null,
      occurrence: 0,
      errorName: null,
    })
    expect(await reference.inspectAll()).toEqual([defaulted])

    for (const missed of ["latest", "all", "skip"] as const) {
      await reference.arm({ at, everyMilliseconds: INTERVAL, missed })
      expect(await inspect(actorId)).toMatchObject({
        missedPolicy: missed,
        intervalMilliseconds: INTERVAL,
        lastRunAtMilliseconds: null,
        occurrence: 0,
        errorName: null,
        status: "scheduled",
      })
    }
  })

  it("keeps last run and occurrence on replace, including the in-turn read", async () => {
    const actorId = "scheduling-replace"
    const reference = referenceOf(actorId)
    const firstAt = Date.now() - 1_000
    await reference.arm({ at: firstAt, everyMilliseconds: INTERVAL, missed: "latest" })
    await hooks.driveDueWork(actorId)
    const afterRun = await inspect(actorId)
    expect(afterRun?.occurrence).toBe(1)
    expect(afterRun?.lastRunAtMilliseconds).toEqual(expect.any(Number))
    expect(afterRun?.errorName).toBeNull()
    expect(await countOf(actorId)).toBe(1)

    const movedAt = Date.now() + INTERVAL
    const inTurn = await reference.replaceAndInspect({
      at: movedAt,
      everyMilliseconds: INTERVAL,
      missed: "skip",
    })
    expect(inTurn).toMatchObject({
      runAtMilliseconds: movedAt,
      intervalMilliseconds: INTERVAL,
      missedPolicy: "skip",
      status: "scheduled",
      lastRunAtMilliseconds: afterRun!.lastRunAtMilliseconds,
      occurrence: 1,
      errorName: null,
    })
    const stored = await inspect(actorId)
    expect(stored).toEqual(inTurn)
    expect(await reference.inspectAll()).toHaveLength(1)
  })

  it("cancels as an intent that returns nothing and still reads this turn's intents", async () => {
    const actorId = "scheduling-cancel"
    const reference = referenceOf(actorId)
    expect([null, undefined]).toContain(await reference.cancelTick())
    expect(await inspect(actorId)).toBeNull()

    const at = Date.now() + INTERVAL
    await reference.arm({ at })
    expect(await reference.cancelThenInspect()).toBeNull()
    expect(await inspect(actorId)).toBeNull()
    expect([null, undefined]).toContain(await reference.cancelTick())

    const staged = await reference.scheduleThenInspect({ at, missed: "all" })
    expect(staged).toMatchObject({
      runAtMilliseconds: at,
      missedPolicy: "all",
      status: "scheduled",
      lastRunAtMilliseconds: null,
      occurrence: 0,
      errorName: null,
    })
    expect(await inspect(actorId)).toEqual(staged)
  })

  it("re-arms a recurring reminder and completes a one-shot", async () => {
    const actorId = "scheduling-execution"
    const reference = referenceOf(actorId)
    const recurringAt = Date.now() - 1_000
    await reference.arm({ at: recurringAt, everyMilliseconds: INTERVAL, missed: "latest" })
    await hooks.driveDueWork(actorId)
    const recurring = await inspect(actorId)
    expect(await countOf(actorId)).toBe(1)
    expect(recurring).toMatchObject({ status: "scheduled", occurrence: 1 })
    expect(recurring!.runAtMilliseconds).toBe(recurringAt + INTERVAL)
    expect(recurring!.runAtMilliseconds).toBeGreaterThan(Date.now())

    const oneShotId = "scheduling-oneshot"
    const oneShotAt = Date.now() - 1_000
    await referenceOf(oneShotId).arm({ at: oneShotAt, missed: "skip" })
    await hooks.driveDueWork(oneShotId)
    expect(await countOf(oneShotId)).toBe(1)
    expect(await inspect(oneShotId)).toBeNull()
    await hooks.driveDueWork(oneShotId)
    expect(await countOf(oneShotId)).toBe(1)
  })

  it("applies latest, all, and skip to a missed recurring window", async () => {
    const slightlyLate = Date.now() - 1_000
    const onTimeId = "scheduling-skip-on-time"
    await referenceOf(onTimeId).arm({
      at: slightlyLate,
      everyMilliseconds: INTERVAL,
      missed: "skip",
    })
    await hooks.driveDueWork(onTimeId)
    const skipOnTime = await inspect(onTimeId)
    expect(await countOf(onTimeId)).toBe(1)
    expect(skipOnTime).toMatchObject({
      status: "scheduled",
      occurrence: 1,
      missedPolicy: "skip",
    })
    expect(skipOnTime!.lastRunAtMilliseconds).toEqual(expect.any(Number))
    expect(skipOnTime!.runAtMilliseconds).toBe(slightlyLate + INTERVAL)
    expect(skipOnTime!.runAtMilliseconds).toBeGreaterThan(Date.now())

    const late = Date.now() - 2.5 * INTERVAL
    const skipId = "scheduling-skip-late"
    await referenceOf(skipId).arm({ at: late, everyMilliseconds: INTERVAL, missed: "skip" })
    const beforeSkip = await inspect(skipId)
    await hooks.driveDueWork(skipId)
    const skipped = await inspect(skipId)
    const skipNow = Date.now()
    expect(await countOf(skipId)).toBe(0)
    expect(skipped).toMatchObject({
      status: "scheduled",
      occurrence: beforeSkip!.occurrence,
      lastRunAtMilliseconds: beforeSkip!.lastRunAtMilliseconds,
      missedPolicy: "skip",
    })
    expect(beforeSkip).toMatchObject({ occurrence: 0, lastRunAtMilliseconds: null })
    expect(skipped!.runAtMilliseconds).toBe(alignedAfter(late, INTERVAL, skipNow))
    expect(skipped!.runAtMilliseconds).toBeGreaterThan(skipNow)

    const latestId = "scheduling-latest"
    await referenceOf(latestId).arm({ at: late, everyMilliseconds: INTERVAL, missed: "latest" })
    await hooks.driveDueWork(latestId)
    const latest = await inspect(latestId)
    const latestNow = Date.now()
    expect(await countOf(latestId)).toBe(1)
    expect(latest).toMatchObject({ status: "scheduled", occurrence: 1, missedPolicy: "latest" })
    expect(latest!.runAtMilliseconds).toBe(alignedAfter(late, INTERVAL, latestNow))
    expect(latest!.runAtMilliseconds).toBeGreaterThan(latestNow)

    const allId = "scheduling-all"
    await referenceOf(allId).arm({ at: late, everyMilliseconds: INTERVAL, missed: "all" })
    await hooks.driveDueWork(allId)
    const caughtUp = await inspect(allId)
    const allNow = Date.now()
    expect(await countOf(allId)).toBe(3)
    expect(caughtUp).toMatchObject({ status: "scheduled", occurrence: 3, missedPolicy: "all" })
    expect(caughtUp!.runAtMilliseconds).toBeGreaterThan(allNow)
    expect((caughtUp!.runAtMilliseconds - late) % INTERVAL).toBe(0)
  })

  it("reports last run, occurrence, and error name, including after pause and replace", async () => {
    const actorId = "scheduling-fields"
    const reference = referenceOf(actorId)
    const future = Date.now() + INTERVAL

    const neverEnqueued = await reference.scheduleThenInspect({ at: future })
    expect(neverEnqueued).toMatchObject({
      lastRunAtMilliseconds: null,
      occurrence: 0,
      errorName: null,
    })
    expect(await inspect(actorId)).toEqual(neverEnqueued)

    await reference.arm({ at: Date.now() - 1_000, everyMilliseconds: INTERVAL, missed: "latest" })
    await hooks.driveDueWork(actorId)
    const afterEnqueue = await inspect(actorId)
    expect(afterEnqueue).toMatchObject({ occurrence: 1, errorName: null, status: "scheduled" })
    expect(afterEnqueue!.lastRunAtMilliseconds).toEqual(expect.any(Number))

    const skipAt = Date.now() - 2.5 * INTERVAL
    await reference.arm({ at: skipAt, everyMilliseconds: INTERVAL, missed: "skip" })
    await hooks.driveDueWork(actorId)
    expect(await inspect(actorId)).toMatchObject({
      occurrence: 1,
      lastRunAtMilliseconds: afterEnqueue!.lastRunAtMilliseconds,
      missedPolicy: "skip",
      status: "scheduled",
    })
    expect(await countOf(actorId)).toBe(1)

    await hooks.pauseArmedReminder(actorId)
    const paused = await inspect(actorId)
    expect(paused?.status).toBe("paused")
    expect(typeof paused!.errorName).toBe("string")
    expect(paused!.errorName!.length).toBeGreaterThan(0)
    expect(paused!.occurrence).toBeGreaterThanOrEqual(1)
    expect(paused!.lastRunAtMilliseconds).toEqual(expect.any(Number))

    await hooks.resumePausedReminder(actorId, new Date(future))
    const resumed = await inspect(actorId)
    expect(resumed).toMatchObject({
      status: "scheduled",
      occurrence: paused!.occurrence,
      lastRunAtMilliseconds: paused!.lastRunAtMilliseconds,
      errorName: null,
      runAtMilliseconds: future,
    })

    const replaced = await reference.replaceAndInspect({ at: future + INTERVAL, missed: "all" })
    expect(replaced).toMatchObject({
      status: "scheduled",
      occurrence: paused!.occurrence,
      lastRunAtMilliseconds: paused!.lastRunAtMilliseconds,
      errorName: null,
      missedPolicy: "all",
      runAtMilliseconds: future + INTERVAL,
    })
  })

  it("replaces a completed one-shot as scheduled and keeps its last run and occurrence", async () => {
    const actorId = "scheduling-replace-completed"
    const reference = referenceOf(actorId)
    await reference.arm({ at: Date.now() - 1_000 })
    await hooks.driveDueWork(actorId)
    expect(await countOf(actorId)).toBe(1)
    expect(await inspect(actorId)).toBeNull()

    const movedAt = Date.now() + INTERVAL
    const inTurn = await reference.replaceAndInspect({ at: movedAt, missed: "all" })
    expect(inTurn).toMatchObject({
      runAtMilliseconds: movedAt,
      intervalMilliseconds: null,
      missedPolicy: "all",
      status: "scheduled",
      occurrence: 1,
      errorName: null,
    })
    expect(inTurn!.lastRunAtMilliseconds).toEqual(expect.any(Number))
    expect(await inspect(actorId)).toEqual(inTurn)
    expect(await reference.inspectAll()).toHaveLength(1)
  })

  it("replaces a paused reminder as scheduled without resuming it first", async () => {
    const actorId = "scheduling-replace-paused"
    const reference = referenceOf(actorId)
    await reference.arm({ at: Date.now() - 1_000, everyMilliseconds: INTERVAL, missed: "latest" })
    await hooks.driveDueWork(actorId)
    const afterEnqueue = await inspect(actorId)
    expect(afterEnqueue).toMatchObject({ status: "scheduled", errorName: null })
    expect(afterEnqueue!.occurrence).toBeGreaterThanOrEqual(1)
    expect(afterEnqueue!.lastRunAtMilliseconds).toEqual(expect.any(Number))

    await hooks.pauseArmedReminder(actorId)
    const paused = await inspect(actorId)
    expect(paused?.status).toBe("paused")
    expect(typeof paused!.errorName).toBe("string")
    expect(paused!.errorName!.length).toBeGreaterThan(0)
    expect(paused!.occurrence).toBeGreaterThanOrEqual(afterEnqueue!.occurrence)
    expect(paused!.lastRunAtMilliseconds).toEqual(expect.any(Number))

    await hooks.allowReplaceOfPausedReminder(actorId)
    const movedAt = Date.now() + INTERVAL
    const inTurn = await reference.replaceAndInspect({
      at: movedAt,
      everyMilliseconds: INTERVAL,
      missed: "skip",
    })
    expect(inTurn).toMatchObject({
      runAtMilliseconds: movedAt,
      intervalMilliseconds: INTERVAL,
      missedPolicy: "skip",
      status: "scheduled",
      occurrence: paused!.occurrence,
      lastRunAtMilliseconds: paused!.lastRunAtMilliseconds,
      errorName: null,
    })
    expect(await inspect(actorId)).toEqual(inTurn)
    expect(await reference.inspectAll()).toHaveLength(1)
  })

  it("recovers a due reminder after an interrupted claim and keeps the alarm contract", async () => {
    const actorId = "scheduling-restart"
    const reference = referenceOf(actorId)
    await reference.arm({ at: Date.now() - 1_000 })
    await hooks.interruptClaim(actorId)
    await hooks.driveDueWork(actorId)
    expect(await countOf(actorId)).toBe(1)
    expect(await inspect(actorId)).toBeNull()

    const alarmId = "scheduling-alarm"
    await referenceOf(alarmId).arm({ at: Date.now() + INTERVAL })
    expect(await inspect(alarmId)).toMatchObject({ status: "scheduled", occurrence: 0 })
    await hooks.assertAlarmContract(alarmId)
    expect(await countOf(alarmId)).toBe(0)
  })

  it("fires an internal reminder without authorizeMessage and still authorizes an external enqueue", async () => {
    const actorId = "scheduling-auth"
    const reference = referenceOf(actorId)
    await reference.arm({ at: Date.now() - 1_000 })
    await hooks.driveDueWork(actorId)
    expect(await countOf(actorId)).toBe(1)

    await expect(runtime().ref(PortableReminders, actorId).tick()).rejects.toMatchObject({
      name: "Unauthorized",
    })
    expect(await reference.tick()).toBe(2)
  })

  it("does not deliver a fired reminder twice", async () => {
    const actorId = "scheduling-once"
    await referenceOf(actorId).arm({ at: Date.now() - 1_000 })
    await hooks.driveDueWork(actorId)
    expect(await countOf(actorId)).toBe(1)
    await hooks.driveDueWork(actorId)
    expect(await countOf(actorId)).toBe(1)
    expect(await inspect(actorId)).toBeNull()
  })
}

function alignedAfter(scheduledAt: number, interval: number, now: number): number {
  return scheduledAt + (Math.floor((now - scheduledAt) / interval) + 1) * interval
}

export type { SchedulingMissed }
