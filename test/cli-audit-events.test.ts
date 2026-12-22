import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { Unauthorized } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class AuditCliActor extends Actor {
  static override readonly actorType = "AuditCliActor"

  place(): void {
    this.emit("settle", { arguments: { order: "one" } })
  }
}

interface PrintedEvent {
  id: string
  action: string
  kind: string
  subjectId: string | null
  filters: unknown
  actor: string | null
  occurredAt: string
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  const created = configure({
    database: sqlite({ path: ":memory:" }),
    maxAttempts: 1,
    retryDelayMilliseconds: () => 0,
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    administrationIdentity: (context) => `id:${String(context)}`,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    ...overrides,
  })
  created.register(AuditCliActor)
  created.registerEffect("settle", () => {
    throw new Error("declined")
  })
  return created
}

function run(argumentsValue: string[]): Promise<number> {
  return runCli(argumentsValue, {
    loadRuntime: async () => runtime!,
    write: () => {},
    closeRuntime: false,
  })
}

async function auditEvents(
  currentRuntime: SolidObjectsRuntime,
  ...argumentsValue: string[]
): Promise<PrintedEvent[]> {
  const output: string[] = []
  const exitCode = await runCli(["audit-events", ...argumentsValue], {
    loadRuntime: async () => currentRuntime,
    write: (value) => output.push(value),
    closeRuntime: false,
  })

  expect(exitCode).toBe(0)
  return JSON.parse(output.join("")) as PrintedEvent[]
}

function jsonValue(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value))
}

async function deadEffects(currentRuntime: SolidObjectsRuntime, count: number): Promise<string[]> {
  for (let index = 0; index < count; index += 1) {
    await currentRuntime.ref(AuditCliActor, `order-${index}`).send.place()
  }
  await currentRuntime.worker().runUntilIdle()
  await currentRuntime.settings.database.transaction(async (connection) => {
    const now = await connection.nowMilliseconds()
    await connection.run(
      `UPDATE ${currentRuntime.repository.table("effects")} SET status = 'dead', failed_at_ms = ?
       WHERE status <> 'dead'`,
      [now],
    )
  })
  const effects = await currentRuntime.deadLetters.effects.all()
  expect(effects).toHaveLength(count)
  return effects.map(({ id }) => id)
}

async function recordEvents(
  currentRuntime: SolidObjectsRuntime,
): Promise<{ effectId: string; taskId: string }> {
  const [effectId] = await deadEffects(currentRuntime, 3)
  await currentRuntime.deadLetters.effects.retry(effectId!, { authorizationContext: "op" })
  await currentRuntime.deadLetters.effects.retry(effectId!, { authorizationContext: "op2" })
  const task = await currentRuntime.deadLetters.effects.redrive({
    actorType: AuditCliActor.actorType,
    limit: 5,
    authorizationContext: "op",
  })
  await task.cancel({ authorizationContext: "op" })
  return { effectId: effectId!, taskId: task.id }
}

describe("solid-objects audit-events", () => {
  it("prints an empty list when nothing has been administered", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    expect(await auditEvents(runtime)).toEqual([])
  })

  it("prints the same audit events as the API newest first", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const { effectId, taskId } = await recordEvents(runtime)

    const printed = await auditEvents(runtime)

    expect(printed).toEqual(
      jsonValue(
        await runtime.administrationEvents.all({ authorizationContext: { source: "cli" } }),
      ),
    )
    expect(
      printed.map(({ action, kind, subjectId, filters, actor, occurredAt }) => ({
        action,
        kind,
        subjectId,
        filters,
        actor,
        occurredAt: typeof occurredAt,
      })),
    ).toEqual([
      {
        action: "redrive.cancel",
        kind: "effect",
        subjectId: taskId,
        filters: { actorType: "AuditCliActor", failedAfter: null, limit: 5 },
        actor: "id:op",
        occurredAt: "string",
      },
      {
        action: "redrive.start",
        kind: "effect",
        subjectId: taskId,
        filters: { actorType: "AuditCliActor", failedAfter: null, limit: 5 },
        actor: "id:op",
        occurredAt: "string",
      },
      {
        action: "dead_letter.retry",
        kind: "effect",
        subjectId: effectId,
        filters: null,
        actor: "id:op2",
        occurredAt: "string",
      },
      {
        action: "dead_letter.retry",
        kind: "effect",
        subjectId: effectId,
        filters: null,
        actor: "id:op",
        occurredAt: "string",
      },
    ])
    const occurredAt = printed.map((event) => Date.parse(event.occurredAt))
    expect(occurredAt.every(Number.isFinite)).toBe(true)
    expect(occurredAt).toEqual([...occurredAt].sort((left, right) => right - left))
    expect(
      printed.every((event) =>
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(event.occurredAt),
      ),
    ).toBe(true)
  })

  it("narrows events with --action, --kind, --subject-id, and --limit", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const { effectId, taskId } = await recordEvents(runtime)

    const retries = await auditEvents(runtime, "--action", "dead_letter.retry")
    expect(retries).toEqual(
      jsonValue(
        await runtime.administrationEvents.all({
          action: "dead_letter.retry",
          authorizationContext: { source: "cli" },
        }),
      ),
    )
    expect(retries).toHaveLength(2)
    expect(retries.every(({ subjectId }) => subjectId === effectId)).toBe(true)

    const effects = await auditEvents(runtime, "--kind", "effect")
    expect(effects).toEqual(
      jsonValue(
        await runtime.administrationEvents.all({
          kind: "effect",
          authorizationContext: { source: "cli" },
        }),
      ),
    )
    expect(effects).toHaveLength(4)
    expect(await auditEvents(runtime, "--kind", "message")).toEqual([])

    const redrive = await auditEvents(runtime, "--subject-id", taskId)
    expect(redrive).toEqual(
      jsonValue(
        await runtime.administrationEvents.all({
          subjectId: taskId,
          authorizationContext: { source: "cli" },
        }),
      ),
    )
    expect(redrive.map(({ action }) => action)).toEqual(["redrive.cancel", "redrive.start"])

    const limited = await auditEvents(runtime, "--limit", "1")
    expect(limited).toEqual(
      jsonValue(
        await runtime.administrationEvents.all({
          limit: 1,
          authorizationContext: { source: "cli" },
        }),
      ),
    )
    expect(limited).toHaveLength(1)
    expect(limited[0]?.action).toBe("redrive.cancel")
    expect(await auditEvents(runtime, "--limit=1")).toEqual(limited)

    const combined = await auditEvents(
      runtime,
      "--action",
      "redrive.start",
      "--kind",
      "effect",
      "--subject-id",
      taskId,
      "--limit",
      "1",
    )
    expect(combined).toEqual(
      jsonValue(
        await runtime.administrationEvents.all({
          action: "redrive.start",
          kind: "effect",
          subjectId: taskId,
          limit: 1,
          authorizationContext: { source: "cli" },
        }),
      ),
    )
    expect(combined).toHaveLength(1)
  })

  it("rejects an invalid --limit with the runtime RangeError", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    for (const limit of ["0", "1001"]) {
      await expect(run(["audit-events", "--limit", limit])).rejects.toThrow(
        new RangeError("administration event limit must be an integer between 1 and 1000"),
      )
    }
  })

  it("rejects unexpected options and positional arguments", async () => {
    runtime = configuredRuntime()

    await expect(run(["audit-events", "--status", "x"])).rejects.toThrow(
      new TypeError("audit-events does not accept --status"),
    )
    await expect(run(["audit-events", "extra"])).rejects.toThrow(
      new TypeError("audit-events does not accept positional arguments"),
    )
  })

  it("requires administration authorization with the CLI context", async () => {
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
    await runtime.install()

    await expect(run(["audit-events"])).rejects.toBeInstanceOf(Unauthorized)
    expect(authorizations).toEqual([
      {
        action: "inspect",
        resource: "administration_events",
        authorizationContext: { source: "cli" },
      },
    ])
  })

  it("lists audit-events in --help", async () => {
    const output: string[] = []

    expect(await runCli(["--help"], { write: (value) => output.push(value) })).toBe(0)
    const text = output.join("")
    expect(text).toContain(
      "audit-events [--action ACTION] [--kind KIND] [--subject-id ID] [--limit N]\n",
    )
    expect(text.indexOf("audit-events")).toBeGreaterThan(text.indexOf("cancel-redrive ID"))
  })
})
