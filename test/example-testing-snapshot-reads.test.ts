import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(new URL("../examples/testing/snapshot-reads.ts", import.meta.url))
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/snapshot-reads.js", import.meta.url),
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

interface SnapshotReadsModule {
  proveSnapshotReads: () => Promise<unknown>
}

const book = { name: "book", price: 12 }
const pen = { name: "pen", price: 3 }

const expectedSummary = {
  newActor: {
    snapshot: { items: [], total: 0, itemCount: 0 },
    rows: { instances: 0, messages: 0, readyMessages: 0, effects: 0 },
  },
  lastCommittedBeforeQueue: {
    committedAdd: 1,
    queuedStatusBefore: "ready",
    snapshot: { items: [book], total: 12, itemCount: 1 },
    frozen: { snapshot: true, items: true, item: true },
    mutationErrors: {
      pushItem: { name: "TypeError", message: expect.stringMatching(/not extensible/) },
      assignTotal: { name: "TypeError", message: expect.stringMatching(/read only/) },
      assignItemName: { name: "TypeError", message: expect.stringMatching(/read only/) },
    },
    queuedStatusAfter: "ready",
    rows: { instances: 1, messages: 2, readyMessages: 1, effects: 0 },
  },
  orderedQuery: {
    itemCount: 2,
    queuedStatus: "completed",
    snapshot: { items: [book, pen], total: 15, itemCount: 2 },
    drained: 0,
  },
  mutatingGetter: {
    error: {
      name: "QueryMutatedState",
      message: "snapshot getters must not mutate actor state or stage work",
    },
    instances: 0,
  },
  stagingGetter: {
    error: {
      name: "QueryMutatedState",
      message: "snapshot getters must not mutate actor state or stage work",
    },
    instances: 0,
    effects: 0,
  },
  temporaryStateRemoved: true,
}

describe("testing snapshot reads example", () => {
  it(
    "proves snapshot() reads the last committed state without running queued messages, freezes the value, creates no rows for a new actor, rejects mutating and effect-staging getters with QueryMutatedState, and lets an ordered getter query run the queued message first",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as SnapshotReadsModule
      const summary = await example.proveSnapshotReads()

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
