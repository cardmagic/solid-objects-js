# Save an order and call an outside service together in Node.js

An application often saves a row in its own database and then must call an outside service, such as a shipping provider, a payment API, or an email service. The plain code has a gap between the commit and the call. A stop in that gap loses the call, and a retry can repeat it. This guide shows the failure, then the plain outbox fix without an actor, and then a tested Solid Objects version with its limits.

This guide is for Node.js with SQLite. In the browser, after the first `await` in actor code, the application-write and inside-transaction guards lose their context. Read the [browser context contract](../api.md#browser-async-context) before you use this pattern there.

## The scenario

A customer places an order. The application saves a row in its own `orders` table and must start one shipment request with an outside provider. In this guide, the provider is a local stand-in with no network. It keeps one shipment for each idempotency key, so the tests can count shipments. Replace it with the client of your provider.

```typescript
export type ShipmentRequest = {
  idempotencyKey: string
  orderId: string
  sku: string
  quantity: number
}

export type ShippingProvider = {
  ship(request: ShipmentRequest): Promise<{ shipmentId: string }>
}

type Shipment = { shipmentId: string; orderId: string; sku: string; quantity: number }

export class LocalShippingProvider implements ShippingProvider {
  readonly calls: string[] = []
  readonly shipments = new Map<string, Shipment>()
  #repliesToLose = 0

  loseNextReply(): void {
    this.#repliesToLose += 1
  }

  async ship({ idempotencyKey, orderId, sku, quantity }: ShipmentRequest) {
    this.calls.push(idempotencyKey)
    const shipment = this.shipments.get(idempotencyKey) ?? {
      shipmentId: `shipment-${this.shipments.size + 1}`,
      orderId,
      sku,
      quantity,
    }
    this.shipments.set(idempotencyKey, shipment)
    if (this.#repliesToLose === 0) return { shipmentId: shipment.shipmentId }
    this.#repliesToLose -= 1
    throw new Error("the reply from the provider was lost")
  }
}
```

## The failure: a gap between the commit and the call

The plain code saves the order and then calls the provider. A second version calls the provider first and then saves the order.

```typescript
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
```

**The process stops after the save and before the call.** The order row stays, and the provider has no shipment. No error is logged, because the process is gone. When the customer sends the request again, the insert fails on the primary key, and still nothing ships.

**The process stops after the call and before the save.** The provider ships an order that the application never saved.

The order of the two steps does not matter. Two systems are involved, and no single commit covers both.

## The plain fix: an outbox table and a relay

The application writes the order row and an outbox row in one SQL transaction. Both rows commit together, or neither commits. A relay loop then reads the unsent outbox rows, calls the provider, and marks each row sent. The relay uses the outbox row ID as the idempotency key.

```typescript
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
```

**The process stops between the two inserts.** The transaction rolls back, and neither row stays. The customer can send the request again. SQLite can also roll back the transaction by itself, for example when the disk is full. `placeOrder` then skips its own `ROLLBACK`, so the caller gets the original error.

**The relay calls the provider and stops before it marks the row.** The row is still unsent, so the next run calls the provider again with the same key. The provider keeps one shipment for that key. Delivery is therefore at least once, and the idempotency key makes the repeat harmless.

This fix is correct, and it needs no package. The application owns the outbox table, the relay, the polling, and the retry rules. It must also decide when to run the relay, how to back off after a provider error, and what to do with a row that always fails.

## The actor version

An `Order` actor holds the state of one order. Its `place` operation does three things in one turn:

- It changes the actor state.
- It stages the commit action `save_order`, which writes the order row.
- It stages the effect `request_shipment`, which calls the provider.

The runtime commits the state, the order row, and the staged effect in one SQL transaction. They commit together or not at all. A rejected or failed turn leaves no order row and delivers no effect.

```typescript
import { Actor, type EffectSuccessPayload } from "solid-objects"

type ShipmentArguments = { orderId: string; sku: string; quantity: number }
type ShipmentResult = { shipmentId: string }

export class Order extends Actor {
  static override readonly actorType = "Order"

  status: "new" | "placed" = "new"
  sku = ""
  quantity = 0
  shipmentRequestId: string | null = null
  shipmentId: string | null = null

  place({ sku, quantity }: { sku: string; quantity: number }): { status: "placed" } {
    if (this.status !== "new") {
      this.reject("order_already_placed", { message: `Order ${this.actorId} is already placed` })
    }
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      this.reject("invalid_quantity", { message: "The quantity must be a positive whole number" })
    }
    this.status = "placed"
    this.sku = sku
    this.quantity = quantity
    this.commitAction("save_order", { sku, quantity })
    const shipmentRequest = this.emit("request_shipment", {
      arguments: { orderId: this.actorId, sku, quantity },
      onSuccess: "shipmentStarted",
    })
    this.shipmentRequestId = shipmentRequest.id
    return { status: this.status }
  }

  shipmentStarted({ result }: EffectSuccessPayload<ShipmentArguments, ShipmentResult>): void {
    this.shipmentId = result.shipmentId
  }
}
```

`emit` returns a handle. The actor keeps its ID in `shipmentRequestId`. The `onSuccess` callback `shipmentStarted` records the shipment ID that the provider returned.

The commit action writes through the connection of the runtime, so the `orders` table and the tables of the runtime must be in one database. In this example they are in one SQLite file. The application opens its own handle on the same file and wraps it with `guardApplicationDatabase()`.

```typescript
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
```

The runtime registers the actor, the commit action, and the effect handler. The commit action inserts the order row with the actor ID as its primary key. If `orders` already has a row with that ID, the insert fails on the primary key, the transaction rolls back, and nothing ships. The effect handler uses `context.id` as the provider idempotency key. The value of `context.id` is the same each time the effect runs.

```typescript
import {
  createRuntime,
  type CommitActionContext,
  type EffectContext,
  type JsonObject,
  type SolidObjectsRuntime,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"
import { Order } from "./order.js"
import type { ShippingProvider } from "./shipping-provider.js"

const CALLER_OPERATIONS = new Set(["place"])

export function ownsOrder({
  actorId,
  authorizationContext,
}: {
  actorId: string
  authorizationContext: unknown
}): boolean {
  if (typeof authorizationContext !== "object" || authorizationContext === null) return false
  if (!("customerId" in authorizationContext)) return false
  const separator = actorId.indexOf("/")
  if (separator < 1) return false
  return authorizationContext.customerId === actorId.slice(0, separator)
}

export async function saveOrder(
  { sku, quantity }: JsonObject,
  context: CommitActionContext,
): Promise<void> {
  await context.connection.run("INSERT INTO orders (id, sku, quantity) VALUES (?, ?, ?)", [
    context.actorId,
    sku,
    quantity,
  ])
}

export function requestShipment({ provider }: { provider: ShippingProvider }) {
  return ({ orderId, sku, quantity }: JsonObject, context: EffectContext) =>
    provider.ship({
      idempotencyKey: context.id,
      orderId: String(orderId),
      sku: String(sku),
      quantity: Number(quantity),
    })
}

export function orderRuntime({
  path,
  provider,
  retryDelayMilliseconds,
}: {
  path: string
  provider: ShippingProvider
  retryDelayMilliseconds?: (attempt: number) => number
}): SolidObjectsRuntime {
  const runtime = createRuntime({
    database: sqlite({ path }),
    ...(retryDelayMilliseconds ? { retryDelayMilliseconds } : {}),
    authorizeMessage: ({ actorType, actorId, operation, authorizationContext }) =>
      actorType === Order.actorType &&
      CALLER_OPERATIONS.has(operation) &&
      ownsOrder({ actorId, authorizationContext }),
    authorizeQuery: ({ actorType, actorId, authorizationContext }) =>
      actorType === Order.actorType && ownsOrder({ actorId, authorizationContext }),
  })
  runtime.register(Order)
  runtime.registerCommitAction("save_order", saveOrder)
  runtime.registerEffect("request_shipment", requestShipment({ provider }))
  return runtime
}
```

The `retryDelayMilliseconds` option is for tests. Leave it unset in production, and the runtime uses its default backoff.

### The write guard

Do not write the `orders` table from the operation itself. The tests show that a direct write through the wrapped handle fails with `ApplicationWriteForbidden` and writes nothing.

`guardApplicationDatabase()` rejects writes through the handle you wrap while an operation, projection, migration or commit action runs. A write through a handle you did not wrap is not stopped, and neither is a write by code outside an actor. Inside a commit action, write only through `context.connection`.

The [parity ledger](../parity.md) marks this isolation as Partial, because the guard covers only the wrapped handle.

### When a commit action runs again

A commit action runs inside the same SQL transaction as the actor state. If the transaction rolls back, for example because a later write fails or the worker loses its lease, the writes it made through `context.connection` roll back too. The message then runs again, and the commit action runs again. Key the row on the actor ID. The rollback removed the row the commit action wrote, so the rerun inserts it again. If `orders` already has a row with that ID from somewhere else, the insert fails on the primary key and the transaction rolls back. A write through any other handle is not part of the transaction and stays after a rollback.

The message runs again only while it has attempts left. The `maxAttempts` option of `createRuntime()` sets the limit, which is 5 by default. A `NonRetryableError` from a commit action stops the retries at once. When the retries stop, the message becomes a dead letter, and the order row and the shipment wait for an operator. The operator retries the message with `runtime.deadLetters.retry()`, as [Dead letters, retry, and redrive](../operations.md#dead-letters-retry-and-redrive) shows. A lost lease alone never makes a dead letter.

## Authorize every caller

The runtime denies every call by default. In this example, an order ID starts with the ID of the customer who owns it, for example `ada/1001`. The `ownsOrder` policy compares the part before the first `/` with the `customerId` of the caller. It refuses an ID with no customer part. The application sets `customerId` from the session after it authenticates the caller.

A caller can send only `place`. The effect callback `shipmentStarted` comes from the runtime, so a caller cannot send it. Pass the context on each call:

```typescript
await runtime
  .ref(Order, "ada/1001")
  .with({ authorizationContext: { customerId: "ada" } })
  .place({ sku: "lamp", quantity: 2 })
```

A caller who does not own the order gets `Unauthorized`, and the runtime writes nothing. Read [Authorization](../authorization.md) for each entry point.

## Run the runtime process

`place` commits the order row and stages the effect. The provider gets the call later, in a process that has called `runtime.install()` once and then calls `runtime.run(signal)`. When no process runs, the committed work waits in SQL and runs when a runtime process starts. See [step 7 of the agent guide](../agents.md#7-run-the-background-roles).

In tests, `runtime.testing.drain()` runs the queued work without a wait.

## Repeats

**The provider reply is lost.** The effect handler fails after the provider created the shipment. The runtime runs the effect again with the same `context.id`. The provider finds the shipment for that key and returns it. The provider holds one shipment, and the actor records one shipment ID.

**The caller sends the same turn again.** Send `place` with an idempotency key, for example `send.with({ authorizationContext, idempotencyKey: "checkout:7" })`. When a turn is sent again with the same idempotency key, the same operation, and the same arguments, it applies once. The runtime returns the stored message. A repeated key with a different operation or different arguments throws `IdempotencyConflict`. Read [Idempotency key limits](../api.md#idempotency-key-limits) for the retention window.

**The caller sends a new turn for a placed order.** `place` rejects it with `order_already_placed`. The rejected turn writes no row and stages no effect.

**The `orders` table already has a row with this order ID.** The actor state is still `new`, so `place` does not reject the turn. The insert of the commit action fails on the primary key. The transaction rolls back, so the actor state stays `new`, the existing order row stays as it was, and no effect is staged. Nothing ships. A test covers this case.

## What this page does not give you

- **Exactly-once delivery.** Delivery is at least once. An effect can run more than once, and the provider must deduplicate on `context.id`. This page does not claim exactly once. Read [Correctness and delivery semantics](../correctness.md). `pnpm run test:at-least-once` shows a repeated effect and its deduplication.
- **A provider that ignores the key.** If the outside service does not deduplicate on the idempotency key, a repeated effect can create a second shipment. Ask the provider for a lookup by key, as the [DBOS comparison](../compare/dbos.md) shows for a payment.
- **Writes outside an actor.** The guard does not cover code outside an actor, or a handle that you did not wrap.
- **Cloudflare.** Commit actions need a SQL backend that shares the application database. `commitAction` is unsupported on the [Cloudflare backend](../cloudflare.md). Staging a commit action there throws a non-retryable `UnsupportedCapability` and permanently fails that turn before any state or intent commits.
- **The browser.** After the first `await` in actor code, the application-write and inside-transaction guards lose their context. A direct application write can then run and stay after a failed turn.
- **Transactions across actors.** One turn covers one order. There are no transactions across two actor identities.

## What the tests prove

The [guide tests](../../test/guide-transactional-outbox.test.ts) run the code on this page and check these cases:

- The plain code: a stop between the save and the call leaves one order and zero shipments. A call before the save ships an order that was never saved.
- The plain outbox fix: a stop between the order insert and the outbox insert leaves neither row. When SQLite rolls back the transaction by itself, the caller gets the original error. A relay that sends and loses the mark-sent update sends twice, and the provider holds one shipment.
- One successful turn leaves the actor state, one order row, and one effect. The provider gets one call, with the effect ID as the key.
- A turn that fails in the commit action leaves no order row and delivers no effect. The rerun writes the order once and ships once.
- A turn that fails after the commit action wrote the order row rolls that row back with the actor state and delivers no effect. The rerun writes the order once and ships once.
- A turn that stages the commit action and the effect and then rejects leaves no order row and delivers no effect.
- `place` does not call the provider. The effect runs when a process calls `runtime.run(signal)`.
- An effect that runs twice with the same `context.id` leaves one shipment, and the actor records one shipment ID.
- The same idempotency key, operation, and arguments sent twice apply once and write one order row. Different arguments throw `IdempotencyConflict`.
- A caller who does not own the order gets `Unauthorized` and writes nothing.
- When `orders` already has a row with the order ID and the actor state is still `new`, `place` fails on the primary key. The actor state stays `new`, the existing order row stays as it was, and no effect is staged.
- A direct write to the `orders` table from an operation through the wrapped handle fails with `ApplicationWriteForbidden` and writes nothing. A write through a handle that the application did not wrap is not stopped.

Run them from a clone of the repository with `pnpm install --frozen-lockfile` and then `pnpm exec vitest run test/guide-transactional-outbox.test.ts`. These tests use SQLite. They do not check PostgreSQL or MySQL, and they do not kill a process in the middle of a turn.
