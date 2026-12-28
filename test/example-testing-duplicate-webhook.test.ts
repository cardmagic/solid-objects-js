import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { nodeTypeScriptExecArgv } from "./support/node-typescript-exec-argv.js"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/duplicate-webhook.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/duplicate-webhook.js", import.meta.url),
)
const nodeArguments = [...nodeTypeScriptExecArgv(), examplePath]

interface DuplicateWebhookModule {
  proveDuplicateWebhook: () => Promise<unknown>
}

const expectedSummary = {
  firstDelivery: {
    status: "ready",
    drainCount: 1,
    outcome: { status: "completed", result: 20, attempts: 1 },
  },
  duplicateDelivery: {
    sameMessageId: true,
    status: "completed",
    drainCount: 0,
    outcome: { status: "completed", result: 20, attempts: 1 },
  },
  keyedAccountAfterDuplicate: { balance: 20, payments: 1 },
  conflictingEvent: {
    name: "IdempotencyConflict",
    message: "idempotency key identifies a different invocation",
  },
  newEventDelivery: {
    differentMessageId: true,
    status: "ready",
    drainCount: 1,
    outcome: { status: "completed", result: 50, attempts: 1 },
  },
  keyedAccountAfterNewEvent: { balance: 50, payments: 2 },
  unkeyedDeliveries: {
    distinctMessageIds: true,
    statusesBeforeDrain: ["ready", "ready"],
    drainCount: 2,
    statusesAfterDrain: ["completed", "completed"],
  },
  unkeyedAccountAfterDuplicate: { balance: 40, payments: 2 },
  concurrentDuplicateDeliveries: {
    sameMessageId: true,
    statusesBeforeDrain: ["ready", "ready"],
    drainCount: 1,
    outcome: { status: "completed", result: 15, attempts: 1 },
  },
  concurrentAccountAfterDuplicate: { balance: 15, payments: 1 },
  temporaryStateRemoved: true,
}

describe("testing duplicate webhook example", () => {
  it(
    "proves a duplicate webhook delivery keyed by event id applies once, conflicts on changed data, and an unkeyed delivery applies twice",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as DuplicateWebhookModule
      const summary = await example.proveDuplicateWebhook()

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
