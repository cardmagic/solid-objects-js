import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { AuthorizationInput } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  increment(): void {
    this.count += 1
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("solid-objects snapshot", () => {
  it("prints one actor's committed state with the CLI query authorization context", async () => {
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
    await Counter.ref("c1").increment()
    await Counter.ref("c1").increment()
    await Counter.ref("other").increment()
    const output: string[] = []

    const exitCode = await runCli(["snapshot", "Counter", "c1"], {
      loadRuntime: async () => runtime!,
      write: (value) => output.push(value),
      closeRuntime: false,
    })

    expect(exitCode).toBe(0)
    expect(JSON.parse(output.join(""))).toEqual({ count: 2 })
    expect(authorizations).toEqual([
      {
        actorType: "Counter",
        actorId: "c1",
        operation: "__snapshot__",
        arguments: {},
        authorizationContext: { source: "cli" },
      },
    ])
  })

  it("prints the initial state for an actor with no stored instance", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const output: string[] = []

    expect(
      await runCli(["snapshot", "Counter", "nobody"], {
        loadRuntime: async () => runtime!,
        write: (value) => output.push(value),
        closeRuntime: false,
      }),
    ).toBe(0)
    expect(JSON.parse(output.join(""))).toEqual(await runtime.snapshot(Counter.ref("nobody")))
  })

  it("accepts flag-like actor ids after an option terminator", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    for (const actorId of ["--shard", "-c"]) {
      await Counter.ref(actorId).increment()
      const output: string[] = []

      expect(
        await runCli(["snapshot", "Counter", "--", actorId], {
          loadRuntime: async () => runtime!,
          write: (value) => output.push(value),
          closeRuntime: false,
        }),
      ).toBe(0)
      expect(JSON.parse(output.join(""))).toEqual({ count: 1 })
    }
  })

  it("requires an actor type and actor id", async () => {
    runtime = configuredRuntime()

    await expect(
      runCli(["snapshot", "Counter"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toThrow("snapshot requires exactly two arguments")
    await expect(
      runCli(["snapshot", "Counter", "c1", "extra"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toThrow("snapshot requires exactly two arguments")
  })

  it("rejects an unregistered actor type", async () => {
    runtime = configuredRuntime()

    await expect(
      runCli(["snapshot", "Missing", "c1"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toMatchObject({ name: "UnknownActorType" })
  })

  it("requires query authorization", async () => {
    runtime = configuredRuntime({ authorizeQuery: () => false })

    await expect(
      runCli(["snapshot", "Counter", "c1"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toMatchObject({ name: "Unauthorized" })
  })

  it("lists the snapshot command in --help", async () => {
    const output: string[] = []

    expect(await runCli(["--help"], { write: (value) => output.push(value) })).toBe(0)
    expect(output.join("").split("\n")).toContain("  snapshot ACTOR_TYPE ACTOR_ID")
  })
})

function configuredRuntime(
  overrides: {
    authorizeQuery?: (input: AuthorizationInput) => boolean
  } = {},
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
