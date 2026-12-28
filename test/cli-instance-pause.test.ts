import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { SolidObjectsError, Unauthorized } from "../src/errors.js"
import { UnknownInstance } from "../src/index.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class CliPauseActor extends Actor {
  static override readonly actorType = "CliPauseActor"

  ping(): void {}
}

interface AuditRow {
  action: string
  kind: string
  subject_id: string | null
  actor: string | null
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("solid-objects pause-instance and resume-instance", () => {
  it("pauses and resumes an instance, printing the result as JSON", async () => {
    runtime = configuredRuntime({
      administrationIdentity: (context) => `source:${(context as { source: string }).source}`,
    })
    await runtime.install()
    await CliPauseActor.ref("cli").ping()
    const instance = await runtime.repository.findInstanceByIdentity(CliPauseActor.actorType, "cli")
    expect(instance).toBeDefined()

    expect(await cliJson(["pause-instance", CliPauseActor.actorType, "cli"])).toEqual({
      actorType: CliPauseActor.actorType,
      actorId: "cli",
      paused: true,
      changed: true,
    })
    expect(Number((await instanceRow("cli"))?.paused)).toBe(1)
    expect(await cliJson(["pause-instance", CliPauseActor.actorType, "cli"])).toEqual({
      actorType: CliPauseActor.actorType,
      actorId: "cli",
      paused: true,
      changed: false,
    })
    expect(await cliJson(["resume-instance", CliPauseActor.actorType, "cli"])).toEqual({
      actorType: CliPauseActor.actorType,
      actorId: "cli",
      paused: false,
      changed: true,
    })
    expect(Number((await instanceRow("cli"))?.paused)).toBe(0)

    const events = await auditRows()
    expect(events).toEqual([
      {
        action: "instance.pause",
        kind: "instance",
        subject_id: instance!.id,
        actor: "source:cli",
      },
      {
        action: "instance.resume",
        kind: "instance",
        subject_id: instance!.id,
        actor: "source:cli",
      },
    ])
  })

  it("requires administration authorization with the CLI context", async () => {
    const calls: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        calls.push(input)
        return false
      },
    })
    await runtime.install()
    await CliPauseActor.ref("denied").ping()
    await runtime.repository.setInstancePaused({
      actorType: CliPauseActor.actorType,
      actorId: "denied",
      paused: true,
    })

    await expect(
      cliRaw(["pause-instance", CliPauseActor.actorType, "denied"]),
    ).rejects.toBeInstanceOf(Unauthorized)
    await expect(
      cliRaw(["resume-instance", CliPauseActor.actorType, "denied"]),
    ).rejects.toBeInstanceOf(Unauthorized)
    expect(calls).toEqual([
      {
        action: "pause",
        resource: "instances",
        resourceId: JSON.stringify([CliPauseActor.actorType, "denied"]),
        authorizationContext: { source: "cli" },
      },
      {
        action: "resume",
        resource: "instances",
        resourceId: JSON.stringify([CliPauseActor.actorType, "denied"]),
        authorizationContext: { source: "cli" },
      },
    ])
    expect(Number((await instanceRow("denied"))?.paused)).toBe(1)
    expect(await auditRows()).toHaveLength(0)
  })

  it("fails with UnknownInstance for an unknown instance", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    for (const command of ["pause-instance", "resume-instance"]) {
      const error = await rejectionOf(cliRaw([command, "MissingActor", "missing-1"]))
      expect(error).toBeInstanceOf(UnknownInstance)
      expect(error).toBeInstanceOf(SolidObjectsError)
      expect(error).toMatchObject({
        name: "UnknownInstance",
        message: "unknown instance MissingActor missing-1",
      })
    }
    expect(await auditRows()).toHaveLength(0)
  })

  it("requires exactly an actor type and actor id", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    for (const command of ["pause-instance", "resume-instance"]) {
      await expect(cliRaw([command])).rejects.toThrow(`${command} requires exactly two arguments`)
      await expect(cliRaw([command, CliPauseActor.actorType])).rejects.toThrow(
        `${command} requires exactly two arguments`,
      )
      await expect(cliRaw([command, CliPauseActor.actorType, "id", "extra"])).rejects.toThrow(
        `${command} requires exactly two arguments`,
      )
      await expect(cliRaw([command, CliPauseActor.actorType, "id", "--force"])).rejects.toThrow(
        TypeError,
      )
    }
  })

  it("lists both commands in --help", async () => {
    const output: string[] = []

    expect(
      await runCli(["--help"], {
        write: (value) => output.push(value),
      }),
    ).toBe(0)
    expect(output.join("")).toContain("pause-instance ACTOR_TYPE ACTOR_ID\n")
    expect(output.join("")).toContain("resume-instance ACTOR_TYPE ACTOR_ID\n")
  })
})

async function cliRaw(argumentsValue: string[]): Promise<number> {
  return await runCli(argumentsValue, {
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

async function cliJson<T>(argumentsValue: string[]): Promise<T> {
  const output: string[] = []
  const exitCode = await runCli(argumentsValue, {
    loadRuntime: async () => runtime!,
    write: (value) => output.push(value),
    closeRuntime: false,
  })
  expect(exitCode).toBe(0)
  return JSON.parse(output.join("")) as T
}

async function instanceRow(
  actorId: string,
): Promise<Awaited<ReturnType<SolidObjectsRuntime["repository"]["findInstanceByIdentity"]>>> {
  return await runtime!.repository.findInstanceByIdentity(CliPauseActor.actorType, actorId)
}

async function auditRows(): Promise<AuditRow[]> {
  return await runtime!.settings.database.connection((connection) =>
    connection.all<AuditRow>(
      `SELECT action, kind, subject_id, actor FROM
       ${runtime!.repository.table("administration_events")} ORDER BY id`,
    ),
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
    authorizeAdministration: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    ...overrides,
  })
}
