import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import {
  Actor,
  configure,
  StateMigrationError,
  type JsonObject,
  type SolidObjectsRuntime,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export class DocumentV1 extends Actor {
  static override readonly actorType = "Document"

  name = "Untitled"

  rename({ name }: { name: string }): string {
    this.name = name
    return this.name
  }
}

export class DocumentV3 extends Actor {
  static override readonly actorType = "Document"
  static override readonly stateVersion = 3
  static override readonly migrations = [
    {
      from: 1,
      to: 2,
      migrate: (state: JsonObject): JsonObject => ({
        title: state.name ?? "Untitled",
      }),
    },
    {
      from: 2,
      to: 3,
      migrate: (state: JsonObject): JsonObject => ({
        ...state,
        archived: false,
      }),
    },
  ]

  title = "Untitled"
  archived = false

  archive(): boolean {
    this.archived = true
    return this.archived
  }
}

export class DocumentBroken extends Actor {
  static override readonly actorType = "Document"
  static override readonly stateVersion = 3
  static override readonly migrations = [
    {
      from: 1,
      to: 2,
      migrate: (state: JsonObject): JsonObject => ({
        title: state.name ?? "Untitled",
      }),
    },
  ]

  title = "Untitled"
  archived = false
}

export interface StoredDocumentRow {
  stateVersion: number
  state: JsonObject
}

export interface StateMigrationErrorRecord {
  name: string
  message: string
}

export interface StateMigrationSummary {
  renamedTo: string
  storedAfterRename: StoredDocumentRow
  snapshotAfterUpgrade: { title: string; archived: boolean }
  storedAfterSnapshot: StoredDocumentRow
  archiveResult: boolean
  storedAfterArchive: StoredDocumentRow
  missingMigrationSnapshotError: StateMigrationErrorRecord
  storedAfterMissingMigrationSnapshot: StoredDocumentRow
  temporaryStateRemoved: boolean
}

function demoRuntime(path: string): SolidObjectsRuntime {
  return configure({
    database: sqlite({ path }),
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
  })
}

function storedDocument(path: string, actorId: string): StoredDocumentRow {
  const database = new DatabaseSync(path)
  try {
    const row = database
      .prepare(
        "SELECT state_version, state FROM solid_objects_instances WHERE actor_type = ? AND actor_id = ?",
      )
      .get(DocumentV1.actorType, actorId) as { state_version: number; state: string } | undefined
    assert.ok(row, `expected a stored row for ${actorId}`)
    return {
      stateVersion: row.state_version,
      state: JSON.parse(row.state) as JsonObject,
    }
  } finally {
    database.close()
  }
}

async function stateMigrationErrorFrom(
  action: () => Promise<unknown>,
): Promise<StateMigrationErrorRecord> {
  try {
    await action()
  } catch (error) {
    assert.ok(error instanceof StateMigrationError)
    return { name: error.name, message: error.message }
  }
  assert.fail("expected snapshot to throw StateMigrationError")
}

export async function proveStateMigration(): Promise<StateMigrationSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-state-migration-"))
  const missingMigrationDirectory = await mkdtemp(
    join(tmpdir(), "solid-objects-state-migration-missing-"),
  )
  const databasePath = join(directory, "state.sqlite3")
  const missingMigrationDatabasePath = join(missingMigrationDirectory, "state.sqlite3")

  let summary: Omit<StateMigrationSummary, "temporaryStateRemoved"> | undefined
  let runtime: SolidObjectsRuntime | undefined
  try {
    runtime = demoRuntime(databasePath)
    await runtime.install()
    const renamedTo = await DocumentV1.ref("a").rename({ name: "Roadmap" })
    assert.equal(renamedTo, "Roadmap")
    const storedAfterRename = storedDocument(databasePath, "a")
    assert.deepEqual(storedAfterRename, { stateVersion: 1, state: { name: "Roadmap" } })
    await runtime.close()
    runtime = undefined

    runtime = demoRuntime(databasePath)
    await runtime.install()
    const upgraded = DocumentV3.ref("a")
    const snapshot = await upgraded.snapshot()
    const snapshotAfterUpgrade = { title: snapshot.title, archived: snapshot.archived }
    assert.deepEqual(snapshotAfterUpgrade, { title: "Roadmap", archived: false })
    const storedAfterSnapshot = storedDocument(databasePath, "a")
    assert.deepEqual(storedAfterSnapshot, storedAfterRename)

    const archiveResult = await upgraded.archive()
    assert.equal(archiveResult, true)
    const storedAfterArchive = storedDocument(databasePath, "a")
    assert.deepEqual(storedAfterArchive, {
      stateVersion: 3,
      state: { title: "Roadmap", archived: true },
    })
    await runtime.close()
    runtime = undefined

    runtime = demoRuntime(missingMigrationDatabasePath)
    await runtime.install()
    const storedV1 = await DocumentV1.ref("a").rename({ name: "Roadmap" })
    assert.equal(storedV1, "Roadmap")
    await runtime.close()
    runtime = undefined

    runtime = demoRuntime(missingMigrationDatabasePath)
    await runtime.install()
    const missingMigrationSnapshotError = await stateMigrationErrorFrom(() =>
      DocumentBroken.ref("a").snapshot(),
    )
    assert.deepEqual(missingMigrationSnapshotError, {
      name: "StateMigrationError",
      message: "missing state migration from version 2",
    })
    const storedAfterMissingMigrationSnapshot = storedDocument(missingMigrationDatabasePath, "a")
    assert.deepEqual(storedAfterMissingMigrationSnapshot, storedAfterRename)
    await runtime.close()
    runtime = undefined

    summary = {
      renamedTo,
      storedAfterRename,
      snapshotAfterUpgrade,
      storedAfterSnapshot,
      archiveResult,
      storedAfterArchive,
      missingMigrationSnapshotError,
      storedAfterMissingMigrationSnapshot,
    }
  } finally {
    await runtime?.close()
    await rm(directory, { recursive: true })
    await rm(missingMigrationDirectory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  assert.equal(existsSync(missingMigrationDirectory), false)
  return { ...summary, temporaryStateRemoved: true }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveStateMigration()
  console.log(JSON.stringify(summary, null, 2))
}
