import { randomUUID } from "node:crypto"
import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { MessagePruned, Rejected } from "../src/errors.js"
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

  nothing(): null {
    return null
  }

  refuse(): never {
    throw new Rejected({ code: "closed", message: "the counter is closed" })
  }

  fail(): never {
    throw new Error("boom")
  }
}

interface AuthorizationCall {
  operation: string
  arguments: Record<string, unknown>
  authorizationContext: unknown
}

let runtime: SolidObjectsRuntime | undefined
let allowMessages = true
let authorizations: AuthorizationCall[] = []

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
  allowMessages = true
  authorizations = []
})

describe("solid-objects outcome", () => {
  it("reads a completed result by the message id printed by send without changing state", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const sent = JSON.parse(
      (await run(["send", "Counter", "a", "add", "--args", '{"by":2}'])).text,
    ) as { messageId: string }
    await runtime.testing.drain()
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 2 })
    const messagesBefore = await messageCount(runtime)
    authorizations = []

    const { exitCode, text } = await run(["outcome", sent.messageId])

    expect(exitCode).toBe(0)
    expect(JSON.parse(text)).toEqual({
      messageId: sent.messageId,
      actorType: "Counter",
      actorId: "a",
      status: "completed",
      result: 2,
      error: null,
      rejection: null,
      attempts: 1,
    })
    expect(await messageCount(runtime)).toBe(messagesBefore)
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 2 })
    expect(authorizations.length).toBeGreaterThan(0)
    for (const call of authorizations) {
      expect(call.authorizationContext).toEqual({ source: "cli" })
    }
    expect(authorizations).toContainEqual({
      operation: "add",
      arguments: { by: 2 },
      authorizationContext: { source: "cli" },
    })
  })

  it("prints a null result as null", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const sent = JSON.parse((await run(["send", "Counter", "a", "nothing"])).text) as {
      messageId: string
    }
    await runtime.testing.drain()

    const { exitCode, text } = await run(["outcome", sent.messageId])

    expect(exitCode).toBe(0)
    expect(JSON.parse(text)).toEqual({
      messageId: sent.messageId,
      actorType: "Counter",
      actorId: "a",
      status: "completed",
      result: null,
      error: null,
      rejection: null,
      attempts: 1,
    })
  })

  it("prints a pending message's current outcome without running it", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const sent = JSON.parse((await run(["send", "Counter", "a", "increment"])).text) as {
      messageId: string
    }
    const messagesBefore = await messageCount(runtime)
    authorizations = []

    const { exitCode, text } = await run(["outcome", sent.messageId])

    expect(exitCode).toBe(0)
    expect(JSON.parse(text)).toEqual({
      messageId: sent.messageId,
      actorType: "Counter",
      actorId: "a",
      status: "ready",
      result: null,
      error: null,
      rejection: null,
      attempts: 0,
    })
    expect(await messageCount(runtime)).toBe(messagesBefore)
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 0 })
    for (const call of authorizations) {
      expect(call.authorizationContext).toEqual({ source: "cli" })
    }
  })

  it("reads a completed result by actor and idempotency key without changing state", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await run(["send", "Counter", "a", "add", "--args", '{"by":3}', "--idempotency-key", "job-1"])
    await runtime.testing.drain()
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 3 })
    const messagesBefore = await messageCount(runtime)
    authorizations = []

    const { exitCode, text } = await run(["outcome", "Counter", "a", "--idempotency-key", "job-1"])

    expect(exitCode).toBe(0)
    expect(JSON.parse(text)).toEqual({
      messageId: expect.any(String),
      actorType: "Counter",
      actorId: "a",
      status: "completed",
      result: 3,
      error: null,
      rejection: null,
      attempts: 1,
    })
    expect(await messageCount(runtime)).toBe(messagesBefore)
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 3 })
    expect(authorizations.length).toBeGreaterThan(0)
    for (const call of authorizations) {
      expect(call.authorizationContext).toEqual({ source: "cli" })
    }
    expect(authorizations).toContainEqual({
      operation: "add",
      arguments: { by: 3 },
      authorizationContext: { source: "cli" },
    })
  })

  it("prints a rejected message's outcome and exits 0", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const sent = JSON.parse((await run(["send", "Counter", "a", "refuse"])).text) as {
      messageId: string
    }
    await runtime.testing.drain()

    const { exitCode, text } = await run(["outcome", sent.messageId])

    expect(exitCode).toBe(0)
    expect(JSON.parse(text)).toEqual({
      messageId: sent.messageId,
      actorType: "Counter",
      actorId: "a",
      status: "rejected",
      result: null,
      error: null,
      rejection: {
        code: "closed",
        message: "the counter is closed",
        details: {},
      },
      attempts: 1,
    })
  })

  it("prints a dead message's outcome and exits 0", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const sent = JSON.parse((await run(["send", "Counter", "a", "fail"])).text) as {
      messageId: string
    }
    await runtime.testing.drain()

    const { exitCode, text } = await run(["outcome", sent.messageId])

    expect(exitCode).toBe(0)
    expect(JSON.parse(text)).toEqual({
      messageId: sent.messageId,
      actorType: "Counter",
      actorId: "a",
      status: "dead",
      result: null,
      error: { name: "Error", message: "boom" },
      rejection: null,
      attempts: 1,
    })
  })

  it("reports a pruned idempotency key as MessagePruned", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await run(["send", "Counter", "a", "increment", "--idempotency-key", "job-1"])
    await runtime.testing.drain()
    await deleteMessages(runtime)
    const clear = await runFailure(["outcome", "Counter", "a", "--idempotency-key", "job-1"])

    expect(clear.error).toBeInstanceOf(MessagePruned)
    expect((clear.error as MessagePruned).idempotencyKey).toBe("job-1")
    expect(clear.text).toBe("")

    const unknown = await runFailure(["outcome", "Counter", "a", "--idempotency-key", "never-used"])
    expect(unknown.error).not.toBeInstanceOf(MessagePruned)
    expect(unknown.text).toBe("")
  })

  it("fails identically for unknown and unauthorized messages in both forms", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const sent = JSON.parse(
      (await run(["send", "Counter", "a", "increment", "--idempotency-key", "job-1"])).text,
    ) as { messageId: string }
    await runtime.testing.drain()
    const messagesBefore = await messageCount(runtime)

    const unknownById = await runFailure(["outcome", randomUUID()])
    const unknownByKey = await runFailure([
      "outcome",
      "Counter",
      "a",
      "--idempotency-key",
      "never-used",
    ])
    authorizations = []
    allowMessages = false
    const deniedById = await runFailure(["outcome", sent.messageId])
    const deniedMessages = authorizations.length
    const deniedByKey = await runFailure(["outcome", "Counter", "a", "--idempotency-key", "job-1"])

    expect(deniedMessages).toBeGreaterThan(0)
    expect(authorizations.length).toBeGreaterThan(deniedMessages)
    for (const call of authorizations) {
      expect(call.authorizationContext).toEqual({ source: "cli" })
    }
    for (const failure of [unknownById, unknownByKey, deniedById, deniedByKey]) {
      expect(failure.error.message).toMatch(/not found/i)
      expect(failure.text).toBe("")
    }
    expect(deniedById.error.name).toBe(unknownById.error.name)
    expect(deniedById.error.message).toBe(unknownById.error.message)
    expect(deniedByKey.error.name).toBe(unknownByKey.error.name)
    expect(deniedByKey.error.message).toBe(unknownByKey.error.message)
    expect(unknownById.error.message).toBe(unknownByKey.error.message)
    expect(deniedById.error.message).toBe(deniedByKey.error.message)
    expect(await messageCount(runtime)).toBe(messagesBefore)
  })

  it("requires one lookup form with the right arguments", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await expect(runFailure(["outcome"])).resolves.toMatchObject({
      error: { message: "outcome requires exactly one argument" },
    })
    await expect(runFailure(["outcome", "Counter", "a"])).resolves.toMatchObject({
      error: { message: "outcome requires exactly one argument" },
    })
    await expect(
      runFailure(["outcome", "Counter", "--idempotency-key", "job-1"]),
    ).resolves.toMatchObject({
      error: { message: "outcome with --idempotency-key requires ACTOR_TYPE ACTOR_ID" },
    })
    await expect(
      runFailure(["outcome", "Counter", "a", "extra", "--idempotency-key", "job-1"]),
    ).resolves.toMatchObject({
      error: { message: "outcome with --idempotency-key requires ACTOR_TYPE ACTOR_ID" },
    })
    await expect(runFailure(["outcome", "id", "--bogus"])).resolves.toMatchObject({
      error: { name: "TypeError" },
    })
  })

  it("lists both forms in --help", async () => {
    const output: string[] = []

    expect(await runCli(["--help"], { write: (value) => output.push(value) })).toBe(0)
    const lines = output.join("").split("\n")
    expect(lines).toContain("  outcome MESSAGE_ID")
    expect(lines).toContain("  outcome ACTOR_TYPE ACTOR_ID --idempotency-key KEY")
  })
})

async function run(args: string[]): Promise<{ exitCode: number; text: string }> {
  const output: string[] = []
  const exitCode = await runCli(args, {
    loadRuntime: async () => runtime!,
    write: (value) => output.push(value),
    closeRuntime: false,
  })
  return { exitCode, text: output.join("") }
}

async function runFailure(args: string[]): Promise<{ error: Error; text: string }> {
  const output: string[] = []
  const error = await runCli(args, {
    loadRuntime: async () => runtime!,
    write: (value) => output.push(value),
    closeRuntime: false,
  }).then(
    () => {
      throw new Error("expected the CLI to fail")
    },
    (thrown: unknown) => thrown as Error,
  )
  return { error, text: output.join("") }
}

async function messageCount(activeRuntime: SolidObjectsRuntime): Promise<number> {
  const rows = await activeRuntime.settings.database.connection((connection) =>
    connection.all<{ count: number | bigint }>(
      `SELECT COUNT(*) AS count FROM ${activeRuntime.repository.table("messages")}`,
    ),
  )
  return Number(rows[0]?.count ?? 0)
}

async function deleteMessages(activeRuntime: SolidObjectsRuntime): Promise<void> {
  await activeRuntime.settings.database.transaction((connection) =>
    connection.run(`DELETE FROM ${activeRuntime.repository.table("messages")}`),
  )
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    maxAttempts: 1,
    authorizeMessage: (input) => {
      authorizations.push({
        operation: input.operation,
        arguments: input.arguments as Record<string, unknown>,
        authorizationContext: input.authorizationContext,
      })
      return allowMessages
    },
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    ...overrides,
  })
  runtime.register(Counter)
  return runtime
}
