import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/transmit-bridge.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/transmit-bridge.js", import.meta.url),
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

interface TransmitBridgeModule {
  proveTransmitBridge: () => Promise<unknown>
}

const expectedSummary = {
  drainedDelivery: {
    deliverCallsBeforeDrain: 0,
    localSnapshot: { count: 2 },
    serverSnapshotBeforeDrain: { count: 0, applied: [] },
    delivered: [
      { actorType: "Counter", actorId: "c1", operation: "increment", arguments: { amount: 2 } },
    ],
    serverSnapshotAfterDrain: { count: 2, applied: [2] },
  },
  offlineBacklog: {
    localSnapshot: { count: 6 },
    serverSnapshotWhileOffline: { count: 0, applied: [] },
    serverSnapshotAfterReconnect: { count: 6, applied: [1, 2, 3] },
  },
  replay: {
    serverSnapshotAfterReplay: { count: 6, applied: [1, 2, 3] },
    changedReplay: {
      name: "IdempotencyConflict",
      message: "idempotency key identifies a different invocation",
      isIdempotencyConflict: true,
    },
  },
  ordering: {
    failedDeliveries: 1,
    serverSnapshot: { count: 9, applied: [4, 5] },
  },
  explicitTarget: {
    delivered: [
      {
        actorType: "AuditLog",
        actorId: "audit-primary",
        operation: "record",
        arguments: { eventName: "opened" },
      },
    ],
    serverSnapshot: { events: ["opened"] },
  },
  nonRetryable: {
    deliverCalls: 1,
    deadEffects: 1,
    actorId: "rejected",
    attemptCount: 1,
    error: { name: "NonRetryableError", message: "the server answered 422" },
  },
  temporaryStateRemoved: true,
}

describe("testing transmit bridge example", () => {
  it(
    "proves drain timing, offline backlog order, replay deduplication, conflict detection, explicit targets, and non-retryable dead letters without sleeps",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as TransmitBridgeModule
      const summary = await example.proveTransmitBridge()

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
