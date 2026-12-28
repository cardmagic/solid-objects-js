import { afterEach, describe, expect, it, vi } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { SolidObjectsError, Unauthorized } from "../src/errors.js"
import { RedriveNotStarted, UnknownRedrive } from "../src/index.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class RedriveCliActor extends Actor {
  static override readonly actorType = "RedriveCliActor"

  place(): void {
    this.emit("explode", { arguments: { order: "one" } })
  }
}

interface ListedRedrive {
  id: string
  kind: string
  status: string
  moved: number
  remaining: number
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("solid-objects redrives", () => {
  it("prints an empty list when no redrives exist", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    expect(await listRedrives(runtime)).toEqual([])
  })

  it("lists the same tasks as the API and filters by --status", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadEffects(runtime, 5)

    const completed = await runtime.deadLetters.effects.redrive({ limit: 2 })
    await drainRedrives(runtime)
    expect((await runtime.redrives.find(completed.id)).status).toBe("completed")

    const cancelled = await runtime.deadLetters.effects.redrive()
    expect((await cancelled.cancel()).status).toBe("cancelled")

    const running = await runtime.deadLetters.effects.redrive()
    const cliTasks = await listRedrives(runtime)
    const apiTasks = await runtime.redrives.all({
      authorizationContext: { source: "cli" },
    })

    expect(cliTasks.map(taskSummary)).toEqual(apiTasks.map(taskSummary))
    expect(cliTasks).toHaveLength(3)
    expect(cliTasks.find(({ id }) => id === running.id)).toMatchObject({
      id: running.id,
      kind: "effect",
      status: "running",
      moved: 0,
      remaining: 3,
    })
    expect(cliTasks.find(({ id }) => id === completed.id)).toMatchObject({
      id: completed.id,
      kind: "effect",
      status: "completed",
      moved: 2,
      remaining: 0,
    })
    expect(cliTasks.find(({ id }) => id === cancelled.id)).toMatchObject({
      id: cancelled.id,
      kind: "effect",
      status: "cancelled",
      moved: 0,
      remaining: 0,
    })

    expect((await listRedrives(runtime, "--status", "running")).map(({ id }) => id)).toEqual([
      running.id,
    ])
    expect((await listRedrives(runtime, "--status=running")).map(({ id }) => id)).toEqual([
      running.id,
    ])
    expect((await listRedrives(runtime, "--status", "completed")).map(({ id }) => id)).toEqual([
      completed.id,
    ])
    expect((await listRedrives(runtime, "--status", "cancelled")).map(({ id }) => id)).toEqual([
      cancelled.id,
    ])
  })

  it("rejects an unknown --status value", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await expect(listRedrives(runtime, "--status", "bogus")).rejects.toThrow(
      new TypeError("redrive status must be running, completed, or cancelled"),
    )
  })

  it("cancels a running redrive and writes one redrive.cancel audit row", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadEffects(runtime, 3)
    const task = await runtime.deadLetters.effects.redrive()
    const output: string[] = []

    const exitCode = await runCli(["cancel-redrive", task.id], {
      loadRuntime: async () => runtime!,
      write: (value) => output.push(value),
      closeRuntime: false,
    })

    expect(exitCode).toBe(0)
    expect(JSON.parse(output.join(""))).toMatchObject({ id: task.id, status: "cancelled" })
    expect((await runtime.redrives.find(task.id)).status).toBe("cancelled")
    const events = await runtime.settings.database.connection((connection) =>
      connection.all<{ action: string; subject_id: string | null }>(
        `SELECT action, subject_id FROM ${runtime!.repository.table("administration_events")}
         WHERE action = 'redrive.cancel'`,
      ),
    )
    expect(events).toEqual([{ action: "redrive.cancel", subject_id: task.id }])
  })

  it("extends SolidObjectsError from the redrive error classes", () => {
    expect(new UnknownRedrive("unknown redrive redrive_missing")).toBeInstanceOf(SolidObjectsError)
    expect(new RedriveNotStarted("could not start a effect redrive")).toBeInstanceOf(
      SolidObjectsError,
    )
    expect(new UnknownRedrive("unknown redrive redrive_missing")).toMatchObject({
      name: "UnknownRedrive",
      message: "unknown redrive redrive_missing",
    })
    expect(new RedriveNotStarted("could not start a effect redrive")).toMatchObject({
      name: "RedriveNotStarted",
      message: "could not start a effect redrive",
    })
  })

  it("rejects an unknown redrive id with UnknownRedrive", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    const cancelError = await rejectionOf(
      runCli(["cancel-redrive", "redrive_missing"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    )
    expect(cancelError).toBeInstanceOf(UnknownRedrive)
    expect(cancelError).toBeInstanceOf(SolidObjectsError)
    expect(cancelError).toMatchObject({
      name: "UnknownRedrive",
      message: "unknown redrive redrive_missing",
    })

    const lookupError = await rejectionOf(runtime.redrives.find("redrive_missing"))
    expect(lookupError).toBeInstanceOf(UnknownRedrive)
    expect(lookupError).toBeInstanceOf(SolidObjectsError)
    expect(lookupError).toMatchObject({
      name: "UnknownRedrive",
      message: "unknown redrive redrive_missing",
    })
  })

  it("rejects a redrive that cannot start with RedriveNotStarted", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const audit = vi
      .spyOn(runtime, "writeAdministrationEvent")
      .mockRejectedValueOnce(new Error("audit write failed"))

    const error = await rejectionOf(
      runtime.redrives.start({
        kind: "effect",
        filters: { actorType: null, failedAfter: null, limit: null },
      }),
    )
    audit.mockRestore()

    expect(error).toBeInstanceOf(RedriveNotStarted)
    expect(error).toBeInstanceOf(SolidObjectsError)
    expect(error).toMatchObject({
      name: "RedriveNotStarted",
      message: "could not start a effect redrive",
    })
    expect(await runtime.redrives.all()).toEqual([])
  })

  it("requires exactly one id and refuses unknown options or positionals", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const run = (argumentsValue: string[]) =>
      runCli(argumentsValue, {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      })

    await expect(run(["cancel-redrive"])).rejects.toThrow(
      "cancel-redrive requires exactly one argument",
    )
    await expect(run(["cancel-redrive", "one", "two"])).rejects.toThrow(
      "cancel-redrive requires exactly one argument",
    )
    await expect(run(["cancel-redrive", "--bogus", "value"])).rejects.toThrow(
      "cancel-redrive does not accept --bogus",
    )
    await expect(run(["redrives", "--bogus", "value"])).rejects.toThrow(
      "redrives does not accept --bogus",
    )
    await expect(run(["redrives", "--status"])).rejects.toThrow("--status requires a value")
    await expect(run(["redrives", "--status="])).rejects.toThrow("--status requires a value")
    await expect(run(["redrives", "extra"])).rejects.toThrow(
      "redrives does not accept positional arguments",
    )
  })

  it("requires administration authorization", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        authorizations.push({
          action: input.action,
          resource: input.resource,
          ...(input.resourceId === undefined ? {} : { resourceId: input.resourceId }),
          authorizationContext: input.authorizationContext,
        })
        return false
      },
    })
    await runtime.install()

    await expect(
      runCli(["redrives"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toBeInstanceOf(Unauthorized)
    await expect(
      runCli(["cancel-redrive", "redrive_one"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toBeInstanceOf(Unauthorized)
    expect(authorizations).toEqual([
      {
        action: "inspect",
        resource: "redrives",
        authorizationContext: { source: "cli" },
      },
      {
        action: "cancel",
        resource: "redrives",
        resourceId: "redrive_one",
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
    expect(output.join("")).toContain("redrives [--status STATUS]")
    expect(output.join("")).toContain("cancel-redrive ID")
  })
})

function taskSummary(task: { id: string; status: string; moved: number; remaining: number }): {
  id: string
  status: string
  moved: number
  remaining: number
} {
  return { id: task.id, status: task.status, moved: task.moved, remaining: task.remaining }
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  return undefined
}

async function drainRedrives(currentRuntime: SolidObjectsRuntime): Promise<void> {
  while (await currentRuntime.redrives.advance()) continue
}

async function listRedrives(
  currentRuntime: SolidObjectsRuntime,
  ...argumentsValue: string[]
): Promise<ListedRedrive[]> {
  const output: string[] = []
  const exitCode = await runCli(["redrives", ...argumentsValue], {
    loadRuntime: async () => currentRuntime,
    write: (value) => output.push(value),
    closeRuntime: false,
  })
  expect(exitCode).toBe(0)
  return JSON.parse(output.join("")) as ListedRedrive[]
}

async function createDeadEffects(
  currentRuntime: SolidObjectsRuntime,
  count: number,
): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await currentRuntime.ref(RedriveCliActor, `order-${index}`).send.place()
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
  expect(await currentRuntime.deadLetters.effects.all()).toHaveLength(count)
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  const created = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    maxAttempts: 1,
    retryDelayMilliseconds: () => 0,
    redriveBatchSize: 10,
    redriveBatchPauseMilliseconds: 0,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  })
  created.register(RedriveCliActor)
  created.registerEffect("explode", () => {
    throw new Error("declined")
  })
  runtime = created
  return created
}
