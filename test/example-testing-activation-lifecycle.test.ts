import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/activation-lifecycle.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/activation-lifecycle.js", import.meta.url),
)
const sourceHooksPath = fileURLToPath(
  new URL("./support/register-source-hooks.mjs", import.meta.url),
)
const nodeArguments = [
  "--experimental-transform-types",
  "--disable-warning=ExperimentalWarning",
  "--import",
  sourceHooksPath,
  examplePath,
]

interface ActivationLifecycleModule {
  proveActivationLifecycle: () => Promise<unknown>
}

const expectedSummary = {
  drainedSends: {
    firstDrain: 1,
    firstStatus: "completed",
    firstOutcome: {
      status: "completed",
      result: { readings: 1, connection: "open" },
      attempts: 1,
    },
    secondDrain: 1,
    secondStatus: "completed",
    secondOutcome: {
      status: "completed",
      result: { readings: 2, connection: "open" },
      attempts: 1,
    },
    events: [
      "activate drain",
      "deactivate drain connection=open",
      "activate drain",
      "deactivate drain connection=open",
    ],
  },
  keptWorker: {
    firstRun: 1,
    firstOutcome: {
      status: "completed",
      result: { readings: 1, connection: "open" },
      attempts: 1,
    },
    secondRun: 1,
    secondOutcome: {
      status: "completed",
      result: { readings: 2, connection: "open" },
      attempts: 1,
    },
    idleRun: 0,
    events: ["activate worker"],
  },
  rolledBackFailure: {
    run: 1,
    outcome: { status: "dead", error: { name: "Error", message: "boom" }, attempts: 1 },
    recoveryRun: 1,
    recoveryOutcome: {
      status: "completed",
      result: { readings: 3, connection: "open" },
      attempts: 1,
    },
    events: [],
  },
  workerStop: {
    events: ["deactivate worker connection=open"],
  },
  synchronousCalls: {
    first: { readings: 1, connection: "open" },
    second: { readings: 2, connection: "open" },
    events: [
      "activate sync",
      "deactivate sync connection=open",
      "activate sync",
      "deactivate sync connection=open",
    ],
  },
  temporaryStateRemoved: true,
}

describe("testing activation lifecycle example", () => {
  it(
    "proves a one-message drain call and synchronous calls activate and deactivate, a kept worker reuses onActivate private state across turns and a rolled-back failure, and worker.stop runs onDeactivate",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as ActivationLifecycleModule
      const summary = await example.proveActivationLifecycle()

      expect(summary).toEqual(expectedSummary)
    },
  )

  it("runs nothing when imported", { timeout: 30_000 }, async () => {
    const { stdout } = await run(
      process.execPath,
      [
        "--experimental-transform-types",
        "--disable-warning=ExperimentalWarning",
        "--import",
        sourceHooksPath,
        "--input-type=module",
        "--eval",
        `await import(${JSON.stringify(pathToFileURL(examplePath).href)})`,
      ],
      { timeout: 25_000 },
    )

    expect(stdout).toBe("")
  })

  it("prints the summary as JSON when run as a script", { timeout: 30_000 }, async () => {
    const { stdout } = await run(process.execPath, nodeArguments, { timeout: 25_000 })

    expect(JSON.parse(stdout)).toEqual(expectedSummary)
  })
})
