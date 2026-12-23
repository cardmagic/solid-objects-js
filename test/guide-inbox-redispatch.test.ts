import { fork, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Account } from "../examples/guides/inbox-redispatch/account.js"
import {
  openInbox,
  pendingInboxRows,
  storeInboxRow,
} from "../examples/guides/inbox-redispatch/inbox.js"
import { inboxJob, inboxRuntime } from "../examples/guides/inbox-redispatch/inbox-runtime.js"
import { dispatchRow, redispatchPending } from "../examples/guides/inbox-redispatch/redispatch.js"
import { createRuntime, type SolidObjectsRuntime } from "../src/runtime.js"
import { sqlite } from "../src/database/sqlite.js"
import { IdempotencyConflict, MessagePruned } from "../src/errors.js"

const DAY = 24 * 60 * 60 * 1_000

let directory: string
let runtime: SolidObjectsRuntime
let inbox: DatabaseSync
const extraRuntimes: SolidObjectsRuntime[] = []
const children: ChildProcess[] = []

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "guide-inbox-"))
  runtime = inboxRuntime({ path: join(directory, "runtime.sqlite3") })
  inbox = openInbox({ path: join(directory, "inbox.sqlite3") })
  await runtime.install()
})

afterEach(async () => {
  for (const child of children.splice(0)) child.kill()
  for (const extra of extraRuntimes.splice(0)) await extra.close()
  inbox.close()
  await runtime.close()
  await rm(directory, { recursive: true, force: true })
})

type StoredMessage = { idempotency_key: string; actor_id: string; arguments: string }

async function storedMessages(target: SolidObjectsRuntime = runtime): Promise<StoredMessage[]> {
  return target.settings.database.connection((connection) =>
    connection.all<StoredMessage>(
      `SELECT idempotency_key, actor_id, arguments FROM ${target.repository.table("messages")}
       ORDER BY idempotency_key`,
    ),
  )
}

async function account(
  actorId: string,
  target: SolidObjectsRuntime = runtime,
): Promise<{ balanceCents: number; credits: number }> {
  await target.testing.drain({ roles: ["actors"] })
  return target.ref(Account, actorId).snapshot({ authorizationContext: inboxJob })
}

function dispatchedRows(): number {
  const row = inbox
    .prepare("SELECT COUNT(*) AS count FROM inbox_rows WHERE dispatched_at IS NOT NULL")
    .get()
  return Number(row?.count)
}

function startProcess(): ChildProcess {
  const child = fork(
    fileURLToPath(new URL("./fixtures/inbox-redispatch-process.ts", import.meta.url)),
    {
      execArgv: [
        "--experimental-transform-types",
        "--disable-warning=ExperimentalWarning",
        "--import",
        fileURLToPath(new URL("./support/register-source-hooks.mjs", import.meta.url)),
      ],
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  )
  children.push(child)
  return child
}

async function nextMessage(
  child: ChildProcess,
): Promise<{ event: string; marked?: number; ids?: number[] }> {
  const [message] = await once(child, "message", { signal: AbortSignal.timeout(20_000) })
  return message as { event: string; marked?: number; ids?: number[] }
}

describe("the inbox recipe", () => {
  it("delivers rows that were stored before a crash and never dispatched", async () => {
    storeInboxRow({ database: inbox, actorId: "acct-1", item: { amountCents: 500 } })
    storeInboxRow({ database: inbox, actorId: "acct-1", item: { amountCents: 250 } })
    storeInboxRow({ database: inbox, actorId: "acct-2", item: { amountCents: 100 } })
    expect(await storedMessages()).toEqual([])

    expect(await redispatchPending({ runtime, database: inbox, batchSize: 2 })).toBe(3)

    expect(await storedMessages()).toEqual([
      { idempotency_key: "inbox:1", actor_id: "acct-1", arguments: '{"amountCents":500}' },
      { idempotency_key: "inbox:2", actor_id: "acct-1", arguments: '{"amountCents":250}' },
      { idempotency_key: "inbox:3", actor_id: "acct-2", arguments: '{"amountCents":100}' },
    ])
    expect(pendingInboxRows({ database: inbox, limit: 10 })).toEqual([])
    expect(await account("acct-1")).toMatchObject({ balanceCents: 750, credits: 2 })
    expect(await account("acct-2")).toMatchObject({ balanceCents: 100, credits: 1 })
  })

  it("applies a row once when the crash came after the dispatch and before the mark", async () => {
    storeInboxRow({ database: inbox, actorId: "acct-1", item: { amountCents: 500 } })
    const [row] = pendingInboxRows({ database: inbox, limit: 1 })
    await dispatchRow({ runtime, row: row! })
    expect(dispatchedRows()).toBe(0)

    expect(await redispatchPending({ runtime, database: inbox })).toBe(1)

    expect(dispatchedRows()).toBe(1)
    expect(await storedMessages()).toHaveLength(1)
    expect(await account("acct-1")).toMatchObject({ balanceCents: 500, credits: 1 })
  })

  it("sends nothing when it runs twice in a row", async () => {
    storeInboxRow({ database: inbox, actorId: "acct-1", item: { amountCents: 500 } })

    expect(await redispatchPending({ runtime, database: inbox })).toBe(1)
    expect(await redispatchPending({ runtime, database: inbox })).toBe(0)

    expect(await storedMessages()).toHaveLength(1)
    expect(await account("acct-1")).toMatchObject({ credits: 1 })
  })

  it("sends one message per row when two processes dispatch the same pending rows", async () => {
    for (let index = 1; index <= 6; index += 1) {
      storeInboxRow({
        database: inbox,
        actorId: `acct-${index % 2}`,
        item: { amountCents: 100 },
      })
    }
    const instructions = {
      runtimePath: join(directory, "runtime.sqlite3"),
      inboxPath: join(directory, "inbox.sqlite3"),
    }
    const first = startProcess()
    const second = startProcess()
    const ready = [nextMessage(first), nextMessage(second)]
    first.send(instructions)
    second.send(instructions)
    await Promise.all(ready)

    const read = [nextMessage(first), nextMessage(second)]
    first.send("read")
    second.send("read")
    const [firstRead, secondRead] = await Promise.all(read)
    expect(firstRead?.ids).toEqual([1, 2, 3, 4, 5, 6])
    expect(secondRead?.ids).toEqual([1, 2, 3, 4, 5, 6])

    const done = [nextMessage(first), nextMessage(second)]
    first.send("dispatch")
    second.send("dispatch")
    const results = await Promise.all(done)

    expect(results.reduce((total, result) => total + (result.marked ?? 0), 0)).toBe(6)
    expect(await storedMessages()).toHaveLength(6)
    expect(await account("acct-0")).toMatchObject({ balanceCents: 300, credits: 3 })
    expect(await account("acct-1")).toMatchObject({ balanceCents: 300, credits: 3 })
  }, 30_000)
})

describe("the idempotency rule", () => {
  it("returns the same message for the same operation and arguments", async () => {
    const send = runtime
      .ref(Account, "acct-1")
      .send.with({ authorizationContext: inboxJob, idempotencyKey: "inbox:1" })

    const first = await send.credit({ amountCents: 500 })
    const second = await send.credit({ amountCents: 500 })

    expect(second.id).toBe(first.id)
    expect(await storedMessages()).toHaveLength(1)
  })

  it("throws IdempotencyConflict for the same key with different arguments", async () => {
    const send = runtime
      .ref(Account, "acct-1")
      .send.with({ authorizationContext: inboxJob, idempotencyKey: "inbox:1" })
    await send.credit({ amountCents: 500 })

    await expect(send.credit({ amountCents: 501 })).rejects.toBeInstanceOf(IdempotencyConflict)
    expect(await storedMessages()).toHaveLength(1)
  })
})

describe("the idempotency window", () => {
  async function windowRuntime(): Promise<SolidObjectsRuntime> {
    const windowed = createRuntime({
      database: sqlite({ path: join(directory, "window.sqlite3") }),
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeAdministration: () => true,
    })
    windowed.register(Account)
    await windowed.install()
    extraRuntimes.push(windowed)
    return windowed
  }

  it("applies a repeated key again after retention pruned its message", async () => {
    const windowed = await windowRuntime()
    const reference = windowed.ref(Account, "acct-1")
    const first = await reference.send.with({ idempotencyKey: "inbox:1" }).credit({
      amountCents: 500,
    })
    await windowed.testing.drain({ roles: ["actors"] })
    await windowed.settings.database.connection((connection) =>
      connection.run(
        `UPDATE ${windowed.repository.table("messages")} SET completed_at_ms = ? WHERE id = ?`,
        [Date.now() - 31 * DAY, first.id],
      ),
    )

    await windowed.retention.prune({ target: "messages" })
    await expect(reference.findBy({ idempotencyKey: "inbox:1" })).rejects.toBeInstanceOf(
      MessagePruned,
    )
    await reference.send.with({ idempotencyKey: "inbox:1" }).credit({ amountCents: 500 })

    expect(await account("acct-1", windowed)).toMatchObject({ balanceCents: 1_000, credits: 2 })
  })
})
