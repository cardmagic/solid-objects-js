import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import type { RunDueRemindersOptions } from "../src/test-helper.js"

class HelperActor extends Actor {
  static override readonly actorType = "HelperActor"

  count = 0

  increment(): void {
    this.count += 1
  }

  startWork(): void {
    this.count += 1
    this.schedule({ at: new Date(Date.now() - 1_000) }).finishWork!()
    this.emit("recordHelperEffect")
  }

  startFutureWork({ runAt }: { runAt: string }): void {
    this.schedule({ at: new Date(runAt) }).finishWork!()
  }

  finishWork(): void {
    this.count += 1
  }

  override observables(): Record<string, unknown> {
    return { count: this.count }
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("public test helper", () => {
  it("drains selected runtime roles deterministically", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const message = await HelperActor.ref("queued").send.increment()

    expect(await runtime.testing.drain({ roles: ["actors"] })).toBe(1)
    expect(await message.status()).toBe("completed")
  })

  it("drains reminders, actors, effects, callbacks, and broadcasts", async () => {
    const effects: string[] = []
    const broadcasts: string[] = []
    runtime = configuredRuntime({
      broadcast: async ({ actorId }) => {
        broadcasts.push(actorId)
      },
    })
    runtime.registerEffect("recordHelperEffect", async (_arguments, context) => {
      effects.push(context.sourceMessageId)
    })
    await runtime.install()
    const message = await HelperActor.ref("workflow").send.startWork()

    expect(await runtime.testing.drain()).toBeGreaterThanOrEqual(4)
    expect(await HelperActor.ref("workflow").count).toBe(2)
    expect(effects).toEqual([message.id])
    expect(broadcasts.length).toBeGreaterThanOrEqual(2)
  })

  it("runs reminders due by an explicit test time", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const runAt = new Date(Date.now() + 5 * 60_000)
    const actor = HelperActor.ref("future-work")
    await actor.startFutureWork({ runAt: runAt.toISOString() })

    expect(await runtime.testing.drain()).toBe(0)
    expect(await actor.count).toBe(0)
    expect(await runtime.testing.runDueReminders({ now: new Date(runAt.getTime() - 1) })).toBe(0)

    expect(await runtime.testing.runDueReminders({ now: runAt })).toBe(1)
    expect(await runtime.testing.drain({ roles: ["actors"] })).toBe(1)
    expect(await actor.count).toBe(1)
  })

  it("rejects a missing or non-Date reminder test time", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const runAt = new Date(Date.now() + 5 * 60_000)
    const actor = HelperActor.ref("invalid-time")
    await actor.startFutureWork({ runAt: runAt.toISOString() })

    const invalidOptions = [
      { now: "2031-01-01" },
      { now: 1924992000000 },
      { now: null },
      { now: { getTime: () => 1924992000000 } },
      { now: Object.create(Date.prototype) },
      { now: new Date(Number.NaN) },
      undefined,
      null,
    ]
    for (const options of invalidOptions) {
      await expect(
        runtime.testing.runDueReminders(options as unknown as RunDueRemindersOptions),
      ).rejects.toThrow(new TypeError("reminder test time must be a valid date"))
    }

    class TestDate extends Date {}
    expect(await runtime.testing.runDueReminders({ now: new TestDate(runAt.getTime()) })).toBe(1)
    expect(await runtime.testing.drain({ roles: ["actors"] })).toBe(1)
    expect(await actor.count).toBe(1)
  })

  it("resets every runtime table and replaces the caller worker", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await HelperActor.ref("before").increment()
    await runtime.settings.database.connection((connection) =>
      connection.run("PRAGMA foreign_keys = OFF"),
    )

    await runtime.testing.reset()
    await runtime.settings.database.connection((connection) =>
      connection.run("PRAGMA foreign_keys = ON"),
    )

    const counts = await runtime.settings.database.connection(async (connection) => {
      const tables = [
        "dead_letters",
        "claimed_messages",
        "ready_messages",
        "broadcasts",
        "effects",
        "reminders",
        "messages",
        "instances",
        "processes",
      ]
      return Promise.all(
        tables.map(async (table) => {
          const row = await connection.get<{ count: number | bigint }>(
            `SELECT COUNT(*) AS count FROM ${runtime?.repository.table(table)}`,
          )
          return Number(row?.count)
        }),
      )
    })
    expect(counts).toEqual(Array.from({ length: 9 }, () => 0))
    expect(await HelperActor.ref("after").increment()).toBeNull()
  })

  it("rejects unknown roles", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await expect(runtime.testing.drain({ roles: ["unknown" as "actors"] })).rejects.toThrow(
      "unknown test helper role",
    )
  })
})

function configuredRuntime(
  options: { broadcast?: (event: { actorId: string }) => Promise<void> } = {},
): SolidObjectsRuntime {
  return configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    ...(options.broadcast === undefined ? {} : { broadcast: options.broadcast }),
  })
}
