import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { UnknownOperation } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  increment({ amount = 1 }: { amount?: number } = {}): number {
    this.count += amount
    return this.count
  }
}

class Inventory extends Actor {
  static override readonly actorType = "Inventory"

  stock = 0
  reserved = 0

  restock(): void {}
  reserve(): void {}

  get available(): number {
    return this.stock - this.reserved
  }
}

class Blank extends Actor {
  static override readonly actorType = "Blank"
}

class Colliding extends Actor {
  static override readonly actorType = "Colliding"

  reference = 0

  ping(): void {}
}

type UnknownCall = () => unknown

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("unknown operation on actor references", () => {
  it("rejects a typo on a direct call with UnknownOperation listing operations and queries", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = runtime.ref(Counter, "direct")

    const error = await unknownOperationFrom(() => unknownMember(counter, "incremnt")())

    expect(error.message).toBe(
      'unknown operation "incremnt" on Counter; available operations: increment; available queries: count',
    )
  })

  it("rejects a typo through with(...), send, and send.with(...)", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = runtime.ref(Counter, "send-typo")
    const expectedMessage =
      'unknown operation "incremnt" on Counter; available operations: increment; available queries: count'
    const targets = [counter.with({}), counter.send, counter.send.with({ idempotencyKey: "typo" })]

    for (const target of targets) {
      const error = await unknownOperationFrom(() => unknownMember(target, "incremnt")())
      expect(error.message).toBe(expectedMessage)
    }
  })

  it("says a declared query must be read directly when it is sent", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = runtime.ref(Counter, "send-query")
    const expectedMessage =
      'cannot send query "count" on Counter; queries are read directly, so use reference.count instead of reference.send.count; available operations: increment'
    const targets = [counter.send, counter.send.with({ idempotencyKey: "query" })]

    for (const target of targets) {
      const error = await unknownOperationFrom(() => unknownMember(target, "count")())
      expect(error.message).toBe(expectedMessage)
    }

    expect(await counter.count).toBe(0)
    expect(await counter.findBy({ idempotencyKey: "query" })).toBeUndefined()
  })

  it("gives a declared query the direct-read message even when the sender has a member with that name", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const colliding = runtime.ref(Colliding, "colliding")

    const expectedMessage =
      'cannot send query "reference" on Colliding; queries are read directly, so use reference.reference instead of reference.send.reference; available operations: ping'
    const sendWith = colliding.send.with({ idempotencyKey: "colliding" })
    const targets = [colliding.send, sendWith]

    for (const target of targets) {
      const error = await unknownOperationFrom(() => unknownMember(target, "reference")())
      expect(error.message).toBe(expectedMessage)
    }

    expect(await colliding.reference).toBe(0)
    expect(typeof colliding.send.with).toBe("function")
    expect((colliding.send as unknown as Record<string, unknown>).then).toBeUndefined()
    await expect(sendWith.ping()).resolves.toBeDefined()
    expect(await colliding.findBy({ idempotencyKey: "colliding" })).toBeDefined()
  })

  it("does not throw when an unknown property is only read", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = runtime.ref(Counter, "read-typo")

    expect(() => (counter as unknown as Record<string, unknown>).incremnt).not.toThrow()
    expect(typeof (counter as unknown as Record<string, unknown>).incremnt).toBe("function")
    expect(typeof (counter.send as unknown as Record<string, unknown>).incremnt).toBe("function")
  })

  it("keeps then undefined and awaiting a reference resolves to the reference", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = runtime.ref(Counter, "await-reference")

    expect((counter as unknown as Record<string, unknown>).then).toBeUndefined()
    expect((counter.send as unknown as Record<string, unknown>).then).toBeUndefined()
    expect("incremnt" in counter).toBe(false)
    expect(await Promise.resolve(counter)).toBe(counter)
    expect(await counter).toBe(counter)
  })

  it("keeps existing members, declared operations, and declared queries working", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = runtime.ref(Counter, "existing-members")

    expect(counter.actorType).toBe("Counter")
    expect(counter.actorId).toBe("existing-members")
    expect([...counter.operations]).toEqual(["increment"])
    expect([...counter.queries]).toEqual(["count"])
    expect(typeof counter.snapshot).toBe("function")
    expect(typeof counter.diagnostics).toBe("function")
    expect(typeof counter.send.with).toBe("function")
    expect(await counter.count).toBe(0)
    expect(await counter.increment()).toBe(1)
    expect(await counter.count).toBe(1)
    expect(await counter.with({}).increment()).toBe(2)
  })

  it("sorts the listed names and prints none for an empty list", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const inventory = runtime.ref(Inventory, "sorted")
    const blank = runtime.ref(Blank, "blank")

    const inventoryError = await unknownOperationFrom(() => unknownMember(inventory, "ship")())
    expect(inventoryError.message).toBe(
      'unknown operation "ship" on Inventory; available operations: reserve, restock; available queries: available, reserved, stock',
    )

    const blankError = await unknownOperationFrom(() => unknownMember(blank, "go")())
    expect(blankError.message).toBe(
      'unknown operation "go" on Blank; available operations: none; available queries: none',
    )
  })
})

async function unknownOperationFrom(call: UnknownCall): Promise<UnknownOperation> {
  try {
    await call()
  } catch (error) {
    expect(error).toBeInstanceOf(UnknownOperation)
    return error as UnknownOperation
  }
  throw new Error("expected UnknownOperation")
}

function unknownMember(target: unknown, name: string): UnknownCall {
  return (target as Record<string, UnknownCall>)[name] as UnknownCall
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
