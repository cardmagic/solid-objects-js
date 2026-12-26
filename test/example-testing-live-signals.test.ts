import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(new URL("../examples/testing/live-signals.ts", import.meta.url))
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/live-signals.js", import.meta.url),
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

interface LiveSignalsModule {
  proveLiveSignals: () => Promise<unknown>
}

const expectedSummary = {
  inactiveError: {
    name: "Error",
    message: 'ref.live is inactive; import "solid-objects/signals" once to enable live signals',
  },
  beforeWatch: { countIsUndefined: true, subscriptions: 0 },
  watched: {
    initialCountIsUndefined: true,
    initialSnapshotIsUndefined: true,
    count: 1,
    noteIsUndefined: true,
    snapshot: { count: 1, note: "quiet" },
    subscriptions: 1,
    entries: 1,
  },
  sharedReference: { sameCountSignal: true, subscriptions: 1, entries: 1 },
  beforeDrain: { count: 1, secondCount: 1, snapshot: { count: 1, note: "quiet" } },
  afterDrain: { count: 2, secondCount: 2, snapshot: { count: 2, note: "quiet" } },
  afterAnnotate: { count: 2, noteIsUndefined: true, snapshot: { count: 2, note: "loud" } },
  payloads: { afterWatch: 4, beforeDrain: 4, afterDrain: 6 },
  readOnly: { countSet: "undefined", snapshotSet: "undefined" },
  afterLinger: { duringLinger: 2, subscriptions: 0 },
  temporaryStateRemoved: true,
}

describe("testing live signals example", () => {
  it(
    "proves the inactive error, replay, shared subscription, drain timing, snapshots, payloads, and release after the linger",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as LiveSignalsModule
      const summary = await example.proveLiveSignals()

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
