import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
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

describe("solid-objects inspect", () => {
  it("prints one actor's diagnostics with the CLI authorization context", async () => {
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
    await Counter.ref("c1").send.increment()
    await Counter.ref("c1").send.increment()
    await Counter.ref("other").send.increment()
    const output: string[] = []

    const exitCode = await runCli(["inspect", "Counter", "c1"], {
      loadRuntime: async () => runtime!,
      write: (value) => output.push(value),
      closeRuntime: false,
    })

    expect(exitCode).toBe(0)
    expect(JSON.parse(output.join(""))).toMatchObject({
      actorType: "Counter",
      actorId: "c1",
      adapter: "sqlite",
      limit: 100,
      mailbox: { sampled: 2, truncated: false },
      outbox: { sampled: 0 },
      reminders: { sampled: 0 },
    })
    expect(authorizations).toEqual([
      {
        action: "inspect",
        resource: "actor_diagnostics",
        authorizationContext: { source: "cli" },
      },
    ])
  })

  it("honors --limit", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await Counter.ref("c1").send.increment()
    await Counter.ref("c1").send.increment()
    const output: string[] = []

    expect(
      await runCli(["inspect", "Counter", "c1", "--limit", "1"], {
        loadRuntime: async () => runtime!,
        write: (value) => output.push(value),
        closeRuntime: false,
      }),
    ).toBe(0)
    expect(JSON.parse(output.join(""))).toMatchObject({
      limit: 1,
      mailbox: { sampled: 1, truncated: true },
    })
  })

  it("accepts flag-like actor ids after an option terminator", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    for (const actorId of ["--shard", "-c"]) {
      await Counter.ref(actorId).send.increment()
      const output: string[] = []

      expect(
        await runCli(["inspect", "Counter", "--", actorId], {
          loadRuntime: async () => runtime!,
          write: (value) => output.push(value),
          closeRuntime: false,
        }),
      ).toBe(0)
      expect(JSON.parse(output.join(""))).toMatchObject({
        actorType: "Counter",
        actorId,
        mailbox: { sampled: 1 },
      })
    }
  })

  it("requires an actor type and actor id", async () => {
    runtime = configuredRuntime()

    await expect(
      runCli(["inspect", "Counter"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toThrow("inspect requires exactly two arguments")
    await expect(
      runCli(["inspect", "Counter", "c1", "extra"], {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      }),
    ).rejects.toThrow("inspect requires exactly two arguments")
  })

  it("rejects an out-of-range diagnostic limit", async () => {
    runtime = configuredRuntime()

    await expect(
      runCli(["inspect", "Counter", "c1", "--limit", "0"], {
        loadRuntime: async () => runtime!,
        write: () => {},
      }),
    ).rejects.toThrow(RangeError)
  })

  it("requires administration authorization", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => false })

    await expect(
      runCli(["inspect", "Counter", "c1"], {
        loadRuntime: async () => runtime!,
        write: () => {},
      }),
    ).rejects.toMatchObject({ name: "Unauthorized" })
  })
})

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
    ...overrides,
  })
  return runtime
}
