import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class ReminderSchedulerActor extends Actor {
  static override readonly actorType = "ReminderSchedulerActor"

  count = 0

  arm({ at }: { at: string }): void {
    this.schedule({ at: new Date(at) }).increment()
  }

  increment(): void {
    this.count += 1
  }
}

type NowCase = string | number | null | Date | { getTime: () => number } | object

const INVALID_NOW: readonly (readonly [string, NowCase])[] = [
  ["a date string", "2031-01-01"],
  ["an epoch number", Date.UTC(2031, 0, 1)],
  ["null", null],
  ["a plain object", { getTime: () => Date.now() }],
  ["an object that inherits Date.prototype", Object.create(Date.prototype) as object],
  ["an invalid Date", new Date(Number.NaN)],
]

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("reminder scheduler", () => {
  it.each(INVALID_NOW)("rejects %s now and leaves the due reminder unrun", async (_label, now) => {
    runtime = configuredRuntime()
    await runtime.install()
    await ReminderSchedulerActor.ref("invalid-now").arm({
      at: new Date(Date.now() - 1_000).toISOString(),
    })
    const scheduler = runtime.reminderScheduler()

    await expect(
      scheduler.runOnce({
        // @ts-expect-error Exercise invalid JavaScript input.
        now,
      }),
    ).rejects.toThrow(new TypeError("reminder test time must be a valid date"))

    expect(await scheduler.runOnce()).toBe(1)
    await scheduler.stop()
  })

  it("runs a due reminder when now is omitted", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const at = new Date(Date.now() - 1_000).toISOString()
    await ReminderSchedulerActor.ref("omitted-now").arm({ at })
    await ReminderSchedulerActor.ref("undefined-now").arm({ at })
    const scheduler = runtime.reminderScheduler()

    expect(await scheduler.runOnce()).toBe(1)
    expect(
      // @ts-expect-error Exercise explicit undefined JavaScript input.
      await scheduler.runOnce({ now: undefined }),
    ).toBe(1)
    await scheduler.stop()
  })

  it("treats a null options object as omitting now", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ReminderSchedulerActor.ref("null-options").arm({
      at: new Date(Date.now() - 1_000).toISOString(),
    })
    const scheduler = runtime.reminderScheduler()

    expect(
      await scheduler.runOnce(
        // @ts-expect-error Exercise invalid JavaScript input.
        null,
      ),
    ).toBe(1)
    await scheduler.stop()
  })

  it("returns 0 without validating now after shutdown is requested", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ReminderSchedulerActor.ref("stopping").arm({
      at: new Date(Date.now() - 1_000).toISOString(),
    })
    const scheduler = runtime.reminderScheduler()
    scheduler.requestShutdown()

    expect(
      await scheduler.runOnce({
        // @ts-expect-error A stopping scheduler ignores invalid input.
        now: null,
      }),
    ).toBe(0)
  })

  it("accepts a Date subclass now", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ReminderSchedulerActor.ref("subclass-now").arm({
      at: new Date(Date.now() - 1_000).toISOString(),
    })
    const scheduler = runtime.reminderScheduler()

    class CurrentDate extends Date {}
    expect(await scheduler.runOnce({ now: new CurrentDate() })).toBe(1)
    await scheduler.stop()
  })
})

function configuredRuntime(): SolidObjectsRuntime {
  return configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
  })
}
