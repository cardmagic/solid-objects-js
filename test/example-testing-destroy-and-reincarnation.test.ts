import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/destroy-and-reincarnation.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/destroy-and-reincarnation.js", import.meta.url),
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

interface DestroyAndReincarnationModule {
  proveDestroyAndReincarnation: () => Promise<unknown>
}

const expectedSummary = {
  beforeDestroy: {
    addReturns: [1, 2],
    items: ["book", "pen"],
    revision: "3",
    queuedStatus: "ready",
    rows: { instances: 1, messages: 4, reminders: 1 },
  },
  destroy: {
    firstReturned: true,
    repeatedReturned: false,
    rowsAfter: { instances: 0, messages: 0, reminders: 0 },
  },
  queuedMessageAfterDestroy: {
    statusError: { name: "Unauthorized", message: "message result is not authorized" },
  },
  snapshotAfterDestroy: {
    items: [],
    instanceId: "0",
    revision: "0",
    rowsAfterSnapshot: { instances: 0, messages: 0, reminders: 0 },
    drained: 0,
  },
  reincarnation: {
    addReturned: 1,
    items: ["fresh"],
    revision: "1",
    newInstanceId: true,
    rows: { instances: 1, messages: 1, reminders: 0 },
  },
  waitingCaller: {
    statusBeforeDestroy: "ready",
    destroyReturned: true,
    waitError: {
      name: "ActorDestroyed",
      message: "actor was destroyed while waiting for its result",
    },
  },
  deniedDestroy: {
    error: { name: "Unauthorized", message: "actor destruction is not authorized" },
    itemsBefore: ["kept"],
    itemsAfter: ["kept"],
    revisionBefore: "1",
    revisionAfter: "1",
    stateUnchanged: true,
  },
  temporaryStateRemoved: true,
}

describe("testing destroy and reincarnation example", () => {
  it(
    "proves destroy removes an incarnation and its rows, returns false on repeat, reincarnates with revision 1, rejects a pre-authorized waiter with ActorDestroyed, and denies an unauthorized destroy without changing state",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as DestroyAndReincarnationModule
      const summary = await example.proveDestroyAndReincarnation()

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
