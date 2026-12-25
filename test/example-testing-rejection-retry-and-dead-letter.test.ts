import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/rejection-retry-and-dead-letter.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/rejection-retry-and-dead-letter.js", import.meta.url),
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

interface RejectionRetryAndDeadLetterModule {
  proveRejectionRetryAndDeadLetter: () => Promise<unknown>
}

const deadChargeOutcome = {
  status: "dead",
  attempts: 3,
  error: { name: "Error", message: "temporary outage" },
}

const expectedSummary = {
  directRejection: {
    name: "Rejected",
    code: "invalid_amount",
    details: { amount: -5 },
  },
  balanceAfterInitialDeposit: 100,
  drainedFirstPass: 5,
  refusedDeposit: {
    status: "rejected",
    attempts: 1,
    rejection: {
      code: "invalid_amount",
      message: "Amount must be positive",
      details: { amount: -5 },
    },
  },
  refusedDepositResultError: {
    name: "Rejected",
    code: "invalid_amount",
    message: "Amount must be positive",
  },
  failedCharge: deadChargeOutcome,
  failedChargeResultError: {
    name: "MessageFailed",
    message: "actor message failed permanently",
    messageIdMatches: true,
  },
  laterDeposit: { status: "completed", attempts: 1, result: 105 },
  balanceAfterDrain: 105,
  deadLettersBeforeRetry: [
    {
      operation: "charge",
      actorId: "a",
      attempts: 3,
      retriedMessageId: null,
    },
  ],
  retried: {
    sameReplacementId: true,
    differentFromOriginal: true,
  },
  drainedReplacement: 1,
  replacementOutcome: { status: "completed", attempts: 1, result: 75 },
  originalChargeOutcome: deadChargeOutcome,
  balanceAfterReplacement: 75,
  deadLetterAfterRetry: {
    operation: "charge",
    actorId: "a",
    attempts: 3,
    retriedMessageIdMatchesReplacement: true,
  },
  temporaryStateRemoved: true,
}

describe("testing rejection, retry, and dead-letter example", () => {
  it(
    "proves a domain rejection, an exhausted retry that becomes a dead letter, and a linked retry without sleeps",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as RejectionRetryAndDeadLetterModule
      const summary = await example.proveRejectionRetryAndDeadLetter()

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
