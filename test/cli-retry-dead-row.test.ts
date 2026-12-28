import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { UnknownDeadRow } from "../src/dead-letter-scopes.js"
import { SolidObjectsError, Unauthorized } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class RetryDeadRowActor extends Actor {
  static override readonly actorType = "RetryDeadRowActor"

  place(): void {
    this.emit("explode", { arguments: { order: "one" } })
  }
}

class RetryDeadRowFailureActor extends Actor {
  static override readonly actorType = "RetryDeadRowFailureActor"

  fail(): void {
    throw new Error("boom")
  }
}

class RetryDeadRowBroadcastActor extends Actor {
  static override readonly actorType = "RetryDeadRowBroadcastActor"

  count = 0

  touch(): void {
    this.count += 1
  }

  override observables(): { count: number } {
    return { count: this.count }
  }
}

interface PrintedDeadRow {
  id: string
  kind: "effect" | "broadcast"
  actorType: string
  actorId: string
  status: string
  attemptCount: number
}

interface PrintedRetriedMessage {
  messageId: string
  requestId: string
}

let runtime: SolidObjectsRuntime | undefined
let deliverBroadcast: () => void = () => {}

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
  deliverBroadcast = () => {}
})

describe("solid-objects retry-dead-letter --kind", () => {
  it("retries one dead effect and prints the pending row", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadEffects(runtime, 2)
    const target = (await runtime.deadLetters.effects.all())[0]!

    const printed = await cliJson<PrintedDeadRow>(runtime, [
      "retry-dead-letter",
      target.id,
      "--kind",
      "effects",
    ])

    expect(printed).toMatchObject({
      id: target.id,
      kind: "effect",
      actorType: "RetryDeadRowActor",
      actorId: target.actorId,
      status: "pending",
      attemptCount: 0,
    })
    const remaining = await runtime.deadLetters.effects.all()
    expect(remaining).toHaveLength(1)
    expect(remaining.map(({ id }) => id)).not.toContain(target.id)
  })

  it("retries one dead broadcast and prints the pending row", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadBroadcast(runtime)
    const target = (await runtime.deadLetters.broadcasts.all())[0]!

    const printed = await cliJson<PrintedDeadRow>(runtime, [
      "retry-dead-letter",
      target.id,
      "--kind=broadcasts",
    ])

    expect(printed).toMatchObject({
      id: target.id,
      kind: "broadcast",
      actorType: "RetryDeadRowBroadcastActor",
      actorId: "one",
      status: "pending",
      attemptCount: 0,
    })
    expect(await runtime.deadLetters.broadcasts.all()).toEqual([])
  })

  it("keeps a repeat retry idempotent and prints the same pending row", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadEffects(runtime, 1)
    const target = (await runtime.deadLetters.effects.all())[0]!

    const first = await cliJson<PrintedDeadRow>(runtime, [
      "retry-dead-letter",
      target.id,
      "--kind",
      "effects",
    ])
    const repeated = await cliJson<PrintedDeadRow>(runtime, [
      "retry-dead-letter",
      target.id,
      "--kind",
      "effects",
    ])

    expect(first.status).toBe("pending")
    expect(repeated).toEqual(first)
    expect(await runtime.deadLetters.effects.all()).toEqual([])
  })

  it("still retries a dead actor message without --kind and prints messageId and requestId", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadMessage(runtime)
    const deadLetter = (await runtime.deadLetters.all())[0]!

    const printed = await cliJson<PrintedRetriedMessage>(runtime, [
      "retry-dead-letter",
      deadLetter.id,
    ])

    expect(Object.keys(printed).sort()).toEqual(["messageId", "requestId"])
    expect(printed.requestId).toEqual(expect.any(String))
    expect(printed.requestId).not.toBe("")
    const updated = await runtime.deadLetters.all()
    expect(updated).toHaveLength(1)
    expect(updated[0]!.retriedMessageId).toBe(printed.messageId)
  })

  it("rejects an unknown kind, a missing id, and unknown options", async () => {
    runtime = configuredRuntime()

    await expect(run(["retry-dead-letter", "missing", "--kind", "messages"])).rejects.toThrow(
      new TypeError("retry-dead-letter kind must be effects or broadcasts"),
    )
    await expect(run(["retry-dead-letter"])).rejects.toThrow(
      "retry-dead-letter requires exactly one argument",
    )
    await expect(
      run(["retry-dead-letter", "missing", "extra", "--kind", "effects"]),
    ).rejects.toThrow("retry-dead-letter requires exactly one argument")
    await expect(run(["retry-dead-letter", "missing", "--bogus", "value"])).rejects.toThrow(
      "retry-dead-letter does not accept --bogus",
    )
  })

  it("extends SolidObjectsError from UnknownDeadRow", () => {
    expect(new UnknownDeadRow("unknown effect missing")).toBeInstanceOf(SolidObjectsError)
    expect(new UnknownDeadRow("unknown effect missing")).toMatchObject({
      name: "UnknownDeadRow",
      message: "unknown effect missing",
    })
  })

  it("rejects an unknown effect or broadcast id with UnknownDeadRow", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    const effectError = await rejectionOf(
      run(["retry-dead-letter", "missing", "--kind", "effects"]),
    )
    expect(effectError).toBeInstanceOf(UnknownDeadRow)
    expect(effectError).toBeInstanceOf(SolidObjectsError)
    expect(effectError).toMatchObject({
      name: "UnknownDeadRow",
      message: "unknown effect missing",
    })

    const broadcastError = await rejectionOf(
      run(["retry-dead-letter", "missing", "--kind", "broadcasts"]),
    )
    expect(broadcastError).toBeInstanceOf(UnknownDeadRow)
    expect(broadcastError).toBeInstanceOf(SolidObjectsError)
    expect(broadcastError).toMatchObject({
      name: "UnknownDeadRow",
      message: "unknown broadcast missing",
    })
  })

  it("rejects with Unauthorized and leaves dead rows untouched when retry is denied", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        if (input.action === "retry") {
          authorizations.push({
            action: input.action,
            resource: input.resource,
            resourceId: input.resourceId,
            authorizationContext: input.authorizationContext,
          })
          return false
        }
        return true
      },
    })
    await runtime.install()
    await createDeadEffects(runtime, 1)
    await createDeadBroadcast(runtime)
    const effectId = (await runtime.deadLetters.effects.all())[0]!.id
    const broadcastId = (await runtime.deadLetters.broadcasts.all())[0]!.id

    await expect(run(["retry-dead-letter", effectId, "--kind", "effects"])).rejects.toBeInstanceOf(
      Unauthorized,
    )
    await expect(
      run(["retry-dead-letter", broadcastId, "--kind", "broadcasts"]),
    ).rejects.toBeInstanceOf(Unauthorized)

    expect(authorizations).toEqual([
      {
        action: "retry",
        resource: "effect_dead_letters",
        resourceId: effectId,
        authorizationContext: { source: "cli" },
      },
      {
        action: "retry",
        resource: "broadcast_dead_letters",
        resourceId: broadcastId,
        authorizationContext: { source: "cli" },
      },
    ])
    expect(await runtime.deadLetters.effects.all()).toHaveLength(1)
    expect(await runtime.deadLetters.broadcasts.all()).toHaveLength(1)
  })

  it("lists the new option in --help", async () => {
    const output: string[] = []

    expect(
      await runCli(["--help"], {
        write: (value) => output.push(value),
      }),
    ).toBe(0)
    expect(output.join("")).toContain("retry-dead-letter ID [--kind effects|broadcasts]\n")
    expect(output.join("")).not.toContain("retry-dead-letter ID\n")
  })
})

function run(argumentsValue: string[]): Promise<number> {
  return runCli(argumentsValue, {
    loadRuntime: async () => runtime!,
    write: () => {},
    closeRuntime: false,
  })
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  return undefined
}

async function cliJson<T>(
  currentRuntime: SolidObjectsRuntime,
  argumentsValue: string[],
): Promise<T> {
  const output: string[] = []
  const exitCode = await runCli(argumentsValue, {
    loadRuntime: async () => currentRuntime,
    write: (value) => output.push(value),
    closeRuntime: false,
  })
  expect(exitCode).toBe(0)
  return JSON.parse(output.join("")) as T
}

async function createDeadEffects(
  currentRuntime: SolidObjectsRuntime,
  count: number,
): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await currentRuntime.ref(RetryDeadRowActor, `order-${index}`).send.place()
  }
  await currentRuntime.worker().runUntilIdle()
  await currentRuntime.effectWorker().runUntilIdle()
  expect(await currentRuntime.deadLetters.effects.all()).toHaveLength(count)
}

async function createDeadBroadcast(currentRuntime: SolidObjectsRuntime): Promise<void> {
  deliverBroadcast = () => {
    throw new Error("transport down")
  }
  await currentRuntime.ref(RetryDeadRowBroadcastActor, "one").send.touch()
  await currentRuntime.worker().runUntilIdle()
  await currentRuntime.broadcastWorker().runUntilIdle()
  expect(await currentRuntime.deadLetters.broadcasts.all()).toHaveLength(1)
}

async function createDeadMessage(currentRuntime: SolidObjectsRuntime): Promise<void> {
  await currentRuntime.ref(RetryDeadRowFailureActor, "one").send.fail()
  await currentRuntime.worker().runUntilIdle()
  expect(await currentRuntime.deadLetters.all()).toHaveLength(1)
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
    maxAttempts: 1,
    retryDelayMilliseconds: () => 0,
    broadcast: async () => deliverBroadcast(),
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  })
  runtime.register(RetryDeadRowActor)
  runtime.register(RetryDeadRowFailureActor)
  runtime.register(RetryDeadRowBroadcastActor)
  runtime.registerEffect("explode", () => {
    throw new Error("declined")
  })
  return runtime
}
