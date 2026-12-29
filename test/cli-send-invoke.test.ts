import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { Rejected } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  add(input: { by: number }): number {
    this.count += input.by
    return this.count
  }

  increment(): void {
    this.count += 1
  }

  refuse(): never {
    throw new Rejected({ code: "closed", message: "the counter is closed" })
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("solid-objects send", () => {
  it("enqueues one operation without running it and prints its status", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    const { exitCode, output } = await runCliAgainst(runtime, [
      "send",
      "Counter",
      "a",
      "add",
      "--args",
      '{"by":2}',
    ])

    expect(exitCode).toBe(0)
    const result = JSON.parse(output)
    expect(result).toMatchObject({
      actorType: "Counter",
      actorId: "a",
      operation: "add",
      status: "ready",
    })
    expect(result.messageId).toEqual(expect.any(String))
    expect(result.messageId.length).toBeGreaterThan(0)
    expect(await messageCount(runtime)).toBe(1)
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 0 })

    await runtime.testing.drain()
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 2 })
  })

  it("repeats an idempotency key and rejects a conflicting reuse", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const send = () =>
      runCliAgainst(runtime!, [
        "send",
        "Counter",
        "a",
        "add",
        "--args",
        '{"by":1}',
        "--idempotency-key",
        "once",
      ])

    const first = JSON.parse((await send()).output)
    const second = JSON.parse((await send()).output)

    expect(second.messageId).toBe(first.messageId)
    expect(await messageCount(runtime)).toBe(1)
    await expect(
      runCliAgainst(runtime, [
        "send",
        "Counter",
        "a",
        "add",
        "--args",
        '{"by":9}',
        "--idempotency-key",
        "once",
      ]),
    ).rejects.toMatchObject({ name: "IdempotencyConflict" })
    expect(await messageCount(runtime)).toBe(1)
  })

  it("defaults omitted --args to an empty object", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeMessage: (input) => {
        authorizations.push({
          arguments: input.arguments,
          authorizationContext: input.authorizationContext,
        })
        return true
      },
    })
    await runtime.install()

    const { exitCode, output } = await runCliAgainst(runtime, ["send", "Counter", "a", "increment"])

    expect(exitCode).toBe(0)
    expect(JSON.parse(output)).toMatchObject({
      actorType: "Counter",
      actorId: "a",
      operation: "increment",
      status: "ready",
    })
    expect(await messageCount(runtime)).toBe(1)
    expect(authorizations).toContainEqual({
      arguments: {},
      authorizationContext: { source: "cli" },
    })

    await runtime.testing.drain()
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 1 })
  })

  it("rejects invalid or non-object --args without enqueuing a message", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    for (const [args, message] of [
      ["{", "--args must be valid JSON"],
      ["[]", "--args must be a JSON object"],
      ["null", "--args must be a JSON object"],
      ["2", "--args must be a JSON object"],
      ['"text"', "--args must be a JSON object"],
    ] as const) {
      await expect(
        runCliAgainst(runtime, ["send", "Counter", "a", "add", "--args", args]),
      ).rejects.toThrow(message)
    }
    expect(await messageCount(runtime)).toBe(0)
  })

  it("requires an actor type, actor id, and operation and rejects other options", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    for (const args of [
      ["send"],
      ["send", "Counter"],
      ["send", "Counter", "a"],
      ["send", "Counter", "a", "add", "extra"],
    ]) {
      await expect(runCliAgainst(runtime, args)).rejects.toThrow(
        "send requires exactly three arguments",
      )
    }
    await expect(
      runCliAgainst(runtime, ["send", "Counter", "a", "add", "--execute"]),
    ).rejects.toThrow("send does not accept --execute")
    await expect(
      runCliAgainst(runtime, ["send", "Counter", "a", "add", "--limit", "1"]),
    ).rejects.toThrow("send does not accept --limit")
    expect(await messageCount(runtime)).toBe(0)
  })
})

describe("solid-objects invoke", () => {
  it("runs an operation and prints its result", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    const { exitCode, output } = await runCliAgainst(runtime, [
      "invoke",
      "Counter",
      "a",
      "add",
      "--args",
      '{"by":3}',
    ])

    expect(exitCode).toBe(0)
    expect(JSON.parse(output)).toEqual({
      actorType: "Counter",
      actorId: "a",
      operation: "add",
      result: 3,
    })
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 3 })
  })

  it("repeats an idempotency key and rejects a conflicting reuse", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const invoke = (by: number) =>
      runCliAgainst(runtime!, [
        "invoke",
        "Counter",
        "a",
        "add",
        "--args",
        `{"by":${by}}`,
        "--idempotency-key",
        "once",
      ])

    expect(JSON.parse((await invoke(1)).output)).toMatchObject({ result: 1 })
    expect(JSON.parse((await invoke(1)).output)).toMatchObject({ result: 1 })
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 1 })
    expect(await messageCount(runtime)).toBe(1)
    await expect(invoke(2)).rejects.toMatchObject({ name: "IdempotencyConflict" })
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 1 })
    expect(await messageCount(runtime)).toBe(1)
  })

  it("defaults omitted --args to an empty object and prints null for no result", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    const { exitCode, output } = await runCliAgainst(runtime, [
      "invoke",
      "Counter",
      "a",
      "increment",
    ])

    expect(exitCode).toBe(0)
    expect(JSON.parse(output)).toEqual({
      actorType: "Counter",
      actorId: "a",
      operation: "increment",
      result: null,
    })
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 1 })
  })

  it("reads a declared query with the CLI query authorization context", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeQuery: (input) => {
        authorizations.push({
          actorType: input.actorType,
          actorId: input.actorId,
          operation: input.operation,
          arguments: input.arguments,
          authorizationContext: input.authorizationContext,
        })
        return true
      },
    })
    await runtime.install()
    await Counter.ref("a").add({ by: 4 })

    const { exitCode, output } = await runCliAgainst(runtime, ["invoke", "Counter", "a", "count"])

    expect(exitCode).toBe(0)
    expect(JSON.parse(output)).toEqual({
      actorType: "Counter",
      actorId: "a",
      operation: "count",
      result: 4,
    })
    expect(authorizations).toEqual([
      {
        actorType: "Counter",
        actorId: "a",
        operation: "count",
        arguments: {},
        authorizationContext: { source: "cli" },
      },
    ])
  })

  it("rejects invalid or non-object --args without enqueuing a message", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    for (const [args, message] of [
      ["{", "--args must be valid JSON"],
      ["[]", "--args must be a JSON object"],
      ["null", "--args must be a JSON object"],
      ["2", "--args must be a JSON object"],
      ['"text"', "--args must be a JSON object"],
    ] as const) {
      await expect(
        runCliAgainst(runtime, ["invoke", "Counter", "a", "add", "--args", args]),
      ).rejects.toThrow(message)
    }
    expect(await messageCount(runtime)).toBe(0)
  })

  it("requires an actor type, actor id, and operation and rejects other options", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    for (const args of [
      ["invoke"],
      ["invoke", "Counter"],
      ["invoke", "Counter", "a"],
      ["invoke", "Counter", "a", "add", "extra"],
    ]) {
      await expect(runCliAgainst(runtime, args)).rejects.toThrow(
        "invoke requires exactly three arguments",
      )
    }
    await expect(
      runCliAgainst(runtime, ["invoke", "Counter", "a", "add", "--execute"]),
    ).rejects.toThrow("invoke does not accept --execute")
    await expect(
      runCliAgainst(runtime, ["invoke", "Counter", "a", "add", "--limit", "1"]),
    ).rejects.toThrow("invoke does not accept --limit")
    expect(await messageCount(runtime)).toBe(0)
  })
})

describe("solid-objects send and invoke authorization and errors", () => {
  it("passes the CLI authorization context to send and status reads", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeMessage: (input) => {
        authorizations.push({
          actorType: input.actorType,
          actorId: input.actorId,
          operation: input.operation,
          arguments: input.arguments,
          authorizationContext: input.authorizationContext,
        })
        return true
      },
    })
    await runtime.install()

    await runCliAgainst(runtime, ["send", "Counter", "a", "add", "--args", '{"by":2}'])

    expect(authorizations).toEqual([
      {
        actorType: "Counter",
        actorId: "a",
        operation: "add",
        arguments: { by: 2 },
        authorizationContext: { source: "cli" },
      },
      {
        actorType: "Counter",
        actorId: "a",
        operation: "add",
        arguments: { by: 2 },
        authorizationContext: { source: "cli" },
      },
    ])
  })

  it("passes the CLI authorization context to invoke", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeMessage: (input) => {
        authorizations.push({
          actorType: input.actorType,
          actorId: input.actorId,
          operation: input.operation,
          arguments: input.arguments,
          authorizationContext: input.authorizationContext,
        })
        return true
      },
    })
    await runtime.install()

    await runCliAgainst(runtime, ["invoke", "Counter", "a", "add", "--args", '{"by":3}'])

    expect(authorizations).toEqual([
      {
        actorType: "Counter",
        actorId: "a",
        operation: "add",
        arguments: { by: 3 },
        authorizationContext: { source: "cli" },
      },
    ])
  })

  it("propagates authorization denials without enqueuing a message", async () => {
    runtime = configuredRuntime({ authorizeMessage: () => false })
    await runtime.install()

    await expect(runCliAgainst(runtime, ["send", "Counter", "a", "add"])).rejects.toMatchObject({
      name: "Unauthorized",
    })
    await expect(runCliAgainst(runtime, ["invoke", "Counter", "a", "add"])).rejects.toMatchObject({
      name: "Unauthorized",
    })
    expect(await messageCount(runtime)).toBe(0)
  })

  it("propagates unknown actor types and operations without enqueuing a message", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await expect(runCliAgainst(runtime, ["send", "Missing", "a", "add"])).rejects.toMatchObject({
      name: "UnknownActorType",
    })
    await expect(runCliAgainst(runtime, ["send", "Counter", "a", "missing"])).rejects.toMatchObject(
      { name: "UnknownOperation" },
    )
    await expect(runCliAgainst(runtime, ["invoke", "Missing", "a", "add"])).rejects.toMatchObject({
      name: "UnknownActorType",
    })
    await expect(
      runCliAgainst(runtime, ["invoke", "Counter", "a", "missing"]),
    ).rejects.toMatchObject({ name: "UnknownOperation" })
    expect(await messageCount(runtime)).toBe(0)
  })

  it("propagates a domain rejection from invoke", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await expect(
      runCliAgainst(runtime, ["invoke", "Counter", "a", "refuse"]),
    ).rejects.toMatchObject({ name: "Rejected" })
  })

  it("lists both commands in --help", async () => {
    const output: string[] = []

    expect(await runCli(["--help"], { write: (value) => output.push(value) })).toBe(0)
    const lines = output.join("").split("\n")
    expect(lines).toContain(
      "  send ACTOR_TYPE ACTOR_ID OPERATION [--args JSON_OBJECT] [--idempotency-key KEY]",
    )
    expect(lines).toContain(
      "  invoke ACTOR_TYPE ACTOR_ID OPERATION [--args JSON_OBJECT] [--idempotency-key KEY]",
    )
  })
})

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
  return runtime
}
