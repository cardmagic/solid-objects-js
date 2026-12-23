import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { Unauthorized } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class DeadLetterCliActor extends Actor {
  static override readonly actorType = "DeadLetterCliActor"

  place(): void {
    this.emit("explode", { arguments: { order: "one" } })
  }
}

class DeadLetterCliFailureActor extends Actor {
  static override readonly actorType = "DeadLetterCliFailureActor"

  fail(): void {
    throw new Error("boom")
  }
}

class RedriveCliBroadcastActor extends Actor {
  static override readonly actorType = "RedriveCliBroadcastActor"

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
}

interface PrintedTask {
  id: string
  kind: "effect" | "broadcast"
  filters: { actorType: string | null; failedAfter: number | null; limit: number | null }
  status: string
  moved: number
  remaining: number
}

let runtime: SolidObjectsRuntime | undefined
let deliverBroadcast: () => void = () => {}

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
  deliverBroadcast = () => {}
})

describe("solid-objects dead-letters --kind", () => {
  it("lists dead effects and dead broadcasts while plain dead-letters stays unchanged", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadEffects(runtime, 2)
    await createDeadBroadcast(runtime)
    await createDeadMessage(runtime)

    const effects = await cliJson<PrintedDeadRow[]>(runtime, ["dead-letters", "--kind", "effects"])
    expect(effects).toEqual(
      jsonValue(
        await runtime.deadLetters.effects.all({
          authorizationContext: { source: "cli" },
        }),
      ),
    )
    expect(effects).toHaveLength(2)
    expect(effects.map(({ kind }) => kind)).toEqual(["effect", "effect"])
    expect(effects.map(({ actorType }) => actorType)).toEqual([
      "DeadLetterCliActor",
      "DeadLetterCliActor",
    ])

    const broadcasts = await cliJson<PrintedDeadRow[]>(runtime, [
      "dead-letters",
      "--kind=broadcasts",
    ])
    expect(broadcasts).toEqual(
      jsonValue(
        await runtime.deadLetters.broadcasts.all({
          authorizationContext: { source: "cli" },
        }),
      ),
    )
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]).toMatchObject({
      kind: "broadcast",
      actorType: "RedriveCliBroadcastActor",
      actorId: "one",
      status: "dead",
    })

    const plain = await cliJson<{ actorType: string }[]>(runtime, ["dead-letters"])
    expect(plain).toEqual(
      jsonValue(
        await runtime.deadLetters.all({
          authorizationContext: { source: "cli" },
        }),
      ),
    )
    expect(plain.map(({ actorType }) => actorType)).toEqual(["DeadLetterCliFailureActor"])
  })

  it("rejects an unknown dead-letter kind", async () => {
    runtime = configuredRuntime()

    await expect(run(["dead-letters", "--kind", "messages"])).rejects.toThrow(
      new TypeError("dead-letter kind must be effects or broadcasts"),
    )
  })

  it("filters dead effects and broadcasts with --kind by actor type and actor id", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadEffects(runtime, 2)
    await createDeadBroadcast(runtime)

    const effectsById = await cliJson<PrintedDeadRow[]>(runtime, [
      "dead-letters",
      "--kind",
      "effects",
      "--actor-id",
      "order-1",
    ])
    expect(effectsById).toEqual(
      jsonValue(
        await runtime.deadLetters.effects.all({
          authorizationContext: { source: "cli" },
          actorId: "order-1",
        }),
      ),
    )
    expect(effectsById.map(({ actorId }) => actorId)).toEqual(["order-1"])

    const broadcastsByType = await cliJson<PrintedDeadRow[]>(runtime, [
      "dead-letters",
      "--kind",
      "broadcasts",
      "--actor-type",
      "RedriveCliBroadcastActor",
    ])
    expect(broadcastsByType).toEqual(
      jsonValue(
        await runtime.deadLetters.broadcasts.all({
          authorizationContext: { source: "cli" },
          actorType: "RedriveCliBroadcastActor",
        }),
      ),
    )
    expect(broadcastsByType).toHaveLength(1)

    const effectByBoth = await cliJson<PrintedDeadRow[]>(runtime, [
      "dead-letters",
      "--kind",
      "effects",
      "--actor-type",
      "DeadLetterCliActor",
      "--actor-id",
      "order-0",
    ])
    expect(effectByBoth).toEqual(
      jsonValue(
        await runtime.deadLetters.effects.all({
          authorizationContext: { source: "cli" },
          actorType: "DeadLetterCliActor",
          actorId: "order-0",
        }),
      ),
    )
    expect(effectByBoth.map(({ actorId }) => actorId)).toEqual(["order-0"])

    expect(
      await cliJson<PrintedDeadRow[]>(runtime, [
        "dead-letters",
        "--kind",
        "effects",
        "--actor-type",
        "RedriveCliBroadcastActor",
      ]),
    ).toEqual([])
    expect(
      await cliJson<PrintedDeadRow[]>(runtime, [
        "dead-letters",
        "--kind",
        "broadcasts",
        "--actor-id",
        "missing",
      ]),
    ).toEqual([])
  })

  it("filters dead effects by a flag-like actor id through the equals option form", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await runtime.ref(DeadLetterCliActor, "--shard").send.place()
    await runtime.worker().runUntilIdle()
    await runtime.effectWorker().runUntilIdle()
    expect(await runtime.deadLetters.effects.all()).toHaveLength(1)

    const effects = await cliJson<PrintedDeadRow[]>(runtime, [
      "dead-letters",
      "--kind=effects",
      "--actor-id=--shard",
    ])
    expect(effects.map(({ actorId }) => actorId)).toEqual(["--shard"])
  })
})

describe("solid-objects start-redrive", () => {
  it("starts an effect redrive, prints the task, and writes one redrive.start audit row", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadEffects(runtime, 3)

    const printed = await cliJson<PrintedTask>(runtime, ["start-redrive", "effects"])

    expect(printed).toMatchObject({
      kind: "effect",
      status: "running",
      moved: 0,
      remaining: 3,
      filters: { actorType: null, failedAfter: null, limit: null },
    })
    expect(typeof printed.id).toBe("string")
    expect(printed).not.toHaveProperty("cancel")

    const tasks = await runtime.redrives.all({ authorizationContext: { source: "cli" } })
    expect(tasks).toHaveLength(1)
    expect(tasks[0]!.id).toBe(printed.id)
    expect(tasks[0]!.kind).toBe("effect")

    const auditRows = await runtime.settings.database.connection((connection) =>
      connection.all<{ action: string; kind: string; subject_id: string | null }>(
        `SELECT action, kind, subject_id FROM ${runtime!.repository.table("administration_events")}
         WHERE action = 'redrive.start'`,
      ),
    )
    expect(auditRows).toEqual([{ action: "redrive.start", kind: "effect", subject_id: printed.id }])
  })

  it("passes --actor-type, --failed-after, and --limit to a broadcast redrive", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadBroadcast(runtime)
    const failedAfter = "2020-01-01T00:00:00.000Z"

    const printed = await cliJson<PrintedTask>(runtime, [
      "start-redrive",
      "broadcasts",
      "--actor-type",
      "RedriveCliBroadcastActor",
      "--failed-after",
      failedAfter,
      "--limit",
      "2",
    ])

    expect(printed).toMatchObject({
      kind: "broadcast",
      status: "running",
      moved: 0,
      remaining: 1,
      filters: {
        actorType: "RedriveCliBroadcastActor",
        failedAfter: Date.parse(failedAfter),
        limit: 2,
      },
    })
    expect(printed).not.toHaveProperty("cancel")

    const tasks = await runtime.redrives.all({ authorizationContext: { source: "cli" } })
    expect(tasks).toHaveLength(1)
    expect(tasks[0]!.id).toBe(printed.id)
    expect(tasks[0]!.filters).toEqual(printed.filters)

    for (const failedAfterValue of ["2020-01-01", "2020-01-01T02:00:00+02:00"]) {
      const repeated = await cliJson<PrintedTask>(runtime, [
        "start-redrive",
        "broadcasts",
        "--actor-type",
        "RedriveCliBroadcastActor",
        "--failed-after",
        failedAfterValue,
        "--limit",
        "2",
      ])
      expect(repeated.id).toBe(printed.id)
    }
  })

  it("accepts an ISO date in the first century for --failed-after", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadBroadcast(runtime)

    const printed = await cliJson<PrintedTask>(runtime, [
      "start-redrive",
      "broadcasts",
      "--failed-after",
      "0050-01-01T00:00:00Z",
    ])

    expect(printed.filters.failedAfter).toBe(Date.parse("0050-01-01T00:00:00Z"))
  })

  it("rejects an unknown or missing kind and invalid options", async () => {
    runtime = configuredRuntime()

    await expect(run(["start-redrive"])).rejects.toThrow(
      "start-redrive requires exactly one argument",
    )
    await expect(run(["start-redrive", "effects", "extra"])).rejects.toThrow(
      "start-redrive requires exactly one argument",
    )
    await expect(run(["start-redrive", "messages"])).rejects.toThrow(
      new TypeError("redrive kind must be effects or broadcasts"),
    )
    await expect(run(["start-redrive", "effects", "--limit", "0"])).rejects.toThrow(
      new TypeError("limit must be a positive safe integer"),
    )
    for (const failedAfter of [
      "nonsense",
      "Jan 1 2026",
      "1/1/2026",
      "2020-1-1",
      "2020-01-01 00:00:00",
      "2026-01-01T00:00:00",
      "2026-01-01T00:00",
      "2026-02-30",
      "2026-02-30T00:00:00Z",
    ]) {
      await expect(
        run(["start-redrive", "effects", "--failed-after", failedAfter]),
      ).rejects.toThrow(new TypeError("--failed-after must be an ISO date"))
    }
    await expect(run(["start-redrive", "effects", "--bogus", "value"])).rejects.toThrow(
      "start-redrive does not accept --bogus",
    )
  })

  it("requires administration authorization for both commands", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        authorizations.push({
          action: input.action,
          resource: input.resource,
          authorizationContext: input.authorizationContext,
        })
        return false
      },
    })

    await expect(run(["dead-letters", "--kind", "effects"])).rejects.toBeInstanceOf(Unauthorized)
    await expect(run(["start-redrive", "effects"])).rejects.toBeInstanceOf(Unauthorized)
    expect(authorizations).toEqual([
      {
        action: "inspect",
        resource: "effect_dead_letters",
        authorizationContext: { source: "cli" },
      },
      {
        action: "redrive",
        resource: "effect_dead_letters",
        authorizationContext: { source: "cli" },
      },
    ])
  })

  it("lists both commands in --help", async () => {
    const output: string[] = []

    expect(
      await runCli(["--help"], {
        write: (value) => output.push(value),
      }),
    ).toBe(0)
    expect(output.join("")).toContain("dead-letters [--actor-type TYPE] [--actor-id ID]\n")
    expect(output.join("")).toContain(
      "dead-letters --kind effects|broadcasts [--actor-type TYPE] [--actor-id ID]\n",
    )
    expect(
      output
        .join("")
        .split("\n")
        .filter((line) => line.includes("dead-letters ")),
    ).toEqual([
      "  dead-letters [--actor-type TYPE] [--actor-id ID]",
      "  dead-letters --kind effects|broadcasts [--actor-type TYPE] [--actor-id ID]",
    ])
    expect(output.join("")).toContain(
      "start-redrive effects|broadcasts [--actor-type TYPE] [--failed-after ISO_DATE] [--limit N]",
    )
  })
})

function run(argumentsValue: string[]): Promise<number> {
  return runCli(argumentsValue, {
    loadRuntime: async () => runtime!,
    write: () => {},
    closeRuntime: false,
  })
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

function jsonValue(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value))
}

async function createDeadEffects(
  currentRuntime: SolidObjectsRuntime,
  count: number,
): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await currentRuntime.ref(DeadLetterCliActor, `order-${index}`).send.place()
  }
  await currentRuntime.worker().runUntilIdle()
  await currentRuntime.effectWorker().runUntilIdle()
  expect(await currentRuntime.deadLetters.effects.all()).toHaveLength(count)
}

async function createDeadBroadcast(currentRuntime: SolidObjectsRuntime): Promise<void> {
  deliverBroadcast = () => {
    throw new Error("transport down")
  }
  await currentRuntime.ref(RedriveCliBroadcastActor, "one").send.touch()
  await currentRuntime.worker().runUntilIdle()
  await currentRuntime.broadcastWorker().runUntilIdle()
  expect(await currentRuntime.deadLetters.broadcasts.all()).toHaveLength(1)
}

async function createDeadMessage(currentRuntime: SolidObjectsRuntime): Promise<void> {
  await currentRuntime.ref(DeadLetterCliFailureActor, "one").send.fail()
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
  runtime.register(DeadLetterCliActor)
  runtime.register(DeadLetterCliFailureActor)
  runtime.register(RedriveCliBroadcastActor)
  runtime.registerEffect("explode", () => {
    throw new Error("declined")
  })
  return runtime
}
