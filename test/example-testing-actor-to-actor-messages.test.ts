import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/actor-to-actor-messages.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/actor-to-actor-messages.js", import.meta.url),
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

interface ActorToActorMessagesModule {
  proveActorToActorMessages: () => Promise<unknown>
}

const expectedSummary = {
  sourceDisabledAfterSourceTurn: true,
  auditEntriesBeforeDrain: [],
  drainedAfterSourceTurn: 1,
  auditEntriesAfterDrain: ["account-1 disabled"],
  drainedFailedSourceMessage: 1,
  failedSourceStatus: "dead",
  failedSourceResult: {
    name: "MessageFailed",
    message: "actor message failed permanently",
    details: { name: "Error", message: "the source turn failed after sendTo" },
  },
  failedSourceOutcome: {
    status: "dead",
    attempts: 1,
    error: { name: "Error", message: "the source turn failed after sendTo" },
  },
  failedSourceDisabled: false,
  failedSourceAuditEntries: [],
  directCallError: {
    name: "MessageFailed",
    message: "actor message failed permanently",
    details: {
      name: "ActorCallCycle",
      message: "actors cannot synchronously wait for another actor",
    },
  },
  directCallAuditEntries: [],
  sendError: {
    name: "MessageFailed",
    message: "actor message failed permanently",
    details: {
      name: "ActorCallCycle",
      message: "actors must use this.sendTo(reference) for transactional delivery",
    },
  },
  sendAuditEntries: [],
  temporaryStateRemoved: true,
}

describe("testing actor to actor messages example", () => {
  it(
    "proves sendTo stages a message until the source turn commits and an actors drain runs, a failed source turn discards the staged message, and a direct call or send from actor code fails with ActorCallCycle",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as ActorToActorMessagesModule
      const summary = await example.proveActorToActorMessages()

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
