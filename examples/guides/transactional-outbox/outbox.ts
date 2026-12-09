import type { DatabaseSync } from "node:sqlite"
import type { NewOrder } from "./plain-order.js"
import type { ShippingProvider } from "./shipping-provider.js"

type OutboxRow = { id: number; orderId: string; sku: string; quantity: number }

export function createOutbox({ database }: { database: DatabaseSync }): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL,
      sku TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      sent_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS outbox_unsent ON outbox (id) WHERE sent_at IS NULL;
  `)
}

export function placeOrder({ database, order }: { database: DatabaseSync; order: NewOrder }): void {
  database.exec("BEGIN IMMEDIATE")
  try {
    database
      .prepare("INSERT INTO orders (id, sku, quantity) VALUES (?, ?, ?)")
      .run(order.id, order.sku, order.quantity)
    database
      .prepare("INSERT INTO outbox (order_id, sku, quantity) VALUES (?, ?, ?)")
      .run(order.id, order.sku, order.quantity)
    database.exec("COMMIT")
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK")
    throw error
  }
}

export async function relayOutbox({
  database,
  provider,
  batchSize = 100,
}: {
  database: DatabaseSync
  provider: ShippingProvider
  batchSize?: number
}): Promise<number> {
  const unsent = database.prepare(
    `SELECT id, order_id AS orderId, sku, quantity FROM outbox
     WHERE sent_at IS NULL ORDER BY id LIMIT ?`,
  )
  const markSent = database.prepare("UPDATE outbox SET sent_at = ? WHERE id = ?")
  let sent = 0
  for (let rows = unsent.all(batchSize) as OutboxRow[]; rows.length > 0;) {
    for (const row of rows) {
      await provider.ship({
        idempotencyKey: `outbox:${row.id}`,
        orderId: row.orderId,
        sku: row.sku,
        quantity: row.quantity,
      })
      markSent.run(Date.now(), row.id)
      sent += 1
    }
    rows = unsent.all(batchSize) as OutboxRow[]
  }
  return sent
}
