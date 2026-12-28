import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  add(): void {
    this.count += 1
  }

  boom(): void {
    throw new Error("boom")
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("solid-objects reconciliation batch reads", () => {
  it("prints the outcomes map for dead and unknown message IDs with the CLI authorization context", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        authorizations.push({
          action: input.action,
          resource: input.resource,
          authorizationContext: input.authorizationContext,
        })
        return true
      },
    })
    await runtime.install()
    const dead = await Counter.ref("dead").send.boom()
    await runtime.testing.drain({ roles: ["actors"] })
    const expected = await runtime.reconciliation.outcomesFor({
      messageIds: [dead.id, "missing"],
      authorizationContext: { source: "cli" },
    })
    authorizations.splice(0)

    const { exitCode, text } = await run(["reconciliation", "outcomes", dead.id, "missing"])

    expect(exitCode).toBe(0)
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(expected)))
    expect(JSON.parse(text)[dead.id]).toMatchObject({ status: "dead" })
    expect(JSON.parse(text)).not.toHaveProperty("missing")
    expect(authorizations).toEqual([
      {
        action: "outcomesFor",
        resource: "messages",
        authorizationContext: { source: "cli" },
      },
    ])
  })

  it("prints the instances map for existing and unknown actor IDs with the CLI authorization context", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        authorizations.push({
          action: input.action,
          resource: input.resource,
          authorizationContext: input.authorizationContext,
        })
        return true
      },
    })
    await runtime.install()
    await Counter.ref("a").add()
    const expected = await runtime.reconciliation.instancesFor({
      actorType: "Counter",
      actorIds: ["a", "missing"],
      authorizationContext: { source: "cli" },
    })
    authorizations.splice(0)

    const { exitCode, text } = await run(["reconciliation", "instances", "Counter", "a", "missing"])

    expect(exitCode).toBe(0)
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(expected)))
    expect(JSON.parse(text)).toHaveProperty("a")
    expect(JSON.parse(text)).not.toHaveProperty("missing")
    expect(authorizations).toEqual([
      {
        action: "instancesFor",
        resource: "instances",
        authorizationContext: { source: "cli" },
      },
    ])
  })

  it("requires at least one message ID for outcomes", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await expect(run(["reconciliation", "outcomes"])).rejects.toThrow(TypeError)
    await expect(run(["reconciliation", "outcomes"])).rejects.toThrow(
      "reconciliation outcomes requires at least one message ID",
    )
  })

  it("requires an actor type and at least one actor ID for instances", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await expect(run(["reconciliation", "instances"])).rejects.toThrow(TypeError)
    await expect(run(["reconciliation", "instances"])).rejects.toThrow(
      "reconciliation instances requires an actor type",
    )
    await expect(run(["reconciliation", "instances", "Counter"])).rejects.toThrow(
      "reconciliation instances requires at least one actor ID",
    )
  })

  it("rejects paging and filter options on batch views", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    for (const option of ["--limit", "--cursor", "--actor-type"]) {
      await expect(run(["reconciliation", "outcomes", "m", option, "1"])).rejects.toThrow(
        `reconciliation does not accept ${option}`,
      )
      await expect(
        run(["reconciliation", "instances", "Counter", "a", option, "1"]),
      ).rejects.toThrow(`reconciliation does not accept ${option}`)
    }
  })

  it("requires administration authorization", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => false })
    await runtime.install()

    await expect(run(["reconciliation", "outcomes", "m"])).rejects.toMatchObject({
      name: "Unauthorized",
    })
    await expect(run(["reconciliation", "instances", "Counter", "a"])).rejects.toMatchObject({
      name: "Unauthorized",
    })
  })

  it("lets runtime batch errors propagate", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const messageIds = Array.from({ length: 1001 }, (_value, index) => `m${index}`)
    const actorIds = Array.from({ length: 1001 }, (_value, index) => `a${index}`)

    await expect(run(["reconciliation", "outcomes", ...messageIds])).rejects.toThrow(
      "outcomesFor accepts at most 1000 message IDs per batch",
    )
    await expect(run(["reconciliation", "instances", "Counter", ...actorIds])).rejects.toThrow(
      "instancesFor accepts at most 1000 actor IDs per batch",
    )
  })

  it("lists batch reconciliation views in help", async () => {
    const { exitCode, text } = await run(["help"])

    expect(exitCode).toBe(0)
    expect(text).toContain("  reconciliation outcomes MESSAGE_ID [MESSAGE_ID ...]")
    expect(text).toContain("  reconciliation instances ACTOR_TYPE ACTOR_ID [ACTOR_ID ...]")
  })

  it("rejects an unknown view with the updated message", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await expect(run(["reconciliation", "bogus"])).rejects.toThrow(
      "reconciliation view must be active, paused, quiet, orphaned, outcomes, or instances",
    )
  })
})

async function run(args: readonly string[]): Promise<{ exitCode: number; text: string }> {
  const output: string[] = []
  const exitCode = await runCli(args, {
    loadRuntime: async () => runtime!,
    write: (value) => output.push(value),
    closeRuntime: false,
  })
  return { exitCode, text: output.join("") }
}

function configuredRuntime(
  overrides: {
    authorizeAdministration?: (input: {
      action: string
      resource: string
      authorizationContext: unknown
    }) => boolean
  } = {},
): SolidObjectsRuntime {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: ({ authorizationContext }) =>
      (authorizationContext as { source?: string } | undefined)?.source === "cli",
    maxAttempts: 1,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    retryDelayMilliseconds: () => 0,
    ...overrides,
  })
  return runtime
}
