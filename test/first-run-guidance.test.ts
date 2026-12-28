import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  increment(): number {
    this.count += 1
    return this.count
  }

  get doubled(): number {
    return this.count * 2
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("first-run failure guidance", () => {
  it("names the authorization callback and the deny-by-default rule when a policy denies", async () => {
    runtime = configure({ database: sqlite({ path: ":memory:" }) })
    await runtime.install()
    const counter = runtime.ref(Counter, "one")

    await expect(counter.increment()).rejects.toMatchObject({
      name: "Unauthorized",
      message:
        "actor message is not authorized: authorizeMessage returned false; authorization denies by default, so set authorizeMessage in configure()",
    })
    await expect(counter.doubled).rejects.toMatchObject({
      name: "Unauthorized",
      message:
        "actor query is not authorized: authorizeQuery returned false; authorization denies by default, so set authorizeQuery in configure()",
    })
    await expect(
      runtime.subscriptionSnapshot({
        actorType: Counter.actorType,
        actorId: counter.actorId,
        authorizationContext: undefined,
      }),
    ).rejects.toMatchObject({
      name: "Unauthorized",
      message:
        "actor subscription is not authorized: authorizeSubscription returned false; authorization denies by default, so set authorizeSubscription in configure()",
    })
    await expect(counter.destroy()).rejects.toMatchObject({
      name: "Unauthorized",
      message:
        "actor destruction is not authorized: authorizeDestroy returned false; authorization denies by default, so set authorizeDestroy in configure()",
    })
    await expect(counter.diagnostics()).rejects.toMatchObject({
      name: "Unauthorized",
      message:
        "actor administration is not authorized: authorizeAdministration returned false; authorization denies by default, so set authorizeAdministration in configure()",
    })
  })

  it("tells the app to register an unknown actor type before using it", async () => {
    runtime = configure({
      database: sqlite({ path: ":memory:" }),
      authorizeSubscription: () => true,
    })
    await runtime.install()

    await expect(
      runtime.subscriptionSnapshot({
        actorType: "UnregisteredCounter",
        actorId: "one",
        authorizationContext: undefined,
      }),
    ).rejects.toMatchObject({
      name: "UnknownActorType",
      message:
        "unknown actor type UnregisteredCounter: this process has not registered the actor class; call runtime.register(<ActorClass>) before using it",
    })
  })

  it("names the missing configuration file and how to create it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "solid-objects-cli-config-"))
    try {
      const configPath = join(directory, "solid-objects.config.js")

      await expect(runCli(["doctor", "--config", configPath], { write: () => {} })).rejects.toThrow(
        `configuration file ${configPath} does not exist; run solid-objects init or create solid-objects.config.js that exports a SolidObjectsRuntime as default or runtime, or pass --config PATH`,
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("keeps a missing import inside a configuration module as the module loader error", async () => {
    const directory = await mkdtemp(join(tmpdir(), "solid-objects-cli-config-"))
    try {
      const configPath = join(directory, "solid-objects.config.js")
      await writeFile(configPath, 'import "./missing-import.js"\nexport default null\n')

      const error = await runCli(["doctor", "--config", configPath], { write: () => {} }).catch(
        (caught: unknown) => caught,
      )

      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain("Cannot find module")
      expect((error as Error).message).not.toContain("configuration file")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("recovers from the missing configuration error by running the suggested init command", async () => {
    const directory = await mkdtemp(join(tmpdir(), "solid-objects-cli-config-"))
    const originalCwd = process.cwd()
    let loadedRuntime: SolidObjectsRuntime | undefined
    try {
      process.chdir(directory)
      await expect(runCli(["doctor"], { write: () => {} })).rejects.toThrow(
        /solid-objects\.config\.js does not exist; run solid-objects init/,
      )

      const output: string[] = []
      expect(await runCli(["init"], { cwd: directory, write: (value) => output.push(value) })).toBe(
        0,
      )
      expect(output.join("")).toContain("Created solid-objects.config.js")

      const configuration = (await vi.importActual(
        join(directory, "solid-objects.config.js"),
      )) as Record<string, unknown>
      expect(configuration.default ?? configuration.runtime).toBeInstanceOf(SolidObjectsRuntime)
      loadedRuntime = (configuration.default ?? configuration.runtime) as SolidObjectsRuntime
      await loadedRuntime.install()
    } finally {
      await loadedRuntime?.close()
      process.chdir(originalCwd)
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(process.getuid?.() === 0)(
    "does not report an inaccessible configuration path as missing",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "solid-objects-cli-config-"))
      const blocked = join(directory, "blocked")
      try {
        await mkdir(blocked)
        await chmod(blocked, 0o000)
        const configPath = join(blocked, "solid-objects.config.js")

        const error = await runCli(["doctor", "--config", configPath], { write: () => {} }).catch(
          (caught: unknown) => caught,
        )

        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).not.toContain("does not exist")
        expect((error as Error).message).toContain("EACCES")
      } finally {
        await chmod(blocked, 0o755)
        await rm(directory, { recursive: true, force: true })
      }
    },
  )
})
