# Re-dispatch stored inbox rows to actors after a crash in Node.js

An application often stores each inbound item, such as a webhook call or an event from a stream, in its own table before it delivers the item to an actor. A crash between the store and the delivery leaves a row that nothing delivers. This guide shows a loop that finds those rows and dispatches them again. The loop uses only public calls, and an idempotency key makes a repeated dispatch harmless. The package adds no class, method, option, or table for it.

## Terms

- **Inbox row.** A row in an application-owned table that records one inbound item. The application writes it in its own transaction when the item arrives. It carries what the application needs to deliver the item: the target actor ID, the arguments, and, when the application handles more than one actor type or operation, those too. It has a stable ID. The application records when the row has been dispatched.
- **Dispatch.** Enqueuing one actor message for the row with `send`, using an idempotency key derived from the row's ID.
- **Pending row.** A stored row that the application has not marked dispatched. A crash between the store and the dispatch, or between the dispatch and the mark, leaves a pending row.

The application owns the inbox table. Solid Objects does not create it, read it, or know it exists.

## The failure: a stored row that nothing delivers

An application stores an inbound item and then sends a message to the actor. A crash between those two steps leaves a stored row and no message. No error is logged, because the process is gone. After a restart the row still sits in the table, and nothing reads it again.

This differs from dead-letter redrive. Redrive moves rows that Solid Objects owns, for messages that the runtime accepted and then failed to process. A pending inbox row belongs to the application, and the runtime has no record of it, because no message was ever enqueued. Redrive cannot see it. Read [Operations](../operations.md) for redrive.

## The loop

This example credits money to an `Account` actor. Each inbound item adds an amount in cents. The actor counts how many credits it applied, so a repeated application shows in its state.

```typescript
import { Actor } from "solid-objects"

export class Account extends Actor {
  static override readonly actorType = "Account"

  balanceCents = 0
  credits = 0

  credit({ amountCents }: { amountCents: number }): number {
    this.balanceCents += amountCents
    this.credits += 1
    return this.balanceCents
  }
}
```

The application stores each item in its own SQLite table. A partial index on the pending rows keeps each batch query cheap while dispatched rows pile up. The loop reads pending rows in batches, oldest first, and marks a row dispatched only after `send` returned.

```typescript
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
```

The runtime denies every call by default. This policy lets one service principal, the inbox job, credit an `Account` and read it. The job takes the actor ID from a row that the application stored after it authenticated the sender, not from the caller of the loop.

```typescript
import { createRuntime, type SolidObjectsRuntime } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"
import { Account } from "./account.js"

export const inboxJob = { service: "inbox-redispatch" }

function isInboxJob(value: unknown): boolean {
  return typeof value === "object" && value !== null && "service" in value
    ? value.service === inboxJob.service
    : false
}

export function inboxRuntime({ path }: { path: string }): SolidObjectsRuntime {
  const runtime = createRuntime({
    database: sqlite({ path }),
    authorizeMessage: ({ actorType, operation, authorizationContext }) =>
      actorType === Account.actorType && operation === "credit" && isInboxJob(authorizationContext),
    authorizeQuery: ({ actorType, authorizationContext }) =>
      actorType === Account.actorType && isInboxJob(authorizationContext),
  })
  runtime.register(Account)
  return runtime
}
```

The loop dispatches each pending row with the key `inbox:${row.id}`, then marks the row. The application runs the loop when it chooses, for example at startup or from its own scheduled job. The package never runs it.

```typescript
import type { DatabaseSync } from "node:sqlite"
import type { SolidObjectsRuntime } from "solid-objects"
import { Account } from "./account.js"
import { markDispatched, pendingInboxRows, type InboxRow } from "./inbox.js"
import { inboxJob } from "./inbox-runtime.js"

export async function dispatchRow({
  runtime,
  row,
}: {
  runtime: SolidObjectsRuntime
  row: InboxRow
}): Promise<void> {
  await runtime
    .ref(Account, row.actorId)
    .send.with({ authorizationContext: inboxJob, idempotencyKey: `inbox:${row.id}` })
    .credit(JSON.parse(row.payload) as { amountCents: number })
}

export async function redispatchPending({
  runtime,
  database,
  batchSize = 100,
}: {
  runtime: SolidObjectsRuntime
  database: DatabaseSync
  batchSize?: number
}): Promise<number> {
  let marked = 0
  for (
    let rows = pendingInboxRows({ database, limit: batchSize });
    rows.length > 0;
    rows = pendingInboxRows({ database, limit: batchSize })
  ) {
    for (const row of rows) {
      await dispatchRow({ runtime, row })
      if (markDispatched({ database, id: row.id })) marked += 1
    }
  }
  return marked
}
```

`redispatchPending` returns the number of rows that this call marked. Run it again and it returns `0`. A batch size bounds how many rows one query reads. If `send` throws, for example because the mailbox is full, the loop stops, the row stays pending, and the next run tries it again.

## Run the runtime process

`send` only stores the message in SQL. An actor runs `credit` later, in a process that has called `runtime.install()` once and then calls `runtime.run(signal)`. Register each actor class before `run`. The `inboxRuntime` function registers `Account`. The loop needs a runtime that registered `Account` and installed the schema, but it does not need to run actors, so the process that runs the loop and the process that runs the actors can be different processes on the same database. When no process runs the actors, the messages wait in SQL, and the rows are already marked dispatched. The balances change when a runtime process starts. See [step 7 of the agent guide](../agents.md#7-run-the-background-roles).

In tests, `runtime.testing.drain({ roles: ["actors"] })` runs the queued actor work without a wait.

## The two crash points

**The process stops after the store and before the dispatch.** The row is pending and the runtime holds no message. The next run of the loop dispatches it and marks it. The actor applies the item once.

**The process stops after the dispatch and before the mark.** The row is still pending, and the runtime already holds the message. The next run dispatches the row again with the same key. The runtime finds the stored message for that key and enqueues nothing new. The loop then marks the row. The actor applies the item once.

A crash between the item arriving and the application's own store loses the item. The loop cannot recover it, and the sender must deliver it again.

## Why the same key is harmless

An idempotency key is unique for each actor. When a send names a key that already has a stored message, the runtime compares the operation, the delivery mode, and the arguments of the new call with the stored message. The arguments are compared after a JSON round-trip. If they all match, the send returns the stored message and enqueues nothing. If any of them differs, the send throws `IdempotencyConflict`, and the stored message stays as it is.

The loop therefore sends the arguments from the stored row every time. Do not rebuild them from other data, because a changed amount for the same key throws `IdempotencyConflict` instead of applying.

Two processes can run the loop at once. Each may dispatch the same row, but the key keeps one message for it. The mark uses `dispatched_at IS NULL`, so only one of the two calls counts the row as marked.

## The idempotency window

The key protects a row only while its message exists. The runtime prunes finished messages after `messageRetentionMilliseconds`, 30 days by default. It keeps a message that is still ready, claimed, or referenced by an unfinished effect, an undelivered broadcast, or a dead letter. Read [Configuration](../configuration.md) for the retention options. After the runtime pruned a message, a send with the same key enqueues a new message, and the actor applies the item again.

An actor also remembers the keys of its last `retainedIdempotencyKeys` finished turns, 64 by default, within `retainedIdempotencyKeysBytes`. That memory does not stop a send. `reference.findBy({ idempotencyKey })` reads it. It throws `MessagePruned` for a key that the actor remembers and whose message the runtime pruned, and it returns `undefined` for a key that no caller ever sent. After both the message and the remembered key are gone, a retry cannot prove that the first dispatch happened.

A row is pending after a crash only until the next run of the loop, so the window matters when the process stays down, or the loop does not run, for longer than the retention. If rows may be older than that:

- Keep the dispatched mark. It is your record that a row was dispatched. Never delete a row that is pending, and decide by hand what to do with a pending row that is older than the window.
- Make the operation safe to repeat. Put the row ID in the arguments, and have the actor ignore an ID that it already applied, as the `record` operation does in [the offline-first guide](offline-first.md#the-server-applies-each-write-once).
- Raise `messageRetentionMilliseconds`, or set `messageRetentionByActorType` for the actor type, when the longer window is cheaper than the extra state.

Delivery is at least once. This recipe does not claim exactly once.

## What this does not cover

- A message that the runtime accepted and then failed. That is a dead letter, and [dead-letter redrive](../operations.md) covers it.
- A message that the actor rejected. That is a business decision, not a crash.
- An item that was never stored because the process stopped first. The sender must deliver it again.
- An automatic or scheduled run. The application chooses when to run the loop.

## What the tests prove

The [guide tests](../../test/guide-inbox-redispatch.test.ts) run the code on this page and check these cases:

- Rows stored before a crash and never dispatched each get one message with the expected arguments, and the loop marks each row dispatched.
- A row dispatched before a crash and not marked yet gets no second message. The loop marks it, and the actor state shows one application.
- A second run of the loop returns `0` and adds no message.
- Two processes that both read the same pending rows, and then dispatch them, leave one message per row and one application per item.
- The same key with the same arguments returns the stored message. The same key with different arguments throws `IdempotencyConflict`.
- After retention pruned a message, `findBy` throws `MessagePruned`, and a send with the same key applies the item again.

These tests use SQLite. They do not check PostgreSQL or MySQL, and they do not kill a process at an exact instruction.
