import { afterEach, describe, expect, it } from "vitest"
import { Actor, broadcastValue } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class BroadcastCounter extends Actor {
  static override readonly actorType = "BroadcastCounter"

  count = 0

  increment(): void {
    this.count += 1
  }

  override observables(): Record<string, unknown> {
    return { count: broadcastValue(this.count) }
  }
}

type MaxBroadcastsCase = number | string | null

const INVALID_MAX_BROADCASTS: readonly (readonly [string, MaxBroadcastsCase])[] = [
  ["zero", 0],
  ["a negative number", -1],
  ["a fractional number", 1.5],
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["a number above the safe integer range", Number.MAX_SAFE_INTEGER + 1],
  ["a string", "3"],
]

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("BroadcastWorker#runUntilIdle", () => {
  it.each(INVALID_MAX_BROADCASTS)(
    "rejects %s maxBroadcasts and leaves queued broadcasts pending",
    async (_label, maxBroadcasts) => {
      const activeRuntime = configuredRuntime()
      runtime = activeRuntime
      await activeRuntime.install()
      await queueBroadcasts(activeRuntime, 3)
      const worker = activeRuntime.broadcastWorker()

      await expect(
        worker.runUntilIdle({
          // @ts-expect-error Exercise invalid JavaScript input.
          maxBroadcasts,
        }),
      ).rejects.toThrow(new TypeError("maxBroadcasts must be a positive safe integer"))

      expect(await pendingBroadcastCount(activeRuntime)).toBe(3)
      expect(await worker.runUntilIdle()).toBe(3)
      expect(await pendingBroadcastCount(activeRuntime)).toBe(0)
      await worker.stop()
    },
  )

  it("limits processing to maxBroadcasts when each broadcast is queued separately", async () => {
    const activeRuntime = configuredRuntime()
    runtime = activeRuntime
    await activeRuntime.install()
    await queueBroadcasts(activeRuntime, 3)
    const worker = activeRuntime.broadcastWorker()

    expect(await worker.runUntilIdle({ maxBroadcasts: 1 })).toBe(1)
    expect(await pendingBroadcastCount(activeRuntime)).toBe(2)
    expect(await worker.runUntilIdle({ maxBroadcasts: 2 })).toBe(2)
    await worker.stop()
  })

  it("drains queued broadcasts when maxBroadcasts is omitted or options are empty", async () => {
    const activeRuntime = configuredRuntime()
    runtime = activeRuntime
    await activeRuntime.install()
    await queueBroadcasts(activeRuntime, 3)
    const worker = activeRuntime.broadcastWorker()

    expect(await worker.runUntilIdle()).toBe(3)
    await worker.stop()

    await queueBroadcasts(activeRuntime, 3)
    const emptyOptionsWorker = activeRuntime.broadcastWorker()
    expect(await emptyOptionsWorker.runUntilIdle({})).toBe(3)
    await emptyOptionsWorker.stop()

    await queueBroadcasts(activeRuntime, 3)
    const undefinedMaxBroadcastsWorker = activeRuntime.broadcastWorker()
    expect(
      // @ts-expect-error Exercise explicit undefined JavaScript input.
      await undefinedMaxBroadcastsWorker.runUntilIdle({ maxBroadcasts: undefined }),
    ).toBe(3)
    await undefinedMaxBroadcastsWorker.stop()
  })

  it("treats null maxBroadcasts like an omitted value", async () => {
    const activeRuntime = configuredRuntime()
    runtime = activeRuntime
    await activeRuntime.install()
    await queueBroadcasts(activeRuntime, 3)
    const worker = activeRuntime.broadcastWorker()

    expect(
      await worker.runUntilIdle({
        // @ts-expect-error Exercise explicit null JavaScript input.
        maxBroadcasts: null,
      }),
    ).toBe(3)
    await worker.stop()
  })
})

async function queueBroadcasts(activeRuntime: SolidObjectsRuntime, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await activeRuntime.ref(BroadcastCounter, `broadcast-${index}`).send.increment()
  }
  expect(await activeRuntime.testing.drain({ roles: ["actors"] })).toBe(count)
}

async function pendingBroadcastCount(activeRuntime: SolidObjectsRuntime): Promise<number> {
  return activeRuntime.settings.database.connection(async (connection) => {
    const row = await connection.get<{ count: number | bigint }>(
      `SELECT COUNT(*) AS count FROM ${activeRuntime.repository.table("broadcasts")} WHERE status = 'pending'`,
    )
    return Number(row?.count)
  })
}

function configuredRuntime(): SolidObjectsRuntime {
  return configure({
    database: sqlite({ path: ":memory:" }),
    broadcast: async () => undefined,
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
  })
}
