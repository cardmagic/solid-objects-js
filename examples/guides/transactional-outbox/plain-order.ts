import { DatabaseSync } from "node:sqlite"
import type { ShippingProvider } from "./shipping-provider.js"

export type NewOrder = { id: string; sku: string; quantity: number }

export function openStore({ path }: { path: string }): DatabaseSync {
  const database = new DatabaseSync(path, { timeout: 5_000 })
  database.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      sku TEXT NOT NULL,
      quantity INTEGER NOT NULL
    );
  `)
  return database
}

function insertOrder({ database, order }: { database: DatabaseSync; order: NewOrder }): void {
  database
    .prepare("INSERT INTO orders (id, sku, quantity) VALUES (?, ?, ?)")
    .run(order.id, order.sku, order.quantity)
}

export async function saveThenShip({
  database,
  provider,
  order,
}: {
  database: DatabaseSync
  provider: ShippingProvider
  order: NewOrder
}): Promise<void> {
  insertOrder({ database, order })
  await provider.ship({
    idempotencyKey: order.id,
    orderId: order.id,
    sku: order.sku,
    quantity: order.quantity,
  })
}

export async function shipThenSave({
  database,
  provider,
  order,
}: {
  database: DatabaseSync
  provider: ShippingProvider
  order: NewOrder
}): Promise<void> {
  await provider.ship({
    idempotencyKey: order.id,
    orderId: order.id,
    sku: order.sku,
    quantity: order.quantity,
  })
  insertOrder({ database, order })
}
