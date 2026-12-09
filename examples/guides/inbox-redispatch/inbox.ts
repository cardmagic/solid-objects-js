import { DatabaseSync } from "node:sqlite"

export type InboxRow = { id: number; actorId: string; payload: string }

export function openInbox({ path }: { path: string }): DatabaseSync {
  const database = new DatabaseSync(path, { timeout: 5_000 })
  database.exec(`
    CREATE TABLE IF NOT EXISTS inbox_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      dispatched_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS inbox_rows_pending ON inbox_rows (id) WHERE dispatched_at IS NULL;
  `)
  return database
}

export function storeInboxRow({
  database,
  actorId,
  item,
}: {
  database: DatabaseSync
  actorId: string
  item: { amountCents: number }
}): number {
  const result = database
    .prepare("INSERT INTO inbox_rows (actor_id, payload) VALUES (?, ?)")
    .run(actorId, JSON.stringify(item))
  return Number(result.lastInsertRowid)
}

export function pendingInboxRows({
  database,
  limit,
}: {
  database: DatabaseSync
  limit: number
}): InboxRow[] {
  return database
    .prepare(
      `SELECT id, actor_id AS actorId, payload FROM inbox_rows
       WHERE dispatched_at IS NULL ORDER BY id LIMIT ?`,
    )
    .all(limit) as InboxRow[]
}

export function markDispatched({ database, id }: { database: DatabaseSync; id: number }): boolean {
  const result = database
    .prepare("UPDATE inbox_rows SET dispatched_at = ? WHERE id = ? AND dispatched_at IS NULL")
    .run(Date.now(), id)
  return result.changes > 0
}
