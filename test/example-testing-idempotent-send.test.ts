import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/idempotent-send.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/idempotent-send.js", import.meta.url),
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

interface IdempotentSendModule {
  proveIdempotentSend: () => Promise<unknown>
}

const conflict = {
  name: "IdempotencyConflict",
  message: "idempotency key identifies a different invocation",
}

const completedKeyedOutcome = { status: "completed", result: 25, attempts: 1 }

const expectedSummary = {
  firstKeyedSend: { status: "ready" },
  duplicateKeyedSend: { sameMessageId: true, status: "ready" },
  conflictingSend: conflict,
  unkeyedSend: { differentMessageId: true, status: "ready" },
  drained: 2,
  walletAfterDrain: { balance: 35, deposits: 2 },
  firstKeyedOutcome: completedKeyedOutcome,
  duplicateKeyedOutcome: completedKeyedOutcome,
  unkeyedOutcome: { status: "completed", result: 35, attempts: 1 },
  findByKey: { matchedMessageId: true },
  findByMissingKey: { found: false },
  resendAfterCompletion: { sameMessageId: true, outcome: completedKeyedOutcome },
  conflictingResendAfterCompletion: conflict,
  drainedAfterCompletion: 0,
  finalWallet: { balance: 35, deposits: 2 },
  temporaryStateRemoved: true,
}

describe("testing idempotent send example", () => {
  it(
    "proves repeated sends with one idempotency key apply once and conflicts are refused without sleeps",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as IdempotentSendModule
      const summary = await example.proveIdempotentSend()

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
