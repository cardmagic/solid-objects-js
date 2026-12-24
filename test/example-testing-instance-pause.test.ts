import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/instance-pause-and-resume.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/instance-pause-and-resume.js", import.meta.url),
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

interface InstancePauseAndResumeModule {
  proveInstancePauseAndResume: () => Promise<unknown>
}

const expectedSummary = {
  initialCount: 1,
  armed: { paused: false, mailboxSampled: 0, remindersSampled: 1 },
  firstPause: { paused: true, changed: true },
  repeatedPause: { paused: true, changed: false },
  drainedWhilePaused: 0,
  paused: { paused: true, mailboxSampled: 2, remindersSampled: 1 },
  remindersDueWhilePaused: 1,
  drainedAfterReminderWhilePaused: 0,
  pausedWithDueReminder: { paused: true, mailboxSampled: 3, remindersSampled: 0 },
  resumed: { paused: false, changed: true },
  drainedAfterResume: 3,
  finalCount: 4,
  finalDiagnostics: { paused: false, mailboxSampled: 0, remindersSampled: 0 },
  auditEvents: [
    { action: "instance.pause", kind: "instance" },
    { action: "instance.resume", kind: "instance" },
  ],
  temporaryStateRemoved: true,
}

describe("testing instance pause and resume example", () => {
  it(
    "proves a paused actor holds queued messages and a due reminder's message without sleeps",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as InstancePauseAndResumeModule
      const summary = await example.proveInstancePauseAndResume()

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
