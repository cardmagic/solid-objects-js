import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { Actor, ActorDestroyed, Unauthorized, configure } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

const REMINDER_DELAY_MILLISECONDS = 60 * 60 * 1000

export class Cart extends Actor {
  static override readonly actorType = "Cart"

  items: string[] = []

  add({ item }: { item: string }): number {
    this.items.push(item)
    return this.items.length
  }

  hold(): void {
    this.schedule({
      at: new Date(Date.now() + REMINDER_DELAY_MILLISECONDS),
      key: "release",
    }).release()
  }

  release(): void {
    this.items = []
  }
}

export interface RowCounts {
  instances: number
  messages: number
  reminders: number
}

export interface ErrorSummary {
  name: string
  message: string
}

export interface DestroyAndReincarnationSummary {
  beforeDestroy: {
    addReturns: number[]
    items: string[]
    revision: string
    queuedStatus: string
    rows: RowCounts
  }
  destroy: {
    firstReturned: boolean
    repeatedReturned: boolean
    rowsAfter: RowCounts
  }
  queuedMessageAfterDestroy: {
    statusError: ErrorSummary
  }
  snapshotAfterDestroy: {
    items: string[]
    instanceId: string
    revision: string
    rowsAfterSnapshot: RowCounts
    drained: number
  }
  reincarnation: {
    addReturned: number
    items: string[]
    revision: string
    newInstanceId: boolean
    rows: RowCounts
  }
  waitingCaller: {
    statusBeforeDestroy: string
    destroyReturned: boolean
    waitError: ErrorSummary
  }
  deniedDestroy: {
    error: ErrorSummary
    itemsBefore: string[]
    itemsAfter: string[]
    revisionBefore: string
    revisionAfter: string
    stateUnchanged: boolean
  }
  temporaryStateRemoved: boolean
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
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
      reminders: countRows(database, "solid_objects_reminders"),
    }
  } finally {
    database.close()
  }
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

export async function proveDestroyAndReincarnation(): Promise<DestroyAndReincarnationSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-destroy-and-reincarnation-"))
  const databasePath = join(directory, "state.sqlite3")
  let allowDestroy = true
  let blockNextMessageAuthorization = false
  const barrier = deferred()
  const barrierReached = deferred()

  const runtime = configure({
    database: sqlite({ path: databasePath }),
    authorizeMessage: async () => {
      if (blockNextMessageAuthorization) {
        blockNextMessageAuthorization = false
        barrierReached.resolve()
        await barrier.promise
      }
      return true
    },
    // Local demo only: these callbacks allow every call except the scripted denials
    // below, so replace them before the app accepts actor IDs from a caller.
    authorizeQuery: () => true,
    authorizeDestroy: () => allowDestroy,
  })
  runtime.register(Cart)

  let summary: Omit<DestroyAndReincarnationSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()

    // 1. Two adds, a scheduled reminder, and a queued async add leave one incarnation
    // with four message rows, one reminder row, and the queued message still ready.
    const cart = Cart.ref("a")
    const firstAdd = await cart.add({ item: "book" })
    const secondAdd = await cart.add({ item: "pen" })
    assert.equal(firstAdd, 1)
    assert.equal(secondAdd, 2)
    await cart.hold()
    const queued = await cart.send.add({ item: "later" })
    const beforeDestroySnapshot = await runtime.snapshotWithIncarnation(cart)
    assert.deepEqual([...beforeDestroySnapshot.snapshot.items], ["book", "pen"])
    assert.equal(beforeDestroySnapshot.revision, "3")
    const queuedStatusBeforeDestroy = await queued.status()
    assert.equal(queuedStatusBeforeDestroy, "ready")
    const rowsBeforeDestroy = rowCounts(databasePath)
    assert.deepEqual(rowsBeforeDestroy, { instances: 1, messages: 4, reminders: 1 })

    // 2. destroy() deletes the incarnation and every owned row; repeating it returns false.
    const firstDestroy = await cart.destroy()
    assert.equal(firstDestroy, true)
    const repeatedDestroy = await cart.destroy()
    assert.equal(repeatedDestroy, false)
    const rowsAfterDestroy = rowCounts(databasePath)
    assert.deepEqual(rowsAfterDestroy, { instances: 0, messages: 0, reminders: 0 })

    // 3. The queued message row is gone, so its status is unauthorized; a snapshot
    // returns the initial state without creating rows, and nothing is left to drain.
    const queuedStatusError = await rejection(() => queued.status())
    assert.ok(queuedStatusError instanceof Unauthorized)
    assert.deepEqual(errorSummary(queuedStatusError), {
      name: "Unauthorized",
      message: "message result is not authorized",
    })
    const snapshotAfterDestroy = await runtime.snapshotWithIncarnation(cart)
    assert.deepEqual([...snapshotAfterDestroy.snapshot.items], [])
    assert.equal(snapshotAfterDestroy.instanceId, "0")
    assert.equal(snapshotAfterDestroy.revision, "0")
    const rowsAfterSnapshot = rowCounts(databasePath)
    assert.deepEqual(rowsAfterSnapshot, { instances: 0, messages: 0, reminders: 0 })
    const drainedAfterDestroy = await runtime.testing.drain()
    assert.equal(drainedAfterDestroy, 0)

    // 4. A later message to the same actor type and ID creates a new incarnation:
    // revision 1, fresh state, a new instance ID, and no reminder from the old one.
    const reincarnatedAdd = await cart.add({ item: "fresh" })
    assert.equal(reincarnatedAdd, 1)
    const reincarnationSnapshot = await runtime.snapshotWithIncarnation(cart)
    assert.deepEqual([...reincarnationSnapshot.snapshot.items], ["fresh"])
    assert.equal(reincarnationSnapshot.revision, "1")
    const newInstanceId =
      reincarnationSnapshot.instanceId !== beforeDestroySnapshot.instanceId &&
      reincarnationSnapshot.instanceId !== "0"
    assert.equal(newInstanceId, true)
    const rowsAfterReincarnation = rowCounts(databasePath)
    assert.deepEqual(rowsAfterReincarnation, { instances: 1, messages: 1, reminders: 0 })

    // 5. A waiter whose authorization started before destruction holds on a promise
    // barrier; after the actor is destroyed it resumes, finds the message gone, and
    // rejects with ActorDestroyed.
    const waiting = Cart.ref("w")
    await waiting.add({ item: "a" })
    const pending = await waiting.send.add({ item: "b" })
    assert.equal(await pending.status(), "ready")
    blockNextMessageAuthorization = true
    const waitPromise = pending.wait({ timeoutMilliseconds: 3000 })
    await barrierReached.promise
    const statusWhileWaiting = await pending.status()
    assert.equal(statusWhileWaiting, "ready")
    const destroyWhileWaiting = await waiting.destroy()
    assert.equal(destroyWhileWaiting, true)
    barrier.resolve()
    const waitError = await rejection(() => waitPromise)
    assert.ok(waitError instanceof ActorDestroyed)
    assert.deepEqual(errorSummary(waitError), {
      name: "ActorDestroyed",
      message: "actor was destroyed while waiting for its result",
    })

    // 6. When destruction is not authorized, destroy() rejects with Unauthorized and
    // the actor keeps its committed state.
    const denied = Cart.ref("denied")
    await denied.add({ item: "kept" })
    const deniedBefore = await runtime.snapshotWithIncarnation(denied)
    assert.deepEqual([...deniedBefore.snapshot.items], ["kept"])
    assert.equal(deniedBefore.revision, "1")
    allowDestroy = false
    const deniedError = await rejection(() => denied.destroy())
    assert.ok(deniedError instanceof Unauthorized)
    assert.ok(deniedError.message.startsWith("actor destruction is not authorized"))
    assert.match(deniedError.message, /authorizeDestroy/)
    assert.match(deniedError.message, /authorization denies by default/)
    assert.deepEqual(errorSummary(deniedError), {
      name: "Unauthorized",
      message:
        "actor destruction is not authorized: authorizeDestroy returned false; authorization denies by default, so set authorizeDestroy in configure()",
    })
    allowDestroy = true
    const deniedAfter = await runtime.snapshotWithIncarnation(denied)
    const itemsAfter = [...deniedAfter.snapshot.items]
    assert.deepEqual(itemsAfter, ["kept"])
    const revisionAfter = deniedAfter.revision
    assert.equal(revisionAfter, "1")
    const stateUnchanged =
      revisionAfter === deniedBefore.revision &&
      isDeepStrictEqual(deniedAfter.snapshot, deniedBefore.snapshot)
    assert.equal(stateUnchanged, true)

    summary = {
      beforeDestroy: {
        addReturns: [firstAdd, secondAdd],
        items: [...beforeDestroySnapshot.snapshot.items],
        revision: beforeDestroySnapshot.revision,
        queuedStatus: queuedStatusBeforeDestroy,
        rows: rowsBeforeDestroy,
      },
      destroy: {
        firstReturned: firstDestroy,
        repeatedReturned: repeatedDestroy,
        rowsAfter: rowsAfterDestroy,
      },
      queuedMessageAfterDestroy: {
        statusError: errorSummary(queuedStatusError),
      },
      snapshotAfterDestroy: {
        items: [...snapshotAfterDestroy.snapshot.items],
        instanceId: snapshotAfterDestroy.instanceId,
        revision: snapshotAfterDestroy.revision,
        rowsAfterSnapshot,
        drained: drainedAfterDestroy,
      },
      reincarnation: {
        addReturned: reincarnatedAdd,
        items: [...reincarnationSnapshot.snapshot.items],
        revision: reincarnationSnapshot.revision,
        newInstanceId,
        rows: rowsAfterReincarnation,
      },
      waitingCaller: {
        statusBeforeDestroy: statusWhileWaiting,
        destroyReturned: destroyWhileWaiting,
        waitError: errorSummary(waitError),
      },
      deniedDestroy: {
        error: errorSummary(deniedError),
        itemsBefore: [...deniedBefore.snapshot.items],
        itemsAfter,
        revisionBefore: deniedBefore.revision,
        revisionAfter,
        stateUnchanged,
      },
    }
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  return { ...summary, temporaryStateRemoved: true }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveDestroyAndReincarnation()
  console.log(JSON.stringify(summary, null, 2))
}
