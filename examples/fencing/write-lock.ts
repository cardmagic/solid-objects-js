import { DatabaseSync } from "node:sqlite"

const SQLITE_BUSY = 5
const PRIMARY_RESULT_CODE_MASK = 0xff

export function writeLockIsFree(databasePath: string): boolean {
  const database = new DatabaseSync(databasePath, { timeout: 0 })
  try {
    database.exec("BEGIN IMMEDIATE")
    database.exec("ROLLBACK")
    return true
  } catch (error) {
    if (sqliteBusy(error)) return false
    throw error
  } finally {
    database.close()
  }
}

export function sqliteBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  if (!("errcode" in error) || typeof error.errcode !== "number") return false
  return (error.errcode & PRIMARY_RESULT_CODE_MASK) === SQLITE_BUSY
}
