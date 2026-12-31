import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { UnknownOperation } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  get double(): number {
    return this.count * 2
  }

  add(input: { by: number }): number {
    this.count += input.by
    return this.count
  }

  reset(): void {
    this.count = 0
  }
}

class Readout extends Actor {
  static override readonly actorType = "Readout"

  value = 0
}

class Actions extends Actor {
  static override readonly actorType = "Actions"

  ping(): void {}
}

class Blank extends Actor {
  static override readonly actorType = "Blank"
}

class Sorted extends Actor {
  static override readonly actorType = "Sorted"

  zeta = 0
  alpha = 0

  zebra(): void {}
  apple(): void {}
}

class Faulty extends Actor {
  static override readonly actorType = "Faulty"

  get omega(): number {
    return 0
  }

  explode(): never {
    throw new Error("boom")
  }

  zeta(): void {}

  alpha(): void {}
}

class Alarm extends Actor {
  static override readonly actorType = "Alarm"

  fired = 0

  arm(): void {
    this.schedule({ at: new Date(0) }).fire()
  }

  fire(): void {
    this.fired += 1
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("runtime unknown operation guidance", () => {
  it("names the actor type and lists its operations and queries from sendMessage()", async () => {
    const active = await installedRuntime()

    const error = await unknownOperationError(() =>
      active.sendMessage({ reference: active.ref(Counter, "send-typo"), operation: "ad" }),
    )

    expect(error.message).toBe(
      'unknown operation "ad" on Counter; available operations: add, reset; available queries: count, double',
    )
    expect(await messageCount(active)).toBe(0)
  })

  it("names the actor type and lists its operations and queries from invoke()", async () => {
    const active = await installedRuntime()

    const error = await unknownOperationError(() =>
      active.invoke({ reference: active.ref(Counter, "invoke-typo"), operation: "ad" }),
    )

    expect(error.message).toBe(
      'unknown actor operation "ad" on Counter; available operations: add, reset; available queries: count, double',
    )
    expect(await messageCount(active)).toBe(0)
  })

  it("names the actor type and lists its operations and queries from enqueueInternalMessage()", async () => {
    const active = await installedRuntime()

    const error = await unknownOperationError(() =>
      active.enqueueInternalMessage({
        actorType: "Counter",
        actorId: "internal-typo",
        operation: "ad",
      }),
    )

    expect(error.message).toBe(
      'unknown operation "ad" on Counter; available operations: add, reset; available queries: count, double',
    )
    expect(await messageCount(active)).toBe(0)
  })

  it("names the actor type and lists its operations and queries from enqueueInternalMessageInTransaction()", async () => {
    const active = await installedRuntime()

    const error = await unknownOperationError(() =>
      active.settings.database.transaction((connection) =>
        active.enqueueInternalMessageInTransaction(connection, {
          actorType: "Counter",
          actorId: "transaction-typo",
          operation: "ad",
        }),
      ),
    )

    expect(error.message).toBe(
      'unknown operation "ad" on Counter; available operations: add, reset; available queries: count, double',
    )
    expect(await messageCount(active)).toBe(0)
  })

  it("sorts names and prints none for empty lists from the internal enqueue paths", async () => {
    const active = await installedRuntime()

    const empty = await unknownOperationError(() =>
      active.enqueueInternalMessage({ actorType: "Blank", actorId: "blank", operation: "go" }),
    )
    expect(empty.message).toBe(
      'unknown operation "go" on Blank; available operations: none; available queries: none',
    )

    const unsorted = await unknownOperationError(() =>
      active.settings.database.transaction((connection) =>
        active.enqueueInternalMessageInTransaction(connection, {
          actorType: "Sorted",
          actorId: "sorted",
          operation: "nope",
        }),
      ),
    )
    expect(unsorted.message).toBe(
      'unknown operation "nope" on Sorted; available operations: apple, zebra; available queries: alpha, zeta',
    )
    expect(await messageCount(active)).toBe(0)
  })

  it("keeps valid internal enqueues working", async () => {
    const active = await installedRuntime()

    const sent = await active.enqueueInternalMessage({
      actorType: "Counter",
      actorId: "internal-valid",
      operation: "add",
      argumentsValue: { by: 2 },
    })
    expect(await sent.status()).toBe("ready")
    await active.testing.drain()
    const counter = active.ref(Counter, "internal-valid")
    expect(await active.invoke({ reference: counter, operation: "count" })).toBe(2)

    const queued = await active.settings.database.transaction((connection) =>
      active.enqueueInternalMessageInTransaction(connection, {
        actorType: "Counter",
        actorId: "internal-valid",
        operation: "add",
        argumentsValue: { by: 3 },
      }),
    )
    active.announceInternalMessage(queued)
    await active.testing.drain()
    expect(await active.invoke({ reference: counter, operation: "count" })).toBe(5)
  })

  it("tells sendMessage() callers that a declared query is read with invoke() or the reference", async () => {
    const active = await installedRuntime()
    const counter = active.ref(Counter, "send-query")

    for (const [operation, read] of [
      ["count", "reference.count"],
      ["double", "reference.double"],
    ] as const) {
      const error = await unknownOperationError(() =>
        active.sendMessage({ reference: counter, operation }),
      )
      expect(error.message).toBe(
        `cannot send query "${operation}" on Counter; queries are read directly, so use runtime.invoke() or ${read}; available operations: add, reset`,
      )
    }
    expect(await messageCount(active)).toBe(0)
  })

  it("sorts operation and query names and prints none for an empty list", async () => {
    const active = await installedRuntime()
    const blank = active.ref(Blank, "blank")
    const readout = active.ref(Readout, "readout")
    const actions = active.ref(Actions, "actions")
    const sorted = active.ref(Sorted, "sorted")

    expect(
      (await unknownOperationError(() => active.sendMessage({ reference: blank, operation: "go" })))
        .message,
    ).toBe('unknown operation "go" on Blank; available operations: none; available queries: none')
    expect(
      (await unknownOperationError(() => active.invoke({ reference: blank, operation: "go" })))
        .message,
    ).toBe(
      'unknown actor operation "go" on Blank; available operations: none; available queries: none',
    )

    expect(
      (
        await unknownOperationError(() =>
          active.sendMessage({ reference: readout, operation: "value" }),
        )
      ).message,
    ).toBe(
      'cannot send query "value" on Readout; queries are read directly, so use runtime.invoke() or reference.value; available operations: none',
    )
    expect(
      (await unknownOperationError(() => active.invoke({ reference: readout, operation: "go" })))
        .message,
    ).toBe(
      'unknown actor operation "go" on Readout; available operations: none; available queries: value',
    )

    expect(
      (await unknownOperationError(() => active.invoke({ reference: actions, operation: "go" })))
        .message,
    ).toBe(
      'unknown actor operation "go" on Actions; available operations: ping; available queries: none',
    )
    expect(
      (
        await unknownOperationError(() =>
          active.sendMessage({ reference: actions, operation: "go" }),
        )
      ).message,
    ).toBe('unknown operation "go" on Actions; available operations: ping; available queries: none')

    expect(
      (
        await unknownOperationError(() =>
          active.sendMessage({ reference: sorted, operation: "nope" }),
        )
      ).message,
    ).toBe(
      'unknown operation "nope" on Sorted; available operations: apple, zebra; available queries: alpha, zeta',
    )
    expect(await messageCount(active)).toBe(0)
  })

  it("keeps the dead-letter prefix and adds the actor type, operations, and queries", async () => {
    const active = await installedRuntime({ maxAttempts: 1 })
    const failed = await active.sendMessage({
      reference: active.ref(Faulty, "dead-letter"),
      operation: "explode",
    })
    await active.worker().runUntilIdle()
    expect(await failed.status()).toBe("dead")
    const deadLetters = await active.deadLetters.all({ authorizationContext: "operator" })
    expect(deadLetters).toHaveLength(1)
    await active.settings.database.connection((connection) =>
      connection.run(
        `UPDATE ${active.repository.table("messages")} SET operation = 'removedOperation' WHERE actor_type = 'Faulty' AND actor_id = 'dead-letter'`,
      ),
    )

    const error = await unknownOperationError(() =>
      active.retryDeadLetter(deadLetters[0]!.id, { authorizationContext: "operator" }),
    )

    expect(error.message).toBe(
      'unknown dead-letter operation "removedOperation" on Faulty; available operations: alpha, explode, zeta; available queries: omega',
    )
  })

  it("keeps the reminder prefix and adds the actor type, operations, and queries", async () => {
    const active = await installedRuntime()
    await active.invoke({ reference: active.ref(Alarm, "paused-reminder"), operation: "arm" })
    await active.settings.database.connection((connection) =>
      connection.run(
        `UPDATE ${active.repository.table("reminders")} SET message_operation = 'removedOperation'`,
      ),
    )

    expect(await active.reminderScheduler().runUntilIdle()).toBe(1)

    const reminder = await active.settings.database.connection((connection) =>
      connection.get<{ status: string; error: string }>(
        `SELECT status, error FROM ${active.repository.table("reminders")}`,
      ),
    )
    expect(reminder?.status).toBe("paused")
    expect(JSON.parse(reminder?.error ?? "{}")).toEqual({
      name: "UnknownOperation",
      message:
        'unknown reminder operation "removedOperation" on Alarm; available operations: arm, fire; available queries: fired',
    })
  })

  it("keeps valid sends, invocations, and query reads working", async () => {
    const active = await installedRuntime()
    const counter = active.ref(Counter, "valid")

    const sent = await active.sendMessage({
      reference: counter,
      operation: "add",
      argumentsValue: { by: 2 },
    })
    expect(sent.actorType).toBe("Counter")
    expect(await sent.status()).toBe("ready")
    await active.testing.drain()
    expect(await active.invoke({ reference: counter, operation: "count" })).toBe(2)
    expect(await active.invoke({ reference: counter, operation: "double" })).toBe(4)
    expect(
      await active.invoke({ reference: counter, operation: "add", argumentsValue: { by: 3 } }),
    ).toBe(5)
    await active.invoke({ reference: counter, operation: "reset" })
    expect(await active.invoke({ reference: counter, operation: "count" })).toBe(0)
  })

  it("relays the same messages through solid-objects send and invoke", async () => {
    const active = await installedRuntime()

    await expect(runCliAgainst(active, ["send", "Counter", "a", "ad"])).rejects.toMatchObject({
      name: "UnknownOperation",
      message:
        'unknown operation "ad" on Counter; available operations: add, reset; available queries: count, double',
    })
    await expect(runCliAgainst(active, ["invoke", "Counter", "a", "ad"])).rejects.toMatchObject({
      name: "UnknownOperation",
      message:
        'unknown actor operation "ad" on Counter; available operations: add, reset; available queries: count, double',
    })
    await expect(runCliAgainst(active, ["send", "Counter", "a", "count"])).rejects.toMatchObject({
      name: "UnknownOperation",
      message:
        'cannot send query "count" on Counter; queries are read directly, so use runtime.invoke() or reference.count; available operations: add, reset',
    })
    expect(await messageCount(active)).toBe(0)

    const invoked = await runCliAgainst(active, [
      "invoke",
      "Counter",
      "a",
      "add",
      "--args",
      '{"by":2}',
    ])
    expect(invoked.exitCode).toBe(0)
    expect(JSON.parse(invoked.output)).toEqual({
      actorType: "Counter",
      actorId: "a",
      operation: "add",
      result: 2,
    })

    const queried = await runCliAgainst(active, ["invoke", "Counter", "a", "count"])
    expect(queried.exitCode).toBe(0)
    expect(JSON.parse(queried.output)).toEqual({
      actorType: "Counter",
      actorId: "a",
      operation: "count",
      result: 2,
    })

    const sent = await runCliAgainst(active, ["send", "Counter", "a", "add", "--args", '{"by":1}'])
    expect(sent.exitCode).toBe(0)
    expect(JSON.parse(sent.output)).toMatchObject({
      actorType: "Counter",
      actorId: "a",
      operation: "add",
      status: "ready",
    })
    await active.testing.drain()
    expect(await active.invoke({ reference: active.ref(Counter, "a"), operation: "count" })).toBe(3)
  })
})

async function unknownOperationError(run: () => Promise<unknown>): Promise<UnknownOperation> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(UnknownOperation)
    return error as UnknownOperation
  }
  throw new Error("expected UnknownOperation")
}

async function runCliAgainst(
  activeRuntime: SolidObjectsRuntime,
  args: string[],
): Promise<{ exitCode: number; output: string }> {
  const output: string[] = []
  const exitCode = await runCli(args, {
    loadRuntime: async () => activeRuntime,
    write: (value) => output.push(value),
    closeRuntime: false,
  })
  return { exitCode, output: output.join("") }
}

async function messageCount(activeRuntime: SolidObjectsRuntime): Promise<number> {
  const rows = await activeRuntime.settings.database.connection((connection) =>
    connection.all<{ count: number | bigint }>(
      `SELECT COUNT(*) AS count FROM ${activeRuntime.repository.table("messages")}`,
    ),
  )
  return Number(rows[0]?.count ?? 0)
}

async function installedRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): Promise<SolidObjectsRuntime> {
  runtime = configuredRuntime(overrides)
  await runtime.install()
  return runtime
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    ...overrides,
  })
  runtime.register(Counter)
  runtime.register(Readout)
  runtime.register(Actions)
  runtime.register(Blank)
  runtime.register(Sorted)
  runtime.register(Faulty)
  runtime.register(Alarm)
  return runtime
}
