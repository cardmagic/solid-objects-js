import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/application-write-guard.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/application-write-guard.js", import.meta.url),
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

interface ApplicationWriteGuardModule {
  proveApplicationWriteGuard: () => Promise<unknown>
}

const writeForbidden = {
  name: "ApplicationWriteForbidden",
  message: "application database writes are forbidden during actor execution",
}
const readPrefixRequired = {
  name: "ApplicationWriteForbidden",
  message: "application database reads must begin with SELECT during actor execution",
}
const messageFailed = {
  error: { name: "MessageFailed", message: "actor message failed permanently" },
}

const expectedSummary = {
  outsideActorWrite: { wrote: "outside", restored: "initial" },
  readInsideOperation: { value: "initial", turns: 1 },
  directWrite: {
    failure: { ...messageFailed, details: writeForbidden },
    rowValue: "initial",
    actorTurns: 1,
  },
  disguisedWrite: {
    failure: { ...messageFailed, details: readPrefixRequired },
    rowValue: "initial",
    actorTurns: 1,
  },
  awaitedWrite: {
    failure: { ...messageFailed, details: writeForbidden },
    rowValue: "initial",
    actorTurns: 1,
  },
  asyncDeadWrite: {
    drained: 1,
    outcome: {
      status: "dead",
      attempts: 1,
      error: writeForbidden,
    },
    rowValue: "initial",
    actorTurns: 1,
  },
  commitActionWrite: {
    committedValue: "committed",
    actorTurns: 2,
  },
  rejectedCommitActionWrite: {
    failure: { ...messageFailed, details: writeForbidden },
    rowValue: "initial",
    actorTurns: 2,
    committedValue: "committed",
  },
  activationWrite: {
    error: writeForbidden,
    messageStatus: "ready",
    rowValue: "initial",
  },
  payloadProjection: {
    invalidation: {
      version: 1,
      kind: "invalidation",
      actorType: "GuardedActor",
      actorId: "guarded",
      revision: "6",
      observables: {},
      invalidations: [],
    },
    payloads: [
      {
        name: "reading",
        payload: { value: "initial", turns: 2 },
      },
    ],
    failedEvent: {
      name: "solid_objects.payload_broadcast.failed",
      payload: "writing",
      errorName: "ApplicationWriteForbidden",
    },
    rowValue: "initial",
  },
  temporaryStateRemoved: true,
}

describe("testing application write guard example", () => {
  it(
    "proves guardApplicationDatabase() allows outside writes and inside reads, rejects direct, disguised, awaited, async, activation, commit-action, and payload writes, and lets a commit action write through its fenced connection",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as ApplicationWriteGuardModule
      const summary = await example.proveApplicationWriteGuard()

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
