import { guardApplicationDatabase, type Database } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export async function openShop({ path }: { path: string }): Promise<Database> {
  const shop = guardApplicationDatabase(sqlite({ path }))
  await shop.connection((connection) =>
    connection.run(`
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        sku TEXT NOT NULL,
        quantity INTEGER NOT NULL
      )
    `),
  )
  return shop
}
