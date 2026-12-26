import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/broadcast-subscription.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/broadcast-subscription.js", import.meta.url),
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

interface BroadcastSubscriptionModule {
  proveBroadcastSubscription: () => Promise<unknown>
}

const expectedSummary = {
  subscribeSnapshot: {
    version: 1,
    kind: "invalidation",
    actorType: "Counter",
    actorId: "a",
    revision: "0",
    observables: { count: 0 },
    invalidations: ["secret"],
  },
  envelopesBeforeDrain: 1,
  drainedAfterFirstIncrement: 1,
  firstChange: {
    version: 1,
    kind: "invalidation",
    actorType: "Counter",
    actorId: "a",
    revision: "1",
    observables: { count: 1 },
    invalidations: ["secret"],
  },
  drainedAfterSecondIncrement: 1,
  secondChange: {
    version: 1,
    kind: "invalidation",
    actorType: "Counter",
    actorId: "a",
    revision: "2",
    observables: { count: 2 },
    invalidations: ["secret"],
  },
  hiddenTokenDelivered: false,
  drainedAfterUnsubscribe: 1,
  envelopesAfterUnsubscribe: 3,
  countAfterUnsubscribe: 3,
  unauthorizedError: {
    name: "Unauthorized",
    message: "actor subscription is not authorized",
  },
  unauthorizedEnvelopes: 0,
  temporaryStateRemoved: true,
}

describe("testing broadcast subscription example", () => {
  it(
    "proves subscription snapshots and drained broadcasts without sleeps",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as BroadcastSubscriptionModule
      const summary = await example.proveBroadcastSubscription()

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
