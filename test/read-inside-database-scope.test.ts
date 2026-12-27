import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { sqliteWasm, type SQLiteWasmDatabase } from "../src/database/sqlite-wasm.js"
import { SyncInsideTransaction } from "../src/errors.js"
import type { ActorReference, MessageReference } from "../src/reference.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  inc(): number {
    this.count += 1
    return this.count
  }
}

const READ_BOUND_MILLISECONDS = 500
const IDEMPOTENCY_KEY = "read-inside-database-scope"

type DatabaseScope = "transaction" | "connection"

interface ReadContext {
  runtime: SolidObjectsRuntime
  counter: ActorReference<Counter>
  message: MessageReference<number>
}

interface ReadCase {
  name: string
  read: (context: ReadContext) => Promise<unknown>
  details: (actorId: string) => { actorType: string; actorId: string; operation: string }
}

const readCases: readonly ReadCase[] = [
  {
    name: "reference.snapshot",
    read: ({ counter }) => counter.snapshot(),
    details: (actorId) => ({ actorType: "Counter", actorId, operation: "snapshot" }),
  },
  {
    name: "runtime.snapshotWithIncarnation",
    read: ({ runtime, counter }) => runtime.snapshotWithIncarnation(counter),
    details: (actorId) => ({
      actorType: "Counter",
      actorId,
      operation: "snapshotWithIncarnation",
    }),
  },
  {
    name: "runtime.findBy with a request id",
    read: ({ runtime, message }) => runtime.findBy({ requestId: message.requestId }),
    details: () => ({ actorType: "unknown", actorId: "", operation: "findBy" }),
  },
  {
    name: "reference.findBy with an idempotency key",
    read: ({ counter }) => counter.findBy({ idempotencyKey: IDEMPOTENCY_KEY }),
    details: (actorId) => ({ actorType: "Counter", actorId, operation: "findBy" }),
  },
  {
    name: "runtime.diagnostics",
    read: ({ runtime, counter }) => runtime.diagnostics(counter),
    details: (actorId) => ({ actorType: "Counter", actorId, operation: "diagnostics" }),
  },
  {
    name: "reference.diagnostics",
    read: ({ counter }) => counter.diagnostics(),
    details: (actorId) => ({ actorType: "Counter", actorId, operation: "diagnostics" }),
  },
  {
    name: "message.status",
    read: ({ message }) => message.status(),
    details: (actorId) => ({ actorType: "Counter", actorId, operation: "inc" }),
  },
  {
    name: "message.result",
    read: ({ message }) => message.result(),
    details: (actorId) => ({ actorType: "Counter", actorId, operation: "inc" }),
  },
  {
    name: "message.outcome",
    read: ({ message }) => message.outcome(),
    details: (actorId) => ({ actorType: "Counter", actorId, operation: "inc" }),
  },
  {
    name: "message.wait",
    read: ({ message }) => message.wait(),
    details: (actorId) => ({ actorType: "Counter", actorId, operation: "inc" }),
  },
  {
    name: "runtime.wait",
    read: ({ runtime, message }) => runtime.wait(message),
    details: (actorId) => ({ actorType: "Counter", actorId, operation: "inc" }),
  },
  {
    name: "runtime.reconciliation.outcomesFor",
    read: ({ runtime, message }) =>
      runtime.reconciliation.outcomesFor({ messageIds: [message.id] }),
    details: () => ({ actorType: "messages", actorId: "", operation: "outcomesFor" }),
  },
  {
    name: "runtime.messageOutcomesFor",
    read: ({ runtime, message }) => runtime.messageOutcomesFor({ messageIds: [message.id] }),
    details: () => ({ actorType: "messages", actorId: "", operation: "outcomesFor" }),
  },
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
  describe(`reads inside a sqlite ${scope} callback`, () => {
    it.each(readCases)(`rejects $name with SyncInsideTransaction`, async (testCase) => {
      const actorId = `sqlite-${scope}-read`
      const context = await scopeContext(actorId)

      await expectRejectedRead(context.runtime.settings.database, scope, testCase, context, actorId)
    })
  })
}

describe("reads inside a sqlite-wasm connection callback", () => {
  it.each(readCases)("rejects $name with SyncInsideTransaction", async (testCase) => {
    wasmDatabase = await sqliteWasm({ path: ":memory:" })
    const actorId = "wasm-connection-read"
    const context = await scopeContext(actorId, wasmDatabase)

    await expectRejectedRead(wasmDatabase, "connection", testCase, context, actorId)
  })
})

describe("read guards inside a sqlite transaction callback", () => {
  it("reject before asking authorization hooks", async () => {
    let authorizationCalls = 0
    const activeRuntime = configuredRuntime({
      authorizeMessage: () => {
        authorizationCalls += 1
        return true
      },
      authorizeQuery: () => {
        authorizationCalls += 1
        return true
      },
      authorizeAdministration: () => {
        authorizationCalls += 1
        return true
      },
    })
    runtime = activeRuntime
    await activeRuntime.install()
    const counter = Counter.ref("guard-before-authorization")
    const message = await counter.send.with({ idempotencyKey: IDEMPOTENCY_KEY }).inc()
    authorizationCalls = 0

    const caught: unknown[] = []
    await activeRuntime.settings.database.transaction(async () => {
      const reads: readonly (() => Promise<unknown>)[] = [
        () => counter.snapshot(),
        () => activeRuntime.diagnostics(counter),
        () => message.status(),
        () => activeRuntime.findBy({ requestId: message.requestId }),
        () => activeRuntime.reconciliation.outcomesFor({ messageIds: [message.id] }),
      ]
      for (const read of reads) {
        try {
          await settleWithinBound(read())
        } catch (raised) {
          caught.push(raised)
        }
      }
    })

    expect(caught).toHaveLength(5)
    for (const raised of caught) expect(raised).toBeInstanceOf(SyncInsideTransaction)
    expect(authorizationCalls).toBe(0)
  })
})

describe("reads outside a database callback", () => {
  it("resolves every guarded read after a transaction and a connection callback return", async () => {
    const actorId = "outside-database-scope"
    const context = await scopeContext(actorId)
    const { runtime: activeRuntime, counter, message } = context

    let callbacks = 0
    await activeRuntime.settings.database.transaction(async () => {
      callbacks += 1
    })
    await activeRuntime.settings.database.connection(async () => {
      callbacks += 1
    })
    expect(callbacks).toBe(2)

    await expect(counter.snapshot()).resolves.toEqual({ count: 0 })
    await expect(activeRuntime.snapshotWithIncarnation(counter)).resolves.toMatchObject({
      instanceId: expect.any(String),
      revision: expect.any(String),
      createdAtMs: expect.any(Number),
    })
    await expect(activeRuntime.findBy({ requestId: message.requestId })).resolves.toMatchObject({
      id: message.id,
    })
    await expect(counter.findBy({ idempotencyKey: IDEMPOTENCY_KEY })).resolves.toMatchObject({
      id: message.id,
    })
    await expect(activeRuntime.diagnostics(counter)).resolves.toMatchObject({
      actorType: Counter.actorType,
      actorId,
    })
    await expect(counter.diagnostics()).resolves.toMatchObject({
      actorType: Counter.actorType,
      actorId,
    })
    await expect(message.status()).resolves.toBe("ready")
    await expect(message.result()).resolves.toBeUndefined()
    await expect(message.outcome()).resolves.toMatchObject({ status: "ready" })
    await expect(
      activeRuntime.reconciliation.outcomesFor({ messageIds: [message.id] }),
    ).resolves.toMatchObject({ [message.id]: { status: "ready" } })
    await expect(
      activeRuntime.messageOutcomesFor({ messageIds: [message.id] }),
    ).resolves.toMatchObject({ [message.id]: { status: "ready" } })
  })

  it("resolves message.wait() and runtime.wait() outside a callback", async () => {
    const context = await scopeContext("outside-database-wait")
    const { runtime: activeRuntime, message } = context

    await activeRuntime.testing.drain({ roles: ["actors"] })
    await expect(message.wait()).resolves.toBe(1)
    await expect(activeRuntime.wait(message)).resolves.toBe(1)
  })

  it("allows reads from detached work created inside a connection after it returns", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("detached-database-read")
    let detachedRead: Promise<unknown> | undefined

    await runtime.settings.database.connection(async () => {
      detachedRead = new Promise((resolve, reject) => {
        setTimeout(() => {
          counter.snapshot().then(resolve, reject)
        }, 0)
      })
    })

    await expect(detachedRead).resolves.toEqual({ count: 0 })
  })
})

async function expectRejectedRead(
  database: SolidObjectsRuntime["settings"]["database"],
  scope: DatabaseScope,
  testCase: ReadCase,
  context: ReadContext,
  actorId: string,
): Promise<void> {
  const inside = async (): Promise<unknown> => {
    try {
      await settleWithinBound(testCase.read(context))
    } catch (raised) {
      return raised
    }
    throw new Error(`expected ${testCase.name} to fail inside the ${scope} callback`)
  }
  const error = await (scope === "transaction"
    ? database.transaction(() => inside())
    : database.connection(() => inside()))

  expect(error).toBeInstanceOf(SyncInsideTransaction)
  expect(error).toMatchObject({ details: testCase.details(actorId) })
}

async function scopeContext(actorId: string, database?: SQLiteWasmDatabase): Promise<ReadContext> {
  const activeRuntime = database ? configuredRuntime({ database }) : configuredRuntime()
  runtime = activeRuntime
  await activeRuntime.install()
  const counter = Counter.ref(actorId)
  const message = await counter.send.with({ idempotencyKey: IDEMPOTENCY_KEY }).inc()
  return { runtime: activeRuntime, counter, message }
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
                `read did not settle within ${READ_BOUND_MILLISECONDS}ms; it is waiting for the database access held by the open callback`,
              ),
            ),
          READ_BOUND_MILLISECONDS,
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
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    maxAttempts: 2,
    ...overrides,
  })
}
