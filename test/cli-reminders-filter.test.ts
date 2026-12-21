import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { Unauthorized } from "../src/errors.js"
import type { ReminderPageOptions } from "../src/index.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class ReminderAdministrationActor extends Actor {
  static override readonly actorType = "ReminderAdministrationActor"

  count = 0

  arm({ at }: { at: string }): void {
    this.schedule({ at: new Date(at) }).increment()
  }

  increment(): void {
    this.count += 1
  }
}

class OtherReminderActor extends Actor {
  static override readonly actorType = "OtherReminderActor"

  count = 0

  arm({ at }: { at: string }): void {
    this.schedule({ at: new Date(at) }).increment()
  }

  increment(): void {
    this.count += 1
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("solid-objects reminders filters", () => {
  it("filters reminders by --actor-type, --actor-id, and both together", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createReminders(runtime)

    const all = await listReminders(runtime)
    expect(actorKeys(all)).toEqual(await apiActorKeys(runtime))
    expect(actorKeys(all)).toHaveLength(3)

    const administrationActor = await listReminders(
      runtime,
      "--actor-type",
      "ReminderAdministrationActor",
    )
    expect(actorKeys(administrationActor)).toEqual(
      await apiActorKeys(runtime, { actorType: "ReminderAdministrationActor" }),
    )
    expect(actorKeys(administrationActor)).toHaveLength(2)

    const oneAdministrationActor = await listReminders(
      runtime,
      "--actor-type",
      "ReminderAdministrationActor",
      "--actor-id",
      "two",
    )
    expect(actorKeys(oneAdministrationActor)).toEqual([["ReminderAdministrationActor", "two"]])
    expect(actorKeys(oneAdministrationActor)).toEqual(
      await apiActorKeys(runtime, {
        actorType: "ReminderAdministrationActor",
        actorId: "two",
      }),
    )

    const actorOne = await listReminders(runtime, "--actor-id", "one")
    expect(actorKeys(actorOne)).toEqual(await apiActorKeys(runtime, { actorId: "one" }))
    expect(actorKeys(actorOne)).toHaveLength(2)

    const noMatch = await listReminders(
      runtime,
      "--actor-type",
      "OtherReminderActor",
      "--actor-id",
      "two",
    )
    expect(noMatch).toEqual([])
  })

  it("lists every reminder when no actor filter is passed", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createReminders(runtime)

    const reminders = await listReminders(runtime)
    expect(actorKeys(reminders)).toEqual(await apiActorKeys(runtime))
    expect(actorKeys(reminders)).toHaveLength(3)
  })

  it("requires a value for --actor-type and --actor-id", async () => {
    runtime = configuredRuntime()

    await expect(
      runCli(["reminders", "--actor-type"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toThrow("--actor-type requires a value")
    await expect(
      runCli(["reminders", "--actor-id"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toThrow("--actor-id requires a value")
    await expect(
      runCli(["reminders", "--actor-id="], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toThrow("--actor-id requires a value")
  })

  it("refuses unknown options, positionals, and flag-like space-separated values", async () => {
    runtime = configuredRuntime()

    const runReminders = (argumentsValue: string[]) =>
      runCli(["reminders", ...argumentsValue], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      })

    await expect(runReminders(["--bogus", "value"])).rejects.toThrow(
      "reminders does not accept --bogus",
    )
    await expect(runReminders(["extra"])).rejects.toThrow(
      "reminders does not accept positional arguments",
    )
    await expect(runReminders(["--actor-id", "--shard"])).rejects.toThrow(
      "--actor-id requires a value",
    )
  })

  it("lists the new flag in --help", async () => {
    const output: string[] = []

    expect(
      await runCli(["--help"], {
        loadRuntime: async () => runtime!,
        write: (value) => output.push(value),
      }),
    ).toBe(0)
    expect(output.join("")).toContain(
      "reminders [--actor-type TYPE] [--actor-id ID] [--status STATUS]",
    )
    expect(output.join("")).toContain("--option=value")
  })

  it("accepts flag-like actor ids through the equals option form", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ReminderAdministrationActor.ref("--shard").arm({ at: futureTime() })
    await ReminderAdministrationActor.ref("-c").arm({ at: futureTime() })
    await ReminderAdministrationActor.ref("two").arm({ at: futureTime() })

    const flagLikeId = await listReminders(runtime, "--actor-id=--shard")
    expect(actorKeys(flagLikeId)).toEqual([["ReminderAdministrationActor", "--shard"]])

    const shortFlag = await listReminders(
      runtime,
      "--actor-type=ReminderAdministrationActor",
      "--actor-id=-c",
    )
    expect(actorKeys(shortFlag)).toEqual([["ReminderAdministrationActor", "-c"]])
  })

  it("requires administration authorization", async () => {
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

    await expect(
      runCli(["reminders", "--actor-id", "one"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toBeInstanceOf(Unauthorized)
    expect(authorizations).toEqual([
      {
        action: "inspect",
        resource: "reminders",
        authorizationContext: { source: "cli" },
      },
    ])
  })
})

async function listReminders(
  currentRuntime: SolidObjectsRuntime,
  ...argumentsValue: string[]
): Promise<readonly { actorType: string; actorId: string }[]> {
  const output: string[] = []
  const exitCode = await runCli(["reminders", ...argumentsValue], {
    loadRuntime: async () => currentRuntime,
    write: (value) => output.push(value),
    closeRuntime: false,
  })
  expect(exitCode).toBe(0)
  return (JSON.parse(output.join("")) as { items: { actorType: string; actorId: string }[] }).items
}

async function apiActorKeys(
  currentRuntime: SolidObjectsRuntime,
  options: ReminderPageOptions = {},
): Promise<[string, string][]> {
  const page = await currentRuntime.reminders.all({
    authorizationContext: { source: "cli" },
    ...options,
  })
  return actorKeys(page.items)
}

async function createReminders(currentRuntime: SolidObjectsRuntime): Promise<void> {
  await ReminderAdministrationActor.ref("one").arm({ at: futureTime() })
  await ReminderAdministrationActor.ref("two").arm({ at: futureTime() })
  await OtherReminderActor.ref("one").arm({ at: futureTime() })
  const page = await currentRuntime.reminders.all({ authorizationContext: "operator" })
  expect(page.items).toHaveLength(3)
}

function futureTime(): string {
  return new Date(Date.now() + 60_000).toISOString()
}

function actorKeys(
  reminders: readonly { actorType: string; actorId: string }[],
): [string, string][] {
  return reminders.map(({ actorType, actorId }) => [actorType, actorId])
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
