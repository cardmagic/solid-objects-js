import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/recurring-reminder-missed-policies.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/recurring-reminder-missed-policies.js", import.meta.url),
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

interface RecurringReminderMissedPoliciesModule {
  proveRecurringReminderMissedPolicies: () => Promise<unknown>
}

const scheduled = (occurrence: number, runAtOffsetMinutes: number) => ({
  status: "scheduled",
  occurrence,
  runAtOffsetMinutes,
})

const expectedSummary = {
  armed: {
    runs: { default: 0, latest: 0, all: 0, skip: 0 },
    reminders: {
      default: scheduled(0, 0),
      latest: scheduled(0, 0),
      all: scheduled(0, 0),
      skip: scheduled(0, 0),
    },
  },
  latePass: {
    remindersDue: 7,
    drained: 6,
    runs: { default: 1, latest: 1, all: 4, skip: 0 },
    reminders: {
      default: scheduled(1, 4),
      latest: scheduled(1, 4),
      all: scheduled(4, 4),
      skip: scheduled(0, 4),
    },
  },
  repeatedLatePass: { remindersDue: 0, drained: 0 },
  onTimePass: {
    remindersDue: 4,
    drained: 4,
    runs: { default: 2, latest: 2, all: 5, skip: 1 },
    reminders: {
      default: scheduled(2, 5),
      latest: scheduled(2, 5),
      all: scheduled(5, 5),
      skip: scheduled(1, 5),
    },
  },
  secondLatePass: {
    remindersDue: 5,
    drained: 4,
    runs: { default: 3, latest: 3, all: 7, skip: 1 },
    reminders: {
      default: scheduled(3, 7),
      latest: scheduled(3, 7),
      all: scheduled(7, 7),
      skip: scheduled(1, 7),
    },
  },
  temporaryStateRemoved: true,
}

describe("testing recurring reminder missed policies example", () => {
  it(
    "proves the latest, all, and skip missed policies for recurring reminders without sleeps",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as RecurringReminderMissedPoliciesModule
      const summary = await example.proveRecurringReminderMissedPolicies()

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
