import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const examplePath = fileURLToPath(
  new URL("../examples/testing/effect-recovery.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/effect-recovery.js", import.meta.url),
)
const sourceHooksPath = fileURLToPath(
  new URL("./support/register-source-hooks.mjs", import.meta.url),
)
const execFileAsync = promisify(execFile)

const nodeArguments = [
  "--experimental-transform-types",
  "--disable-warning=ExperimentalWarning",
  "--import",
  sourceHooksPath,
]

interface EffectRecoveryModule {
  proveEffectRecovery: () => Promise<unknown>
}

const processingEffect = [{ status: "processing", attemptCount: 1 }]
const completedEffect = [{ status: "completed", attemptCount: 1 }]
const deferred = { kind: "status", outcome: "deferred" }
const retired = {
  kind: "recovery",
  outcome: "retired",
  arguments: { revision: 1 },
}
const retiredStatus = { kind: "status", outcome: "retired" }
const alreadyRetired = { kind: "status", outcome: "alreadyRetired" }

const expectedSummary = {
  afterStart: {
    starts: 1,
    notifications: [],
    effectRows: [{ status: "pending", attemptCount: 0 }],
  },
  afterWorkerKilled: { effectRows: processingEffect },
  freshHeartbeatCheck: {
    notifications: [deferred],
    effectRows: processingEffect,
  },
  staleHeartbeatCheck: {
    notifications: [deferred, retired, retiredStatus],
    effectRows: completedEffect,
  },
  laterCheck: {
    notifications: [deferred, retired, retiredStatus, alreadyRetired],
    starts: 1,
    effectRows: completedEffect,
  },
  temporaryStateRemoved: true,
}

function runExample(argumentsList: string[]) {
  return execFileAsync(process.execPath, [...nodeArguments, ...argumentsList], {
    timeout: 25_000,
  })
}

describe("claiming an abandoned effect example", () => {
  it(
    "defers while the owner heartbeat is fresh, retires after it goes stale, then reports alreadyRetired",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as EffectRecoveryModule
      const summary = await example.proveEffectRecovery()
      expect(summary).toEqual(expectedSummary)
    },
  )

  it("runs nothing when imported", { timeout: 30_000 }, async () => {
    const moduleUrl = pathToFileURL(examplePath).href
    const { stdout } = await runExample([
      "--input-type=module",
      "--eval",
      `await import(${JSON.stringify(moduleUrl)})`,
    ])
    expect(stdout).toBe("")
  })

  it("prints the summary as JSON when run as a script", { timeout: 30_000 }, async () => {
    const { stdout } = await runExample([examplePath])
    expect(JSON.parse(stdout)).toEqual(expectedSummary)
  })
})
