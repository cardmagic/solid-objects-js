import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/dead-effect-redrive.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/dead-effect-redrive.js", import.meta.url),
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

interface DeadEffectRedriveModule {
  proveDeadEffectRedrive: () => Promise<unknown>
}

const expectedSummary = {
  firstOutage: {
    drained: 5,
    deadEffects: 5,
    deadEffectAttemptCounts: [1, 1, 1, 1, 1],
    deadEffectError: { name: "NonRetryableError", message: "payment provider unavailable" },
    effectCalls: 5,
  },
  fullRedrive: {
    firstTask: {
      kind: "effect",
      status: "running",
      moved: 0,
      remaining: 5,
      filters: { actorType: null, failedAfter: null, limit: null },
      finished: false,
    },
    sameTaskOnRepeat: true,
    batches: [
      { moved: 2, remaining: 3, deadEffects: 3, status: "running" },
      { moved: 4, remaining: 1, deadEffects: 1, status: "running" },
      { moved: 5, remaining: 0, deadEffects: 0, status: "running" },
    ],
    advanceAfterBatches: false,
    finishedTask: { status: "completed", moved: 5, remaining: 0, finished: true },
    completedTasks: 1,
    deadEffectsAfterRedrive: 0,
    revivedEffectRows: [
      { status: "pending", attemptCount: 0 },
      { status: "pending", attemptCount: 0 },
      { status: "pending", attemptCount: 0 },
      { status: "pending", attemptCount: 0 },
      { status: "pending", attemptCount: 0 },
    ],
    drainedAfterRedrive: 5,
    effectCallsAfterRevivedDrain: 10,
    deadEffectsAfterDrain: 0,
  },
  limitedRedrive: {
    deadEffectsAfterSecondOutage: 5,
    firstTask: {
      status: "running",
      moved: 0,
      remaining: 3,
      filters: { actorType: null, failedAfter: null, limit: 3 },
      finished: false,
    },
    firstAdvance: { moved: 2, remaining: 1, deadEffects: 3, status: "running" },
    drainedAfterAdvance: 2,
    taskAfterDrain: { status: "running", moved: 2, remaining: 1, deadEffects: 3 },
    cancelledTask: { status: "cancelled", moved: 2, remaining: 0, finished: true },
    advanceAfterCancel: false,
    deadEffectsAfterCancel: 3,
    backlogCheck: { status: "warn", message: "backlog: 3 dead effects" },
  },
  temporaryStateRemoved: true,
}

describe("testing dead effect redrive example", () => {
  it(
    "proves a bulk dead-effect redrive moves dead effects in bounded batches, returns the same task on repeat, revives effects that run, honors a limit, and keeps the rest dead after cancel",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as DeadEffectRedriveModule
      const summary = await example.proveDeadEffectRedrive()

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
