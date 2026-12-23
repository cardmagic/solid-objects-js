import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/ticket-hold-expiry.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/ticket-hold-expiry.js", import.meta.url),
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

interface TicketHoldExpiryModule {
  proveTicketHoldExpiry: () => Promise<unknown>
}

const expectedSummary = {
  firstHold: { held: true, available: 0 },
  secondHold: { held: false, available: 0 },
  drainedBeforeDue: 0,
  remindersDueBeforeDeadline: 0,
  remindersDueAfterDeadline: 1,
  actorTurnsAfterExpiry: 1,
  availableAfterExpiry: 1,
  holdsAfterExpiry: {},
  reholdAfterExpiry: { held: true, available: 0 },
  availableAfterReset: 1,
  temporaryStateRemoved: true,
}

describe("testing ticket hold expiry example", () => {
  it("proves a ticket hold expires without sleeps", { timeout: 30_000 }, async () => {
    const example = (await import(exampleModulePath)) as TicketHoldExpiryModule
    const summary = await example.proveTicketHoldExpiry()

    expect(summary).toEqual(expectedSummary)
  })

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
