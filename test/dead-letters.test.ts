import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { Unauthorized } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import { SCHEMA_VERSIONS } from "../src/schema.js"

class PoisonActor extends Actor {
  static override readonly actorType = "PoisonActor"
  static fail = true

  runs = 0

  run({ source }: { source: string }): number {
    if (PoisonActor.fail) throw new Error(`poison message from ${source}`)
    this.runs += 1
    return this.runs
  }
}

let runtime: SolidObjectsRuntime | undefined
const temporaryDirectories: string[] = []

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
  PoisonActor.fail = true
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe("dead-letter administration", () => {
  it("denies inspection and retry before revealing whether a record exists", async () => {
    runtime = configure({ database: sqlite({ path: ":memory:" }) })
    await runtime.install()

    await expect(runtime.deadLetters.all()).rejects.toBeInstanceOf(Unauthorized)
    await expect(runtime.deadLetters.retry("missing")).rejects.toBeInstanceOf(Unauthorized)
  })

  it("returns immutable failure records to authorized administrators", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        authorizations.push(input)
        return input.authorizationContext === "operator"
      },
    })
    await runtime.install()
    await createDeadLetter(runtime)
    authorizations.length = 0

    const deadLetters = await runtime.deadLetters.all({ authorizationContext: "operator" })

    expect(deadLetters).toHaveLength(1)
    expect(deadLetters[0]).toMatchObject({
      actorType: "PoisonActor",
      actorId: "one",
      operation: "run",
      deliveryMode: "async",
      arguments: { source: "test" },
      attempts: 1,
      error: { name: "Error", message: "poison message from test" },
      retriedMessageId: null,
    })
    expect(deadLetters[0]?.createdAt).toBeInstanceOf(Date)
    expect(Object.isFrozen(deadLetters)).toBe(true)
    expect(Object.isFrozen(deadLetters[0])).toBe(true)
    expect(Object.isFrozen(deadLetters[0]?.arguments)).toBe(true)
    expect(authorizations).toEqual([
      {
        action: "inspect",
        resource: "dead_letters",
        authorizationContext: "operator",
      },
    ])
  })

  it("retries a dead message through the durable mailbox exactly once", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const deadLetter = await createDeadLetter(runtime)
    PoisonActor.fail = false

    const first = await runtime.deadLetters.retry(deadLetter.id, {
      authorizationContext: "operator",
    })
    const second = await runtime.deadLetters.retry(deadLetter.id, {
      authorizationContext: "operator",
    })

    expect(second.id).toBe(first.id)
    expect(await runtime.worker().runUntilIdle()).toBe(1)
    expect(await first.result()).toBe(1)
    const retried = await runtime.deadLetters.all({ authorizationContext: "operator" })
    expect(retried[0]?.retriedMessageId).toBe(first.id)
  })

  it("reports a missing record only after administration authorization", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()

    await expect(
      runtime.deadLetters.retry("missing", { authorizationContext: "operator" }),
    ).rejects.toThrow("unknown dead letter missing")
  })
})

describe("schema migrations", { timeout: 30_000 }, () => {
  it("upgrades an existing version-one database", async () => {
    const directory = mkdtempSync(join(tmpdir(), "solid-objects-schema-"))
    temporaryDirectories.push(directory)
    const path = join(directory, "database.sqlite3")
    const database = new DatabaseSync(path)
    database.exec(`
      CREATE TABLE solid_objects_schema_migrations (
        version INTEGER PRIMARY KEY,
        schema_identity TEXT NOT NULL,
        installed_at_ms INTEGER NOT NULL
      ) STRICT;
      INSERT INTO solid_objects_schema_migrations
        (version, schema_identity, installed_at_ms)
        VALUES (1, 'solid-objects-node-v1', 0);
      CREATE TABLE solid_objects_dead_letters (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL UNIQUE,
        instance_id TEXT NOT NULL,
        attempts INTEGER NOT NULL CHECK (attempts > 0),
        error TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      ) STRICT;
    `)
    database.close()
    runtime = configuredRuntime({ database: sqlite({ path }) })

    await runtime.install()

    const versions = await runtime.settings.database.connection((connection) =>
      connection.all<{ version: number | bigint }>(
        "SELECT version FROM solid_objects_schema_migrations ORDER BY version",
      ),
    )
    const deadLetterColumns = await runtime.settings.database.connection((connection) =>
      connection.all<{ name: string }>("PRAGMA table_info(solid_objects_dead_letters)"),
    )
    const broadcastColumns = await runtime.settings.database.connection((connection) =>
      connection.all<{ name: string }>("PRAGMA table_info(solid_objects_broadcasts)"),
    )
    expect(versions.map(({ version }) => Number(version))).toEqual([...SCHEMA_VERSIONS])
    expect(deadLetterColumns.map(({ name }) => name)).toContain("retried_message_id")
    expect(broadcastColumns.map(({ name }) => name)).toContain("invalidations")
    expect(await installedPollingIndexes(runtime)).toEqual(POLLING_INDEX_COLUMNS)
  })

  it("adds polling indexes to an existing version-seven database", async () => {
    const directory = mkdtempSync(join(tmpdir(), "solid-objects-schema-"))
    temporaryDirectories.push(directory)
    const path = join(directory, "database.sqlite3")
    runtime = configuredRuntime({ database: sqlite({ path }) })
    await runtime.install()
    await runtime.close()
    runtime = undefined
    const database = new DatabaseSync(path)
    database.exec(`
      DELETE FROM solid_objects_schema_migrations WHERE version = 8;
      DROP INDEX solid_objects_effects_poll;
      DROP INDEX solid_objects_reminders_due;
      DROP INDEX solid_objects_broadcasts_poll;
      DROP INDEX solid_objects_broadcasts_instance_revision;
    `)
    database.close()
    runtime = configuredRuntime({ database: sqlite({ path }) })

    await runtime.install()
    await runtime.install()

    const versions = await runtime.settings.database.connection((connection) =>
      connection.all<{ version: number | bigint }>(
        "SELECT version FROM solid_objects_schema_migrations ORDER BY version",
      ),
    )
    expect(versions.map(({ version }) => Number(version))).toEqual([...SCHEMA_VERSIONS])
    expect(await installedPollingIndexes(runtime)).toEqual(POLLING_INDEX_COLUMNS)
  })

  it("preserves version-two request IDs as legacy idempotency keys", async () => {
    const directory = mkdtempSync(join(tmpdir(), "solid-objects-schema-"))
    temporaryDirectories.push(directory)
    const path = join(directory, "database.sqlite3")
    const database = sqlite({ path })
    runtime = configuredRuntime({ database })
    await runtime.install()
    const message = await PoisonActor.ref("legacy")
      .send.with({ idempotencyKey: "legacy-key" })
      .run({
        source: "legacy",
      })
    await runtime.close()
    runtime = undefined
    const rawDatabase = new DatabaseSync(path)
    rawDatabase
      .prepare("UPDATE solid_objects_messages SET request_id = ? WHERE id = ?")
      .run("legacy-key", message.id)
    rawDatabase.exec("DELETE FROM solid_objects_schema_migrations WHERE version = 3")
    rawDatabase.exec("DROP INDEX solid_objects_messages_idempotency")
    rawDatabase.exec("ALTER TABLE solid_objects_messages DROP COLUMN idempotency_key")
    rawDatabase.close()
    runtime = configuredRuntime({ database: sqlite({ path }) })

    await runtime.install()

    const migrated = await runtime.repository.findMessage(message.id)
    expect(migrated).toMatchObject({
      request_id: "legacy-key",
      idempotency_key: "legacy-key",
    })
    const duplicate = await PoisonActor.ref("legacy")
      .send.with({ idempotencyKey: "legacy-key" })
      .run({ source: "legacy" })
    expect(duplicate.id).toBe(message.id)
  })

  it("accepts skip and records last run on a database that already has the current schema", async () => {
    const directory = mkdtempSync(join(tmpdir(), "solid-objects-schema-"))
    temporaryDirectories.push(directory)
    const path = join(directory, "database.sqlite3")
    runtime = configuredRuntime({ database: sqlite({ path }) })
    await runtime.install()
    await runtime.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      await connection.run(
        `INSERT INTO solid_objects_instances
           (id, actor_type, actor_id, state, state_version, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, '{}', 1, ?, ?)`,
        ["instance-skip", "SchemaReminderActor", "one", now, now],
      )
      for (const [id, name, missed] of [
        ["reminder-latest", "ping", "latest"],
        ["reminder-all", "ping:all", "all"],
      ] as const) {
        await connection.run(
          `INSERT INTO solid_objects_reminders
             (id, instance_id, operation, message_operation, run_at_ms, arguments, interval_ms,
              missed_policy, occurrence, status)
           VALUES (?, ?, ?, ?, ?, '{}', ?, ?, 0, 'scheduled')`,
          [id, "instance-skip", name, "ping", now + 60_000, 60_000, missed],
        )
      }
    })
    await runtime.close()
    runtime = undefined

    const database = new DatabaseSync(path)
    database.exec(`
      DELETE FROM solid_objects_schema_migrations WHERE version = 15;
      CREATE TABLE solid_objects_reminders_previous (
        id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        run_at_ms INTEGER NOT NULL,
        arguments TEXT NOT NULL,
        interval_ms INTEGER,
        missed_policy TEXT NOT NULL CHECK (missed_policy IN ('latest', 'all')),
        occurrence INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('scheduled', 'paused', 'completed')),
        claimed_by TEXT,
        claimed_at_ms INTEGER,
        error TEXT,
        message_operation TEXT,
        UNIQUE (instance_id, operation),
        FOREIGN KEY (instance_id) REFERENCES solid_objects_instances(id) ON DELETE CASCADE
      ) STRICT;
      INSERT INTO solid_objects_reminders_previous
        (id, instance_id, operation, run_at_ms, arguments, interval_ms, missed_policy, occurrence,
         status, claimed_by, claimed_at_ms, error, message_operation)
      SELECT id, instance_id, operation, run_at_ms, arguments, interval_ms, missed_policy, occurrence,
        status, claimed_by, claimed_at_ms, error, message_operation
      FROM solid_objects_reminders;
      DROP TABLE solid_objects_reminders;
      ALTER TABLE solid_objects_reminders_previous RENAME TO solid_objects_reminders;
      CREATE INDEX solid_objects_reminders_due ON solid_objects_reminders (status, run_at_ms, id);
    `)
    database.close()

    runtime = configuredRuntime({ database: sqlite({ path }) })
    await runtime.install()
    await runtime.install()

    const versions = await runtime.settings.database.connection((connection) =>
      connection.all<{ version: number | bigint }>(
        "SELECT version FROM solid_objects_schema_migrations ORDER BY version",
      ),
    )
    const columns = await runtime.settings.database.connection((connection) =>
      connection.all<{ name: string }>("PRAGMA table_info(solid_objects_reminders)"),
    )
    const sql = await runtime.settings.database.connection((connection) =>
      connection.get<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'solid_objects_reminders'",
      ),
    )
    const preserved = await runtime.settings.database.connection((connection) =>
      connection.all<{ id: string; missed_policy: string; occurrence: number | bigint }>(
        "SELECT id, missed_policy, occurrence FROM solid_objects_reminders ORDER BY id",
      ),
    )
    await runtime.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      await connection.run(
        `INSERT INTO solid_objects_reminders
           (id, instance_id, operation, message_operation, run_at_ms, arguments, interval_ms,
            missed_policy, occurrence, status)
         VALUES (?, ?, ?, ?, ?, '{}', ?, 'skip', 0, 'scheduled')`,
        ["reminder-skip", "instance-skip", "ping:skip", "ping", now + 60_000, 60_000],
      )
    })
    const skipRow = await runtime.settings.database.connection((connection) =>
      connection.get<{ missed_policy: string; last_run_at_ms: number | bigint | null }>(
        "SELECT missed_policy, last_run_at_ms FROM solid_objects_reminders WHERE id = ?",
        ["reminder-skip"],
      ),
    )

    expect(versions.map(({ version }) => Number(version))).toEqual([...SCHEMA_VERSIONS])
    expect(columns.map(({ name }) => name)).toContain("last_run_at_ms")
    expect(sql?.sql).toContain("'skip'")
    expect(preserved.map((row) => ({ ...row, occurrence: Number(row.occurrence) }))).toEqual([
      { id: "reminder-all", missed_policy: "all", occurrence: 0 },
      { id: "reminder-latest", missed_policy: "latest", occurrence: 0 },
    ])
    expect(skipRow).toEqual({ missed_policy: "skip", last_run_at_ms: null })
    expect(await installedPollingIndexes(runtime)).toEqual(POLLING_INDEX_COLUMNS)
  })
})

const POLLING_INDEX_COLUMNS = {
  solid_objects_effects_poll: ["status", "available_at_ms", "id"],
  solid_objects_reminders_due: ["status", "run_at_ms", "id"],
  solid_objects_broadcasts_poll: ["status", "available_at_ms", "id"],
  solid_objects_broadcasts_instance_revision: ["instance_id", "state_revision", "status"],
}

async function installedPollingIndexes(
  currentRuntime: SolidObjectsRuntime,
): Promise<Record<string, string[]>> {
  return currentRuntime.settings.database.connection(async (connection) =>
    Object.fromEntries(
      await Promise.all(
        Object.keys(POLLING_INDEX_COLUMNS).map(async (name) => [
          name,
          (await connection.all<{ name: string }>(`PRAGMA index_info(${name})`)).map(
            ({ name: columnName }) => columnName,
          ),
        ]),
      ),
    ),
  )
}

async function createDeadLetter(currentRuntime: SolidObjectsRuntime) {
  const message = await PoisonActor.ref("one").send.run({ source: "test" })
  expect(await currentRuntime.worker().runUntilIdle()).toBe(1)
  expect(await message.status()).toBe("dead")
  const deadLetters = await currentRuntime.deadLetters.all({ authorizationContext: "operator" })
  const deadLetter = deadLetters[0]
  if (!deadLetter) throw new Error("expected a dead letter")
  return deadLetter
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  return configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    maxAttempts: 1,
    ...overrides,
  })
}
