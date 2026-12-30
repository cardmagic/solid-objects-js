import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import "../src/platform/node.js"
import type { Database, DatabaseConnection } from "../src/database/types.js"
import { sqlite } from "../src/database/sqlite.js"
import { sqliteWasm, type SQLiteWasmDatabase } from "../src/database/sqlite-wasm.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import { SCHEMA_VERSIONS } from "../src/schema.js"

type ClaimRow = {
  message_id: string
  instance_id: string
  sequence: number
  process_id: string
  activation_token: string
  activation_generation: number
  claimed_at_ms: number
}

type ReadyRow = {
  message_id: string
  instance_id: string
  sequence: number
  available_at_ms: number
}

type ClaimedInstanceCompatibility = {
  schemaVersion: number
  table: string
  index: { name: string; columns: string[]; unique: boolean }
  rubyParity: { table: string; index: string; columns: string[]; unique: boolean }
  upgrade: {
    fromVersion: number
    claim: ClaimRow
    duplicateClaim: ClaimRow
    otherInstanceClaim: ClaimRow
    readyMessages: ReadyRow[]
    expectations: {
      rerunChangesNothing: boolean
      duplicateUpgradeFails: boolean
      duplicateRowsKept: boolean
      duplicateRecordsVersion16: boolean
      differentInstancesSucceed: boolean
      reclaimAfterDelete: boolean
    }
  }
}

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/claimed-instance-compatibility.json", import.meta.url), "utf8"),
) as ClaimedInstanceCompatibility
const PREFIX = "claimed_index_test_"
const CLAIMED_TABLE = `${PREFIX}${fixture.table}`
const INDEX_NAME = `${PREFIX}${fixture.index.name}`
const EXPECTED_INDEX = {
  name: INDEX_NAME,
  unique: fixture.index.unique,
  columns: fixture.index.columns,
}

let runtime: SolidObjectsRuntime | undefined
let wasmDatabase: SQLiteWasmDatabase | undefined
const temporaryDirectories: string[] = []

afterEach(async () => {
  try {
    await runtime?.close()
    await wasmDatabase?.close()
  } finally {
    runtime = undefined
    wasmDatabase = undefined
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true })
    }
  }
})

describe("claimed instance unique index", () => {
  it("records the expected index and the Ruby parity expectation", () => {
    expect(fixture.schemaVersion).toBe(16)
    expect(fixture.table).toBe("claimed_messages")
    expect(fixture.index).toEqual({
      name: "claimed_instance",
      columns: ["instance_id"],
      unique: true,
    })
    expect(fixture.rubyParity).toEqual({
      table: "claimed_messages",
      index: "idx_so_claimed_instance",
      columns: ["instance_id"],
      unique: true,
    })
  })

  it("installs schema version 16 with the unique index on a fresh SQLite database", async () => {
    runtime = configuredRuntime(sqlite({ path: ":memory:" }))
    await runtime.install()

    const versions = await schemaVersions(runtime)
    expect(versions).toEqual([...SCHEMA_VERSIONS])
    expect(versions.at(-1)).toBe(fixture.schemaVersion)
    expect(await runtime.settings.database.connection(sqliteIndex)).toEqual(EXPECTED_INDEX)
  })

  it("upgrades a version 15 database without changing its claim or ready messages", async () => {
    expect(fixture.upgrade.expectations.rerunChangesNothing).toBe(true)
    const path = temporaryDatabasePath()
    runtime = configuredRuntime(sqlite({ path }))
    await runtime.install()
    await runtime.settings.database.transaction(async (connection) => {
      await insertBaseRows(connection)
      await insertClaim(connection, fixture.upgrade.claim)
      for (const ready of fixture.upgrade.readyMessages) await insertReady(connection, ready)
    })
    await runtime.close()
    runtime = undefined

    const raw = new DatabaseSync(path)
    raw.exec(`DELETE FROM ${PREFIX}schema_migrations WHERE version = ${fixture.schemaVersion}`)
    raw.exec(`DROP INDEX ${INDEX_NAME}`)
    raw.close()

    runtime = configuredRuntime(sqlite({ path }))
    expect(await schemaVersions(runtime)).toEqual(
      SCHEMA_VERSIONS.filter((version) => version <= fixture.upgrade.fromVersion),
    )
    expect(await runtime.settings.database.connection(sqliteIndex)).toBeUndefined()
    const before = {
      claims: await runtime.settings.database.connection(claimRows),
      ready: await runtime.settings.database.connection(readyRows),
    }
    expect(before.claims).toEqual([fixture.upgrade.claim])
    expect(before.ready).toEqual(fixture.upgrade.readyMessages)

    await runtime.install()

    expect(await schemaVersions(runtime)).toEqual([...SCHEMA_VERSIONS])
    expect(await runtime.settings.database.connection(sqliteIndex)).toEqual(EXPECTED_INDEX)
    expect(await runtime.settings.database.connection(claimRows)).toEqual(before.claims)
    expect(await runtime.settings.database.connection(readyRows)).toEqual(before.ready)

    const migrationsBeforeRerun = await migrationRows(runtime)
    await runtime.install()
    expect(await schemaVersions(runtime)).toEqual([...SCHEMA_VERSIONS])
    expect(await migrationRows(runtime)).toEqual(migrationsBeforeRerun)
    expect(await runtime.settings.database.connection(sqliteIndex)).toEqual(EXPECTED_INDEX)
    expect(await runtime.settings.database.connection(claimRows)).toEqual(before.claims)
    expect(await runtime.settings.database.connection(readyRows)).toEqual(before.ready)
  })

  it("fails the upgrade while duplicate claims exist, keeps them, and does not record version 16", async () => {
    expect(fixture.upgrade.expectations.duplicateUpgradeFails).toBe(true)
    expect(fixture.upgrade.expectations.duplicateRowsKept).toBe(true)
    expect(fixture.upgrade.expectations.duplicateRecordsVersion16).toBe(false)

    const path = temporaryDatabasePath()
    runtime = configuredRuntime(sqlite({ path }))
    await runtime.install()
    await runtime.settings.database.transaction(insertBaseRows)
    await runtime.close()
    runtime = undefined

    const raw = new DatabaseSync(path)
    raw.exec(`DELETE FROM ${PREFIX}schema_migrations WHERE version = ${fixture.schemaVersion}`)
    raw.exec(`DROP INDEX ${INDEX_NAME}`)
    raw.close()

    runtime = configuredRuntime(sqlite({ path }))
    await runtime.settings.database.transaction(async (connection) => {
      await insertClaim(connection, fixture.upgrade.claim)
      await insertClaim(connection, fixture.upgrade.duplicateClaim)
    })
    const expectedMessage =
      `cannot create unique index ${INDEX_NAME} on ${CLAIMED_TABLE}: ` +
      "duplicate claimed messages for instance-one (2 claimed messages). " +
      "Remove the extra claimed messages for each instance before upgrading to schema version 16."
    await expect(runtime.install()).rejects.toThrow(expectedMessage)
    expect(await schemaVersions(runtime)).toEqual(
      SCHEMA_VERSIONS.filter((version) => version <= fixture.upgrade.fromVersion),
    )
    expect(await runtime.settings.database.connection(sqliteIndex)).toBeUndefined()
    expect(await runtime.settings.database.connection(claimRows)).toEqual([
      fixture.upgrade.claim,
      fixture.upgrade.duplicateClaim,
    ])

    await runtime.settings.database.transaction((connection) =>
      connection.run(`DELETE FROM ${CLAIMED_TABLE} WHERE message_id = ?`, [
        fixture.upgrade.duplicateClaim.message_id,
      ]),
    )
    await runtime.install()
    expect(await schemaVersions(runtime)).toEqual([...SCHEMA_VERSIONS])
    expect(await runtime.settings.database.connection(sqliteIndex)).toEqual(EXPECTED_INDEX)
    expect(await runtime.settings.database.connection(claimRows)).toEqual([fixture.upgrade.claim])
  })

  it("accepts claims for different instances and lets an instance claim again after its claim is deleted", async () => {
    expect(fixture.upgrade.expectations.differentInstancesSucceed).toBe(true)
    expect(fixture.upgrade.expectations.reclaimAfterDelete).toBe(true)

    runtime = configuredRuntime(sqlite({ path: ":memory:" }))
    await runtime.install()
    await runtime.settings.database.transaction(async (connection) => {
      await insertBaseRows(connection)
      await insertClaim(connection, fixture.upgrade.claim)
      await insertClaim(connection, fixture.upgrade.otherInstanceClaim)
    })
    expect(await runtime.settings.database.connection(claimRows)).toEqual([
      fixture.upgrade.claim,
      fixture.upgrade.otherInstanceClaim,
    ])

    await expect(
      runtime.settings.database.transaction((connection) =>
        insertClaim(connection, fixture.upgrade.duplicateClaim),
      ),
    ).rejects.toThrow(/UNIQUE/)

    await runtime.settings.database.transaction(async (connection) => {
      await connection.run(`DELETE FROM ${CLAIMED_TABLE} WHERE message_id = ?`, [
        fixture.upgrade.claim.message_id,
      ])
      await insertClaim(connection, fixture.upgrade.duplicateClaim)
    })

    expect(await runtime.settings.database.connection(claimRows)).toEqual([
      fixture.upgrade.duplicateClaim,
      fixture.upgrade.otherInstanceClaim,
    ])
  })

  it("installs and upgrades the unique index on sqlite-wasm", async () => {
    wasmDatabase = await sqliteWasm({ path: ":memory:" })
    runtime = configuredRuntime(wasmDatabase)
    await runtime.install()
    expect(await schemaVersions(runtime)).toEqual([...SCHEMA_VERSIONS])
    expect(await runtime.settings.database.connection(sqliteIndex)).toEqual(EXPECTED_INDEX)

    await runtime.settings.database.transaction(async (connection) => {
      await insertBaseRows(connection)
      await insertClaim(connection, fixture.upgrade.claim)
      for (const ready of fixture.upgrade.readyMessages) await insertReady(connection, ready)
    })
    await runtime.settings.database.connection(async (connection) => {
      await connection.run(`DELETE FROM ${PREFIX}schema_migrations WHERE version = ?`, [
        fixture.schemaVersion,
      ])
      await connection.run(`DROP INDEX ${INDEX_NAME}`)
    })
    expect(await schemaVersions(runtime)).toEqual(
      SCHEMA_VERSIONS.filter((version) => version <= fixture.upgrade.fromVersion),
    )
    expect(await runtime.settings.database.connection(sqliteIndex)).toBeUndefined()

    await runtime.install()

    expect(await schemaVersions(runtime)).toEqual([...SCHEMA_VERSIONS])
    expect(await runtime.settings.database.connection(sqliteIndex)).toEqual(EXPECTED_INDEX)
    expect(await runtime.settings.database.connection(claimRows)).toEqual([fixture.upgrade.claim])
    expect(await runtime.settings.database.connection(readyRows)).toEqual(
      fixture.upgrade.readyMessages,
    )

    await expect(
      runtime.settings.database.transaction((connection) =>
        insertClaim(connection, fixture.upgrade.duplicateClaim),
      ),
    ).rejects.toThrow(/UNIQUE/)
  })
})

function temporaryDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "solid-objects-claimed-instance-"))
  temporaryDirectories.push(directory)
  return join(directory, "database.sqlite3")
}

function configuredRuntime(database: Database): SolidObjectsRuntime {
  return configure({
    database,
    tableNamePrefix: PREFIX,
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    maxAttempts: 1,
  })
}

async function schemaVersions(current: SolidObjectsRuntime): Promise<number[]> {
  const rows = await current.settings.database.connection((connection) =>
    connection.all<{ version: number | bigint }>(
      `SELECT version FROM ${PREFIX}schema_migrations ORDER BY version`,
    ),
  )
  return rows.map(({ version }) => Number(version))
}

async function migrationRows(
  current: SolidObjectsRuntime,
): Promise<Array<{ version: number; schema_identity: string; installed_at_ms: number }>> {
  const rows = await current.settings.database.connection((connection) =>
    connection.all<{
      version: number | bigint
      schema_identity: string
      installed_at_ms: number | bigint
    }>(
      `SELECT version, schema_identity, installed_at_ms
       FROM ${PREFIX}schema_migrations ORDER BY version`,
    ),
  )
  return rows.map((row) => ({
    version: Number(row.version),
    schema_identity: row.schema_identity,
    installed_at_ms: Number(row.installed_at_ms),
  }))
}

async function sqliteIndex(
  connection: DatabaseConnection,
): Promise<{ name: string; unique: boolean; columns: string[] } | undefined> {
  const indexes = await connection.all<{ name: string; unique: number | bigint }>(
    `PRAGMA index_list(${CLAIMED_TABLE})`,
  )
  const found = indexes.find(({ name }) => name === INDEX_NAME)
  if (found === undefined) return undefined
  const columns = await connection.all<{ name: string }>(`PRAGMA index_info(${INDEX_NAME})`)
  return {
    name: found.name,
    unique: Number(found.unique) === 1,
    columns: columns.map(({ name }) => name),
  }
}

async function insertBaseRows(connection: DatabaseConnection): Promise<void> {
  const createdAt = fixture.upgrade.claim.claimed_at_ms
  await connection.run(
    `INSERT INTO ${PREFIX}processes (id, kind, started_at_ms, heartbeat_at_ms, shutdown_state)
     VALUES (?, 'worker', ?, ?, 'running')`,
    ["process-one", createdAt, createdAt],
  )
  for (const instanceId of ["instance-one", "instance-two"]) {
    await connection.run(
      `INSERT INTO ${PREFIX}instances
         (id, actor_type, actor_id, state, state_version, created_at_ms, updated_at_ms)
       VALUES (?, 'ClaimedInstanceActor', ?, '{}', 1, ?, ?)`,
      [instanceId, instanceId, createdAt, createdAt],
    )
  }
  for (const [id, instanceId, sequence] of [
    ["message-one", "instance-one", 1],
    ["message-two", "instance-one", 2],
    ["message-four", "instance-one", 3],
    ["message-three", "instance-two", 1],
  ] as const) {
    await connection.run(
      `INSERT INTO ${PREFIX}messages
         (id, request_id, instance_id, actor_type, actor_id, sequence, operation,
          delivery_mode, arguments, max_attempts, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, 'ClaimedInstanceActor', ?, ?, 'run', 'async', '{}', 1, ?, ?)`,
      [id, `request-${id}`, instanceId, instanceId, sequence, createdAt, createdAt],
    )
  }
}

async function insertClaim(connection: DatabaseConnection, row: ClaimRow): Promise<void> {
  await connection.run(
    `INSERT INTO ${CLAIMED_TABLE}
       (message_id, instance_id, sequence, process_id, activation_token, activation_generation, claimed_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      row.message_id,
      row.instance_id,
      row.sequence,
      row.process_id,
      row.activation_token,
      row.activation_generation,
      row.claimed_at_ms,
    ],
  )
}

async function insertReady(connection: DatabaseConnection, row: ReadyRow): Promise<void> {
  await connection.run(
    `INSERT INTO ${PREFIX}ready_messages (message_id, instance_id, sequence, available_at_ms)
     VALUES (?, ?, ?, ?)`,
    [row.message_id, row.instance_id, row.sequence, row.available_at_ms],
  )
}

async function claimRows(connection: DatabaseConnection): Promise<ClaimRow[]> {
  const rows = await connection.all<{
    message_id: string
    instance_id: string
    sequence: number | bigint
    process_id: string
    activation_token: string
    activation_generation: number | bigint
    claimed_at_ms: number | bigint
  }>(
    `SELECT message_id, instance_id, sequence, process_id, activation_token,
            activation_generation, claimed_at_ms
     FROM ${CLAIMED_TABLE}
     ORDER BY instance_id, sequence, message_id`,
  )
  return rows.map((row) => ({
    message_id: row.message_id,
    instance_id: row.instance_id,
    sequence: Number(row.sequence),
    process_id: row.process_id,
    activation_token: row.activation_token,
    activation_generation: Number(row.activation_generation),
    claimed_at_ms: Number(row.claimed_at_ms),
  }))
}

async function readyRows(connection: DatabaseConnection): Promise<ReadyRow[]> {
  const rows = await connection.all<{
    message_id: string
    instance_id: string
    sequence: number | bigint
    available_at_ms: number | bigint
  }>(
    `SELECT message_id, instance_id, sequence, available_at_ms
     FROM ${PREFIX}ready_messages
     ORDER BY instance_id, sequence, message_id`,
  )
  return rows.map((row) => ({
    message_id: row.message_id,
    instance_id: row.instance_id,
    sequence: Number(row.sequence),
    available_at_ms: Number(row.available_at_ms),
  }))
}
