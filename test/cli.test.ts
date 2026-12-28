import { afterEach, describe, expect, it } from "vitest"
import { sqlite } from "../src/database/sqlite.js"
import { runCli } from "../src/cli.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import { VERSION } from "../src/version.js"

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("command line interface", () => {
  it("loads the default runtime export from a config module", async () => {
    const output: string[] = []

    const exitCode = await runCli(
      ["doctor", "--skip-round-trip", "--config", "test/fixtures/cli-config.ts"],
      { write: (value) => output.push(value) },
    )

    expect(exitCode).toBe(0)
    expect(JSON.parse(output.join(""))).toMatchObject({ healthy: true })
  })

  it("runs doctor through an application runtime module", async () => {
    const output: string[] = []
    runtime = configuredRuntime()

    const exitCode = await runCli(["doctor", "--skip-round-trip"], {
      loadRuntime: async () => runtime!,
      write: (value) => output.push(value),
    })

    expect(exitCode).toBe(0)
    expect(JSON.parse(output.join(""))).toMatchObject({ healthy: true })
  })

  it("inspects and cleans up processes with the CLI authorization context", async () => {
    const contexts: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: ({ authorizationContext }) => {
        contexts.push(authorizationContext)
        return true
      },
    })
    await runtime.install()
    await runtime.repository.registerProcess("stale", "worker")
    await runtime.settings.database.connection((connection) =>
      connection.run(`UPDATE ${runtime?.repository.table("processes")} SET heartbeat_at_ms = 0`),
    )
    const statusOutput: string[] = []

    expect(
      await runCli(["status"], {
        loadRuntime: async () => runtime!,
        write: (value) => statusOutput.push(value),
        closeRuntime: false,
      }),
    ).toBe(0)
    expect(JSON.parse(statusOutput.join(""))[0]).toMatchObject({ id: "stale", stale: true })

    const cleanupOutput: string[] = []
    expect(
      await runCli(["cleanup"], {
        loadRuntime: async () => runtime!,
        write: (value) => cleanupOutput.push(value),
        closeRuntime: false,
      }),
    ).toBe(0)
    expect(JSON.parse(cleanupOutput.join(""))).toEqual({ cleaned: 1 })
    expect(contexts).toEqual([{ source: "cli" }, { source: "cli" }])
  })

  it("previews retention unless execute is explicit", async () => {
    runtime = configuredRuntime()
    const output: string[] = []

    await runCli(["prune", "messages"], {
      loadRuntime: async () => runtime!,
      write: (value) => output.push(value),
    })

    expect(JSON.parse(output.join(""))).toEqual({ target: "messages", mode: "preview", count: 0 })
  })

  it("prints the package version for --version without loading the config", async () => {
    const output: string[] = []

    const exitCode = await runCli(["--version"], {
      loadRuntime: async () => {
        throw new Error("--version must not load solid-objects.config.js")
      },
      write: (value) => output.push(value),
    })

    expect(exitCode).toBe(0)
    expect(output.join("")).toBe(`${VERSION}\n`)
  })

  it("prints the package version for -v without loading the config", async () => {
    const output: string[] = []

    const exitCode = await runCli(["-v"], {
      loadRuntime: async () => {
        throw new Error("-v must not load solid-objects.config.js")
      },
      write: (value) => output.push(value),
    })

    expect(exitCode).toBe(0)
    expect(output.join("")).toBe(`${VERSION}\n`)
  })

  it("lists the version flag in --help", async () => {
    const output: string[] = []

    expect(await runCli(["--help"], { write: (value) => output.push(value) })).toBe(0)
    expect(output.join("").split("\n")).toContain(
      "  --version, -v      Print the installed solid-objects version",
    )
  })

  it("keeps the bare version word as an unknown command", async () => {
    await expect(
      runCli(["version"], {
        loadRuntime: async () => {
          throw new Error("version must not load solid-objects.config.js")
        },
        write: () => {},
      }),
    ).rejects.toThrow('unknown command "version"')
  })

  it("keeps --version after another command as that command's option error", async () => {
    await expect(
      runCli(["status", "--version"], {
        loadRuntime: async () => {
          throw new Error("status must not load solid-objects.config.js for invalid options")
        },
        write: () => {},
      }),
    ).rejects.toThrow("--version requires a value")
  })

  it("rejects unknown commands before loading application code", async () => {
    let loaded = false

    await expect(
      runCli(["unknown"], {
        loadRuntime: async () => {
          loaded = true
          return configuredRuntime()
        },
        write: () => {},
      }),
    ).rejects.toThrow("unknown command")
    expect(loaded).toBe(false)
  })

  it("rejects options that do not belong to a command", async () => {
    runtime = configuredRuntime()

    await expect(
      runCli(["status", "--execute"], {
        loadRuntime: async () => runtime!,
        write: () => {},
      }),
    ).rejects.toThrow("status does not accept --execute")
  })

  it("rejects a value passed to a boolean flag", async () => {
    runtime = configuredRuntime()

    await expect(
      runCli(["doctor", "--skip-round-trip=true"], {
        loadRuntime: async () => runtime!,
        write: () => {},
      }),
    ).rejects.toThrow("--skip-round-trip does not take a value")
  })
})

function configuredRuntime(
  overrides: {
    authorizeAdministration?: (input: { authorizationContext: unknown }) => boolean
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
  return runtime
}
