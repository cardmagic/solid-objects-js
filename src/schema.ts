import { UnsupportedDatabase } from "./errors.js"
import type { DatabaseConnection, DatabaseFamily, RunResult } from "./database/types.js"

const BASE_VERSION = 1
const RETRY_LINK_VERSION = 2
const MESSAGE_IDENTITY_VERSION = 3
const PROCESS_IDENTITY_VERSION = 4
const PROCESS_DRAINING_VERSION = 5
const OBSERVABLE_INVALIDATIONS_VERSION = 6
const KEYED_REMINDERS_VERSION = 7
const POLLING_INDEXES_VERSION = 8
const EFFECT_RECOVERY_VERSION = 9
const INSTANCE_RETENTION_INDEX_VERSION = 10
const DEAD_LETTER_REDRIVE_VERSION = 11
const REQUEST_ID_LOOKUP_VERSION = 12
const REMEMBERED_KEYS_VERSION = 13
const EFFECT_POSITION_VERSION = 14
const REMINDER_SKIP_VERSION = 15
const CLAIMED_INSTANCE_VERSION = 16
const LATEST_VERSION = CLAIMED_INSTANCE_VERSION

export const SCHEMA_VERSIONS: readonly number[] = Object.freeze(
  Array.from({ length: LATEST_VERSION }, (_unused, index) => index + 1),
)

export async function installSchema(options: {
  connection: DatabaseConnection
  family: DatabaseFamily
  prefix: string
  schemaIdentity: string
}): Promise<void> {
  const { connection, family, prefix, schemaIdentity } = options
  if (family !== "sqlite" && family !== "postgresql" && family !== "mysql") {
    throw new UnsupportedDatabase(
      "schema installation is currently implemented for SQLite, PostgreSQL, and MySQL",
    )
  }

  const table = (name: string) => `${prefix}${name}`
  const createTable = (sql: string) => connection.run(tableDefinition(sql, family))
  await createTable(`CREATE TABLE IF NOT EXISTS ${table("schema_migrations")} (
    version INTEGER PRIMARY KEY,
    schema_identity TEXT NOT NULL,
    installed_at_ms INTEGER NOT NULL
  ) STRICT`)

  const installedMigrations = await connection.all<{
    version: number | bigint
    schema_identity: string
  }>(`SELECT version, schema_identity FROM ${table("schema_migrations")} ORDER BY version`)
  for (const migration of installedMigrations) {
    if (migration.schema_identity !== schemaIdentity) {
      throw new Error(`incompatible Solid Objects schema ${migration.schema_identity}`)
    }
    if (Number(migration.version) > LATEST_VERSION) {
      throw new Error(`database schema version ${migration.version} is newer than this runtime`)
    }
  }

  await createTable(`CREATE TABLE IF NOT EXISTS ${table("processes")} (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL,
    heartbeat_at_ms INTEGER NOT NULL,
    stopped_at_ms INTEGER,
    shutdown_state TEXT NOT NULL CHECK (shutdown_state IN ('running', 'draining', 'stopped'))
  ) STRICT`)

  await createTable(`CREATE TABLE IF NOT EXISTS ${table("instances")} (
    id TEXT PRIMARY KEY,
    actor_type TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    state TEXT NOT NULL,
    state_version INTEGER NOT NULL CHECK (state_version > 0),
    state_revision INTEGER NOT NULL DEFAULT 0,
    next_message_sequence INTEGER NOT NULL DEFAULT 1 CHECK (next_message_sequence > 0),
    activation_owner_id TEXT,
    activation_token TEXT,
    activation_expires_at_ms INTEGER,
    activation_generation INTEGER NOT NULL DEFAULT 0 CHECK (activation_generation >= 0),
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    UNIQUE (actor_type, actor_id),
    FOREIGN KEY (activation_owner_id) REFERENCES ${table("processes")}(id) ON DELETE SET NULL
  ) STRICT`)

  await createTable(`CREATE TABLE IF NOT EXISTS ${table("messages")} (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    actor_type TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    operation TEXT NOT NULL,
    delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('async', 'sync', 'internal')),
    arguments TEXT NOT NULL,
    result TEXT,
    rejection TEXT,
    error TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
    completed_at_ms INTEGER,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    UNIQUE (instance_id, sequence),
    UNIQUE (actor_type, actor_id, request_id),
    FOREIGN KEY (instance_id) REFERENCES ${table("instances")}(id) ON DELETE CASCADE
  ) STRICT`)

  await createTable(`CREATE TABLE IF NOT EXISTS ${table("ready_messages")} (
    message_id TEXT PRIMARY KEY,
    instance_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    available_at_ms INTEGER NOT NULL,
    FOREIGN KEY (message_id) REFERENCES ${table("messages")}(id) ON DELETE CASCADE,
    FOREIGN KEY (instance_id) REFERENCES ${table("instances")}(id) ON DELETE CASCADE
  ) STRICT`)
  await createIndex({
    connection,
    family,
    table: table("ready_messages"),
    name: `${prefix}ready_poll`,
    columns: "available_at_ms, instance_id, sequence",
  })

  await createTable(`CREATE TABLE IF NOT EXISTS ${table("claimed_messages")} (
    message_id TEXT PRIMARY KEY,
    instance_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    process_id TEXT NOT NULL,
    activation_token TEXT NOT NULL,
    activation_generation INTEGER NOT NULL CHECK (activation_generation > 0),
    claimed_at_ms INTEGER NOT NULL,
    FOREIGN KEY (message_id) REFERENCES ${table("messages")}(id) ON DELETE CASCADE,
    FOREIGN KEY (instance_id) REFERENCES ${table("instances")}(id) ON DELETE CASCADE,
    FOREIGN KEY (process_id) REFERENCES ${table("processes")}(id) ON DELETE CASCADE
  ) STRICT`)

  await createTable(`CREATE TABLE IF NOT EXISTS ${table("reminders")} (
    id TEXT PRIMARY KEY,
    instance_id TEXT NOT NULL,
    operation TEXT NOT NULL,
    run_at_ms INTEGER NOT NULL,
    arguments TEXT NOT NULL,
    interval_ms INTEGER,
    missed_policy TEXT NOT NULL CHECK (missed_policy IN ('latest', 'all', 'skip')),
    occurrence INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('scheduled', 'paused', 'completed')),
    claimed_by TEXT,
    claimed_at_ms INTEGER,
    error TEXT,
    last_run_at_ms INTEGER,
    UNIQUE (instance_id, operation),
    FOREIGN KEY (instance_id) REFERENCES ${table("instances")}(id) ON DELETE CASCADE
  ) STRICT`)

  await createTable(`CREATE TABLE IF NOT EXISTS ${table("effects")} (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    name TEXT NOT NULL,
    arguments TEXT NOT NULL,
    success_operation TEXT,
    failure_operation TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'dead')),
    attempt_count INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL,
    available_at_ms INTEGER NOT NULL,
    claimed_by TEXT,
    result TEXT,
    error TEXT,
    FOREIGN KEY (message_id) REFERENCES ${table("messages")}(id) ON DELETE CASCADE,
    FOREIGN KEY (instance_id) REFERENCES ${table("instances")}(id) ON DELETE CASCADE
  ) STRICT`)

  await createTable(`CREATE TABLE IF NOT EXISTS ${table("broadcasts")} (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    actor_type TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    state_revision INTEGER NOT NULL,
    observables TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'delivered', 'dead')),
    attempt_count INTEGER NOT NULL DEFAULT 0,
    available_at_ms INTEGER NOT NULL,
    claimed_by TEXT,
    error TEXT,
    FOREIGN KEY (message_id) REFERENCES ${table("messages")}(id) ON DELETE CASCADE,
    FOREIGN KEY (instance_id) REFERENCES ${table("instances")}(id) ON DELETE CASCADE
  ) STRICT`)

  await createTable(`CREATE TABLE IF NOT EXISTS ${table("dead_letters")} (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL UNIQUE,
    instance_id TEXT NOT NULL,
    attempts INTEGER NOT NULL CHECK (attempts > 0),
    error TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    FOREIGN KEY (message_id) REFERENCES ${table("messages")}(id) ON DELETE CASCADE,
    FOREIGN KEY (instance_id) REFERENCES ${table("instances")}(id) ON DELETE CASCADE
  ) STRICT`)

  const now = await connection.nowMilliseconds()
  await connection.run(
    `INSERT INTO ${table("schema_migrations")}(version, schema_identity, installed_at_ms)
     VALUES (?, ?, ?) ON CONFLICT(version) DO NOTHING`,
    [BASE_VERSION, schemaIdentity, now],
  )

  const installedVersions = new Set(installedMigrations.map(({ version }) => Number(version)))
  if (!installedVersions.has(RETRY_LINK_VERSION)) {
    await connection.run(
      `ALTER TABLE ${table("dead_letters")} ADD COLUMN ${family === "postgresql" ? "IF NOT EXISTS " : ""}retried_message_id ${family === "mysql" ? "VARCHAR(255)" : "TEXT"}
       REFERENCES ${table("messages")}(id) ON DELETE SET NULL`,
    )
    await createIndex({
      connection,
      family,
      table: table("dead_letters"),
      name: `${prefix}dead_letters_retried_message`,
      columns: "retried_message_id",
    })
    await recordMigration({
      connection,
      table: table("schema_migrations"),
      version: RETRY_LINK_VERSION,
      schemaIdentity,
    })
  }

  if (!installedVersions.has(KEYED_REMINDERS_VERSION)) {
    // operation already names the alarm, and a keyed reminder puts the key in
    // that name. message_operation carries what should actually run. It is left
    // null on existing rows, where the name is still the operation.
    await connection.run(
      `ALTER TABLE ${table("reminders")} ADD COLUMN ${family === "postgresql" ? "IF NOT EXISTS " : ""}message_operation ${family === "mysql" ? "VARCHAR(255)" : "TEXT"}`,
    )
    await recordMigration({
      connection,
      table: table("schema_migrations"),
      version: KEYED_REMINDERS_VERSION,
      schemaIdentity,
    })
  }

  if (!installedVersions.has(MESSAGE_IDENTITY_VERSION)) {
    await connection.run(
      `ALTER TABLE ${table("messages")} ADD COLUMN ${family === "postgresql" ? "IF NOT EXISTS " : ""}idempotency_key ${family === "mysql" ? "VARCHAR(255)" : "TEXT"}`,
    )
    await connection.run(
      `UPDATE ${table("messages")} SET idempotency_key = request_id WHERE idempotency_key IS NULL`,
    )
    await createIndex({
      connection,
      family,
      table: table("messages"),
      name: `${prefix}messages_idempotency`,
      columns: "actor_type, actor_id, idempotency_key",
      kind: "unique",
    })
    await recordMigration({
      connection,
      table: table("schema_migrations"),
      version: MESSAGE_IDENTITY_VERSION,
      schemaIdentity,
    })
  }

  if (!installedVersions.has(PROCESS_IDENTITY_VERSION)) {
    const processColumns = [
      ["hostname", family === "mysql" ? "VARCHAR(255)" : "TEXT"],
      ["host_process_id", family === "sqlite" ? "INTEGER" : "BIGINT"],
      ["metadata", family === "mysql" ? "LONGTEXT" : "TEXT"],
    ] as const
    for (const [name, type] of processColumns) {
      await connection.run(
        `ALTER TABLE ${table("processes")} ADD COLUMN ${family === "postgresql" ? "IF NOT EXISTS " : ""}${name} ${type}`,
      )
    }
    await connection.run(
      `UPDATE ${table("processes")} SET hostname = ?, host_process_id = ?, metadata = ?
       WHERE hostname IS NULL OR host_process_id IS NULL OR metadata IS NULL`,
      ["unknown", 0, JSON.stringify({ solidObjectsVersion: "unknown", nodeVersion: "unknown" })],
    )
    await recordMigration({
      connection,
      table: table("schema_migrations"),
      version: PROCESS_IDENTITY_VERSION,
      schemaIdentity,
    })
  }

  if (!installedVersions.has(PROCESS_DRAINING_VERSION)) {
    await connection.run(
      `ALTER TABLE ${table("processes")} ADD COLUMN ${family === "postgresql" ? "IF NOT EXISTS " : ""}shutdown_requested_at_ms ${family === "sqlite" ? "INTEGER" : "BIGINT"}`,
    )
    await recordMigration({
      connection,
      table: table("schema_migrations"),
      version: PROCESS_DRAINING_VERSION,
      schemaIdentity,
    })
  }

  if (!installedVersions.has(OBSERVABLE_INVALIDATIONS_VERSION)) {
    await connection.run(
      `ALTER TABLE ${table("broadcasts")} ADD COLUMN ${family === "postgresql" ? "IF NOT EXISTS " : ""}invalidations ${family === "mysql" ? "LONGTEXT" : "TEXT"}`,
    )
    await connection.run(
      `UPDATE ${table("broadcasts")} SET invalidations = ? WHERE invalidations IS NULL`,
      ["[]"],
    )
    await recordMigration({
      connection,
      table: table("schema_migrations"),
      version: OBSERVABLE_INVALIDATIONS_VERSION,
      schemaIdentity,
    })
  }

  await createTable(`CREATE TABLE IF NOT EXISTS ${table("effect_recoveries")} (
    effect_id TEXT PRIMARY KEY,
    instance_id TEXT NOT NULL,
    recovery_operation TEXT,
    status_operation TEXT,
    recovery_timeout_ms INTEGER CHECK (recovery_timeout_ms IS NULL OR recovery_timeout_ms > 0),
    retired_at_ms INTEGER,
    FOREIGN KEY (instance_id) REFERENCES ${table("instances")}(id) ON DELETE CASCADE
  ) STRICT`)
  await createIndex({
    connection,
    family,
    table: table("effect_recoveries"),
    name: `${prefix}effect_recoveries_instance`,
    columns: "instance_id",
  })
  if (!installedVersions.has(EFFECT_RECOVERY_VERSION)) {
    await recordMigration({
      connection,
      table: table("schema_migrations"),
      version: EFFECT_RECOVERY_VERSION,
      schemaIdentity,
    })
  }

  if (!installedVersions.has(INSTANCE_RETENTION_INDEX_VERSION)) {
    await createIndex({
      connection,
      family,
      table: table("instances"),
      name: `${prefix}instances_retention`,
      columns: "actor_type, updated_at_ms, id",
    })
    await recordMigration({
      connection,
      table: table("schema_migrations"),
      version: INSTANCE_RETENTION_INDEX_VERSION,
      schemaIdentity,
    })
  }

  if (!installedVersions.has(DEAD_LETTER_REDRIVE_VERSION)) {
    await installRedrive({ connection, family, table, prefix, schemaIdentity, createTable })
  }

  if (!installedVersions.has(REQUEST_ID_LOOKUP_VERSION)) {
    await createIndex({
      connection,
      family,
      table: table("messages"),
      name: `${prefix}messages_request_id`,
      columns: "request_id",
      kind: "unique",
    })
    await recordMigration({
      connection,
      table: table("schema_migrations"),
      version: REQUEST_ID_LOOKUP_VERSION,
      schemaIdentity,
    })
  }

  if (!installedVersions.has(REMEMBERED_KEYS_VERSION)) {
    await connection.run(
      `ALTER TABLE ${table("instances")} ADD COLUMN ${family === "postgresql" ? "IF NOT EXISTS " : ""}completed_idempotency_keys ${family === "mysql" ? "LONGTEXT" : "TEXT"}`,
    )
    await recordMigration({
      connection,
      table: table("schema_migrations"),
      version: REMEMBERED_KEYS_VERSION,
      schemaIdentity,
    })
  }

  if (!installedVersions.has(EFFECT_POSITION_VERSION)) {
    await addEffectPosition({ connection, family, table: table("effects") })
    await recordMigration({
      connection,
      table: table("schema_migrations"),
      version: EFFECT_POSITION_VERSION,
      schemaIdentity,
    })
  }

  if (!installedVersions.has(REMINDER_SKIP_VERSION)) {
    await installReminderSkip({ connection, family, table: table, prefix })
    await recordMigration({
      connection,
      table: table("schema_migrations"),
      version: REMINDER_SKIP_VERSION,
      schemaIdentity,
    })
  }

  if (!installedVersions.has(CLAIMED_INSTANCE_VERSION)) {
    await installClaimedInstanceIndex({ connection, family, table: table, prefix })
    await recordMigration({
      connection,
      table: table("schema_migrations"),
      version: CLAIMED_INSTANCE_VERSION,
      schemaIdentity,
    })
  }

  if (installedVersions.has(POLLING_INDEXES_VERSION)) return
  const pollingIndexes = [
    ["effects", `${prefix}effects_poll`, "status, available_at_ms, id"],
    ["reminders", `${prefix}reminders_due`, "status, run_at_ms, id"],
    ["broadcasts", `${prefix}broadcasts_poll`, "status, available_at_ms, id"],
    ["broadcasts", `${prefix}broadcasts_instance_revision`, "instance_id, state_revision, status"],
  ] as const
  for (const [tableName, name, columns] of pollingIndexes) {
    await createIndex({
      connection,
      family,
      table: table(tableName),
      name,
      columns,
    })
  }
  await recordMigration({
    connection,
    table: table("schema_migrations"),
    version: POLLING_INDEXES_VERSION,
    schemaIdentity,
  })
}

async function installRedrive(options: {
  connection: DatabaseConnection
  family: DatabaseFamily
  table: (name: string) => string
  prefix: string
  schemaIdentity: string
  createTable: (sql: string) => Promise<RunResult>
}): Promise<void> {
  const { connection, family, table, prefix, schemaIdentity, createTable } = options
  await createTable(`CREATE TABLE IF NOT EXISTS ${table("administration_events")} (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    kind TEXT NOT NULL,
    subject_id TEXT,
    filters TEXT,
    actor TEXT,
    occurred_at_ms INTEGER NOT NULL
  ) STRICT`)

  await createTable(`CREATE TABLE IF NOT EXISTS ${table("redrives")} (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    filters TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'cancelled')),
    active_scope TEXT UNIQUE,
    moved INTEGER NOT NULL DEFAULT 0 CHECK (moved >= 0),
    move_limit INTEGER CHECK (move_limit IS NULL OR move_limit > 0),
    actor TEXT,
    started_at_ms INTEGER NOT NULL,
    finished_at_ms INTEGER
  ) STRICT`)

  for (const name of ["effects", "broadcasts"] as const) {
    await addFailedAt({ connection, family, table: table(name) })
  }
  await createIndex({
    connection,
    family,
    table: table("administration_events"),
    name: `${prefix}admin_events_occurred`,
    columns: "occurred_at_ms, id",
  })
  await createIndex({
    connection,
    family,
    table: table("redrives"),
    name: `${prefix}redrives_poll`,
    columns: "status, started_at_ms, id",
  })
  await recordMigration({
    connection,
    table: table("schema_migrations"),
    version: DEAD_LETTER_REDRIVE_VERSION,
    schemaIdentity,
  })
}

const MISSED_POLICY_CHECK = "missed_policy IN ('latest', 'all', 'skip')"

async function installReminderSkip(options: {
  connection: DatabaseConnection
  family: DatabaseFamily
  table: (name: string) => string
  prefix: string
}): Promise<void> {
  const { connection, family, table, prefix } = options
  const reminders = table("reminders")
  const hasLastRun = await hasColumn({
    connection,
    family,
    table: reminders,
    column: "last_run_at_ms",
  })
  const allowsSkip = await missedPolicyAllowsSkip({ connection, family, table: reminders })
  if (hasLastRun && allowsSkip) return

  if (family === "sqlite") {
    await rebuildSqliteReminders({ connection, table, prefix })
    return
  }

  if (!hasLastRun) {
    const ifExists = family === "postgresql" ? "IF NOT EXISTS " : ""
    await connection.run(`ALTER TABLE ${reminders} ADD COLUMN ${ifExists}last_run_at_ms BIGINT`)
  }
  if (!allowsSkip) await replaceMissedPolicyCheck({ connection, family, table: reminders, prefix })
}

async function installClaimedInstanceIndex(options: {
  connection: DatabaseConnection
  family: DatabaseFamily
  table: (name: string) => string
  prefix: string
}): Promise<void> {
  const { connection, family, table, prefix } = options
  const claimed = table("claimed_messages")
  const name = `${prefix}claimed_instance`
  const duplicates = await connection.all<{
    instance_id: string
    claimed_count: number | bigint
  }>(
    `SELECT instance_id, COUNT(*) AS claimed_count FROM ${claimed}
     GROUP BY instance_id HAVING COUNT(*) > 1
     ORDER BY instance_id LIMIT 21`,
  )
  if (duplicates.length > 0) {
    const shown = duplicates.slice(0, 20)
    const rows = shown
      .map(
        ({ instance_id, claimed_count }) =>
          `${instance_id} (${Number(claimed_count)} claimed messages)`,
      )
      .join(", ")
    const suffix = duplicates.length > shown.length ? ", ..." : "."
    throw new Error(
      `cannot create unique index ${name} on ${claimed}: duplicate claimed messages for ${rows}${suffix} An operator must resolve duplicate claims before upgrading to schema version 16: keep one claim per instance, delete the extra claim rows, and move their messages back to ready_messages (or finish them).`,
    )
  }
  const existing = await existingIndex({ connection, family, table: claimed, name })
  if (existing) {
    if (existing.table !== claimed) {
      throw new Error(
        `cannot record schema version 16: index ${name} already exists on table ${existing.table} instead of ${claimed}. Drop or rename the existing index before running install again.`,
      )
    }
    if (
      !existing.unique ||
      existing.partial ||
      !existing.valid ||
      existing.columns.join(",") !== "instance_id"
    ) {
      const columns = existing.columns.length > 0 ? existing.columns.join(", ") : "unknown"
      const description = !existing.unique
        ? "non-unique"
        : existing.partial
          ? "partial unique"
          : !existing.valid
            ? "invalid unique"
            : "unique"
      throw new Error(
        `cannot record schema version 16: index ${name} on ${claimed} already exists as ${description} on (${columns}) instead of a unique index on (instance_id). Drop or repair the existing index before running install again.`,
      )
    }
    return
  }
  await createIndex({
    connection,
    family,
    table: claimed,
    name,
    columns: "instance_id",
    kind: "unique",
  })
}

async function existingIndex(options: {
  connection: DatabaseConnection
  family: DatabaseFamily
  table: string
  name: string
}): Promise<
  | { table: string; unique: boolean; partial: boolean; valid: boolean; columns: string[] }
  | undefined
> {
  const { connection, family, table, name } = options
  if (family === "sqlite") {
    const index = await connection.get<{ name: string; table_name: string }>(
      `SELECT name, tbl_name AS table_name FROM sqlite_master
       WHERE type = 'index' AND lower(name) = lower(?)`,
      [name],
    )
    if (!index) return undefined
    const flags = await connection.get<{
      is_unique: number | bigint
      is_partial: number | bigint
    }>(
      `SELECT "unique" AS is_unique, "partial" AS is_partial
       FROM pragma_index_list(?) WHERE lower(name) = lower(?)`,
      [index.table_name, index.name],
    )
    const columns = await connection.all<{ name: string | null }>(
      `SELECT name FROM pragma_index_info(?)`,
      [index.name],
    )
    return {
      table: index.table_name,
      unique: Number(flags?.is_unique ?? 0) === 1,
      partial: Number(flags?.is_partial ?? 0) === 1,
      valid: true,
      columns: columns.flatMap(({ name: column }) => (column === null ? [] : [column])),
    }
  }
  if (family === "postgresql") {
    const rows = await connection.all<{
      table_name: string
      is_unique: number | bigint
      is_partial: number | bigint
      is_valid: number | bigint
      column_name: string | null
    }>(
      `SELECT t.relname AS table_name,
              CASE WHEN ix.indisunique THEN 1 ELSE 0 END AS is_unique,
              CASE WHEN ix.indpred IS NOT NULL THEN 1 ELSE 0 END AS is_partial,
              CASE WHEN ix.indisvalid THEN 1 ELSE 0 END AS is_valid,
              CASE WHEN ix.indnkeyatts = 1 THEN a.attname ELSE NULL END AS column_name
       FROM pg_index ix
       JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_class t ON t.oid = ix.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ix.indkey[0]
       WHERE n.nspname = current_schema() AND i.relname = ?`,
      [name],
    )
    if (rows.length === 0) return undefined
    return {
      table: rows[0]!.table_name,
      unique: Number(rows[0]!.is_unique) === 1,
      partial: Number(rows[0]!.is_partial) === 1,
      valid: Number(rows[0]!.is_valid) === 1,
      columns: rows.flatMap(({ column_name }) => (column_name === null ? [] : [column_name])),
    }
  }
  const rows = await connection.all<{
    column_name: string | null
    non_unique: number | bigint
  }>(
    `SELECT COLUMN_NAME AS column_name, NON_UNIQUE AS non_unique
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND LOWER(INDEX_NAME) = LOWER(?)
     ORDER BY SEQ_IN_INDEX`,
    [table, name],
  )
  if (rows.length === 0) return undefined
  return {
    table,
    unique: rows.every(({ non_unique }) => Number(non_unique) === 0),
    partial: false,
    valid: true,
    columns: rows.flatMap(({ column_name }) =>
      column_name === null ? [] : [column_name.toLowerCase()],
    ),
  }
}

async function missedPolicyAllowsSkip(options: {
  connection: DatabaseConnection
  family: DatabaseFamily
  table: string
}): Promise<boolean> {
  const { connection, family, table } = options
  if (family === "sqlite") {
    const row = await connection.get<{ sql: string | null }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      [table],
    )
    const sql = row?.sql ?? ""
    return sql.includes("missed_policy") && sql.includes("'skip'")
  }
  if (family === "postgresql") {
    const constraints = await connection.all<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = ?::regclass AND contype = 'c'`,
      [table],
    )
    return constraints.some(({ def }) => def.includes("missed_policy") && def.includes("'skip'"))
  }
  const constraints = await connection.all<{ clause: string }>(
    `SELECT cc.CHECK_CLAUSE AS clause
     FROM information_schema.TABLE_CONSTRAINTS tc
     JOIN information_schema.CHECK_CONSTRAINTS cc
       ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
     WHERE tc.TABLE_SCHEMA = DATABASE() AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK'`,
    [table],
  )
  return constraints.some(({ clause }) => mysqlCheckClauseAllowsSkip(clause))
}

export function mysqlCheckClauseAllowsSkip(clause: string): boolean {
  const normalized = clause.replace(/\\'/g, "'").replace(/_utf8mb[34](?=')/gi, "")
  const values = /`?missed_policy`?\s+in\s*\(([^)]*)\)/i.exec(normalized)?.[1]
  if (values === undefined) return false
  return values.split(",").some((value) => value.trim() === "'skip'")
}

async function replaceMissedPolicyCheck(options: {
  connection: DatabaseConnection
  family: DatabaseFamily
  table: string
  prefix: string
}): Promise<void> {
  const { connection, family, table, prefix } = options
  const constraintName = `${prefix}reminders_missed_policy`
  if (family === "postgresql") {
    const constraints = await connection.all<{ name: string; def: string }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = ?::regclass AND contype = 'c'`,
      [table],
    )
    for (const constraint of constraints) {
      if (!constraint.def.includes("missed_policy")) continue
      await connection.run(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${constraint.name}`)
    }
    await connection.run(
      `ALTER TABLE ${table} ADD CONSTRAINT ${constraintName} CHECK (${MISSED_POLICY_CHECK})`,
    )
    return
  }
  const constraints = await connection.all<{ name: string; clause: string }>(
    `SELECT tc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS clause
     FROM information_schema.TABLE_CONSTRAINTS tc
     JOIN information_schema.CHECK_CONSTRAINTS cc
       ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
     WHERE tc.TABLE_SCHEMA = DATABASE() AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK'`,
    [table],
  )
  for (const constraint of constraints) {
    if (!constraint.clause.includes("missed_policy")) continue
    await connection.run(`ALTER TABLE ${table} DROP CHECK ${constraint.name}`)
  }
  await connection.run(
    `ALTER TABLE ${table} ADD CONSTRAINT ${constraintName} CHECK (${MISSED_POLICY_CHECK})`,
  )
}

async function rebuildSqliteReminders(options: {
  connection: DatabaseConnection
  table: (name: string) => string
  prefix: string
}): Promise<void> {
  const { connection, table, prefix } = options
  const reminders = table("reminders")
  const rebuilt = table("reminders_skip")
  const columns = await connection.all<{ name: string }>(`PRAGMA table_info(${reminders})`)
  const names = new Set(columns.map(({ name }) => name))
  await connection.run(`CREATE TABLE ${rebuilt} (
    id TEXT PRIMARY KEY,
    instance_id TEXT NOT NULL,
    operation TEXT NOT NULL,
    run_at_ms INTEGER NOT NULL,
    arguments TEXT NOT NULL,
    interval_ms INTEGER,
    missed_policy TEXT NOT NULL CHECK (${MISSED_POLICY_CHECK}),
    occurrence INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('scheduled', 'paused', 'completed')),
    claimed_by TEXT,
    claimed_at_ms INTEGER,
    error TEXT,
    message_operation TEXT,
    last_run_at_ms INTEGER,
    UNIQUE (instance_id, operation),
    FOREIGN KEY (instance_id) REFERENCES ${table("instances")}(id) ON DELETE CASCADE
  ) STRICT`)
  const selectColumn = (name: string) => (names.has(name) ? name : `NULL AS ${name}`)
  await connection.run(
    `INSERT INTO ${rebuilt} (
       id, instance_id, operation, run_at_ms, arguments, interval_ms, missed_policy, occurrence,
       status, claimed_by, claimed_at_ms, error, message_operation, last_run_at_ms
     )
     SELECT id, instance_id, operation, run_at_ms, arguments, interval_ms, missed_policy, occurrence,
       status, claimed_by, claimed_at_ms, error, ${selectColumn("message_operation")},
       ${selectColumn("last_run_at_ms")}
     FROM ${reminders}`,
  )
  await connection.run(`DROP TABLE ${reminders}`)
  await connection.run(`ALTER TABLE ${rebuilt} RENAME TO ${reminders}`)
  await createIndex({
    connection,
    family: "sqlite",
    table: reminders,
    name: `${prefix}reminders_due`,
    columns: "status, run_at_ms, id",
  })
}

async function addEffectPosition(options: {
  connection: DatabaseConnection
  family: DatabaseFamily
  table: string
}): Promise<void> {
  if (await hasColumn({ ...options, column: "position" })) return
  await options.connection.run(
    `ALTER TABLE ${options.table} ADD COLUMN position INTEGER NOT NULL DEFAULT 0`,
  )
}

async function addFailedAt(options: {
  connection: DatabaseConnection
  family: DatabaseFamily
  table: string
}): Promise<void> {
  if (await hasColumn({ ...options, column: "failed_at_ms" })) return

  const type = options.family === "sqlite" ? "INTEGER" : "BIGINT"
  await options.connection.run(`ALTER TABLE ${options.table} ADD COLUMN failed_at_ms ${type}`)
  await options.connection.run(
    `UPDATE ${options.table} SET failed_at_ms = available_at_ms WHERE status = 'dead'`,
  )
}

async function hasColumn(options: {
  connection: DatabaseConnection
  family: DatabaseFamily
  table: string
  column: string
}): Promise<boolean> {
  if (options.family === "sqlite") {
    const columns = await options.connection.all<{ name: string }>(
      `PRAGMA table_info(${options.table})`,
    )
    return columns.some(({ name }) => name === options.column)
  }
  const schema = options.family === "postgresql" ? "current_schema()" : "DATABASE()"
  const found = await options.connection.get<{ found: number | bigint }>(
    `SELECT COUNT(*) AS found FROM information_schema.columns
     WHERE table_schema = ${schema} AND table_name = ? AND column_name = ?`,
    [options.table, options.column],
  )
  return Number(found?.found ?? 0) > 0
}

async function recordMigration(options: {
  connection: DatabaseConnection
  table: string
  version: number
  schemaIdentity: string
}): Promise<void> {
  const installedAt = await options.connection.nowMilliseconds()
  await options.connection.run(
    `INSERT INTO ${options.table}(version, schema_identity, installed_at_ms)
     VALUES (?, ?, ?) ON CONFLICT(version) DO NOTHING`,
    [options.version, options.schemaIdentity, installedAt],
  )
}

function tableDefinition(sql: string, family: DatabaseFamily): string {
  if (family === "sqlite") return sql
  const definition = sql.replace(/\bINTEGER\b/g, "BIGINT").replace(/\s+STRICT\s*$/, "")
  if (family === "postgresql") return definition
  const documents = new Set(["state", "arguments", "result", "rejection", "error", "observables"])
  return `${definition.replace(
    /^(\s*)([A-Za-z_][A-Za-z0-9_]*) TEXT\b/gm,
    (_match, ...captures: string[]) => {
      const [space = "", column = ""] = captures
      return `${space}${column} ${documents.has(column) ? "LONGTEXT" : "VARCHAR(255)"}`
    },
  )} ENGINE=InnoDB`
}

async function createIndex(options: {
  connection: DatabaseConnection
  family: DatabaseFamily
  table: string
  name: string
  columns: string
  kind?: "unique"
}): Promise<void> {
  const kind = options.kind === "unique" ? "UNIQUE " : ""
  if (options.family !== "mysql") {
    await options.connection.run(
      `CREATE ${kind}INDEX IF NOT EXISTS ${options.name} ON ${options.table}(${options.columns})`,
    )
    return
  }
  const existing = await options.connection.get<{ present: number | string }>(
    `SELECT COUNT(*) AS present FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?`,
    [options.table, options.name],
  )
  if (Number(existing?.present ?? 0) > 0) return
  await options.connection.run(
    `CREATE ${kind}INDEX ${options.name} ON ${options.table}(${options.columns})`,
  )
}
