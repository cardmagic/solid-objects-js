import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { sqliteWasm, type SQLiteWasmDatabase } from "../src/database/sqlite-wasm.js"
import { SyncInsideTransaction } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  get current(): number {
    return this.count
  }

  inc(): number {
    this.count += 1
    return this.count
  }
}

const CALL_BOUND_MILLISECONDS = 500

let runtime: SolidObjectsRuntime | undefined
let wasmDatabase: SQLiteWasmDatabase | undefined

afterEach(async () => {
  try {
    await runtime?.close()
  } finally {
    runtime = undefined
    wasmDatabase = undefined
  }
})

describe("direct synchronous call inside a database connection callback", () => {
  it("rejects a direct call inside its database connection before enqueue", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("direct-connection-call")

    const error = await runtime.settings.database.connection(async () => {
      try {
        await settleWithinBound(counter.inc())
      } catch (raised) {
        return raised
      }
      throw new Error("expected direct call to fail")
    })

    expect(error).toBeInstanceOf(SyncInsideTransaction)
    expect(error).toMatchObject({
      message:
        'cannot invoke Counter("direct-connection-call").inc inside a Solid Objects database transaction or connection callback',
      details: {
        actorType: Counter.actorType,
        actorId: "direct-connection-call",
        operation: "inc",
      },
    })
    expect(await messageIds(runtime)).toEqual([])
  })

  it("rejects a direct query inside its database connection before enqueue", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("direct-connection-query")

    const error = await runtime.settings.database.connection(async () => {
      try {
        await settleWithinBound(counter.current)
      } catch (raised) {
        return raised
      }
      throw new Error("expected direct query to fail")
    })

    expect(error).toBeInstanceOf(SyncInsideTransaction)
    expect(error).toMatchObject({
      details: {
        actorType: Counter.actorType,
        actorId: "direct-connection-query",
        operation: "current",
      },
    })
    expect(await messageIds(runtime)).toEqual([])
  })

  it("keeps the connection scope active across an await inside the callback", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("awaited-connection-call")

    const error = await runtime.settings.database.connection(async (connection) => {
      await connection.all("SELECT 1 AS one")
      try {
        await settleWithinBound(counter.inc())
      } catch (raised) {
        return raised
      }
      throw new Error("expected direct call to fail")
    })

    expect(error).toBeInstanceOf(SyncInsideTransaction)
    expect(error).toMatchObject({
      details: {
        actorType: Counter.actorType,
        actorId: "awaited-connection-call",
        operation: "inc",
      },
    })
    expect(await messageIds(runtime)).toEqual([])
  })

  it("allows direct calls outside any database callback", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("direct-outside-scope")

    await expect(counter.inc()).resolves.toBe(1)
    await expect(counter.current).resolves.toBe(1)
  })

  it("allows direct calls from detached work created inside a connection after it returns", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("detached-connection-call")
    let detachedCall: Promise<unknown> | undefined

    await runtime.settings.database.connection(async () => {
      detachedCall = new Promise((resolve, reject) => {
        setTimeout(() => {
          counter.inc().then(resolve, reject)
        }, 0)
      })
    })

    await expect(detachedCall).resolves.toBeDefined()
  })

  it("rejects a direct call inside a sqlite-wasm connection callback", async () => {
    wasmDatabase = await sqliteWasm({ path: ":memory:" })
    runtime = configuredRuntime({ database: wasmDatabase })
    await runtime.install()
    const counter = Counter.ref("wasm-connection-call")

    const error = await wasmDatabase.connection(async () => {
      try {
        await settleWithinBound(counter.inc())
      } catch (raised) {
        return raised
      }
      throw new Error("expected direct call to fail")
    })

    expect(error).toBeInstanceOf(SyncInsideTransaction)
    expect(error).toMatchObject({
      details: {
        actorType: Counter.actorType,
        actorId: "wasm-connection-call",
        operation: "inc",
      },
    })
    expect(await messageIds(runtime)).toEqual([])
  })
})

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
                `direct call did not settle within ${CALL_BOUND_MILLISECONDS}ms; it is waiting for the access slot held by the open database connection`,
              ),
            ),
          CALL_BOUND_MILLISECONDS,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function messageIds(activeRuntime: SolidObjectsRuntime): Promise<unknown[]> {
  return activeRuntime.settings.database.connection((connection) =>
    connection.all(`SELECT id FROM ${activeRuntime.repository.table("messages")}`),
  )
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  return configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    maxAttempts: 2,
    ...overrides,
  })
}
