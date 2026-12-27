import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { SyncInsideTransaction } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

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

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("async send inside a database transaction", () => {
  it("rejects reference.send inside its database transaction before enqueue", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("ambient-send")

    const error = await runtime.settings.database.transaction(async () => {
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
        actorId: "ambient-send",
        operation: "inc",
      },
    })
    expect(await messageIds(runtime)).toEqual([])
  })

  it("rejects send.with inside its database transaction before enqueue", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("ambient-keyed-send")

    const error = await runtime.settings.database.transaction(async () => {
      try {
        await settleWithinBound(counter.send.with({ idempotencyKey: "inside-send" }).inc())
      } catch (raised) {
        return raised
      }
      throw new Error("expected keyed send to fail")
    })

    expect(error).toBeInstanceOf(SyncInsideTransaction)
    expect(error).toMatchObject({
      details: {
        actorType: Counter.actorType,
        actorId: "ambient-keyed-send",
        operation: "inc",
      },
    })
    expect(await messageIds(runtime)).toEqual([])
  })

  it("allows sends from detached work created inside a transaction after it commits", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("detached-send")
    let sendAfterCommit: (() => Promise<unknown>) | undefined

    await runtime.settings.database.transaction(async () => {
      sendAfterCommit = () => counter.send.inc()
    })

    await expect(sendAfterCommit?.()).resolves.toBeDefined()
    expect(await messageIds(runtime)).toHaveLength(1)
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
                `async send did not settle within ${SEND_BOUND_MILLISECONDS}ms; it is waiting for the access slot held by the open transaction`,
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
