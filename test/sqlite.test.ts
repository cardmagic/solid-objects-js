import { afterEach, describe, expect, it } from "vitest"
import { existsSync } from "node:fs"
import { rm } from "node:fs/promises"
import { DatabaseSync } from "node:sqlite"
import { Worker } from "node:worker_threads"
import { sqlite, type SQLiteDatabase, type SQLiteSynchronous } from "../src/database/sqlite.js"

let database: SQLiteDatabase | undefined
let blocker: Worker | undefined
let path: string | undefined

afterEach(async () => {
  await blocker?.terminate()
  await database?.close()
  if (path) await rm(path, { force: true })
  database = undefined
  blocker = undefined
  path = undefined
})

describe("SQLite adapter", () => {
  it("opens a file database with write-ahead logging and normal sync by default", async () => {
    path = `/tmp/solid-objects-sqlite-${crypto.randomUUID()}.sqlite3`
    database = sqlite({ path })

    await expect(journalSettings(database)).resolves.toEqual({ journal: "wal", synchronous: 1 })
  })

  it("opens a file database with write-ahead logging and full sync when synchronous is full", async () => {
    path = `/tmp/solid-objects-sqlite-${crypto.randomUUID()}.sqlite3`
    database = sqlite({ path, synchronous: "full" })

    await expect(journalSettings(database)).resolves.toEqual({ journal: "wal", synchronous: 2 })
  })

  it("keeps the memory journal for an in-memory database", async () => {
    database = sqlite({ path: ":memory:" })

    await expect(journalSettings(database)).resolves.toEqual({ journal: "memory", synchronous: 1 })
  })

  it("switches a rollback-journal file to write-ahead logging after another writer releases its lock", async () => {
    path = `/tmp/solid-objects-sqlite-${crypto.randomUUID()}.sqlite3`
    const setup = new DatabaseSync(path)
    setup.exec("CREATE TABLE records(id INTEGER PRIMARY KEY)")
    setup.close()
    blocker = lockDatabase(path, { holdMilliseconds: 50 })
    await nextMessage(blocker)
    database = sqlite({ path, timeoutMilliseconds: 1, lockRetryAttempts: 10 })

    await expect(journalSettings(database)).resolves.toEqual({ journal: "wal", synchronous: 1 })
  })

  it("retries a transaction after transient writer contention", async () => {
    path = `/tmp/solid-objects-sqlite-${crypto.randomUUID()}.sqlite3`
    const setup = new DatabaseSync(path)
    setup.exec("PRAGMA journal_mode = WAL")
    setup.exec("CREATE TABLE records(id INTEGER PRIMARY KEY)")
    setup.close()
    blocker = lockDatabase(path)
    await nextMessage(blocker)
    database = sqlite({ path, timeoutMilliseconds: 1, lockRetryAttempts: 10 })

    await database.transaction((connection) =>
      connection.run("INSERT INTO records(id) VALUES (?)", [1]),
    )

    await expect(
      database.connection((connection) =>
        connection.get<{ count: number | bigint }>("SELECT COUNT(*) AS count FROM records"),
      ),
    ).resolves.toEqual({ count: 1n })
  })

  it("rejects a synchronous level other than normal or full", () => {
    expect(() => sqlite({ path: ":memory:", synchronous: "off" as SQLiteSynchronous })).toThrow(
      new TypeError('synchronous must be "normal" or "full"'),
    )
  })

  it("validates its transaction retry budget", () => {
    expect(() => sqlite({ path: ":memory:", lockRetryAttempts: 0 })).toThrow(
      "lockRetryAttempts must be a positive safe integer",
    )
  })

  it("rejects a timeout that is not a non-negative safe integer before opening the database", () => {
    const invalidTimeouts: unknown[] = [
      -1,
      -5_000,
      1.5,
      Number.NaN,
      Number.NEGATIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      "100",
      100n,
      new Number(100),
    ]
    for (const timeoutMilliseconds of invalidTimeouts) {
      const timeoutPath = `/tmp/solid-objects-sqlite-${crypto.randomUUID()}.sqlite3`
      path = timeoutPath
      expect(
        () => sqlite({ path: timeoutPath, timeoutMilliseconds: timeoutMilliseconds as number }),
        `timeoutMilliseconds ${String(timeoutMilliseconds)}`,
      ).toThrow(new TypeError("timeoutMilliseconds must be a non-negative safe integer"))
      expect(
        existsSync(timeoutPath),
        `database file for timeoutMilliseconds ${String(timeoutMilliseconds)}`,
      ).toBe(false)
    }
  })

  it("keeps the largest timeout node:sqlite accepts and rejects larger safe integers before opening the database", async () => {
    database = sqlite({ path: ":memory:", timeoutMilliseconds: 2_147_483_647 })
    await expect(busyTimeout(database)).resolves.toBe(2_147_483_647)
    for (const timeoutMilliseconds of [2_147_483_648, Number.MAX_SAFE_INTEGER]) {
      const timeoutPath = `/tmp/solid-objects-sqlite-${crypto.randomUUID()}.sqlite3`
      path = timeoutPath
      expect(() => sqlite({ path: timeoutPath, timeoutMilliseconds })).toThrow(
        new TypeError("timeoutMilliseconds must be at most 2147483647"),
      )
      expect(
        existsSync(timeoutPath),
        `database file for timeoutMilliseconds ${String(timeoutMilliseconds)}`,
      ).toBe(false)
    }
  })

  it("keeps zero, positive, omitted, and null timeouts working", async () => {
    const cases: Array<[number | null, number]> = [
      [0, 0],
      [-0, 0],
      [1, 1],
      [null, 5_000],
    ]
    for (const [timeoutMilliseconds, expectedBusyTimeout] of cases) {
      database = sqlite({
        path: ":memory:",
        timeoutMilliseconds: timeoutMilliseconds as number,
      })
      await expect(busyTimeout(database)).resolves.toBe(expectedBusyTimeout)
      await database.close()
      database = undefined
    }
    database = sqlite({ path: ":memory:" })
    await expect(busyTimeout(database)).resolves.toBe(5_000)
  })

  it("stops retrying after its transaction retry budget", async () => {
    path = `/tmp/solid-objects-sqlite-${crypto.randomUUID()}.sqlite3`
    const setup = new DatabaseSync(path)
    setup.exec("PRAGMA journal_mode = WAL")
    setup.exec("CREATE TABLE records(id INTEGER PRIMARY KEY)")
    setup.close()
    // The lock outlives the retry budget, so the elapsed bound proves the budget stopped it.
    blocker = lockDatabase(path, { holdMilliseconds: 10_000 })
    await nextMessage(blocker)
    database = sqlite({ path, timeoutMilliseconds: 1, lockRetryAttempts: 2 })

    const startedAt = performance.now()
    await expect(
      database.transaction((connection) =>
        connection.run("INSERT INTO records(id) VALUES (?)", [1]),
      ),
    ).rejects.toThrow("database is locked")

    expect(performance.now() - startedAt).toBeLessThan(2_000)
  }, 20_000)
})

async function busyTimeout(target: SQLiteDatabase): Promise<number> {
  return target.connection(async (connection) => {
    const row = await connection.get<{ timeout: number | bigint }>("PRAGMA busy_timeout")
    return Number(row!.timeout)
  })
}

async function journalSettings(
  target: SQLiteDatabase,
): Promise<{ journal: string; synchronous: number }> {
  return target.connection(async (connection) => {
    const journal = await connection.get<{ journal_mode: string }>("PRAGMA journal_mode")
    const synchronous = await connection.get<{ synchronous: number | bigint }>("PRAGMA synchronous")
    return { journal: journal!.journal_mode, synchronous: Number(synchronous!.synchronous) }
  })
}

function lockDatabase(databasePath: string, options: { holdMilliseconds?: number } = {}): Worker {
  return new Worker(
    `
      const { DatabaseSync } = require("node:sqlite")
      const { parentPort, workerData } = require("node:worker_threads")
      const database = new DatabaseSync(workerData.databasePath)
      database.exec("BEGIN IMMEDIATE")
      parentPort.postMessage("locked")
      setTimeout(() => {
        database.exec("ROLLBACK")
        database.close()
      }, workerData.holdMilliseconds)
    `,
    {
      eval: true,
      workerData: { databasePath, holdMilliseconds: options.holdMilliseconds ?? 25 },
    },
  )
}

function nextMessage(worker: Worker): Promise<unknown> {
  return new Promise((resolve, reject) => {
    worker.once("message", resolve)
    worker.once("error", reject)
  })
}
