import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { sqliteBusy, writeLockIsFree } from "../examples/fencing/write-lock.js"

it("treats every SQLITE_BUSY result code as a held lock", () => {
  expect(sqliteBusy({ errcode: 5 })).toBe(true)
  expect(sqliteBusy({ errcode: 261 })).toBe(true)
  expect(sqliteBusy({ errcode: 517 })).toBe(true)
  expect(sqliteBusy({ errcode: 1 })).toBe(false)
  expect(sqliteBusy({ errcode: 6 })).toBe(false)
  expect(sqliteBusy(new Error("database is locked"))).toBe(false)
})

it("reports the write lock of another connection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fencing-write-lock-"))
  const path = join(directory, "lock.sqlite3")
  const holder = new DatabaseSync(path)
  try {
    holder.exec("CREATE TABLE entries (value TEXT)")
    expect(writeLockIsFree(path)).toBe(true)
    holder.exec("BEGIN IMMEDIATE")
    expect(writeLockIsFree(path)).toBe(false)
    holder.exec("ROLLBACK")
    expect(writeLockIsFree(path)).toBe(true)
  } finally {
    holder.close()
    await rm(directory, { recursive: true, force: true })
  }
})
