import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { Unauthorized } from "../src/errors.js"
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

describe("solid-objects destroy-instance", () => {
  it("previews by default without destroying the instance", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await Counter.ref("a").increment()
    await Counter.ref("a").increment()

    expect(await cliJson(["destroy-instance", "Counter", "a"])).toEqual({
      actorType: "Counter",
      actorId: "a",
      mode: "preview",
      exists: true,
    })
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 2 })
    expect(await cliJson(["destroy-instance", "Counter", "missing"])).toEqual({
      actorType: "Counter",
      actorId: "missing",
      mode: "preview",
      exists: false,
    })
  })

  it("destroys the instance only with --execute", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await Counter.ref("a").increment()

    expect(await cliJson(["destroy-instance", "Counter", "a", "--execute"])).toEqual({
      actorType: "Counter",
      actorId: "a",
      mode: "execute",
      destroyed: true,
    })
    expect(await runtime.snapshot(Counter.ref("a"))).toEqual({ count: 0 })
    expect(await cliJson(["destroy-instance", "Counter", "a", "--execute"])).toEqual({
      actorType: "Counter",
      actorId: "a",
      mode: "execute",
      destroyed: false,
    })
    expect(await cliJson(["destroy-instance", "Counter", "a"])).toEqual({
      actorType: "Counter",
      actorId: "a",
      mode: "preview",
      exists: false,
    })
  })

  it("uses the CLI authorization context for preview and destroy", async () => {
    const administrations: unknown[] = []
    const destructions: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        administrations.push({
          action: input.action,
          resource: input.resource,
          authorizationContext: input.authorizationContext,
        })
        return true
      },
      authorizeDestroy: (input) => {
        destructions.push({
          actorType: input.actorType,
          actorId: input.actorId,
          authorizationContext: input.authorizationContext,
        })
        return true
      },
    })
    await runtime.install()
    await Counter.ref("a").increment()

    expect(await cliJson(["destroy-instance", "Counter", "a"])).toMatchObject({ exists: true })
    expect(await cliJson(["destroy-instance", "Counter", "a", "--execute"])).toMatchObject({
      destroyed: true,
    })

    expect(administrations).toEqual([
      { action: "instancesFor", resource: "instances", authorizationContext: { source: "cli" } },
    ])
    expect(destructions).toEqual([
      { actorType: "Counter", actorId: "a", authorizationContext: { source: "cli" } },
    ])
  })

  it("accepts flag-like actor ids after an option terminator", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    for (const actorId of ["--shard", "-c"]) {
      await Counter.ref(actorId).increment()

      expect(await cliJson(["destroy-instance", "Counter", "--", actorId])).toEqual({
        actorType: "Counter",
        actorId,
        mode: "preview",
        exists: true,
      })
      expect(await cliJson(["destroy-instance", "Counter", "--execute", "--", actorId])).toEqual({
        actorType: "Counter",
        actorId,
        mode: "execute",
        destroyed: true,
      })
    }
  })

  it("requires exactly an actor type and actor id", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await expect(cliRaw(["destroy-instance"])).rejects.toThrow(
      "destroy-instance requires exactly two arguments",
    )
    await expect(cliRaw(["destroy-instance", "Counter"])).rejects.toThrow(
      "destroy-instance requires exactly two arguments",
    )
    await expect(cliRaw(["destroy-instance", "Counter", "a", "extra"])).rejects.toThrow(
      "destroy-instance requires exactly two arguments",
    )
    await expect(cliRaw(["destroy-instance", "Counter", "a", "--force", "true"])).rejects.toThrow(
      "destroy-instance does not accept --force",
    )
  })

  it("requires destroy authorization for --execute", async () => {
    runtime = configuredRuntime({ authorizeDestroy: () => false })
    await runtime.install()
    await Counter.ref("a").increment()

    const error = await rejectionOf(cliRaw(["destroy-instance", "Counter", "a", "--execute"]))
    expect(error).toBeInstanceOf(Unauthorized)
    expect(error).toMatchObject({
      name: "Unauthorized",
      message:
        "actor destruction is not authorized: authorizeDestroy returned false; authorization denies by default, so set authorizeDestroy in configure()",
    })
    expect(await cliJson(["destroy-instance", "Counter", "a"])).toMatchObject({ exists: true })
  })

  it("requires administration authorization for preview", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => false })
    await runtime.install()
    await Counter.ref("a").increment()

    await expect(cliRaw(["destroy-instance", "Counter", "a"])).rejects.toBeInstanceOf(Unauthorized)
  })

  it("lists the command in --help", async () => {
    const output: string[] = []

    expect(
      await runCli(["--help"], {
        write: (value) => output.push(value),
      }),
    ).toBe(0)
    expect(output.join("")).toContain("  destroy-instance ACTOR_TYPE ACTOR_ID [--execute]\n")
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

async function cliJson(argumentsValue: string[]): Promise<unknown> {
  const output: string[] = []
  const exitCode = await runCli(argumentsValue, {
    loadRuntime: async () => runtime!,
    write: (value) => output.push(value),
    closeRuntime: false,
  })
  expect(exitCode).toBe(0)
  return JSON.parse(output.join(""))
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
    ...overrides,
  })
}
