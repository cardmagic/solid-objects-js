import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  increment(): number {
    this.count += 1
    return this.count
  }
}

type MaxTurnsCase = number | string | null

const INVALID_MAX_TURNS: readonly (readonly [string, MaxTurnsCase])[] = [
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

describe("Worker#runUntilIdle", () => {
  it.each(INVALID_MAX_TURNS)(
    "rejects %s maxTurns and leaves queued messages unrun",
    async (_label, maxTurns) => {
      const activeRuntime = configuredRuntime()
      runtime = activeRuntime
      await activeRuntime.install()
      await queueMessages(activeRuntime, 3)
      const worker = activeRuntime.worker()

      await expect(
        worker.runUntilIdle({
          // @ts-expect-error Exercise invalid JavaScript input.
          maxTurns,
        }),
      ).rejects.toThrow(new TypeError("maxTurns must be a positive safe integer"))

      expect(await activeRuntime.testing.drain({ roles: ["actors"] })).toBe(3)
      await worker.stop()
    },
  )

  it("limits processing to maxTurns when each message targets a different actor", async () => {
    const activeRuntime = configuredRuntime()
    runtime = activeRuntime
    await activeRuntime.install()
    await queueMessages(activeRuntime, 3)
    const worker = activeRuntime.worker()

    expect(await worker.runUntilIdle({ maxTurns: 1 })).toBe(1)
    expect(await worker.runUntilIdle({ maxTurns: 2 })).toBe(2)
    await worker.stop()
  })

  it("drains queued messages when maxTurns is omitted or options are empty", async () => {
    const activeRuntime = configuredRuntime()
    runtime = activeRuntime
    await activeRuntime.install()
    await queueMessages(activeRuntime, 3)
    const worker = activeRuntime.worker()

    expect(await worker.runUntilIdle()).toBe(3)
    await worker.stop()

    await queueMessages(activeRuntime, 3)
    const emptyOptionsWorker = activeRuntime.worker()
    expect(await emptyOptionsWorker.runUntilIdle({})).toBe(3)
    await emptyOptionsWorker.stop()

    await queueMessages(activeRuntime, 3)
    const undefinedMaxTurnsWorker = activeRuntime.worker()
    expect(
      // @ts-expect-error Exercise explicit undefined JavaScript input.
      await undefinedMaxTurnsWorker.runUntilIdle({ maxTurns: undefined }),
    ).toBe(3)
    await undefinedMaxTurnsWorker.stop()
  })

  it("treats null maxTurns like an omitted value", async () => {
    const activeRuntime = configuredRuntime()
    runtime = activeRuntime
    await activeRuntime.install()
    await queueMessages(activeRuntime, 3)
    const worker = activeRuntime.worker()

    expect(
      await worker.runUntilIdle({
        // @ts-expect-error Exercise explicit null JavaScript input.
        maxTurns: null,
      }),
    ).toBe(3)
    await worker.stop()
  })
})

async function queueMessages(activeRuntime: SolidObjectsRuntime, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await activeRuntime.ref(Counter, `counter-${index}`).send.increment()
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
