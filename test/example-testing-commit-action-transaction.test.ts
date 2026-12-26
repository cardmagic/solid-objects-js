import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/commit-action-transaction.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/commit-action-transaction.js", import.meta.url),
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

interface CommitActionTransactionModule {
  proveCommitActionTransaction: () => Promise<unknown>
}

const expectedSummary = {
  firstRecordTotal: 5,
  rowsAfterFirstRecord: [{ actorId: "a", entry: 1, amount: 5 }],
  stateAfterFirstRecord: { total: 5, entries: 1 },
  failedRecordError: { name: "MessageFailed", message: "actor message failed permanently" },
  rowsAfterFailedRecord: [{ actorId: "a", entry: 1, amount: 5 }],
  stateAfterFailedRecord: { total: 5, entries: 1 },
  drainedDeadRecord: 5,
  deadRecordOutcome: {
    status: "dead",
    attempts: 5,
    error: { name: "Error", message: "ledger write aborted" },
  },
  rowsAfterDeadRecord: [{ actorId: "a", entry: 1, amount: 5 }],
  stateAfterDeadRecord: { total: 5, entries: 1 },
  laterRecordTotal: 8,
  rowsAfterLaterRecord: [
    { actorId: "a", entry: 1, amount: 5 },
    { actorId: "a", entry: 2, amount: 3 },
  ],
  stateAfterLaterRecord: { total: 8, entries: 2 },
  temporaryStateRemoved: true,
}

describe("testing commit action transaction example", () => {
  it(
    "proves an application table row and actor state commit together, roll back together when the commit action throws, and a later record writes the next entry",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as CommitActionTransactionModule
      const summary = await example.proveCommitActionTransaction()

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
