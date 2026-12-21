import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { Unauthorized } from "../src/errors.js"
import type { DeadLetterListOptions } from "../src/index.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class BillingPoisonActor extends Actor {
  static override readonly actorType = "BillingPoisonActor"

  charge({ account }: { account: string }): number {
    throw new Error(`charge failed for ${account}`)
  }
}

class ShippingPoisonActor extends Actor {
  static override readonly actorType = "ShippingPoisonActor"

  ship({ order }: { order: string }): number {
    throw new Error(`ship failed for ${order}`)
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("solid-objects dead-letters filters", () => {
  it("filters dead letters by --actor-type, --actor-id, and both together", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadLetters(runtime)

    const all = await listDeadLetters(runtime)
    expect(actorKeys(all)).toEqual(await apiActorKeys(runtime))
    expect(actorKeys(all)).toHaveLength(3)

    const billing = await listDeadLetters(runtime, "--actor-type", "BillingPoisonActor")
    expect(actorKeys(billing)).toEqual(
      await apiActorKeys(runtime, { actorType: "BillingPoisonActor" }),
    )
    expect(actorKeys(billing)).toHaveLength(2)

    const oneBillingActor = await listDeadLetters(
      runtime,
      "--actor-type",
      "BillingPoisonActor",
      "--actor-id",
      "two",
    )
    expect(actorKeys(oneBillingActor)).toEqual([["BillingPoisonActor", "two"]])
    expect(actorKeys(oneBillingActor)).toEqual(
      await apiActorKeys(runtime, { actorType: "BillingPoisonActor", actorId: "two" }),
    )

    const actorOne = await listDeadLetters(runtime, "--actor-id", "one")
    expect(actorKeys(actorOne)).toEqual(await apiActorKeys(runtime, { actorId: "one" }))
    expect(actorKeys(actorOne)).toHaveLength(2)

    const noMatch = await listDeadLetters(
      runtime,
      "--actor-type",
      "ShippingPoisonActor",
      "--actor-id",
      "two",
    )
    expect(noMatch).toEqual([])
  })

  it("lists every dead letter when no actor filter is passed", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadLetters(runtime)

    const deadLetters = await listDeadLetters(runtime)
    expect(actorKeys(deadLetters)).toEqual(await apiActorKeys(runtime))
    expect(actorKeys(deadLetters)).toHaveLength(3)
  })

  it("requires a value for --actor-type and --actor-id", async () => {
    runtime = configuredRuntime()

    await expect(
      runCli(["dead-letters", "--actor-type"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toThrow("--actor-type requires a value")
    await expect(
      runCli(["dead-letters", "--actor-id"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toThrow("--actor-id requires a value")
    await expect(
      runCli(["dead-letters", "--actor-id="], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toThrow("--actor-id requires a value")
  })

  it("refuses unknown options, positionals, and flag-like space-separated values", async () => {
    runtime = configuredRuntime()

    const runDeadLetters = (argumentsValue: string[]) =>
      runCli(["dead-letters", ...argumentsValue], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      })

    await expect(runDeadLetters(["--bogus", "value"])).rejects.toThrow(
      "dead-letters does not accept --bogus",
    )
    await expect(runDeadLetters(["extra"])).rejects.toThrow(
      "dead-letters does not accept positional arguments",
    )
    await expect(runDeadLetters(["--actor-id", "--shard"])).rejects.toThrow(
      "--actor-id requires a value",
    )
  })

  it("lists the new flags in --help", async () => {
    const output: string[] = []

    expect(
      await runCli(["--help"], {
        loadRuntime: async () => runtime!,
        write: (value) => output.push(value),
      }),
    ).toBe(0)
    expect(output.join("")).toContain("dead-letters [--actor-type TYPE] [--actor-id ID]")
    expect(output.join("")).toContain("--option=value")
  })

  it("accepts flag-like actor ids through the equals option form", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const messages = [
      await BillingPoisonActor.ref("--shard").send.charge({ account: "shard" }),
      await BillingPoisonActor.ref("-c").send.charge({ account: "short" }),
      await BillingPoisonActor.ref("two").send.charge({ account: "two" }),
    ]
    await runtime.worker().runUntilIdle()
    for (const message of messages) {
      expect(await message.status()).toBe("dead")
    }

    const flagLikeId = await listDeadLetters(runtime, "--actor-id=--shard")
    expect(actorKeys(flagLikeId)).toEqual([["BillingPoisonActor", "--shard"]])

    const shortFlag = await listDeadLetters(
      runtime,
      "--actor-type=BillingPoisonActor",
      "--actor-id=-c",
    )
    expect(actorKeys(shortFlag)).toEqual([["BillingPoisonActor", "-c"]])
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
      runCli(["dead-letters", "--actor-type", "BillingPoisonActor"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toBeInstanceOf(Unauthorized)
    expect(authorizations).toEqual([
      {
        action: "inspect",
        resource: "dead_letters",
        authorizationContext: { source: "cli" },
      },
    ])
  })
})

async function listDeadLetters(
  currentRuntime: SolidObjectsRuntime,
  ...argumentsValue: string[]
): Promise<readonly { actorType: string; actorId: string }[]> {
  const output: string[] = []
  const exitCode = await runCli(["dead-letters", ...argumentsValue], {
    loadRuntime: async () => currentRuntime,
    write: (value) => output.push(value),
    closeRuntime: false,
  })
  expect(exitCode).toBe(0)
  return JSON.parse(output.join("")) as { actorType: string; actorId: string }[]
}

async function apiActorKeys(
  currentRuntime: SolidObjectsRuntime,
  options: DeadLetterListOptions = {},
): Promise<[string, string][]> {
  const deadLetters = await currentRuntime.deadLetters.all({
    authorizationContext: { source: "cli" },
    ...options,
  })
  return actorKeys(deadLetters)
}

async function createDeadLetters(currentRuntime: SolidObjectsRuntime): Promise<void> {
  const messages = [
    await BillingPoisonActor.ref("one").send.charge({ account: "one" }),
    await BillingPoisonActor.ref("two").send.charge({ account: "two" }),
    await ShippingPoisonActor.ref("one").send.ship({ order: "one" }),
  ]
  await currentRuntime.worker().runUntilIdle()
  for (const message of messages) {
    expect(await message.status()).toBe("dead")
  }
}

function actorKeys(
  deadLetters: readonly { actorType: string; actorId: string }[],
): [string, string][] {
  return deadLetters.map(({ actorType, actorId }) => [actorType, actorId])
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
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    maxAttempts: 1,
    ...overrides,
  })
  return runtime
}
