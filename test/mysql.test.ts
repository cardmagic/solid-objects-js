import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { mysql, mysqlSql, type MySQLDatabase } from "../src/database/mysql.js"
import { configure, createRuntime, type SolidObjectsRuntime } from "../src/runtime.js"
import { receiveTransmitEnvelope, registerTransmit } from "../src/transmit.js"
import { SyncInsideTransaction, SyncTimeout } from "../src/errors.js"
import { DatabaseDeadlineExceeded } from "../src/errors.js"
import { withDatabaseDeadline } from "../src/database/deadline.js"
import type { JsonObject } from "../src/types.js"
import { createDashboard } from "../src/web/index.js"
import { mysqlCheckClauseAllowsSkip, SCHEMA_VERSIONS } from "../src/schema.js"
import type { DatabaseConnection } from "../src/database/types.js"
import { captureAttempt, PausingClaimDatabase } from "./support/pausing-claim-database.js"
import { controlledDatabaseClock, deferred, delay } from "./support/fenced-commit.js"
import {
  registerReconciliationReads,
  verifyReconciliationReads,
} from "./support/reconciliation-reads.js"
import { registerSettledErrors, verifySettledErrors } from "./support/settled-errors.js"

const connectionString = process.env.SOLID_OBJECTS_DATABASE_URL
class TransmitProofCounter extends Actor {
  static override readonly actorType = "TransmitProofCounter"

  count = 0
  applied: number[] = []

  increment({ amount = 1 }: { amount?: number } = {}): number {
    this.count += amount
    this.applied = [...this.applied, amount]
    this.transmit().increment({ amount })
    return this.count
  }
}

const describeMySQL = connectionString?.startsWith("mysql:") ? describe : describe.skip
const quietLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

class MySQLWorkflow extends Actor {
  static override readonly actorType = "MySQLWorkflow"
  static activations = 0
  count = 0
  effectResult: string | null = null
  reminderResult: string | null = null
  #activation = 0

  protected override onActivate(): void {
    this.#activation = ++MySQLWorkflow.activations
  }

  increment(): void {
    this.count += 1
  }

  identity(): { activation: number; count: number } {
    return { activation: this.#activation, count: this.count }
  }

  start(): void {
    this.count += 1
    this.emit("echo", { arguments: { value: "effect" }, onSuccess: "effectSucceeded" })
    this.schedule({ at: new Date(0) }).reminderFired({ value: "reminder" })
  }

  effectSucceeded({ result }: { result: string }): void {
    this.effectResult = result
  }

  reminderFired({ value }: { value: string }): void {
    this.reminderResult = value
  }

  override observables(): Record<string, unknown> {
    return {
      count: this.count,
      effectResult: this.effectResult,
      reminderResult: this.reminderResult,
    }
  }
}

class MySQLMigratingActor extends Actor {
  static override readonly actorType = "MySQLMigratingActor"
  static override readonly stateVersion = 2
  static migrationFails = true
  static override readonly migrations = [
    {
      from: 1,
      to: 2,
      migrate: (state: JsonObject): JsonObject => {
        if (MySQLMigratingActor.migrationFails) throw new Error("broken migration")
        return state
      },
    },
  ]

  count = 0

  increment(): number {
    this.count += 1
    return this.count
  }
}

class MySQLFencedCommitActor extends Actor {
  static override readonly actorType = "MySQLFencedCommitActor"

  count = 0

  increment(): number {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
    this.count += 1
    this.commitAction("pause_fenced_commit")
    return this.count
  }
}

let runtime: SolidObjectsRuntime | undefined
let database: MySQLDatabase | undefined

afterEach(async () => {
  try {
    await runtime?.testing.reset()
  } finally {
    await runtime?.close()
    await database?.close()
    runtime = undefined
    database = undefined
    MySQLWorkflow.activations = 0
    MySQLMigratingActor.migrationFails = true
  }
})

describe("MySQL SQL compatibility", () => {
  it("translates portable conflict clauses", () => {
    expect(mysqlSql("INSERT INTO records(id) VALUES (?) ON CONFLICT(id) DO NOTHING")).toBe(
      "INSERT IGNORE INTO records(id) VALUES (?)",
    )
    expect(
      mysqlSql(
        "INSERT INTO records(id, value) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value",
      ),
    ).toBe(
      "INSERT INTO records(id, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
    )
  })

  it("recognizes a MySQL missed policy CHECK clause that allows skip", () => {
    for (const clause of [
      "(`missed_policy` in (_utf8mb4\\'latest\\',_utf8mb4\\'all\\',_utf8mb4\\'skip\\'))",
      "(`missed_policy` in (_utf8mb4'latest',_utf8mb4'all',_utf8mb4'skip'))",
      "(`missed_policy` in (_utf8mb3'latest',_utf8mb3'all',_utf8mb3'skip'))",
      "missed_policy IN ('latest', 'all', 'skip')",
    ]) {
      expect(mysqlCheckClauseAllowsSkip(clause)).toBe(true)
    }
    for (const clause of [
      "(`missed_policy` in (_utf8mb4\\'latest\\',_utf8mb4\\'all\\'))",
      "(`missed_policy` in (_utf8mb4'latest',_utf8mb4'all',_utf8mb4'skipped'))",
      "(`status` in (_utf8mb4\\'scheduled\\',_utf8mb4\\'skip\\'))",
      "missed_policy IN ('latest', 'all')",
    ]) {
      expect(mysqlCheckClauseAllowsSkip(clause)).toBe(false)
    }
  })

  it("rejects invalid pool configuration before connecting", () => {
    expect(() => mysql({ connectionString: "" })).toThrow("must not be empty")
    expect(() =>
      mysql({ connectionString: "mysql://localhost/example", maximumConnections: 0 }),
    ).toThrow("must be a positive safe integer")
  })
})

describeMySQL("MySQL adapter", () => {
  it("creates one instance when nested callers race to enqueue to a new actor", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    database = mysql({ connectionString, maximumConnections: 16 })
    runtime = configure({
      database,
      tableNamePrefix: "mysql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      logger: quietLogger,
    })
    runtime.register(MySQLWorkflow)
    await runtime.install()
    const repository = runtime.repository
    const actorId = `create-race-${crypto.randomUUID()}`

    const outcomes = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        database!
          .transaction((connection) =>
            repository.enqueueInTransaction(connection, {
              actorType: MySQLWorkflow.actorType,
              actorId,
              operation: "increment",
              deliveryMode: "async",
              arguments: {},
              idempotencyKey: `race-${index}`,
            }),
          )
          .then((message) => ({ sequence: Number(message.sequence) }))
          .catch((error: { code?: string }) => ({ code: error.code ?? String(error) })),
      ),
    )

    const failures = outcomes.filter((outcome) => "code" in outcome)
    expect(failures).toEqual([])
    const sequences = outcomes.flatMap((outcome) =>
      "sequence" in outcome ? [outcome.sequence] : [],
    )
    expect(sequences.slice().sort((left, right) => left - right)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    const instance = await repository.findInstanceByIdentity(MySQLWorkflow.actorType, actorId)
    expect(instance).toBeDefined()
  }, 60_000)

  it("keeps a fenced commit exclusive after its lease expires", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    database = mysql({ connectionString, maximumConnections: 5 })
    const clock = controlledDatabaseClock(database)
    runtime = configure({
      database: clock.database,
      tableNamePrefix: "mysql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      leaseDurationMilliseconds: 100,
      leaseRenewalIntervalMilliseconds: 20,
      logger: quietLogger,
    })
    runtime.register(MySQLFencedCommitActor)
    const commitStarted = deferred()
    const releaseCommit = deferred()
    runtime.registerCommitAction("pause_fenced_commit", async () => {
      commitStarted.resolve()
      await releaseCommit.promise
    })
    await runtime.install()
    const actorId = `fenced-${crypto.randomUUID()}`
    const message = await MySQLFencedCommitActor.ref(actorId).send.increment()
    const firstWorker = runtime.worker()
    const firstRun = firstWorker.runOnce()
    await commitStarted.promise
    try {
      clock.advanceMilliseconds(101)
      await runtime.repository.registerProcess("replacement-worker", "worker")
      const replacementClaim = runtime.repository.claim("replacement-worker")
      const replacementBeforeRelease = await Promise.race([
        replacementClaim.then(() => "settled" as const),
        delay(50).then(() => "pending" as const),
      ])
      releaseCommit.resolve()

      const [firstResult, replacement] = await Promise.all([firstRun, replacementClaim])
      await firstWorker.stop()

      expect(replacementBeforeRelease).toBe("pending")
      expect(firstResult).toBe(1)
      expect(replacement).toBeUndefined()
      await expect(message.result()).resolves.toBe(1)
    } finally {
      releaseCommit.resolve()
    }
  }, 15_000)

  it("does not requeue a commit after process cleanup waits for it", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    database = mysql({ connectionString, maximumConnections: 5 })
    runtime = configure({
      database,
      tableNamePrefix: "mysql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      logger: quietLogger,
    })
    runtime.register(MySQLFencedCommitActor)
    const commitStarted = deferred()
    const releaseCommit = deferred()
    runtime.registerCommitAction("pause_fenced_commit", async () => {
      commitStarted.resolve()
      await releaseCommit.promise
    })
    await runtime.install()
    const message = await MySQLFencedCommitActor.ref(
      `process-cleanup-${crypto.randomUUID()}`,
    ).send.increment()
    const firstWorker = runtime.worker()
    const firstRun = firstWorker.runOnce()
    await commitStarted.promise
    try {
      const processCleanup = runtime.repository.stopProcess(firstWorker.processId)
      const cleanupBeforeRelease = await Promise.race([
        processCleanup.then(() => "settled" as const),
        delay(50).then(() => "pending" as const),
      ])
      releaseCommit.resolve()

      const [firstResult] = await Promise.all([firstRun, processCleanup])
      const ready = await database.connection((connection) =>
        connection.get<{ found: number | bigint }>(
          `SELECT 1 AS found FROM ${runtime?.repository.table("ready_messages")}
           WHERE message_id = ?`,
          [message.id],
        ),
      )
      await firstWorker.stop()

      expect(cleanupBeforeRelease).toBe("pending")
      expect(firstResult).toBe(1)
      expect(ready).toBeUndefined()
      await expect(message.result()).resolves.toBe(1)
    } finally {
      releaseCommit.resolve()
    }
  }, 15_000)

  it("lets concurrent effect claimants skip locked work", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    database = mysql({ connectionString, maximumConnections: 5 })
    const pausingDatabase = new PausingClaimDatabase({ database, table: "effects" })
    runtime = configure({
      database: pausingDatabase,
      tableNamePrefix: "mysql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      logger: quietLogger,
    })
    runtime.register(MySQLWorkflow)
    await runtime.install()
    await MySQLWorkflow.ref(`first-${crypto.randomUUID()}`).start()
    await MySQLWorkflow.ref(`second-${crypto.randomUUID()}`).start()
    await runtime.repository.registerProcess("first-effect-worker", "effect_worker")
    await runtime.repository.registerProcess("second-effect-worker", "effect_worker")

    const firstClaim = runtime.repository.claimEffect("first-effect-worker")
    await pausingDatabase.waitUntilClaimLocked()
    const secondAttempt = await captureAttempt(
      withDatabaseDeadline({ timeoutMilliseconds: 1_000 }, () =>
        runtime!.repository.claimEffect("second-effect-worker"),
      ),
    )
    pausingDatabase.resume()
    const first = await firstClaim
    if ("error" in secondAttempt) throw secondAttempt.error
    const second = secondAttempt.value

    expect(first).toBeDefined()
    expect(second).toBeDefined()
    expect(second?.id).not.toBe(first?.id)
  })

  it("does not hide reminder work across concurrent recovery probes", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    database = mysql({ connectionString, maximumConnections: 5 })
    const pausingDatabase = new PausingClaimDatabase({
      database,
      table: "reminders",
      pollingQueriesBeforePause: 2,
    })
    runtime = configure({
      database: pausingDatabase,
      tableNamePrefix: "mysql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      logger: quietLogger,
    })
    runtime.register(MySQLWorkflow)
    await runtime.install()
    await MySQLWorkflow.ref(`first-${crypto.randomUUID()}`).start()
    await MySQLWorkflow.ref(`second-${crypto.randomUUID()}`).start()
    await runtime.repository.registerProcess("first-reminder-worker", "reminder_worker")
    await runtime.repository.registerProcess("second-reminder-worker", "reminder_worker")
    const reminders = await runtime.settings.database.connection((connection) =>
      connection.all<{ id: string }>(
        `SELECT id FROM ${runtime?.repository.table("reminders")}
         WHERE status = 'scheduled' ORDER BY id`,
      ),
    )
    expect(reminders).toHaveLength(2)
    const [staleReminder, availableReminder] = reminders
    if (!staleReminder || !availableReminder) throw new Error("expected two reminders")
    await runtime.settings.database.connection(async (connection) => {
      await connection.run(
        `UPDATE ${runtime?.repository.table("reminders")}
         SET claimed_by = 'missing-reminder-worker', claimed_at_ms = 0, run_at_ms = 0
         WHERE id = ?`,
        [staleReminder.id],
      )
      await connection.run(
        `UPDATE ${runtime?.repository.table("reminders")} SET run_at_ms = 1 WHERE id = ?`,
        [availableReminder.id],
      )
    })

    const firstClaim = runtime.repository.claimReminder("first-reminder-worker")
    await pausingDatabase.waitUntilClaimLocked()
    const secondAttempt = await captureAttempt(
      withDatabaseDeadline({ timeoutMilliseconds: 1_000 }, () =>
        runtime!.repository.claimReminder("second-reminder-worker"),
      ),
    )
    pausingDatabase.resume()
    const first = await firstClaim
    if ("error" in secondAttempt) throw secondAttempt.error
    const second = secondAttempt.value

    expect(first?.id).toBe(staleReminder.id)
    expect(second?.id).toBe(availableReminder.id)
  })

  it("does not hide broadcast work across concurrent recovery probes", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    database = mysql({ connectionString, maximumConnections: 5 })
    const pausingDatabase = new PausingClaimDatabase({
      database,
      table: "broadcasts",
      pollingQueriesBeforePause: 2,
    })
    runtime = configure({
      database: pausingDatabase,
      tableNamePrefix: "mysql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      broadcast: async () => {},
      logger: quietLogger,
    })
    runtime.register(MySQLWorkflow)
    await runtime.install()
    await MySQLWorkflow.ref(`first-${crypto.randomUUID()}`).start()
    await MySQLWorkflow.ref(`second-${crypto.randomUUID()}`).start()
    await runtime.repository.registerProcess("first-broadcast-worker", "broadcast_worker")
    await runtime.repository.registerProcess("second-broadcast-worker", "broadcast_worker")
    const broadcasts = await runtime.settings.database.connection((connection) =>
      connection.all<{ id: string }>(
        `SELECT id FROM ${runtime?.repository.table("broadcasts")} ORDER BY id`,
      ),
    )
    const [staleBroadcast, pendingBroadcast] = broadcasts
    if (!staleBroadcast || !pendingBroadcast) throw new Error("expected two broadcasts")
    await runtime.settings.database.connection(async (connection) => {
      await connection.run(
        `UPDATE ${runtime?.repository.table("broadcasts")}
         SET status = 'processing', claimed_by = 'missing-broadcast-worker',
             attempt_count = 1, available_at_ms = 0
         WHERE id = ?`,
        [staleBroadcast.id],
      )
      await connection.run(
        `UPDATE ${runtime?.repository.table("broadcasts")} SET available_at_ms = 1 WHERE id = ?`,
        [pendingBroadcast.id],
      )
    })

    const firstClaim = runtime.repository.claimBroadcast("first-broadcast-worker")
    await pausingDatabase.waitUntilClaimLocked()
    const secondAttempt = await captureAttempt(
      withDatabaseDeadline({ timeoutMilliseconds: 1_000 }, () =>
        runtime!.repository.claimBroadcast("second-broadcast-worker"),
      ),
    )
    pausingDatabase.resume()
    const first = await firstClaim
    if ("error" in secondAttempt) throw secondAttempt.error
    const second = secondAttempt.value

    expect(first?.id).toBe(staleBroadcast.id)
    expect(second?.id).toBe(pendingBroadcast.id)
  })

  it("stages, drains, and ingests transmit envelopes on MySQL", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    const localDatabase = mysql({ connectionString, maximumConnections: 5 })
    const serverDatabase = mysql({ connectionString, maximumConnections: 5 })
    const settings = {
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      pollingIntervalMilliseconds: 1,
      syncPollingIntervalMilliseconds: 1,
      maxAttempts: 8,
      retryDelayMilliseconds: () => 0,
      logger: quietLogger,
    }
    const local = createRuntime({
      database: localDatabase,
      tableNamePrefix: "transmit_local_",
      ...settings,
    })
    const server = createRuntime({
      database: serverDatabase,
      tableNamePrefix: "transmit_server_",
      ...settings,
    })
    try {
      let failuresRemaining = 1
      registerTransmit({
        runtime: local,
        deliver: async (envelope) => {
          if (failuresRemaining > 0) {
            failuresRemaining -= 1
            throw new Error("network down")
          }
          await receiveTransmitEnvelope({ runtime: server, envelope })
          await receiveTransmitEnvelope({ runtime: server, envelope })
        },
      })
      server.register(TransmitProofCounter)
      await local.install()
      await server.install()

      const actorId = `proof-${crypto.randomUUID()}`
      const counter = local.ref(TransmitProofCounter, actorId)
      await counter.increment({ amount: 1 })
      await counter.increment({ amount: 2 })
      await local.testing.drain({ roles: ["actors", "effects"], maxPasses: 20 })
      await server.testing.drain({ roles: ["actors"] })

      await expect(server.ref(TransmitProofCounter, actorId).snapshot()).resolves.toEqual({
        count: 3,
        applied: [1, 2],
      })
    } finally {
      await local.testing.reset()
      await server.testing.reset()
      await local.close()
      await server.close()
      await localDatabase.close()
      await serverDatabase.close()
    }
  }, 30_000)

  it("enforces deadlines without leaking session settings", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    database = mysql({ connectionString, maximumConnections: 1 })
    const initial = await mysqlTimeoutSettings(database)

    await withDatabaseDeadline({ timeoutMilliseconds: 2_000 }, () =>
      database!.transaction((connection) => connection.get("SELECT 1")),
    )
    await expect(mysqlTimeoutSettings(database)).resolves.toEqual(initial)

    const startedAt = performance.now()
    await expect(
      withDatabaseDeadline({ timeoutMilliseconds: 50 }, () =>
        database!.connection((connection) => connection.get("SELECT SLEEP(1)")),
      ),
    ).rejects.toBeInstanceOf(DatabaseDeadlineExceeded)
    expect(performance.now() - startedAt).toBeLessThan(500)
    await expect(
      database.connection((connection) => connection.get("SELECT 1 AS value")),
    ).resolves.toEqual({ value: "1" })
  })

  it("runs mailbox, outbox, reconciliation, retention, and doctor workflows", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    database = mysql({ connectionString, maximumConnections: 10 })
    runtime = configure({
      database,
      tableNamePrefix: "mysql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      authorizeAdministration: () => true,
      authorizeSubscription: () => true,
      pollingIntervalMilliseconds: 1,
      syncPollingIntervalMilliseconds: 1,
      messageRetentionMilliseconds: 1,
    })
    runtime.register(MySQLWorkflow)
    runtime.registerEffect("echo", async ({ value }) => value)
    await runtime.install()
    await runtime.install()

    const scheduled = await MySQLWorkflow.ref("scheduled-timeout")
      .send.with({ availableAt: new Date(Date.now() + 60_000) })
      .increment()
    const timeout = await captureSyncTimeout(() => scheduled.wait({ timeoutMilliseconds: 100 }))
    expect(timeout.details).toMatchObject({ status: "ready", waitingOn: "notYetAvailable" })

    await Promise.all(
      Array.from({ length: 25 }, () => MySQLWorkflow.ref("shared").send.increment()),
    )
    await runtime.testing.drain({ roles: ["actors"] })
    await expect(MySQLWorkflow.ref("shared").snapshot()).resolves.toMatchObject({ count: 25 })
    MySQLWorkflow.activations = 0
    const worker = runtime.worker()
    const cached = MySQLWorkflow.ref("cached")
    await cached.send.increment()
    expect(await worker.runOnce()).toBe(1)
    const identity = await cached.send.identity()
    expect(await worker.runOnce()).toBe(1)
    expect(await identity.result()).toEqual({ activation: 1, count: 1 })
    await worker.stop()

    await MySQLWorkflow.ref("flow").start()
    await runtime.testing.drain()
    await expect(MySQLWorkflow.ref("flow").snapshot()).resolves.toMatchObject({
      count: 1,
      effectResult: "effect",
      reminderResult: "reminder",
    })
    await expect(
      runtime.reconciliation.statesFor({
        actorType: MySQLWorkflow.actorType,
        actorIds: ["flow", "missing"],
      }),
    ).resolves.toEqual({
      flow: { count: 1, effectResult: "effect", reminderResult: "reminder" },
    })
    await database.connection((connection) =>
      connection.run(
        `UPDATE ${runtime?.repository.table("messages")} SET completed_at_ms = 0
         WHERE completed_at_ms IS NOT NULL`,
      ),
    )
    const preview = await runtime.retention.preview({ target: "messages" })
    expect(preview.count).toBeGreaterThan(0)
    await expect(runtime.retention.prune({ target: "messages" })).resolves.toEqual(preview)
    const report = await runtime.doctor.run()
    expect(report.healthy, JSON.stringify(report.checks, null, 2)).toBe(true)
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "schema", status: "pass" }),
        expect.objectContaining({ name: "database", status: "pass" }),
        expect.objectContaining({ name: "roundTrip", status: "pass" }),
      ]),
    )
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const dashboardResponse = await dashboard.fetch(
      new Request("http://example.test/instances?actor_id=low"),
      dashboardContext(),
    )
    expect(dashboardResponse.status).toBe(200)
    expect(await dashboardResponse.text()).toContain("flow")
  }, 15_000)

  it("reads message outcomes and instance versions in bulk on MySQL", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    database = mysql({ connectionString, maximumConnections: 10 })
    runtime = configure({
      database,
      tableNamePrefix: "mysql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      authorizeAdministration: () => true,
      pollingIntervalMilliseconds: 1,
      syncPollingIntervalMilliseconds: 1,
      maxAttempts: 1,
    })
    registerReconciliationReads(runtime)
    await runtime.install()

    await verifyReconciliationReads(runtime)
  })

  it("reports no error on completed and rejected messages on MySQL", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    database = mysql({ connectionString, maximumConnections: 10 })
    runtime = configure({
      database,
      tableNamePrefix: "mysql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      authorizeAdministration: () => true,
      pollingIntervalMilliseconds: 1,
      syncPollingIntervalMilliseconds: 1,
      maxAttempts: 2,
      retryDelayMilliseconds: () => 0,
    })
    registerSettledErrors(runtime)
    await runtime.install()

    await verifySettledErrors(runtime)
  })

  it("restores failed actor setup without consuming an attempt", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    database = mysql({ connectionString, maximumConnections: 5 })
    runtime = configure({
      database,
      tableNamePrefix: "mysql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      logger: quietLogger,
    })
    runtime.register(MySQLMigratingActor)
    await runtime.install()
    const message = await MySQLMigratingActor.ref("migration").send.increment()
    await database.connection((connection) =>
      connection.run(
        `UPDATE ${runtime?.repository.table("instances")} SET state_version = 1
         WHERE actor_type = ? AND actor_id = ?`,
        [MySQLMigratingActor.actorType, "migration"],
      ),
    )
    const worker = runtime.worker()

    expect(await worker.runOnce()).toBe(0)

    expect(await message.status()).toBe("ready")
    const stored = await runtime.repository.findMessage(message.id)
    expect(Number(stored?.attempt_count)).toBe(0)
    MySQLMigratingActor.migrationFails = false
    expect(await worker.runOnce()).toBe(1)
    await expect(message.result()).resolves.toBe(1)
    await worker.stop()
  })

  it("upgrades a pre-skip reminders table on MySQL", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    const prefix = `my_skip_${crypto.randomUUID().slice(0, 8)}_`
    const reminders = `${prefix}reminders`
    const checkClausesSql = `SELECT cc.CHECK_CLAUSE AS clause
      FROM information_schema.TABLE_CONSTRAINTS tc
      JOIN information_schema.CHECK_CONSTRAINTS cc
        ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
       AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
      WHERE tc.TABLE_SCHEMA = DATABASE() AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK'`
    const instanceId = crypto.randomUUID()
    const latestId = crypto.randomUUID()
    const allId = crypto.randomUUID()
    const skipId = crypto.randomUUID()
    const openRuntime = () =>
      createRuntime({
        database: mysql({ connectionString, maximumConnections: 2 }),
        tableNamePrefix: prefix,
        authorizeMessage: () => true,
        authorizeQuery: () => true,
        authorizeDestroy: () => true,
        logger: quietLogger,
      })
    const insertSkip = (connection: DatabaseConnection, now: number) =>
      connection.run(
        `INSERT INTO ${reminders}
           (id, instance_id, operation, message_operation, run_at_ms, arguments, interval_ms,
            missed_policy, occurrence, status)
         VALUES (?, ?, ?, ?, ?, '{}', ?, 'skip', 0, 'scheduled')`,
        [skipId, instanceId, "ping:skip", "ping", now + 60_000, 60_000],
      )

    const installed = openRuntime()
    try {
      await installed.install()
      await installed.settings.database.transaction(async (connection) => {
        const now = await connection.nowMilliseconds()
        await connection.run(
          `INSERT INTO ${prefix}instances
             (id, actor_type, actor_id, state, state_version, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, '{}', 1, ?, ?)`,
          [instanceId, "SchemaReminderActor", "one", now, now],
        )
        for (const [id, name, missed] of [
          [latestId, "ping", "latest"],
          [allId, "ping:all", "all"],
        ] as const) {
          await connection.run(
            `INSERT INTO ${reminders}
               (id, instance_id, operation, message_operation, run_at_ms, arguments, interval_ms,
                missed_policy, occurrence, status)
             VALUES (?, ?, ?, ?, ?, '{}', ?, ?, 0, 'scheduled')`,
            [id, instanceId, name, "ping", now + 60_000, 60_000, missed],
          )
        }
      })
    } finally {
      await installed.close()
    }

    const upgraded = openRuntime()
    const upgradedDatabase = upgraded.settings.database
    try {
      await upgradedDatabase.connection(async (connection) => {
        await connection.run(`DELETE FROM ${prefix}schema_migrations WHERE version = 15`)
        await connection.run(`ALTER TABLE ${reminders} DROP COLUMN last_run_at_ms`)
        const checks = await connection.all<{ name: string; clause: string }>(
          `SELECT tc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS clause
           FROM information_schema.TABLE_CONSTRAINTS tc
           JOIN information_schema.CHECK_CONSTRAINTS cc
             ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
            AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
           WHERE tc.TABLE_SCHEMA = DATABASE() AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK'`,
          [reminders],
        )
        for (const check of checks.filter(({ clause }) => clause.includes("missed_policy"))) {
          await connection.run(`ALTER TABLE ${reminders} DROP CHECK \`${check.name}\``)
        }
        await connection.run(
          `ALTER TABLE ${reminders} ADD CHECK (missed_policy IN ('latest', 'all'))`,
        )
      })
      await expect(
        upgradedDatabase.connection(async (connection) =>
          insertSkip(connection, await connection.nowMilliseconds()),
        ),
      ).rejects.toThrow()

      await upgraded.install()
      await upgraded.install()

      const versions = await upgradedDatabase.connection((connection) =>
        connection.all<{ version: number | bigint }>(
          `SELECT version FROM ${prefix}schema_migrations ORDER BY version`,
        ),
      )
      const columns = await upgradedDatabase.connection((connection) =>
        connection.all<{ name: string }>(
          `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
          [reminders],
        ),
      )
      const checks = await upgradedDatabase.connection((connection) =>
        connection.all<{ clause: string }>(checkClausesSql, [reminders]),
      )
      const preserved = await upgradedDatabase.connection((connection) =>
        connection.all<{ id: string; missed_policy: string; occurrence: number | bigint }>(
          `SELECT id, missed_policy, occurrence FROM ${reminders}
           WHERE id IN (?, ?) ORDER BY missed_policy`,
          [latestId, allId],
        ),
      )
      await upgradedDatabase.transaction(async (connection) =>
        insertSkip(connection, await connection.nowMilliseconds()),
      )
      const skipRow = await upgradedDatabase.connection((connection) =>
        connection.get<{ missed_policy: string; last_run_at_ms: number | bigint | null }>(
          `SELECT missed_policy, last_run_at_ms FROM ${reminders} WHERE id = ?`,
          [skipId],
        ),
      )

      expect(versions.map(({ version }) => Number(version))).toEqual([...SCHEMA_VERSIONS])
      expect(columns.map(({ name }) => name)).toContain("last_run_at_ms")
      const missedPolicyChecks = checks.filter(({ clause }) => clause.includes("missed_policy"))
      expect(missedPolicyChecks).toHaveLength(1)
      expect(mysqlCheckClauseAllowsSkip(missedPolicyChecks[0]!.clause)).toBe(true)
      expect(preserved.map((row) => ({ ...row, occurrence: Number(row.occurrence) }))).toEqual([
        { id: allId, missed_policy: "all", occurrence: 0 },
        { id: latestId, missed_policy: "latest", occurrence: 0 },
      ])
      expect(skipRow).toEqual({ missed_policy: "skip", last_run_at_ms: null })

      await upgradedDatabase.connection((connection) =>
        connection.run(`DELETE FROM ${prefix}schema_migrations WHERE version = 15`),
      )
      await upgraded.install()
      const reinstalledChecks = await upgradedDatabase.connection((connection) =>
        connection.all<{ clause: string }>(checkClausesSql, [reminders]),
      )
      const reinstalledSkip = await upgradedDatabase.connection((connection) =>
        connection.get<{ missed_policy: string }>(
          `SELECT missed_policy FROM ${reminders} WHERE id = ?`,
          [skipId],
        ),
      )
      const reinstalledMissedPolicyChecks = reinstalledChecks.filter(({ clause }) =>
        clause.includes("missed_policy"),
      )
      expect(reinstalledMissedPolicyChecks).toHaveLength(1)
      expect(mysqlCheckClauseAllowsSkip(reinstalledMissedPolicyChecks[0]!.clause)).toBe(true)
      expect(reinstalledSkip).toEqual({ missed_policy: "skip" })
    } finally {
      try {
        await upgradedDatabase.connection(async (connection) => {
          const tables = await connection.all<{ name: string }>(
            `SELECT TABLE_NAME AS name FROM information_schema.TABLES
             WHERE TABLE_SCHEMA = DATABASE()`,
          )
          const owned = tables.map(({ name }) => name).filter((name) => name.startsWith(prefix))
          if (owned.length === 0) return
          await connection.run("SET FOREIGN_KEY_CHECKS = 0")
          try {
            await connection.run(`DROP TABLE IF EXISTS ${owned.join(", ")}`)
          } finally {
            await connection.run("SET FOREIGN_KEY_CHECKS = 1")
          }
        })
      } finally {
        await upgraded.close()
      }
    }
  }, 30_000)

  it("adds the claimed instance unique index on MySQL", async () => {
    if (!connectionString) throw new Error("MySQL connection string is required")
    const prefix = `my_claim_${crypto.randomUUID().slice(0, 8)}_`
    const claimed = `${prefix}claimed_messages`
    const indexName = `${prefix}claimed_instance`
    const openRuntime = () =>
      createRuntime({
        database: mysql({ connectionString, maximumConnections: 2 }),
        tableNamePrefix: prefix,
        authorizeMessage: () => true,
        authorizeQuery: () => true,
        authorizeDestroy: () => true,
        logger: quietLogger,
      })
    const claimedIndex = async (connection: DatabaseConnection) => {
      const rows = await connection.all<{ column_name: string; non_unique: number | bigint }>(
        `SELECT COLUMN_NAME AS column_name, NON_UNIQUE AS non_unique
         FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
         ORDER BY SEQ_IN_INDEX`,
        [claimed, indexName],
      )
      if (rows.length === 0) return undefined
      return {
        unique: rows.every(({ non_unique }) => Number(non_unique) === 0),
        columns: rows.map(({ column_name }) => column_name),
      }
    }
    const versions = async (connection: DatabaseConnection) =>
      (
        await connection.all<{ version: number | bigint }>(
          `SELECT version FROM ${prefix}schema_migrations ORDER BY version`,
        )
      ).map(({ version }) => Number(version))
    const now = 1767000000000
    const insertBaseRows = async (connection: DatabaseConnection) => {
      await connection.run(
        `INSERT INTO ${prefix}processes (id, kind, started_at_ms, heartbeat_at_ms, shutdown_state)
         VALUES ('process-one', 'worker', ?, ?, 'running')`,
        [now, now],
      )
      for (const instanceId of ["instance-one", "instance-two"]) {
        await connection.run(
          `INSERT INTO ${prefix}instances
             (id, actor_type, actor_id, state, state_version, created_at_ms, updated_at_ms)
           VALUES (?, 'ClaimedInstanceActor', ?, '{}', 1, ?, ?)`,
          [instanceId, instanceId, now, now],
        )
      }
      for (const [id, instanceId, sequence] of [
        ["message-one", "instance-one", 1],
        ["message-two", "instance-one", 2],
        ["message-four", "instance-one", 3],
        ["message-three", "instance-two", 1],
      ] as const) {
        await connection.run(
          `INSERT INTO ${prefix}messages
             (id, request_id, instance_id, actor_type, actor_id, sequence, operation,
              delivery_mode, arguments, max_attempts, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, 'ClaimedInstanceActor', ?, ?, 'run', 'async', '{}', 1, ?, ?)`,
          [id, `request-${id}`, instanceId, instanceId, sequence, now + sequence, now],
        )
      }
      await connection.run(
        `INSERT INTO ${prefix}ready_messages (message_id, instance_id, sequence, available_at_ms)
         VALUES ('message-two', 'instance-one', 2, ?)`,
        [now + 1],
      )
    }
    const insertClaim = (
      connection: DatabaseConnection,
      messageId: string,
      instanceId: string,
      sequence: number,
    ) =>
      connection.run(
        `INSERT INTO ${claimed}
           (message_id, instance_id, sequence, process_id, activation_token, activation_generation,
            claimed_at_ms)
         VALUES (?, ?, ?, 'process-one', 'activation-token', 1, ?)`,
        [messageId, instanceId, sequence, now + sequence],
      )

    const installed = openRuntime()
    try {
      await installed.install()
      const installedDatabase = installed.settings.database
      expect(await installedDatabase.connection(versions)).toEqual([...SCHEMA_VERSIONS])
      expect(await installedDatabase.connection(claimedIndex)).toEqual({
        unique: true,
        columns: ["instance_id"],
      })
      await installedDatabase.transaction(async (connection) => {
        await insertBaseRows(connection)
        await insertClaim(connection, "message-one", "instance-one", 1)
      })
    } finally {
      await installed.close()
    }

    const upgraded = openRuntime()
    const upgradedDatabase = upgraded.settings.database
    try {
      await upgradedDatabase.connection(async (connection) => {
        await connection.run(
          `CREATE INDEX ${prefix}claimed_instance_fk ON ${claimed} (instance_id)`,
        )
        await connection.run(`DELETE FROM ${prefix}schema_migrations WHERE version = 16`)
        await connection.run(`ALTER TABLE ${claimed} DROP INDEX ${indexName}`)
      })
      expect(await upgradedDatabase.connection(versions)).toEqual(
        SCHEMA_VERSIONS.filter((version) => version <= 15),
      )
      expect(await upgradedDatabase.connection(claimedIndex)).toBeUndefined()
      await upgradedDatabase.transaction((connection) =>
        insertClaim(connection, "message-four", "instance-one", 3),
      )
      await expect(upgraded.install()).rejects.toThrow(
        `cannot create unique index ${indexName} on ${claimed}: duplicate claimed messages for instance-one (2 claimed messages). An operator must resolve duplicate claims before upgrading to schema version 16: keep one claim per instance, delete the extra claim rows, and move their messages back to ready_messages (or finish them).`,
      )
      expect(await upgradedDatabase.connection(versions)).toEqual(
        SCHEMA_VERSIONS.filter((version) => version <= 15),
      )
      expect(await upgradedDatabase.connection(claimedIndex)).toBeUndefined()
      const keptClaims = await upgradedDatabase.connection((connection) =>
        connection.all<{ message_id: string }>(
          `SELECT message_id FROM ${claimed} ORDER BY message_id`,
        ),
      )
      expect(keptClaims.map(({ message_id }) => message_id)).toEqual([
        "message-four",
        "message-one",
      ])

      await upgradedDatabase.transaction(async (connection) => {
        await connection.run(`DELETE FROM ${claimed} WHERE message_id = 'message-four'`)
        await connection.run(
          `INSERT INTO ${prefix}ready_messages
             (message_id, instance_id, sequence, available_at_ms)
           VALUES ('message-four', 'instance-one', 3, ?)`,
          [now + 3],
        )
      })
      await upgraded.install()
      expect(await upgradedDatabase.connection(versions)).toEqual([...SCHEMA_VERSIONS])
      expect(await upgradedDatabase.connection(claimedIndex)).toEqual({
        unique: true,
        columns: ["instance_id"],
      })
      const keptReady = await upgradedDatabase.connection((connection) =>
        connection.all<{ message_id: string }>(
          `SELECT message_id FROM ${prefix}ready_messages ORDER BY message_id`,
        ),
      )
      expect(keptReady.map(({ message_id }) => message_id)).toEqual(["message-four", "message-two"])

      await expect(
        upgradedDatabase.transaction((connection) =>
          insertClaim(connection, "message-four", "instance-one", 3),
        ),
      ).rejects.toThrow(/duplicate key|Duplicate entry/i)
      await upgradedDatabase.transaction((connection) =>
        insertClaim(connection, "message-three", "instance-two", 1),
      )
      await upgradedDatabase.connection((connection) =>
        connection.run(`DELETE FROM ${claimed} WHERE message_id = 'message-one'`),
      )
      await upgradedDatabase.transaction(async (connection) => {
        await connection.run(
          `DELETE FROM ${prefix}ready_messages WHERE message_id = 'message-four'`,
        )
        await insertClaim(connection, "message-four", "instance-one", 3)
      })
      const finalClaims = await upgradedDatabase.connection((connection) =>
        connection.all<{ message_id: string }>(
          `SELECT message_id FROM ${claimed} ORDER BY message_id`,
        ),
      )
      expect(finalClaims.map(({ message_id }) => message_id)).toEqual([
        "message-four",
        "message-three",
      ])
      await upgraded.install()
      expect(await upgradedDatabase.connection(versions)).toEqual([...SCHEMA_VERSIONS])

      await upgradedDatabase.connection(async (connection) => {
        await connection.run(`DELETE FROM ${prefix}schema_migrations WHERE version = 16`)
        await connection.run(`ALTER TABLE ${claimed} DROP INDEX ${indexName}`)
        await connection.run(`CREATE INDEX ${indexName} ON ${claimed} (instance_id)`)
      })
      await expect(upgraded.install()).rejects.toThrow(
        `cannot record schema version 16: index ${indexName} on ${claimed} already exists as non-unique on (instance_id) instead of a unique index on (instance_id). Drop or repair the existing index before running install again.`,
      )
      expect(await upgradedDatabase.connection(versions)).toEqual(
        SCHEMA_VERSIONS.filter((version) => version <= 15),
      )
      await upgradedDatabase.connection(async (connection) => {
        await connection.run(`ALTER TABLE ${claimed} DROP INDEX ${indexName}`)
        await connection.run(`CREATE UNIQUE INDEX ${indexName} ON ${claimed} (instance_id)`)
      })
      await upgraded.install()
      expect(await upgradedDatabase.connection(versions)).toEqual([...SCHEMA_VERSIONS])
    } finally {
      try {
        await upgradedDatabase.connection(async (connection) => {
          const tables = await connection.all<{ name: string }>(
            `SELECT TABLE_NAME AS name FROM information_schema.TABLES
             WHERE TABLE_SCHEMA = DATABASE()`,
          )
          const owned = tables.map(({ name }) => name).filter((name) => name.startsWith(prefix))
          if (owned.length === 0) return
          await connection.run("SET FOREIGN_KEY_CHECKS = 0")
          try {
            await connection.run(`DROP TABLE IF EXISTS ${owned.join(", ")}`)
          } finally {
            await connection.run("SET FOREIGN_KEY_CHECKS = 1")
          }
        })
      } finally {
        await upgraded.close()
      }
    }
  }, 30_000)

  it("rejects async sends inside a MySQL connection callback", async () => {
    const { database: activeDatabase, runtime: activeRuntime } = await installGuardRuntime()
    database = activeDatabase
    runtime = activeRuntime
    const actorId = `connection-send-${crypto.randomUUID()}`
    const counter = MySQLWorkflow.ref(actorId)
    expect(activeDatabase.connectionActive()).toBe(false)

    const [sendError, keyedError] = await activeDatabase.connection(async (connection) => {
      expect(activeDatabase.connectionActive()).toBe(true)
      await connection.all("SELECT 1 AS one")
      const send = await rejectionWithinBound(counter.send.increment())
      const keyed = await rejectionWithinBound(
        counter.send.with({ idempotencyKey: "inside-connection" }).increment(),
      )
      return [send, keyed] as const
    })

    expect(activeDatabase.connectionActive()).toBe(false)
    for (const error of [sendError, keyedError]) {
      expect(error).toBeInstanceOf(SyncInsideTransaction)
      expect(error).toMatchObject({
        details: {
          actorType: MySQLWorkflow.actorType,
          actorId,
          operation: "increment",
        },
      })
    }
    expect(await messageIdsForActor(activeRuntime, MySQLWorkflow.actorType, actorId)).toEqual([])
  }, 15_000)

  it("clears connectionActive after a MySQL connection callback returns or throws", async () => {
    const { database: activeDatabase, runtime: activeRuntime } = await installGuardRuntime()
    database = activeDatabase
    runtime = activeRuntime
    const actorId = `connection-scope-${crypto.randomUUID()}`
    const counter = MySQLWorkflow.ref(actorId)

    expect(activeDatabase.connectionActive()).toBe(false)
    await activeDatabase.connection(async () => {
      expect(activeDatabase.connectionActive()).toBe(true)
    })
    expect(activeDatabase.connectionActive()).toBe(false)
    await expect(
      activeDatabase.connection(async () => {
        expect(activeDatabase.connectionActive()).toBe(true)
        throw new Error("connection callback failed")
      }),
    ).rejects.toThrow("connection callback failed")
    expect(activeDatabase.connectionActive()).toBe(false)

    await expect(counter.send.increment()).resolves.toBeDefined()
    expect(await messageIdsForActor(activeRuntime, MySQLWorkflow.actorType, actorId)).toHaveLength(
      1,
    )
  }, 15_000)

  it("allows sends from detached work created inside a MySQL connection after it returns", async () => {
    const { database: activeDatabase, runtime: activeRuntime } = await installGuardRuntime()
    database = activeDatabase
    runtime = activeRuntime
    const actorId = `detached-connection-send-${crypto.randomUUID()}`
    const counter = MySQLWorkflow.ref(actorId)
    let detachedSend: Promise<unknown> | undefined

    await activeDatabase.connection(async () => {
      detachedSend = new Promise((resolve, reject) => {
        setTimeout(() => {
          counter.send.increment().then(resolve, reject)
        }, 0)
      })
    })

    await expect(detachedSend).resolves.toBeDefined()
    expect(await messageIdsForActor(activeRuntime, MySQLWorkflow.actorType, actorId)).toHaveLength(
      1,
    )
  }, 15_000)

  it("rejects async sends inside a MySQL transaction callback", async () => {
    const { database: activeDatabase, runtime: activeRuntime } = await installGuardRuntime()
    database = activeDatabase
    runtime = activeRuntime
    const actorId = `transaction-send-${crypto.randomUUID()}`
    const counter = MySQLWorkflow.ref(actorId)

    const error = await activeDatabase.transaction(async () => {
      expect(activeDatabase.transactionActive()).toBe(true)
      return rejectionWithinBound(counter.send.increment())
    })

    expect(activeDatabase.transactionActive()).toBe(false)
    expect(error).toBeInstanceOf(SyncInsideTransaction)
    expect(error).toMatchObject({
      details: {
        actorType: MySQLWorkflow.actorType,
        actorId,
        operation: "increment",
      },
    })
    expect(await messageIdsForActor(activeRuntime, MySQLWorkflow.actorType, actorId)).toEqual([])
  }, 15_000)
})

function dashboardContext() {
  const values = new Map<string, string>()
  return {
    authorizationContext: {},
    session: {
      read: (key: string) => values.get(key),
      write: (key: string, value: string) => {
        values.set(key, value)
      },
    },
  }
}

function mysqlTimeoutSettings(database: MySQLDatabase) {
  return database.connection((connection) =>
    connection.get<{ lockTimeout: string; executionTimeout: string }>(
      "SELECT @@SESSION.innodb_lock_wait_timeout AS lockTimeout, @@SESSION.max_execution_time AS executionTimeout",
    ),
  )
}

async function captureSyncTimeout(operation: () => Promise<unknown>): Promise<SyncTimeout> {
  try {
    await operation()
  } catch (error) {
    expect(error).toBeInstanceOf(SyncTimeout)
    return error as SyncTimeout
  }
  throw new Error("expected invocation to time out")
}

const SEND_BOUND_MILLISECONDS = 500

async function installGuardRuntime(): Promise<{
  database: MySQLDatabase
  runtime: SolidObjectsRuntime
}> {
  if (!connectionString) throw new Error("MySQL connection string is required")
  const activeDatabase = mysql({ connectionString, maximumConnections: 5 })
  const activeRuntime = configure({
    database: activeDatabase,
    tableNamePrefix: "mysql_test_",
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    logger: quietLogger,
  })
  activeRuntime.register(MySQLWorkflow)
  await activeRuntime.install()
  return { database: activeDatabase, runtime: activeRuntime }
}

async function rejectionWithinBound(pending: Promise<unknown>): Promise<unknown> {
  try {
    await settleWithinBound(pending)
  } catch (raised) {
    return raised
  }
  throw new Error("expected async send to reject")
}

async function settleWithinBound<Value>(pending: Promise<Value>): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `async send did not settle within ${SEND_BOUND_MILLISECONDS}ms; it is waiting for the access slot held by the open database connection`,
              ),
            ),
          SEND_BOUND_MILLISECONDS,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function messageIdsForActor(
  activeRuntime: SolidObjectsRuntime,
  actorType: string,
  actorId: string,
): Promise<unknown[]> {
  return activeRuntime.settings.database.connection((connection) =>
    connection.all(
      `SELECT id FROM ${activeRuntime.repository.table("messages")} WHERE actor_type = ? AND actor_id = ?`,
      [actorType, actorId],
    ),
  )
}
