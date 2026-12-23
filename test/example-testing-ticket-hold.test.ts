import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { proveTicketHoldExpiry } from "../examples/testing/ticket-hold-expiry.js"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/ticket-hold-expiry.ts", import.meta.url),
)
const nodeArguments = [
  "--experimental-transform-types",
  "--disable-warning=ExperimentalWarning",
  "--import",
  fileURLToPath(new URL("./support/register-source-hooks.mjs", import.meta.url)),
  examplePath,
]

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
    const summary = await proveTicketHoldExpiry()

    expect(summary).toEqual(expectedSummary)
  })

  it("prints the summary as JSON when run as a script", { timeout: 30_000 }, async () => {
    const { stdout } = await run(process.execPath, nodeArguments, { timeout: 25_000 })

    expect(JSON.parse(stdout)).toEqual(expectedSummary)
  })
})
