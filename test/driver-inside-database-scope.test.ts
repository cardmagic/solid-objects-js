import { afterEach, describe, expect, it } from "vitest"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { sqliteWasm, type SQLiteWasmDatabase } from "../src/database/sqlite-wasm.js"
import { SyncInsideTransaction } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

const DRIVER_BOUND_MILLISECONDS = 500

type DatabaseScope = "transaction" | "connection"
type DriverCall = () => Promise<unknown>

interface DriverCase {
  name: string
  /** Runs outside the callback and returns the driver call exercised inside it. */
  arrange: (runtime: SolidObjectsRuntime) => DriverCall | Promise<DriverCall>
  result: number | undefined
  details: { actorType: string; actorId: string; operation: string }
}

function stopCase(
  name: string,
  worker: (runtime: SolidObjectsRuntime) => {
    runOnce: () => Promise<number>
    stop: () => Promise<void>
  },
  actorType: string,
): DriverCase {
  return {
    name,
    arrange: async (runtime) => {
      const activeWorker = worker(runtime)
      await activeWorker.runOnce()
      return () => activeWorker.stop()
    },
    result: undefined,
    details: { actorType, actorId: "", operation: "stop" },
  }
}

const driverCases: readonly DriverCase[] = [
  {
    name: "runtime.testing.drain",
    arrange: (runtime) => () => runtime.testing.drain(),
    result: 0,
    details: { actorType: "testing", actorId: "", operation: "drain" },
  },
  {
    name: "runtime.testing.runDueReminders",
    arrange: (runtime) => () => runtime.testing.runDueReminders({ now: new Date() }),
    result: 0,
    details: { actorType: "testing", actorId: "", operation: "runDueReminders" },
  },
  {
    name: "runtime.worker().runOnce",
    arrange: (runtime) => () => runtime.worker().runOnce(),
    result: 0,
    details: { actorType: "worker", actorId: "", operation: "runOnce" },
  },
  {
    name: "runtime.worker().runUntilIdle",
    arrange: (runtime) => () => runtime.worker().runUntilIdle(),
    result: 0,
    details: { actorType: "worker", actorId: "", operation: "runUntilIdle" },
  },
  {
    name: "runtime.worker().run",
    arrange: (runtime) => () => runtime.worker().run(abortedSignal()),
    result: undefined,
    details: { actorType: "worker", actorId: "", operation: "run" },
  },
  stopCase("runtime.worker().stop", (runtime) => runtime.worker(), "worker"),
  {
    name: "runtime.effectWorker().runOnce",
    arrange: (runtime) => () => runtime.effectWorker().runOnce(),
    result: 0,
    details: { actorType: "effect_worker", actorId: "", operation: "runOnce" },
  },
  {
    name: "runtime.effectWorker().runUntilIdle",
    arrange: (runtime) => () => runtime.effectWorker().runUntilIdle(),
    result: 0,
    details: { actorType: "effect_worker", actorId: "", operation: "runUntilIdle" },
  },
  {
    name: "runtime.effectWorker().run",
    arrange: (runtime) => () => runtime.effectWorker().run(abortedSignal()),
    result: undefined,
    details: { actorType: "effect_worker", actorId: "", operation: "run" },
  },
  stopCase("runtime.effectWorker().stop", (runtime) => runtime.effectWorker(), "effect_worker"),
  {
    name: "runtime.broadcastWorker().runOnce",
    arrange: (runtime) => () => runtime.broadcastWorker().runOnce(),
    result: 0,
    details: { actorType: "broadcast_worker", actorId: "", operation: "runOnce" },
  },
  {
    name: "runtime.broadcastWorker().runUntilIdle",
    arrange: (runtime) => () => runtime.broadcastWorker().runUntilIdle(),
    result: 0,
    details: { actorType: "broadcast_worker", actorId: "", operation: "runUntilIdle" },
  },
  {
    name: "runtime.broadcastWorker().run",
    arrange: (runtime) => () => runtime.broadcastWorker().run(abortedSignal()),
    result: undefined,
    details: { actorType: "broadcast_worker", actorId: "", operation: "run" },
  },
  stopCase(
    "runtime.broadcastWorker().stop",
    (runtime) => runtime.broadcastWorker(),
    "broadcast_worker",
  ),
  {
    name: "runtime.reminderScheduler().runOnce",
    arrange: (runtime) => () => runtime.reminderScheduler().runOnce(),
    result: 0,
    details: { actorType: "reminder_scheduler", actorId: "", operation: "runOnce" },
  },
  {
    name: "runtime.reminderScheduler().runUntilIdle",
    arrange: (runtime) => () => runtime.reminderScheduler().runUntilIdle(),
    result: 0,
    details: { actorType: "reminder_scheduler", actorId: "", operation: "runUntilIdle" },
  },
  {
    name: "runtime.reminderScheduler().run",
    arrange: (runtime) => () => runtime.reminderScheduler().run(abortedSignal()),
    result: undefined,
    details: { actorType: "reminder_scheduler", actorId: "", operation: "run" },
  },
  stopCase(
    "runtime.reminderScheduler().stop",
    (runtime) => runtime.reminderScheduler(),
    "reminder_scheduler",
  ),
]

let runtime: SolidObjectsRuntime | undefined
let wasmDatabase: SQLiteWasmDatabase | undefined

afterEach(async () => {
  try {
    await runtime?.close()
    await wasmDatabase?.close()
  } finally {
    runtime = undefined
    wasmDatabase = undefined
  }
})

for (const scope of ["transaction", "connection"] as const) {
  describe(`driver calls inside a sqlite ${scope} callback`, () => {
    it.each(driverCases)(`rejects $name with SyncInsideTransaction`, async (testCase) => {
      const activeRuntime = await guardRuntime()
      const driverCall = await arrangeDriverCall(testCase, activeRuntime)
      await expectRejectedDriver(activeRuntime.settings.database, scope, testCase, driverCall)
    })
  })
}

for (const scope of ["transaction", "connection"] as const) {
  describe(`driver calls inside a sqlite-wasm ${scope} callback`, () => {
    it.each(driverCases)(`rejects $name with SyncInsideTransaction`, async (testCase) => {
      wasmDatabase = await sqliteWasm({ path: ":memory:" })
      const activeRuntime = await guardRuntime(wasmDatabase)
      const driverCall = await arrangeDriverCall(testCase, activeRuntime)
      await expectRejectedDriver(wasmDatabase, scope, testCase, driverCall)
    })
  })
}

describe("driver calls outside a database callback", () => {
  it("succeeds after a transaction and a connection callback return", async () => {
    const activeRuntime = await guardRuntime()
    let callbacks = 0
    await activeRuntime.settings.database.transaction(async () => {
      callbacks += 1
    })
    await activeRuntime.settings.database.connection(async () => {
      callbacks += 1
    })
    expect(callbacks).toBe(2)

    await exerciseDrivers(activeRuntime)
  })

  it("succeeds from detached work created inside a connection after it returns", async () => {
    const activeRuntime = await guardRuntime()
    let detachedWork: Promise<void> | undefined

    await activeRuntime.settings.database.connection(async () => {
      detachedWork = new Promise((resolve, reject) => {
        setTimeout(() => {
          exerciseDrivers(activeRuntime).then(resolve, reject)
        }, 0)
      })
    })

    await expect(detachedWork).resolves.toBeUndefined()
  })
})

async function exerciseDrivers(activeRuntime: SolidObjectsRuntime): Promise<void> {
  for (const testCase of driverCases) {
    const driverCall = await arrangeDriverCall(testCase, activeRuntime)
    await expect(driverCall()).resolves.toBe(testCase.result)
  }
}

async function arrangeDriverCall(
  testCase: DriverCase,
  activeRuntime: SolidObjectsRuntime,
): Promise<DriverCall> {
  const arranged = testCase.arrange(activeRuntime)
  return typeof arranged === "function" ? arranged : await arranged
}

async function expectRejectedDriver(
  database: SolidObjectsRuntime["settings"]["database"],
  scope: DatabaseScope,
  testCase: DriverCase,
  driverCall: DriverCall,
): Promise<void> {
  const inside = async (): Promise<unknown> => {
    try {
      await settleWithinBound(driverCall())
    } catch (raised) {
      return raised
    }
    throw new Error(`expected ${testCase.name} to fail inside the ${scope} callback`)
  }
  const error = await (scope === "transaction"
    ? database.transaction(() => inside())
    : database.connection(() => inside()))

  expect(error).toBeInstanceOf(SyncInsideTransaction)
  expect(error).toMatchObject({ details: testCase.details })
}

async function guardRuntime(database?: SQLiteWasmDatabase): Promise<SolidObjectsRuntime> {
  const activeRuntime = database ? configuredRuntime({ database }) : configuredRuntime()
  runtime = activeRuntime
  await activeRuntime.install()
  return activeRuntime
}

function abortedSignal(): AbortSignal {
  const controller = new AbortController()
  controller.abort()
  return controller.signal
}

async function settleWithinBound<Value>(pending: Promise<Value>): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `driver call did not settle within ${DRIVER_BOUND_MILLISECONDS}ms; it is waiting for the database access held by the open callback`,
              ),
            ),
          DRIVER_BOUND_MILLISECONDS,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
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
    authorizeSubscription: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    maxAttempts: 1,
    retryDelayMilliseconds: () => 0,
    broadcast: async () => {},
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  })
}
