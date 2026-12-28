import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { nodeTypeScriptExecArgv } from "./support/node-typescript-exec-argv.js"

const run = promisify(execFile)
const examplePath = fileURLToPath(new URL("../examples/testing/ordered-jobs.ts", import.meta.url))
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/ordered-jobs.js", import.meta.url),
)
const nodeArguments = [...nodeTypeScriptExecArgv(), examplePath]

interface OrderedJobsModule {
  proveOrderedJobs: () => Promise<unknown>
}

const expectedSummary = {
  withdrawThenDeposit: {
    statusesBeforeDrain: ["ready", "ready"],
    drainCount: 2,
    withdraw: {
      status: "rejected",
      attempts: 1,
      rejection: {
        code: "insufficient_funds",
        message: "Insufficient funds",
        details: { requested: 40, balance: 0 },
      },
    },
    withdrawResultError: {
      name: "Rejected",
      code: "insufficient_funds",
      message: "Insufficient funds",
    },
    deposit: { status: "completed", attempts: 1, result: 100 },
    statusesAfterDrain: ["rejected", "completed"],
    balanceAfterDrain: 100,
  },
  depositThenWithdraw: {
    statusesBeforeDrain: ["ready", "ready"],
    drainCount: 2,
    deposit: { status: "completed", attempts: 1, result: 100 },
    withdraw: { status: "completed", attempts: 1, result: 60 },
    statusesAfterDrain: ["completed", "completed"],
    balanceAfterDrain: 60,
  },
  temporaryStateRemoved: true,
}

describe("testing ordered jobs example", () => {
  it(
    "proves commands sent to one actor apply in enqueue order, so a withdraw before a deposit fails and a deposit before a withdraw succeeds",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as OrderedJobsModule
      const summary = await example.proveOrderedJobs()

      expect(summary).toEqual(expectedSummary)
    },
  )

  it("runs nothing when imported", { timeout: 30_000 }, async () => {
    const { stdout } = await run(
      process.execPath,
      [
        ...nodeTypeScriptExecArgv(),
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
