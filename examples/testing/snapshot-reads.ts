import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { Actor, QueryMutatedState, configure } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export class Cart extends Actor {
  static override readonly actorType = "Cart"

  items: { name: string; price: number }[] = []
  total = 0

  add({ item, price }: { item: string; price: number }): number {
    this.items.push({ name: item, price })
    this.total += price
    return this.items.length
  }

  get itemCount(): number {
    return this.items.length
  }
}

export class MutatingCart extends Actor {
  static override readonly actorType = "MutatingCart"

  count = 0

  get bumped(): number {
    this.count += 1
    return this.count
  }
}

export class StagingCart extends Actor {
  static override readonly actorType = "StagingCart"

  get staged(): boolean {
    this.emit("notify")
    return true
  }
}

export interface CartSnapshotItem {
  name: string
  price: number
}

export interface CartSnapshotView {
  items: CartSnapshotItem[]
  total: number
  itemCount: number
}

export interface RowCounts {
  instances: number
  messages: number
  readyMessages: number
  effects: number
}

export interface ErrorSummary {
  name: string
  message: string
}

export interface SnapshotReadsSummary {
  newActor: {
    snapshot: CartSnapshotView
    rows: RowCounts
  }
  lastCommittedBeforeQueue: {
    committedAdd: number
    queuedStatusBefore: string
    snapshot: CartSnapshotView
    frozen: { snapshot: boolean; items: boolean; item: boolean }
    mutationErrors: {
      pushItem: ErrorSummary
      assignTotal: ErrorSummary
      assignItemName: ErrorSummary
    }
    queuedStatusAfter: string
    rows: RowCounts
  }
  orderedQuery: {
    itemCount: number
    queuedStatus: string
    snapshot: CartSnapshotView
    drained: number
  }
  mutatingGetter: {
    error: ErrorSummary
    instances: number
  }
  stagingGetter: {
    error: ErrorSummary
    instances: number
    effects: number
  }
  temporaryStateRemoved: boolean
}

function countRows(database: DatabaseSync, table: string): number {
  const row = database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
    count: number
  }
  return Number(row.count)
}

function rowCounts(path: string): RowCounts {
  const database = new DatabaseSync(path)
  try {
    return {
      instances: countRows(database, "solid_objects_instances"),
      messages: countRows(database, "solid_objects_messages"),
      readyMessages: countRows(database, "solid_objects_ready_messages"),
      effects: countRows(database, "solid_objects_effects"),
    }
  } finally {
    database.close()
  }
}

function instanceCount(path: string, actorType: string): number {
  const database = new DatabaseSync(path)
  try {
    const row = database
      .prepare("SELECT COUNT(*) AS count FROM solid_objects_instances WHERE actor_type = ?")
      .get(actorType) as { count: number }
    return Number(row.count)
  } finally {
    database.close()
  }
}

function snapshotView(snapshot: {
  readonly items: readonly { readonly name: string; readonly price: number }[]
  readonly total: number
  readonly itemCount: number
}): CartSnapshotView {
  return {
    items: snapshot.items.map(({ name, price }) => ({ name, price })),
    total: snapshot.total,
    itemCount: snapshot.itemCount,
  }
}

function thrown(operation: () => void): Error {
  try {
    operation()
  } catch (error) {
    assert.ok(error instanceof Error)
    return error
  }
  assert.fail("expected the operation to throw")
}

async function rejection(operation: () => Promise<unknown>): Promise<Error> {
  try {
    await operation()
  } catch (error) {
    assert.ok(error instanceof Error)
    return error
  }
  assert.fail("expected the operation to reject")
}

function errorSummary(error: Error): ErrorSummary {
  return { name: error.name, message: error.message }
}

export async function proveSnapshotReads(): Promise<SnapshotReadsSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-snapshot-reads-"))
  let summary: Omit<SnapshotReadsSummary, "temporaryStateRemoved"> | undefined
  try {
    const databasePath = join(directory, "state.sqlite3")
    const runtime = configure({
      database: sqlite({ path: databasePath }),
      // Local demo only: these callbacks allow every call, so replace them before
      // the app accepts actor IDs from a caller.
      authorizeMessage: async () => true,
      authorizeQuery: () => true,
    })
    runtime.register(Cart)
    runtime.register(MutatingCart)
    runtime.register(StagingCart)

    try {
      await runtime.install()

      // 1. A snapshot of an actor that has never received a message returns its
      // initial fields and getters and creates no instance or message row.
      const cart = Cart.ref("s1")
      const newActorSnapshot = await cart.snapshot()
      assert.deepEqual(newActorSnapshot, { items: [], total: 0, itemCount: 0 })
      const newActorRows = rowCounts(databasePath)
      assert.deepEqual(newActorRows, { instances: 0, messages: 0, readyMessages: 0, effects: 0 })

      // 2. With one committed add and one queued async add, snapshot() returns the
      // last committed state, freezes the value, its nested array, and the items
      // inside it, rejects any attempt to mutate them, and leaves the queued
      // message ready.
      const committedAdd = await cart.add({ item: "book", price: 12 })
      assert.equal(committedAdd, 1)
      const queued = await cart.send.add({ item: "pen", price: 3 })
      const queuedStatusBefore = await queued.status()
      assert.equal(queuedStatusBefore, "ready")
      const lastCommittedSnapshot = await cart.snapshot()
      assert.deepEqual(lastCommittedSnapshot, {
        items: [{ name: "book", price: 12 }],
        total: 12,
        itemCount: 1,
      })
      const snapshotFrozen = Object.isFrozen(lastCommittedSnapshot)
      const itemsFrozen = Object.isFrozen(lastCommittedSnapshot.items)
      const firstItem = lastCommittedSnapshot.items[0]
      assert.ok(firstItem)
      const itemFrozen = Object.isFrozen(firstItem)
      assert.equal(snapshotFrozen, true)
      assert.equal(itemsFrozen, true)
      assert.equal(itemFrozen, true)
      const pushError = thrown(() => {
        const items = lastCommittedSnapshot.items as unknown as { name: string; price: number }[]
        items.push({ name: "mutated", price: 1 })
      })
      assert.ok(pushError instanceof TypeError)
      const assignError = thrown(() => {
        const writable = lastCommittedSnapshot as unknown as { total: number }
        writable.total = 99
      })
      assert.ok(assignError instanceof TypeError)
      const itemNameError = thrown(() => {
        const writableItem = firstItem as unknown as { name: string }
        writableItem.name = "mutated"
      })
      assert.ok(itemNameError instanceof TypeError)
      const queuedStatusAfter = await queued.status()
      assert.equal(queuedStatusAfter, "ready")
      const rowsWithQueued = rowCounts(databasePath)
      assert.deepEqual(rowsWithQueued, { instances: 1, messages: 2, readyMessages: 1, effects: 0 })

      // 3. An ordered getter query is a mailbox message that runs the queued message
      // first: the query sees both items, the queued message completes, and the next
      // snapshot shows both.
      const orderedItemCount = await cart.itemCount
      assert.equal(orderedItemCount, 2)
      const queuedStatusAfterOrdered = await queued.status()
      assert.equal(queuedStatusAfterOrdered, "completed")
      const snapshotAfterOrdered = await cart.snapshot()
      assert.deepEqual(snapshotAfterOrdered, {
        items: [
          { name: "book", price: 12 },
          { name: "pen", price: 3 },
        ],
        total: 15,
        itemCount: 2,
      })
      const drained = await runtime.testing.drain()
      assert.equal(drained, 0)

      // 4. A snapshot whose getter mutates state rejects with QueryMutatedState and
      // stores no instance row for that actor.
      const mutatingError = await rejection(() => MutatingCart.ref("m1").snapshot())
      assert.ok(mutatingError instanceof QueryMutatedState)
      assert.deepEqual(errorSummary(mutatingError), {
        name: "QueryMutatedState",
        message: "snapshot getters must not mutate actor state or stage work",
      })
      const mutatingInstances = instanceCount(databasePath, "MutatingCart")
      assert.equal(mutatingInstances, 0)

      // 5. A snapshot whose getter stages an effect rejects with QueryMutatedState and
      // stores no instance row for that actor and no effect row. The only messages
      // are the two adds and the completed ordered getter query.
      const stagingError = await rejection(() => StagingCart.ref("g1").snapshot())
      assert.ok(stagingError instanceof QueryMutatedState)
      assert.deepEqual(errorSummary(stagingError), {
        name: "QueryMutatedState",
        message: "snapshot getters must not mutate actor state or stage work",
      })
      const stagingInstances = instanceCount(databasePath, "StagingCart")
      const finalRows = rowCounts(databasePath)
      assert.equal(stagingInstances, 0)
      assert.deepEqual(finalRows, { instances: 1, messages: 3, readyMessages: 0, effects: 0 })

      summary = {
        newActor: {
          snapshot: snapshotView(newActorSnapshot),
          rows: newActorRows,
        },
        lastCommittedBeforeQueue: {
          committedAdd,
          queuedStatusBefore,
          snapshot: snapshotView(lastCommittedSnapshot),
          frozen: { snapshot: snapshotFrozen, items: itemsFrozen, item: itemFrozen },
          mutationErrors: {
            pushItem: errorSummary(pushError),
            assignTotal: errorSummary(assignError),
            assignItemName: errorSummary(itemNameError),
          },
          queuedStatusAfter,
          rows: rowsWithQueued,
        },
        orderedQuery: {
          itemCount: orderedItemCount,
          queuedStatus: queuedStatusAfterOrdered,
          snapshot: snapshotView(snapshotAfterOrdered),
          drained,
        },
        mutatingGetter: {
          error: errorSummary(mutatingError),
          instances: mutatingInstances,
        },
        stagingGetter: {
          error: errorSummary(stagingError),
          instances: stagingInstances,
          effects: finalRows.effects,
        },
      }
    } finally {
      await runtime.close()
    }
  } finally {
    await rm(directory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  return { ...summary, temporaryStateRemoved: true }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveSnapshotReads()
  console.log(JSON.stringify(summary, null, 2))
}
