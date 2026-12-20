import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class ReminderCounter extends Actor {
  static override readonly actorType = "ReminderCounter"

  count = 0

  arm({ at }: { at: string }): void {
    this.schedule({ at: new Date(at) }).increment()
  }

  increment(): void {
    this.count += 1
  }
}

type MaxRemindersCase = number | string | null

const INVALID_MAX_REMINDERS: readonly (readonly [string, MaxRemindersCase])[] = [
  ["zero", 0],
  ["a negative number", -1],
  ["a fractional number", 1.5],
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["a number above the safe integer range", Number.MAX_SAFE_INTEGER + 1],
  ["a string", "3"],
]

let runtime: SolidObjectsRuntime | undefined
let nextReminderActorId = 0

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("ReminderScheduler#runUntilIdle", () => {
  it.each(INVALID_MAX_REMINDERS)(
    "rejects %s maxReminders and leaves due reminders unrun",
    async (_label, maxReminders) => {
      const activeRuntime = configuredRuntime()
      runtime = activeRuntime
      await activeRuntime.install()
      await queueDueReminders(activeRuntime, 3)
      const scheduler = activeRuntime.reminderScheduler()

      await expect(
        scheduler.runUntilIdle({
          // @ts-expect-error Exercise invalid JavaScript input.
          maxReminders,
        }),
      ).rejects.toThrow(new TypeError("maxReminders must be a positive safe integer"))

      expect(await scheduler.runUntilIdle()).toBe(3)
      await scheduler.stop()
    },
  )

  it("limits processing to maxReminders", async () => {
    const activeRuntime = configuredRuntime()
    runtime = activeRuntime
    await activeRuntime.install()
    await queueDueReminders(activeRuntime, 3)
    const scheduler = activeRuntime.reminderScheduler()

    expect(await scheduler.runUntilIdle({ maxReminders: 1 })).toBe(1)
    expect(await scheduler.runUntilIdle({ maxReminders: 2 })).toBe(2)
    await scheduler.stop()
  })

  it("drains due reminders when maxReminders is omitted or options are empty", async () => {
    const activeRuntime = configuredRuntime()
    runtime = activeRuntime
    await activeRuntime.install()
    await queueDueReminders(activeRuntime, 3)
    const scheduler = activeRuntime.reminderScheduler()

    expect(await scheduler.runUntilIdle()).toBe(3)
    await scheduler.stop()

    await queueDueReminders(activeRuntime, 3)
    const emptyOptionsScheduler = activeRuntime.reminderScheduler()
    expect(await emptyOptionsScheduler.runUntilIdle({})).toBe(3)
    await emptyOptionsScheduler.stop()

    await queueDueReminders(activeRuntime, 3)
    const undefinedMaxRemindersScheduler = activeRuntime.reminderScheduler()
    expect(
      // @ts-expect-error Exercise explicit undefined JavaScript input.
      await undefinedMaxRemindersScheduler.runUntilIdle({ maxReminders: undefined }),
    ).toBe(3)
    await undefinedMaxRemindersScheduler.stop()
  })

  it("treats null maxReminders like an omitted value", async () => {
    const activeRuntime = configuredRuntime()
    runtime = activeRuntime
    await activeRuntime.install()
    await queueDueReminders(activeRuntime, 3)
    const scheduler = activeRuntime.reminderScheduler()

    expect(
      await scheduler.runUntilIdle({
        // @ts-expect-error Exercise explicit null JavaScript input.
        maxReminders: null,
      }),
    ).toBe(3)
    await scheduler.stop()
  })
})

async function queueDueReminders(activeRuntime: SolidObjectsRuntime, count: number): Promise<void> {
  const at = new Date(Date.now() - 1_000).toISOString()
  for (let index = 0; index < count; index += 1) {
    nextReminderActorId += 1
    await activeRuntime.ref(ReminderCounter, `reminder-${nextReminderActorId}`).arm({ at })
  }
}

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
