import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { guardApplicationDatabase } from "../src/application-database.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { sqliteWasm, type SQLiteWasmDatabase } from "../src/database/sqlite-wasm.js"
import {
  sharedSqliteWasm,
  type SharedSQLiteWasmDatabase,
} from "../src/database/shared-sqlite-wasm.js"
import { SyncInsideTransaction } from "../src/errors.js"
import { configure, createRuntime, type SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  inc(): number {
    this.count += 1
    return this.count
  }
}

const SEND_BOUND_MILLISECONDS = 500

let runtime: SolidObjectsRuntime | undefined
let wasmDatabase: SQLiteWasmDatabase | undefined
const sharedRuntimes: SolidObjectsRuntime[] = []
const sharedDatabases: SharedSQLiteWasmDatabase[] = []

afterEach(async () => {
  try {
    for (const active of [...sharedRuntimes].reverse()) await active.close()
    for (const database of [...sharedDatabases].reverse()) await database.close()
  } finally {
    sharedRuntimes.length = 0
    sharedDatabases.length = 0
    await runtime?.close()
    runtime = undefined
    wasmDatabase = undefined
  }
})

describe("async send inside a database connection callback", () => {
  it("rejects reference.send inside its database connection before enqueue", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("ambient-connection-send")

    const error = await runtime.settings.database.connection(async () => {
      try {
        await settleWithinBound(counter.send.inc())
      } catch (raised) {
        return raised
      }
      throw new Error("expected send to fail")
    })

    expect(error).toBeInstanceOf(SyncInsideTransaction)
    expect(error).toMatchObject({
      details: {
        actorType: Counter.actorType,
        actorId: "ambient-connection-send",
        operation: "inc",
      },
    })
    expect(await messageIds(runtime)).toEqual([])
  })

  it("rejects send.with inside its database connection before enqueue", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("ambient-connection-keyed-send")

    const error = await runtime.settings.database.connection(async () => {
      try {
        await settleWithinBound(counter.send.with({ idempotencyKey: "inside-connection" }).inc())
      } catch (raised) {
        return raised
      }
      throw new Error("expected keyed send to fail")
    })

    expect(error).toBeInstanceOf(SyncInsideTransaction)
    expect(error).toMatchObject({
      details: {
        actorType: Counter.actorType,
        actorId: "ambient-connection-keyed-send",
        operation: "inc",
      },
    })
    expect(await messageIds(runtime)).toEqual([])
  })

  it("allows sends from detached work created inside a connection after it returns", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("detached-connection-send")
    let detachedSend: Promise<unknown> | undefined

    await runtime.settings.database.connection(async () => {
      detachedSend = new Promise((resolve, reject) => {
        setTimeout(() => {
          counter.send.inc().then(resolve, reject)
        }, 0)
      })
    })

    await expect(detachedSend).resolves.toBeDefined()
    expect(await messageIds(runtime)).toHaveLength(1)
  })

  it("keeps the connection scope active across an await inside the callback", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("awaited-connection-send")

    const error = await runtime.settings.database.connection(async (connection) => {
      await connection.all("SELECT 1 AS one")
      try {
        await settleWithinBound(counter.send.inc())
      } catch (raised) {
        return raised
      }
      throw new Error("expected send to fail")
    })

    expect(error).toBeInstanceOf(SyncInsideTransaction)
    expect(error).toMatchObject({
      details: {
        actorType: Counter.actorType,
        actorId: "awaited-connection-send",
        operation: "inc",
      },
    })
    expect(await messageIds(runtime)).toEqual([])
  })

  it("clears the connection scope when the callback throws", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const database = runtime.settings.database
    const counter = Counter.ref("throwing-connection-send")
    expect(database.connectionActive?.()).toBe(false)

    await expect(
      database.connection(async () => {
        expect(database.connectionActive?.()).toBe(true)
        throw new Error("connection callback failed")
      }),
    ).rejects.toThrow("connection callback failed")

    expect(database.connectionActive?.()).toBe(false)
    await expect(counter.send.inc()).resolves.toBeDefined()
    expect(await messageIds(runtime)).toHaveLength(1)
  })

  it("reports connectionActive through the guarded application facade", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const database = guardApplicationDatabase(runtime.settings.database)

    const inside = await database.connection(async () => database.connectionActive?.())

    expect(inside).toBe(true)
    expect(database.connectionActive?.()).toBe(false)
  })

  it("rejects reference.send inside a sqlite-wasm connection callback", async () => {
    wasmDatabase = await sqliteWasm({ path: ":memory:" })
    runtime = configuredRuntime({ database: wasmDatabase })
    await runtime.install()
    const counter = Counter.ref("wasm-connection-send")

    const error = await wasmDatabase.connection(async () => {
      try {
        await settleWithinBound(counter.send.inc())
      } catch (raised) {
        return raised
      }
      throw new Error("expected send to fail")
    })

    expect(error).toBeInstanceOf(SyncInsideTransaction)
    expect(error).toMatchObject({
      details: {
        actorType: Counter.actorType,
        actorId: "wasm-connection-send",
        operation: "inc",
      },
    })
    expect(await messageIds(runtime)).toEqual([])
  })

  it.skipIf(!globalThis.navigator?.locks)(
    "rejects reference.send inside shared sqlite-wasm connection callbacks",
    async () => {
      const name = `send-inside-connection-${crypto.randomUUID()}`
      const holder = sharedSqliteWasm({ path: ":memory:", name })
      const remote = sharedSqliteWasm({ path: ":memory:", name })
      sharedDatabases.push(holder, remote)
      const settings = {
        authorizeMessage: () => true,
        authorizeQuery: () => true,
        authorizeDestroy: () => true,
        pollingIntervalMilliseconds: 1,
        syncPollingIntervalMilliseconds: 1,
      }
      const holderRuntime = createRuntime({ database: holder, ...settings })
      const remoteRuntime = createRuntime({ database: remote, ...settings })
      sharedRuntimes.push(holderRuntime, remoteRuntime)
      await holderRuntime.install()
      await remoteRuntime.install()

      for (const [database, activeRuntime, actorId] of [
        [holder, holderRuntime, "shared-holder-send"],
        [remote, remoteRuntime, "shared-remote-send"],
      ] as const) {
        const counter = activeRuntime.ref(Counter, actorId)
        const error = await database.connection(async (connection) => {
          expect(database.connectionActive?.()).toBe(true)
          await connection.all("SELECT 1 AS one")
          try {
            await settleWithinBound(counter.send.inc())
          } catch (raised) {
            return raised
          }
          throw new Error("expected send to fail")
        })

        expect(error).toBeInstanceOf(SyncInsideTransaction)
        expect(error).toMatchObject({
          details: {
            actorType: Counter.actorType,
            actorId,
            operation: "inc",
          },
        })
        expect(database.connectionActive?.()).toBe(false)
      }
      expect(await messageIds(holderRuntime)).toEqual([])
    },
  )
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
                `async send did not settle within ${SEND_BOUND_MILLISECONDS}ms; it is waiting for the access slot held by the open database connection`,
              ),
            ),
          SEND_BOUND_MILLISECONDS,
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
