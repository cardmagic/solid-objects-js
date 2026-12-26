import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/personalized-payloads.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/personalized-payloads.js", import.meta.url),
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

interface PersonalizedPayloadsModule {
  provePersonalizedPayloads: () => Promise<unknown>
}

const invalidation = (revision: string, itemCount: number) => ({
  version: 1,
  kind: "invalidation",
  actorType: "Cart",
  actorId: "shop",
  revision,
  observables: { itemCount },
  invalidations: [],
})

const payload = (revision: string, name: string, value: unknown) => ({
  version: 1,
  kind: "payload",
  actorType: "Cart",
  actorId: "shop",
  revision,
  name,
  payload: value,
})

const expectedSummary = {
  aliceSubscription: [
    invalidation("2", 2),
    payload("2", "mine", { userId: "alice", items: [{ sku: "book", price: 12 }] }),
  ],
  adminSubscription: [
    invalidation("2", 2),
    payload("2", "mine", { userId: "root", items: [] }),
    payload("2", "adminTotals", { total: 15 }),
  ],
  bobSubscription: [
    invalidation("2", 2),
    payload("2", "mine", { userId: "bob", items: [{ sku: "pen", price: 3 }] }),
  ],
  envelopesBeforeDrain: { alice: 2, admin: 3, bob: 2 },
  drainedAfterAdd: 3,
  aliceAfterDrain: [
    payload("3", "mine", {
      userId: "alice",
      items: [
        { sku: "book", price: 12 },
        { sku: "mug", price: 8 },
      ],
    }),
    invalidation("3", 3),
  ],
  adminAfterDrain: [
    payload("3", "mine", { userId: "root", items: [] }),
    payload("3", "adminTotals", { total: 23 }),
    invalidation("3", 3),
  ],
  bobAfterDrain: [
    payload("3", "mine", { userId: "bob", items: [{ sku: "pen", price: 3 }] }),
    invalidation("3", 3),
  ],
  payloadFailures: [
    { payload: "mutating", errorName: "QueryMutatedState" },
    { payload: "failing", errorName: "Error" },
    { payload: "mutating", errorName: "QueryMutatedState" },
    { payload: "failing", errorName: "Error" },
    { payload: "mutating", errorName: "QueryMutatedState" },
    { payload: "failing", errorName: "Error" },
    { payload: "mutating", errorName: "QueryMutatedState" },
    { payload: "failing", errorName: "Error" },
  ],
  finalSnapshot: {
    alice: [
      { sku: "book", price: 12 },
      { sku: "mug", price: 8 },
    ],
    bob: [{ sku: "pen", price: 3 }],
    views: 0,
  },
  unknownPayloadError: {
    name: "UnknownPayloadBroadcast",
    message: 'unknown payload broadcast "nope"',
  },
  unknownPayloadEnvelopes: 0,
  temporaryStateRemoved: true,
}

describe("testing personalized payloads example", () => {
  it(
    "proves per-subscriber payloads, payload-name authorization, isolated failures, and drained refreshes without sleeps",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as PersonalizedPayloadsModule
      const summary = await example.provePersonalizedPayloads()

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
