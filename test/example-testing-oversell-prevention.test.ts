import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { nodeTypeScriptExecArgv } from "./support/node-typescript-exec-argv.js"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/oversell-prevention.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/oversell-prevention.js", import.meta.url),
)
const nodeArguments = [...nodeTypeScriptExecArgv(), examplePath]

interface OversellPreventionModule {
  proveOversellPrevention: () => Promise<unknown>
}

const expectedSummary = {
  concurrentSingleUnitBuys: [
    { quantity: 1, bought: true, rejectionCode: null },
    { quantity: 1, bought: true, rejectionCode: null },
    { quantity: 1, bought: true, rejectionCode: null },
    { quantity: 1, bought: false, rejectionCode: "insufficient_stock" },
    { quantity: 1, bought: false, rejectionCode: "insufficient_stock" },
  ],
  concurrentBuysSucceeded: 3,
  concurrentBuysRejectedInsufficientStock: 2,
  snapshotAfterConcurrentBuys: { available: 0, sold: 3 },
  buyBeyondStock: {
    quantity: 2,
    bought: false,
    rejectionCode: "insufficient_stock",
    snapshotUnchanged: true,
    snapshot: { available: 0, sold: 3 },
  },
  restockedSnapshot: { available: 5, sold: 3 },
  multiQuantityBuyThatFits: {
    quantity: 2,
    bought: true,
    rejectionCode: null,
    snapshot: { available: 3, sold: 5 },
  },
  multiQuantityBuyThatDoesNotFit: {
    quantity: 4,
    bought: false,
    rejectionCode: "insufficient_stock",
    snapshot: { available: 3, sold: 5 },
  },
  asyncBuys: [
    { quantity: 1, status: "completed", rejectionCode: null },
    { quantity: 5, status: "rejected", rejectionCode: "insufficient_stock" },
    { quantity: 1, status: "completed", rejectionCode: null },
  ],
  drainedAsyncMessages: 3,
  snapshotAfterAsyncBuys: { available: 1, sold: 7 },
  secondSkuIndependent: {
    firstSkuSnapshot: { available: 1, sold: 7 },
    secondSkuBuy: { quantity: 2, bought: true, rejectionCode: null },
    secondSkuSnapshot: { available: 0, sold: 2 },
    firstSkuSnapshotAfterSecondSkuBuy: { available: 1, sold: 7 },
  },
  stockNeverNegative: true,
  temporaryStateRemoved: true,
}

describe("testing oversell prevention example", () => {
  it(
    "proves concurrent buys of one inventory actor never oversell, buys beyond stock reject, and restocking allows later buys",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as OversellPreventionModule
      const summary = await example.proveOversellPrevention()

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
