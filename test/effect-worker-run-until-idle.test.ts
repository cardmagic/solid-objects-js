import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class EffectSource extends Actor {
  static override readonly actorType = "EffectSource"

  count = 0

  startWork(): void {
    this.count += 1
    this.emit("runEffect")
  }
}

type MaxEffectsCase = number | string | null

const INVALID_MAX_EFFECTS: readonly (readonly [string, MaxEffectsCase])[] = [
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

describe("EffectWorker#runUntilIdle", () => {
  it.each(INVALID_MAX_EFFECTS)(
    "rejects %s maxEffects and leaves queued effects unrun",
    async (_label, maxEffects) => {
      const activeRuntime = configuredRuntime()
      runtime = activeRuntime
      await activeRuntime.install()
      await queueEffects(activeRuntime, 2)
      const worker = activeRuntime.effectWorker()

      await expect(
        worker.runUntilIdle({
          // @ts-expect-error Exercise invalid JavaScript input.
          maxEffects,
        }),
      ).rejects.toThrow(new TypeError("maxEffects must be a positive safe integer"))

      expect(await activeRuntime.testing.drain({ roles: ["effects"] })).toBe(2)
      await worker.stop()
    },
  )

  it("limits processing to maxEffects when each effect is queued separately", async () => {
    const activeRuntime = configuredRuntime()
    runtime = activeRuntime
    await activeRuntime.install()
    await queueEffects(activeRuntime, 2)
    const worker = activeRuntime.effectWorker()

    expect(await worker.runUntilIdle({ maxEffects: 1 })).toBe(1)
    expect(await worker.runUntilIdle({ maxEffects: 1 })).toBe(1)
    await worker.stop()
  })

  it("drains queued effects when maxEffects is omitted or options are empty", async () => {
    const activeRuntime = configuredRuntime()
    runtime = activeRuntime
    await activeRuntime.install()
    await queueEffects(activeRuntime, 2)
    const worker = activeRuntime.effectWorker()

    expect(await worker.runUntilIdle()).toBe(2)
    await worker.stop()

    await queueEffects(activeRuntime, 2)
    const emptyOptionsWorker = activeRuntime.effectWorker()
    expect(await emptyOptionsWorker.runUntilIdle({})).toBe(2)
    await emptyOptionsWorker.stop()

    await queueEffects(activeRuntime, 2)
    const undefinedMaxEffectsWorker = activeRuntime.effectWorker()
    expect(
      // @ts-expect-error Exercise explicit undefined JavaScript input.
      await undefinedMaxEffectsWorker.runUntilIdle({ maxEffects: undefined }),
    ).toBe(2)
    await undefinedMaxEffectsWorker.stop()
  })

  it("treats null maxEffects like an omitted value", async () => {
    const activeRuntime = configuredRuntime()
    runtime = activeRuntime
    await activeRuntime.install()
    await queueEffects(activeRuntime, 2)
    const worker = activeRuntime.effectWorker()

    expect(
      await worker.runUntilIdle({
        // @ts-expect-error Exercise explicit null JavaScript input.
        maxEffects: null,
      }),
    ).toBe(2)
    await worker.stop()
  })
})

async function queueEffects(activeRuntime: SolidObjectsRuntime, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await activeRuntime.ref(EffectSource, `effect-${index}`).send.startWork()
  }
  expect(await activeRuntime.testing.drain({ roles: ["actors"] })).toBe(count)
}

function configuredRuntime(): SolidObjectsRuntime {
  const activeRuntime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
  })
  activeRuntime.registerEffect("runEffect", () => undefined)
  return activeRuntime
}
