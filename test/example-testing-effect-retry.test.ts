import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/effect-retry-and-dedup.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/effect-retry-and-dedup.js", import.meta.url),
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

interface EffectRetryAndDedupModule {
  proveEffectRetryAndDedup: () => Promise<unknown>
}

const expectedSummary = {
  lostReply: {
    callsBeforeDrain: 0,
    drainProcessed: 3,
    providerCalls: 2,
    uniqueContextIds: 1,
    createdShipments: 1,
    storedShipments: 1,
    deadEffects: 0,
    shipmentId: "shipment-1",
  },
  nonRetryableFailure: {
    drainProcessed: 2,
    providerCalls: 1,
    uniqueContextIds: 1,
    failureRecorded: "NonRetryableError: provider rejected the order",
    deadEffects: 1,
    deadEffectAttemptCount: 1,
    deadEffectError: {
      name: "NonRetryableError",
      message: "provider rejected the order",
    },
  },
  temporaryStateRemoved: true,
}

describe("testing effect retry and deduplication example", () => {
  it(
    "proves at-least-once retry, deduplication, and dead effects without sleeps",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as EffectRetryAndDedupModule
      const summary = await example.proveEffectRetryAndDedup()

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
