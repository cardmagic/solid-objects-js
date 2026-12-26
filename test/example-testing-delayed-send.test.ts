import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(new URL("../examples/testing/delayed-send.ts", import.meta.url))
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/delayed-send.js", import.meta.url),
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

interface DelayedSendModule {
  proveDelayedSend: () => Promise<unknown>
}

const expectedSummary = {
  delayedSend: {
    statusAfterSend: "ready",
    drainCount: 0,
    statusAfterDrain: "ready",
  },
  heldImmediateSend: {
    status: "ready",
    drainCount: 0,
    snapshot: { delivered: [] },
    statusAfterDrain: "ready",
  },
  syncTimeout: {
    name: "SyncTimeout",
    messagePattern:
      'actor invocation timed out after 400ms for Report("r1").deliver messageId=<messageId> sequence=3 status=ready waitingOn=earlierMessage',
    waitingOn: "earlierMessage",
    status: "ready",
    sequence: "3",
    blocker: { sequence: "1", operation: "deliver", status: "ready" },
    statusAfterTimeout: "ready",
  },
  differentActor: {
    drainCount: 1,
    blockedDelayedStatus: "ready",
    otherStatus: "completed",
  },
  pastSend: {
    drainCount: 1,
    snapshot: { delivered: ["past"] },
  },
  finalDrain: {
    drainCount: 3,
    snapshot: { delivered: ["later", "now", "sync"] },
    delayedStatus: "completed",
    immediateStatus: "completed",
    timedOutStatus: "completed",
  },
  temporaryStateRemoved: true,
}

describe("testing delayed send example", () => {
  it(
    "proves send.with({ availableAt }) keeps a future send and later messages ready, holds a sync call with SyncTimeout waitingOn earlierMessage, leaves another actor unblocked, runs a past availableAt, and drains in sequence order once due",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as DelayedSendModule
      const summary = await example.proveDelayedSend()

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
