import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { nodeTypeScriptExecArgv } from "./support/node-typescript-exec-argv.js"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/order-saga-compensation.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/order-saga-compensation.js", import.meta.url),
)
const nodeArguments = [...nodeTypeScriptExecArgv(), examplePath]

interface OrderSagaCompensationModule {
  proveOrderSagaCompensation: () => Promise<unknown>
}

const expectedSummary = {
  multiUnitOrder: {
    status: "cancelled",
    events: ["stock reserved", "payment declined", "stock released"],
  },
  warehouseAfterMultiUnitOrder: { stock: 2, reserved: [] },
  confirmedOrder: { status: "confirmed", events: ["stock reserved", "payment accepted"] },
  warehouseAfterConfirmedOrder: { stock: 1, reserved: ["ok"] },
  declinedOrder: {
    status: "cancelled",
    events: ["stock reserved", "payment declined", "stock released"],
  },
  warehouseAfterDeclinedOrder: { stock: 1, reserved: ["ok"] },
  lastUnitOrder: { status: "confirmed", events: ["stock reserved", "payment accepted"] },
  warehouseAfterLastUnitOrder: { stock: 0, reserved: ["ok", "second"] },
  unavailableOrder: { status: "unavailable", events: ["stock unavailable"] },
  warehouseAfterUnavailableOrder: { stock: 0, reserved: ["ok", "second"] },
  duplicateRelease: {
    orderAfterFirstRelease: {
      status: "cancelled",
      events: ["stock reserved", "payment accepted", "payment refunded", "stock released"],
    },
    orderAfterRepeatedRelease: {
      status: "cancelled",
      events: ["stock reserved", "payment accepted", "payment refunded", "stock released"],
    },
    warehouseAfterFirstRelease: { stock: 1, reserved: ["second"] },
    warehouseAfterRepeatedRelease: { stock: 1, reserved: ["second"] },
    stockRestoredOnce: true,
  },
  payments: { charged: ["second"], refunded: ["ok"], declined: ["bulk", "declined"] },
  temporaryStateRemoved: true,
}

describe("testing order saga compensation example", () => {
  it(
    "proves an order saga confirms paid orders, refunds cancelled orders, and releases reserved stock when payment is declined",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as OrderSagaCompensationModule
      const summary = await example.proveOrderSagaCompensation()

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
