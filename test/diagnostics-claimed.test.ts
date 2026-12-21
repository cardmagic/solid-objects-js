import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  increment(): void {
    this.count += 1
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("actor diagnostics claimed summary", () => {
  it("reports ready messages in mailbox and an empty claimed summary", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await Counter.ref("c1").send.increment()
    await Counter.ref("c1").send.increment()

    const summary = await Counter.ref("c1").diagnostics({ authorizationContext: "operator" })

    expect(summary.claimed).toEqual({
      sampled: 0,
      truncated: false,
      oldestAgeMilliseconds: null,
    })
    expect(summary.mailbox).toMatchObject({ sampled: 2, truncated: false })
  })

  it("reports claimed messages separately from the combined mailbox summary", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await Counter.ref("c1").send.increment()
    await Counter.ref("c1").send.increment()
    await registerWorker()
    const now = await databaseNow()
    await claimOldestMessage(now - 5_000)

    const summary = await Counter.ref("c1").diagnostics({ authorizationContext: "operator" })

    expect(summary.claimed).toMatchObject({ sampled: 1, truncated: false })
    expect(summary.claimed?.oldestAgeMilliseconds).toBeGreaterThanOrEqual(5_000)
    expect(summary.mailbox.sampled).toBe(2)
    expect(summary.mailbox.truncated).toBe(false)
  })

  it("bounds the claimed summary by the diagnostic limit", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await Counter.ref("c1").send.increment()
    await Counter.ref("c1").send.increment()
    await registerWorker()
    const now = await databaseNow()
    await claimOldestMessage(now - 5_000)
    await claimOldestMessage(now - 2_000)

    const summary = await Counter.ref("c1").diagnostics({
      authorizationContext: "operator",
      limit: 1,
    })

    expect(summary.claimed).toMatchObject({ sampled: 1, truncated: true })
    expect(summary.mailbox).toMatchObject({ sampled: 1, truncated: true })
  })

  it("returns an empty claimed summary for an actor that was never persisted", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    const summary = await Counter.ref("missing").diagnostics({ authorizationContext: "operator" })

    expect(summary.incarnation).toBeNull()
    expect(summary.claimed).toEqual({
      sampled: 0,
      truncated: false,
      oldestAgeMilliseconds: null,
    })
  })

  it("requires administration authorization before reading claimed messages", async () => {
    const authorizations: {
      action: string
      resource: string
      resourceId: string | undefined
      authorizationContext: unknown
    }[] = []
    runtime = configure({
      database: sqlite({ path: ":memory:" }),
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeAdministration: (input) => {
        authorizations.push({
          action: input.action,
          resource: input.resource,
          resourceId: input.resourceId,
          authorizationContext: input.authorizationContext,
        })
        return false
      },
    })
    await runtime.install()

    await expect(Counter.ref("c1").diagnostics()).rejects.toMatchObject({ name: "Unauthorized" })
    await expect(
      Counter.ref("c1").diagnostics({ authorizationContext: "other" }),
    ).rejects.toMatchObject({ name: "Unauthorized" })
    expect(authorizations).toEqual([
      {
        action: "inspect",
        resource: "actor_diagnostics",
        resourceId: JSON.stringify(["Counter", "c1"]),
        authorizationContext: undefined,
      },
      {
        action: "inspect",
        resource: "actor_diagnostics",
        resourceId: JSON.stringify(["Counter", "c1"]),
        authorizationContext: "other",
      },
    ])
  })
})

function configuredRuntime(): SolidObjectsRuntime {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: ({ authorizationContext }) => authorizationContext === "operator",
  })
  return runtime
}

function databaseNow(): Promise<number> {
  return runtime!.settings.database.connection((connection) => connection.nowMilliseconds())
}

async function registerWorker(): Promise<void> {
  const now = await databaseNow()
  await runtime!.settings.database.transaction((connection) =>
    connection.run(
      `INSERT INTO solid_objects_processes
         (id, kind, hostname, host_process_id, metadata, started_at_ms, heartbeat_at_ms, shutdown_state)
         VALUES ('holding-worker', 'worker', 'test-host', 1, '{}', ?, ?, 'running')`,
      [now, now],
    ),
  )
}

async function claimOldestMessage(claimedAtMilliseconds: number): Promise<void> {
  await runtime!.settings.database.transaction(async (connection) => {
    const row = await connection.get<{
      message_id: string
      instance_id: string
      sequence: number | bigint
    }>(
      `SELECT message_id, instance_id, sequence
       FROM solid_objects_ready_messages ORDER BY sequence LIMIT 1`,
    )
    if (!row) throw new Error("no ready message to claim")
    await connection.run(`DELETE FROM solid_objects_ready_messages WHERE message_id = ?`, [
      row.message_id,
    ])
    await connection.run(
      `INSERT INTO solid_objects_claimed_messages
         (message_id, instance_id, sequence, process_id, activation_token, activation_generation, claimed_at_ms)
         VALUES (?, ?, ?, 'holding-worker', 'token', 1, ?)`,
      [row.message_id, row.instance_id, row.sequence, claimedAtMilliseconds],
    )
  })
}
