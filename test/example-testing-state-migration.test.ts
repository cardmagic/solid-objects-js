import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/state-migration.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/state-migration.js", import.meta.url),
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

interface StateMigrationModule {
  proveStateMigration: () => Promise<unknown>
}

const expectedSummary = {
  renamedTo: "Roadmap",
  storedAfterRename: { stateVersion: 1, state: { name: "Roadmap" } },
  snapshotAfterUpgrade: { title: "Roadmap", archived: false },
  storedAfterSnapshot: { stateVersion: 1, state: { name: "Roadmap" } },
  archiveResult: true,
  storedAfterArchive: { stateVersion: 3, state: { title: "Roadmap", archived: true } },
  missingMigrationSnapshotError: {
    name: "StateMigrationError",
    message: "missing state migration from version 2",
  },
  storedAfterMissingMigrationSnapshot: { stateVersion: 1, state: { name: "Roadmap" } },
  temporaryStateRemoved: true,
}

describe("testing state migration example", () => {
  it(
    "proves a version-1 state migrates to version 3 on the next commit, a snapshot migrates without rewriting the row, and a missing migration raises StateMigrationError",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as StateMigrationModule
      const summary = await example.proveStateMigration()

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
