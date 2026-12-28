import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { nodeTypeScriptExecArgv } from "./support/node-typescript-exec-argv.js"

const run = promisify(execFile)
const examplePath = fileURLToPath(new URL("../examples/testing/mailbox-full.ts", import.meta.url))
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/mailbox-full.js", import.meta.url),
)
const nodeArguments = [...nodeTypeScriptExecArgv(), examplePath]

interface MailboxFullModule {
  proveMailboxFull: () => Promise<unknown>
}

const expectedSummary = {
  maxMailboxLength: 2,
  acceptedBeforeFull: ["ready", "ready"],
  rejectedSend: {
    name: "MailboxFull",
    message: 'mailbox is full for Queue("a")',
  },
  rejectedDirectCall: {
    name: "MailboxFull",
    message: 'mailbox is full for Queue("a")',
  },
  otherActorWhileFull: {
    status: "ready",
    snapshot: { handled: 0 },
  },
  firstDrain: {
    count: 3,
    statuses: ["completed", "completed"],
    snapshot: { handled: 2 },
  },
  otherActorAfterDrain: {
    status: "completed",
    snapshot: { handled: 1 },
  },
  sendAfterDrain: {
    statusAfterSend: "ready",
    drainCount: 1,
    statusAfterDrain: "completed",
    outcome: { status: "completed", attempts: 1, result: 3 },
    snapshot: { handled: 3 },
  },
  temporaryStateRemoved: true,
}

describe("testing mailbox full example", () => {
  it(
    "proves maxMailboxLength rejects sends with MailboxFull, leaves another actor unblocked, and accepts sends again after a drain",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as MailboxFullModule
      const summary = await example.proveMailboxFull()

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
