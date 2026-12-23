import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("doctor runtime check stale processes", () => {
  it("reports zero stale process rows and the unchanged message on a fresh runtime", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    const report = await runtime.doctor.run({ roundTrip: "skip" })

    expect(report.healthy).toBe(true)
    expect(check(report, "runtime")).toEqual({
      name: "runtime",
      status: "info",
      message: "no live runtime roles",
      details: { roles: {}, staleProcesses: 0, staleRoles: {} },
    })
  })

  it("warns about stale running and draining rows with no live roles", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await insertProcess(runtime, {
      id: "dead-worker-1",
      kind: "actors",
      shutdownState: "running",
      hostname: "dead-host.example",
      hostProcessId: 4242,
    })
    await insertProcess(runtime, {
      id: "dead-worker-2",
      kind: "effects",
      shutdownState: "draining",
      hostname: "dead-host.example",
      hostProcessId: 4242,
    })
    const before = await processRows(runtime)

    const report = await runtime.doctor.run({ roundTrip: "skip" })

    expect(report.healthy).toBe(true)
    const runtimeCheck = check(report, "runtime")
    expect(runtimeCheck).toEqual({
      name: "runtime",
      status: "warn",
      message:
        "no live runtime roles; 2 process rows may be stale (actors 1, effects 1); " +
        "run solid-objects status to inspect and solid-objects cleanup to release them",
      details: { roles: {}, staleProcesses: 2, staleRoles: { actors: 1, effects: 1 } },
    })
    const serialized = JSON.stringify(runtimeCheck.details)
    expect(serialized).not.toContain("dead-host.example")
    expect(serialized).not.toContain("4242")
    expect(serialized).not.toContain("dead-worker-1")
    expect(serialized).not.toContain("dead-worker-2")
    expect(serialized).not.toContain("do-not-report")
    expect(await processRows(runtime)).toEqual(before)
  })

  it("warns about stale rows next to live roles and keeps counting live roles", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await runtime.repository.registerProcess("worker-one", "worker")
    await runtime.repository.registerProcess("effects-one", "effect_worker")
    await insertProcess(runtime, {
      id: "dead-worker-1",
      kind: "actors",
      shutdownState: "running",
    })

    const report = await runtime.doctor.run({ roundTrip: "skip" })

    expect(report.healthy).toBe(true)
    expect(check(report, "runtime")).toMatchObject({
      status: "warn",
      message: expect.stringContaining("live runtime roles found; 1 process row may be stale"),
      details: {
        roles: { effect_worker: 1, worker: 1 },
        staleProcesses: 1,
        staleRoles: { actors: 1 },
      },
    })
  })

  it("does not count stopped rows with old heartbeats", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await insertProcess(runtime, {
      id: "stopped-worker-1",
      kind: "actors",
      shutdownState: "stopped",
    })

    const report = await runtime.doctor.run({ roundTrip: "skip" })

    expect(report.healthy).toBe(true)
    expect(check(report, "runtime")).toEqual({
      name: "runtime",
      status: "info",
      message: "no live runtime roles",
      details: { roles: {}, staleProcesses: 0, staleRoles: {} },
    })
  })

  it("includes the stale process report in solid-objects doctor output", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await insertProcess(runtime, {
      id: "dead-worker-1",
      kind: "actors",
      shutdownState: "running",
    })
    const output: string[] = []

    const exitCode = await runCli(["doctor", "--skip-round-trip"], {
      loadRuntime: async () => runtime!,
      write: (value) => output.push(value),
      closeRuntime: false,
    })

    expect(exitCode).toBe(0)
    const printed = JSON.parse(output.join("")) as Awaited<
      ReturnType<SolidObjectsRuntime["doctor"]["run"]>
    >
    expect(printed.healthy).toBe(true)
    expect(printed.checks.find(({ name }) => name === "runtime")).toMatchObject({
      status: "warn",
      message: expect.stringContaining("1 process row may be stale (actors 1)"),
      details: {
        roles: {},
        staleProcesses: 1,
        staleRoles: { actors: 1 },
      },
    })
  })
})

function check(report: Awaited<ReturnType<SolidObjectsRuntime["doctor"]["run"]>>, name: string) {
  const result = report.checks.find((candidate) => candidate.name === name)
  if (!result) throw new Error(`missing doctor check ${name}`)
  return result
}

async function insertProcess(
  currentRuntime: SolidObjectsRuntime,
  options: {
    id: string
    kind: string
    shutdownState: "running" | "draining" | "stopped"
    hostname?: string
    hostProcessId?: number
    heartbeatOffsetMilliseconds?: number
  },
): Promise<void> {
  const heartbeat = Date.now() + (options.heartbeatOffsetMilliseconds ?? -3_600_000)
  await currentRuntime.settings.database.connection((connection) =>
    connection.run(
      `INSERT INTO ${currentRuntime.repository.table("processes")}
       (id, kind, hostname, host_process_id, metadata, started_at_ms, heartbeat_at_ms,
        shutdown_state, stopped_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        options.id,
        options.kind,
        options.hostname ?? "process-host.example",
        options.hostProcessId ?? 31337,
        JSON.stringify({ secretMetadata: "do-not-report" }),
        heartbeat - 1_000,
        heartbeat,
        options.shutdownState,
        options.shutdownState === "stopped" ? heartbeat : null,
      ],
    ),
  )
}

async function processRows(
  currentRuntime: SolidObjectsRuntime,
): Promise<readonly Record<string, unknown>[]> {
  return currentRuntime.settings.database.connection((connection) =>
    connection.all<Record<string, unknown>>(
      `SELECT * FROM ${currentRuntime.repository.table("processes")} ORDER BY id`,
    ),
  )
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
    authorizeSubscription: () => false,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  })
  return runtime
}
