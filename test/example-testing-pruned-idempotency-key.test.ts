import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/pruned-idempotency-key.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/pruned-idempotency-key.js", import.meta.url),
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

interface PrunedIdempotencyKeyModule {
  provePrunedIdempotencyKey: () => Promise<unknown>
}

const expectedSummary = {
  repeatedSend: { firstStatus: "ready", repeatedStatus: "ready", sameMessage: true },
  firstDrainCount: 1,
  firstOutcome: { status: "completed", result: 25, attempts: 1 },
  foundBeforePrune: { found: true, sameMessage: true },
  retentionWindow: { messageRetentionMilliseconds: 30 * 24 * 60 * 60 * 1000, agedByDays: 31 },
  retentionPreview: { target: "messages", count: 1 },
  retentionPrune: { target: "messages", count: 1 },
  remainingMessagesAfterPrune: 0,
  prunedLookup: {
    name: "MessagePruned",
    message: 'the message for idempotency key "deposit-2026-12-24-001" was pruned',
    idempotencyKey: "deposit-2026-12-24-001",
  },
  neverSentLookup: { found: false },
  resendAfterPrune: { status: "ready", sameMessage: false },
  resendDrainCount: 1,
  resendOutcome: { status: "completed", result: 50, attempts: 1 },
  foundAfterResend: { found: true, sameMessage: true },
  finalBalance: { balance: 50, deposits: 2 },
  temporaryStateRemoved: true,
}

describe("testing pruned idempotency key example", () => {
  it(
    "proves findBy() throws MessagePruned for a remembered key whose message retention pruned, returns undefined for a never-sent key, and a resend with the pruned key creates and executes a new message",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as PrunedIdempotencyKeyModule
      const summary = await example.provePrunedIdempotencyKey()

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
