import "../platform/node.js"
import { DatabaseSync } from "node:sqlite"
import type { Database, DatabaseConnection, RunResult } from "./types.js"
import {
  databaseDeadlineError,
  databaseDeadlineRemainingMilliseconds,
  requireDatabaseDeadlineRemaining,
} from "./deadline.js"
import { DatabaseDeadlineExceeded } from "../errors.js"
import {
  databaseConnectionActive,
  databaseTransactionActive,
  withDatabaseConnection,
  withDatabaseTransaction,
} from "./transaction-context.js"

export type SQLiteSynchronous = "normal" | "full"

export interface SQLiteDatabaseOptions {
  path: string
  timeoutMilliseconds?: number
  lockRetryAttempts?: number
  synchronous?: SQLiteSynchronous
}

class SQLiteConnection implements DatabaseConnection {
  constructor(private readonly database: DatabaseSync) {}

  async run(sql: string, parameters: readonly unknown[] = []): Promise<RunResult> {
    requireDatabaseDeadlineRemaining()
    const result = this.database.prepare(sql).run(...parameters.map(normalizeParameter))
    const output: RunResult = { changes: Number(result.changes) }
    if (result.lastInsertRowid !== 0) output.lastInsertId = String(result.lastInsertRowid)
    return output
  }

  async get<Row extends object>(
    sql: string,
    parameters: readonly unknown[] = [],
  ): Promise<Row | undefined> {
    requireDatabaseDeadlineRemaining()
    return this.database.prepare(sql).get(...parameters.map(normalizeParameter)) as Row | undefined
  }

  async all<Row extends object>(sql: string, parameters: readonly unknown[] = []): Promise<Row[]> {
    requireDatabaseDeadlineRemaining()
    return this.database.prepare(sql).all(...parameters.map(normalizeParameter)) as Row[]
  }

  async nowMilliseconds(): Promise<number> {
    requireDatabaseDeadlineRemaining()
    const row = this.database
      .prepare("SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS now_ms")
      .get() as { now_ms: number | bigint }
    return Number(row.now_ms)
  }
}

export class SQLiteDatabase implements Database {
  readonly family = "sqlite" as const
  readonly schemaIdentity = "solid-objects-node-v1"
  private readonly database: DatabaseSync
  private readonly databaseConnection: SQLiteConnection
  private accessTail: Promise<void> = Promise.resolve()
  private closed = false
  private readonly timeoutMilliseconds: number
  private readonly lockRetryAttempts: number
  private readonly synchronous: SQLiteSynchronous
  private journalConfigured = false

  constructor(options: SQLiteDatabaseOptions) {
    this.timeoutMilliseconds = options.timeoutMilliseconds ?? 5_000
    this.lockRetryAttempts = options.lockRetryAttempts ?? 10
    this.synchronous = options.synchronous ?? "normal"
    if (this.synchronous !== "normal" && this.synchronous !== "full") {
      throw new TypeError('synchronous must be "normal" or "full"')
    }
    if (!Number.isSafeInteger(this.lockRetryAttempts) || this.lockRetryAttempts < 1) {
      throw new TypeError("lockRetryAttempts must be a positive safe integer")
    }
    if (!Number.isSafeInteger(this.timeoutMilliseconds) || this.timeoutMilliseconds < 0) {
      throw new TypeError("timeoutMilliseconds must be a non-negative safe integer")
    }
    if (this.timeoutMilliseconds > 2_147_483_647) {
      throw new TypeError("timeoutMilliseconds must be at most 2147483647")
    }
    if (Object.is(this.timeoutMilliseconds, -0)) this.timeoutMilliseconds = 0
    this.database = new DatabaseSync(options.path, {
      timeout: this.timeoutMilliseconds,
      readBigInts: true,
    })
    this.database.exec("PRAGMA foreign_keys = ON")
    this.databaseConnection = new SQLiteConnection(this.database)
  }

  async connection<Result>(
    callback: (connection: DatabaseConnection) => Promise<Result>,
  ): Promise<Result> {
    return this.withAccess(() =>
      withDatabaseConnection(this, () => callback(this.databaseConnection)),
    )
  }

  async transaction<Result>(
    callback: (connection: DatabaseConnection) => Promise<Result>,
  ): Promise<Result> {
    return withDatabaseTransaction(this, () => this.withAccess(() => this.runTransaction(callback)))
  }

  transactionActive(): boolean {
    return databaseTransactionActive(this)
  }

  connectionActive(): boolean {
    return databaseConnectionActive(this)
  }

  async close(): Promise<void> {
    if (this.closed) return
    await this.accessTail
    if (this.closed) return
    this.database.close()
    this.closed = true
  }

  private async withAccess<Result>(callback: () => Promise<Result>): Promise<Result> {
    const initialRemaining = requireDatabaseDeadlineRemaining()
    const previous = this.accessTail
    let release = () => {}
    this.accessTail = new Promise<void>((resolve) => {
      release = resolve
    })
    if (initialRemaining !== undefined) {
      try {
        await waitForAccess(previous, initialRemaining)
      } catch (error) {
        void previous.then(release, release)
        throw error
      }
    } else {
      await previous
    }
    try {
      if (initialRemaining !== undefined) requireDatabaseDeadlineRemaining()
      return await this.withBusyTimeout(async () => {
        await this.configureJournalWithRetry()
        return callback()
      })
    } finally {
      release()
    }
  }

  private async configureJournalWithRetry(): Promise<void> {
    if (this.journalConfigured) return
    await this.retryWhileBusy(() => {
      this.database.exec("PRAGMA journal_mode = WAL")
      this.database.exec(`PRAGMA synchronous = ${this.synchronous.toUpperCase()}`)
    })
    this.journalConfigured = true
  }

  private async withBusyTimeout<Result>(callback: () => Promise<Result>): Promise<Result> {
    const remaining = requireDatabaseDeadlineRemaining()
    if (remaining === undefined) return callback()
    this.database.exec(`PRAGMA busy_timeout = ${Math.max(remaining, 1)}`)
    try {
      return await callback()
    } catch (error) {
      if (!sqliteBusyError(error)) throw error
      throw databaseDeadlineError(error)
    } finally {
      this.database.exec(`PRAGMA busy_timeout = ${this.timeoutMilliseconds}`)
    }
  }

  private async runTransaction<Result>(
    callback: (connection: DatabaseConnection) => Promise<Result>,
  ): Promise<Result> {
    await this.beginTransactionWithRetry()
    try {
      const result = await callback(this.databaseConnection)
      this.database.exec("COMMIT")
      return result
    } catch (error) {
      this.database.exec("ROLLBACK")
      throw error
    }
  }

  private async beginTransactionWithRetry(): Promise<void> {
    await this.retryWhileBusy(() => this.database.exec("BEGIN IMMEDIATE"))
  }

  private async retryWhileBusy(operation: () => void): Promise<void> {
    let retries = 0
    while (true) {
      try {
        operation()
        return
      } catch (error) {
        if (databaseDeadlineRemainingMilliseconds() !== undefined) throw error
        if (!sqliteBusyError(error) || retries >= this.lockRetryAttempts) throw error
        retries += 1
        await waitForRetry(retries)
      }
    }
  }
}

function waitForAccess(access: Promise<void>, timeoutMilliseconds: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new DatabaseDeadlineExceeded("database deadline exceeded")),
      timeoutMilliseconds,
    )
    void access.then(
      () => {
        clearTimeout(timeout)
        resolve()
      },
      (error: unknown) => {
        clearTimeout(timeout)
        reject(error)
      },
    )
  })
}

function waitForRetry(attempt: number): Promise<void> {
  const milliseconds = Math.min(2 ** (attempt - 1), 250)
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export function sqlite(options: SQLiteDatabaseOptions): SQLiteDatabase {
  return new SQLiteDatabase(options)
}

function normalizeParameter(value: unknown): string | number | bigint | null | Uint8Array {
  if (value === undefined) return null
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    value instanceof Uint8Array
  )
    return value

  if (typeof value === "boolean") return value ? 1 : 0
  throw new TypeError(`unsupported SQLite parameter ${typeof value}`)
}

function sqliteBusyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ERR_SQLITE_ERROR" || error.code === "SQLITE_BUSY") &&
    "message" in error &&
    typeof error.message === "string" &&
    error.message.includes("database is locked")
  )
}
