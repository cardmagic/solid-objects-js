import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { InstrumentationEvent, SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { Unauthorized } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class ReminderActor extends Actor {
  static override readonly actorType = "ReminderAdministrationActor"

  count = 0

  arm({ at }: { at: string }): void {
    this.schedule({ at: new Date(at) }).increment()
  }

  increment(): void {
    this.count += 1
  }
}

type RunAtCase = string | number | null | Date | { getTime: () => number } | object

const INVALID_RUN_AT: readonly (readonly [string, RunAtCase])[] = [
  ["a date string", "2031-01-01"],
  ["an epoch number", Date.UTC(2031, 0, 1)],
  ["null", null],
  ["a plain object", { getTime: () => 0 }],
  ["an object that inherits Date.prototype", Object.create(Date.prototype) as object],
  ["an invalid Date", new Date(Number.NaN)],
]

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("reminder administration", () => {
  it("denies inspection and resume before revealing reminder existence", async () => {
    runtime = configure({ database: sqlite({ path: ":memory:" }) })
    await runtime.install()

    await expect(runtime.reminders.all()).rejects.toBeInstanceOf(Unauthorized)
    await expect(runtime.reminders.resume("missing")).rejects.toBeInstanceOf(Unauthorized)
    await expect(
      // @ts-expect-error Exercise invalid JavaScript input.
      runtime.reminders.resume("missing", { runAt: null }),
    ).rejects.toBeInstanceOf(Unauthorized)
  })

  it("inspects immutable reminder metadata and resumes a paused alarm idempotently", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ReminderActor.ref("one").arm({ at: new Date(Date.now() - 1_000).toISOString() })
    await runtime.settings.database.connection((connection) =>
      connection.run(`UPDATE ${runtime?.repository.table("reminders")} SET message_operation = ?`, [
        "removedOperation",
      ]),
    )
    expect(await runtime.reminderScheduler().runOnce()).toBe(1)

    const paused = await runtime.reminders.all({
      actorType: ReminderActor.actorType,
      status: "paused",
      authorizationContext: "operator",
    })

    expect(paused.items).toHaveLength(1)
    expect(paused.items[0]).toMatchObject({
      actorType: ReminderActor.actorType,
      actorId: "one",
      name: "increment",
      operation: "removedOperation",
      status: "paused",
      errorName: "UnknownOperation",
    })
    expect(Object.isFrozen(paused)).toBe(true)
    expect(Object.isFrozen(paused.items)).toBe(true)
    expect(Object.isFrozen(paused.items[0])).toBe(true)
    const runAt = new Date(Date.now() + 60_000)
    const first = await runtime.reminders.resume(paused.items[0]!.id, {
      runAt,
      authorizationContext: "operator",
    })
    const second = await runtime.reminders.resume(paused.items[0]!.id, {
      runAt,
      authorizationContext: "operator",
    })
    expect(first).toEqual(second)
    expect(first).toMatchObject({ status: "scheduled", runAt })
  })

  it.each(INVALID_RUN_AT)(
    "rejects %s runAt when resuming a paused reminder",
    async (_label, runAt) => {
      runtime = configuredRuntime()
      await runtime.install()
      const reminderId = await pauseReminder(runtime, "invalid-run-at")

      await expect(
        runtime.reminders.resume(reminderId, {
          // @ts-expect-error Exercise invalid JavaScript input.
          runAt,
          authorizationContext: "operator",
        }),
      ).rejects.toThrow(new TypeError("reminder runAt must be a valid date"))

      const paused = await runtime.reminders.all({
        actorType: ReminderActor.actorType,
        status: "paused",
        authorizationContext: "operator",
      })
      expect(paused.items.map((item) => item.id)).toEqual([reminderId])
    },
  )

  it("resumes a paused reminder at the current time when runAt is omitted", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "resume-now")
    const startedAt = Date.now()

    const resumed = await runtime.reminders.resume(reminderId, { authorizationContext: "operator" })

    expect(resumed).toMatchObject({ status: "scheduled" })
    expect(Math.abs(resumed.runAt.getTime() - startedAt)).toBeLessThan(5_000)
  })

  it("resumes a paused reminder at the current time when options are omitted", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "resume-default-options")
    const startedAt = Date.now()

    const resumed = await runtime.reminders.resume(reminderId)

    expect(resumed).toMatchObject({ status: "scheduled" })
    expect(Math.abs(resumed.runAt.getTime() - startedAt)).toBeLessThan(5_000)
  })

  it("resumes a paused reminder at a valid future Date runAt", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "resume-later")
    const runAt = new Date(Date.now() + 60_000)

    const resumed = await runtime.reminders.resume(reminderId, {
      runAt,
      authorizationContext: "operator",
    })

    expect(resumed).toMatchObject({ status: "scheduled", runAt })
  })

  it("resumes a paused reminder at a Date subclass runAt", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "resume-subclass")
    const time = Date.now() + 60_000

    class FutureDate extends Date {}
    const resumed = await runtime.reminders.resume(reminderId, {
      runAt: new FutureDate(time),
      authorizationContext: "operator",
    })

    expect(resumed).toMatchObject({ status: "scheduled", runAt: new Date(time) })
  })

  it("reports only reminder schedules that move an existing alarm", async () => {
    const events: InstrumentationEvent[] = []
    runtime = configuredRuntime({ instrumentation: (event) => events.push(event) })
    await runtime.install()
    const reference = ReminderActor.ref("replacement")
    const first = new Date(Date.now() + 60_000).toISOString()
    const second = new Date(Date.now() + 120_000).toISOString()

    await reference.arm({ at: first })
    await reference.arm({ at: second })

    const replacements = events.filter(({ name }) => name === "solid_objects.reminder.replaced")
    expect(replacements).toHaveLength(1)
    expect(replacements[0]?.attributes).toMatchObject({
      actorType: ReminderActor.actorType,
      actorId: "replacement",
      operation: "increment",
      previousRunAt: new Date(first).toISOString(),
      nextRunAt: new Date(second).toISOString(),
    })
  })
})

async function pauseReminder(started: SolidObjectsRuntime, actorId: string): Promise<string> {
  await ReminderActor.ref(actorId).arm({ at: new Date(Date.now() - 1_000).toISOString() })
  await started.settings.database.connection((connection) =>
    connection.run(`UPDATE ${started.repository.table("reminders")} SET message_operation = ?`, [
      "removedOperation",
    ]),
  )
  expect(await started.reminderScheduler().runOnce()).toBe(1)
  const paused = await started.reminders.all({
    actorType: ReminderActor.actorType,
    status: "paused",
    authorizationContext: "operator",
  })
  const reminder = paused.items.find((item) => item.actorId === actorId)
  expect(reminder).toBeDefined()
  return reminder!.id
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  return configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    ...overrides,
  })
}
