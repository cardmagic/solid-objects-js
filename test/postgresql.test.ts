import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { postgresqlSql } from "../src/database/postgresql-sql.js"
import {
  PostgreSQLWakeUpAdapter,
  postgresql,
  postgresqlWakeUp,
  type PostgreSQLDatabase,
} from "../src/database/postgresql.js"
import { configure, createRuntime, type SolidObjectsRuntime } from "../src/runtime.js"
import { receiveTransmitEnvelope, registerTransmit } from "../src/transmit.js"
import type { RealtimeEnvelope } from "../src/browser/index.js"
import { SyncInsideTransaction, SyncTimeout } from "../src/errors.js"
import { DatabaseDeadlineExceeded } from "../src/errors.js"
import { withDatabaseDeadline } from "../src/database/deadline.js"
import type { JsonObject } from "../src/types.js"
import { createDashboard } from "../src/web/index.js"
import { SCHEMA_VERSIONS } from "../src/schema.js"
import type { DatabaseConnection } from "../src/database/types.js"
import { captureAttempt, PausingClaimDatabase } from "./support/pausing-claim-database.js"
import { controlledDatabaseClock, deferred, delay } from "./support/fenced-commit.js"
import {
  registerReconciliationReads,
  verifyReconciliationReads,
} from "./support/reconciliation-reads.js"
import { registerSettledErrors, verifySettledErrors } from "./support/settled-errors.js"

const connectionString = process.env.SOLID_OBJECTS_DATABASE_URL
const describePostgreSQL = connectionString?.startsWith("postgresql:") ? describe : describe.skip
const quietLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

class PostgreSQLCounter extends Actor {
  static override readonly actorType = "PostgreSQLCounter"
  static activations = 0

  count = 0
  #activation = 0

  protected override onActivate(): void {
    this.#activation = ++PostgreSQLCounter.activations
  }

  increment(): void {
    this.count += 1
  }

  identity(): { activation: number; count: number } {
    return { activation: this.#activation, count: this.count }
  }
}

class PostgreSQLWorkflow extends Actor {
  static override readonly actorType = "PostgreSQLWorkflow"

  count = 0
  effectResult: string | null = null
  reminderResult: string | null = null

  start(): void {
    this.count += 1
    this.emit("echo", {
      arguments: { value: "effect" },
      onSuccess: "effectSucceeded",
    })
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

class PostgreSQLMigratingActor extends Actor {
  static override readonly actorType = "PostgreSQLMigratingActor"
  static override readonly stateVersion = 2
  static migrationFails = true
  static override readonly migrations = [
    {
      from: 1,
      to: 2,
      migrate: (state: JsonObject): JsonObject => {
        if (PostgreSQLMigratingActor.migrationFails) throw new Error("broken migration")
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

class PostgreSQLFencedCommitActor extends Actor {
  static override readonly actorType = "PostgreSQLFencedCommitActor"

  count = 0

  increment(): number {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
    this.count += 1
    this.commitAction("pause_fenced_commit")
    return this.count
  }
}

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

let runtime: SolidObjectsRuntime | undefined
let database: PostgreSQLDatabase | undefined
let wakeUps: PostgreSQLWakeUpAdapter[] = []

afterEach(async () => {
  try {
    await runtime?.testing.reset()
  } finally {
    await runtime?.close()
    await database?.close()
    await Promise.all(wakeUps.map((wakeUp) => wakeUp.close()))
    runtime = undefined
    database = undefined
    wakeUps = []
    PostgreSQLCounter.activations = 0
    PostgreSQLMigratingActor.migrationFails = true
  }
})

describe("PostgreSQL SQL parameters", () => {
  it("preserves quoted question marks while numbering parameters", () => {
    expect(
      postgresqlSql(
        "SELECT '?' AS literal, $$?$$, data ?? 'ready', ? AS first /* ? */, ? AS second",
      ),
    ).toBe("SELECT '?' AS literal, $$?$$, data ? 'ready', $1 AS first /* ? */, $2 AS second")
  })

  it("rejects invalid pool configuration before connecting", () => {
    expect(() => postgresql({ connectionString: "" })).toThrow("must not be empty")
    expect(() =>
      postgresql({ connectionString: "postgresql:///example", maximumConnections: 0 }),
    ).toThrow("must be a positive safe integer")
  })

  it("rejects invalid notification channels before connecting", () => {
    expect(() =>
      postgresqlWakeUp({
        connectionString: "postgresql:///example",
        channelPrefix: "not-valid",
      }),
    ).toThrow("channelPrefix must contain only letters, digits, and underscores")
  })

  it("creates its matching wake-up adapter", async () => {
    const standaloneDatabase = postgresql({ connectionString: "postgresql:///example" })
    const wakeUp = standaloneDatabase.wakeUp()

    expect(wakeUp).toBeInstanceOf(PostgreSQLWakeUpAdapter)

    await wakeUp.close()
    await standaloneDatabase.close()
  })
})

describePostgreSQL("PostgreSQL adapter", () => {
  it("creates one instance when nested callers race to enqueue to a new actor", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    database = postgresql({ connectionString, maximumConnections: 16 })
    runtime = configure({
      database,
      tableNamePrefix: "postgresql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      logger: quietLogger,
    })
    runtime.register(PostgreSQLCounter)
    await runtime.install()
    const repository = runtime.repository
    const actorId = `create-race-${crypto.randomUUID()}`

    const outcomes = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        database!
          .transaction((connection) =>
            repository.enqueueInTransaction(connection, {
              actorType: PostgreSQLCounter.actorType,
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
    const instance = await repository.findInstanceByIdentity(PostgreSQLCounter.actorType, actorId)
    expect(instance).toBeDefined()
  }, 60_000)

  it("keeps a fenced commit exclusive after its lease expires", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    database = postgresql({ connectionString, maximumConnections: 5 })
    const clock = controlledDatabaseClock(database)
    runtime = configure({
      database: clock.database,
      tableNamePrefix: "postgresql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      leaseDurationMilliseconds: 100,
      leaseRenewalIntervalMilliseconds: 20,
      logger: quietLogger,
    })
    runtime.register(PostgreSQLFencedCommitActor)
    const commitStarted = deferred()
    const releaseCommit = deferred()
    runtime.registerCommitAction("pause_fenced_commit", async () => {
      commitStarted.resolve()
      await releaseCommit.promise
    })
    await runtime.install()
    const actorId = `fenced-${crypto.randomUUID()}`
    const message = await PostgreSQLFencedCommitActor.ref(actorId).send.increment()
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
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    database = postgresql({ connectionString, maximumConnections: 5 })
    runtime = configure({
      database,
      tableNamePrefix: "postgresql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      logger: quietLogger,
    })
    runtime.register(PostgreSQLFencedCommitActor)
    const commitStarted = deferred()
    const releaseCommit = deferred()
    runtime.registerCommitAction("pause_fenced_commit", async () => {
      commitStarted.resolve()
      await releaseCommit.promise
    })
    await runtime.install()
    const message = await PostgreSQLFencedCommitActor.ref(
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

  it("does not hide broadcast work across concurrent recovery probes", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    database = postgresql({ connectionString, maximumConnections: 5 })
    const pausingDatabase = new PausingClaimDatabase({
      database,
      table: "broadcasts",
      pollingQueriesBeforePause: 2,
    })
    runtime = configure({
      database: pausingDatabase,
      tableNamePrefix: "postgresql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      broadcast: async () => {},
      logger: quietLogger,
    })
    runtime.register(PostgreSQLWorkflow)
    await runtime.install()
    await PostgreSQLWorkflow.ref(`first-${crypto.randomUUID()}`).start()
    await PostgreSQLWorkflow.ref(`second-${crypto.randomUUID()}`).start()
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

  it("stages, drains, and ingests transmit envelopes on PostgreSQL", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    const localDatabase = postgresql({ connectionString, maximumConnections: 5 })
    const serverDatabase = postgresql({ connectionString, maximumConnections: 5 })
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
  })

  it("enforces and clears database deadlines", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    database = postgresql({ connectionString, maximumConnections: 1 })

    const startedAt = performance.now()
    await expect(
      withDatabaseDeadline({ timeoutMilliseconds: 50 }, () =>
        database!.connection((connection) => connection.get("SELECT pg_sleep(1)")),
      ),
    ).rejects.toBeInstanceOf(DatabaseDeadlineExceeded)
    expect(performance.now() - startedAt).toBeLessThan(500)

    await expect(
      database.connection((connection) =>
        connection.get<{ statement_timeout: string; lock_timeout: string }>(
          "SELECT current_setting('statement_timeout') AS statement_timeout, current_setting('lock_timeout') AS lock_timeout",
        ),
      ),
    ).resolves.toEqual({ statement_timeout: "0", lock_timeout: "0" })
  })

  it("wakes every role waiter through another PostgreSQL client", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    const listener = postgresqlWakeUp({
      connectionString,
      channelPrefix: "postgresql_test_wake_up",
    })
    const notifier = postgresqlWakeUp({
      connectionString,
      channelPrefix: "postgresql_test_wake_up",
    })
    wakeUps.push(listener, notifier)
    const actorWatches = await Promise.all([
      listener.watch("actors"),
      listener.watch("actors"),
      listener.watch("actors"),
    ])
    const effectWatch = await listener.watch("effects")
    const actorWaits = actorWatches
      .slice(0, 2)
      .map((watch) => watch.wait({ timeoutMilliseconds: 10_000 }))
    let effectResult: boolean | void | undefined
    void effectWatch.wait({ timeoutMilliseconds: 10_000 }).then((result) => {
      effectResult = result
    })
    const startedAt = performance.now()

    await notifier.notify("actors")
    await expect(
      Promise.all([...actorWaits, actorWatches[2]!.wait({ timeoutMilliseconds: 10_000 })]),
    ).resolves.toEqual([true, true, true])

    expect(performance.now() - startedAt).toBeLessThan(1_000)
    expect(effectResult).toBeUndefined()
    await listener.close()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(effectResult).toBe(false)
  })

  it("distinguishes a PostgreSQL wake-up from a polling timeout", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    const listener = postgresqlWakeUp({
      connectionString,
      channelPrefix: "postgresql_test_wait_result",
    })
    const notifier = postgresqlWakeUp({
      connectionString,
      channelPrefix: "postgresql_test_wait_result",
    })
    wakeUps.push(listener, notifier)

    const timedOutWatch = await listener.watch("actors")
    await expect(timedOutWatch.wait({ timeoutMilliseconds: 1 })).resolves.toBe(false)
    const notifiedWatch = await listener.watch("actors")
    const notified = notifiedWatch.wait({ timeoutMilliseconds: 10_000 })
    await notifier.notify("actors")

    await expect(notified).resolves.toBe(true)
  })

  it("reconnects a listener after PostgreSQL closes its session", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    const failures: string[] = []
    const applicationName = `solid-objects-wake-up-reconnect-${process.pid}`
    const listener = postgresqlWakeUp({
      connectionString,
      applicationName,
      channelPrefix: "postgresql_test_reconnect",
      onListenerError: ({ operation }) => failures.push(operation),
    })
    const notifier = postgresqlWakeUp({
      connectionString,
      channelPrefix: "postgresql_test_reconnect",
    })
    wakeUps.push(listener, notifier)
    database = postgresql({ connectionString })
    const interruptedWatch = await listener.watch("actors")
    const interruptedWait = interruptedWatch.wait({ timeoutMilliseconds: 10_000 })

    const terminated = await database.connection((connection) =>
      connection.get<{ terminated: boolean }>(
        `SELECT pg_terminate_backend(pid) AS terminated
         FROM pg_stat_activity
         WHERE application_name = ? AND pid <> pg_backend_pid()`,
        [applicationName],
      ),
    )
    expect(terminated?.terminated).toBe(true)
    await expect(interruptedWait).resolves.toBe(false)

    const reconnectedWatch = await listener.watch("actors")
    const reconnectedWait = reconnectedWatch.wait({ timeoutMilliseconds: 10_000 })
    await notifier.notify("actors")
    await expect(reconnectedWait).resolves.toBe(true)

    expect(failures).toContain("connection")
  })

  it("installs and allocates ordered sequences under concurrent enqueue", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    database = postgresql({ connectionString, maximumConnections: 10 })
    runtime = configure({
      database,
      tableNamePrefix: "postgresql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      workerCount: 2,
      pollingIntervalMilliseconds: 1,
      syncPollingIntervalMilliseconds: 1,
    })
    runtime.register(PostgreSQLCounter)
    await runtime.install()

    const scheduled = await PostgreSQLCounter.ref("scheduled-timeout")
      .send.with({ availableAt: new Date(Date.now() + 60_000) })
      .increment()
    const timeout = await captureSyncTimeout(() => scheduled.wait({ timeoutMilliseconds: 100 }))
    expect(timeout.details).toMatchObject({ status: "ready", waitingOn: "notYetAvailable" })

    const integer = await database.connection((connection) =>
      connection.get<{ value: bigint }>("SELECT 9223372036854775807::bigint AS value"),
    )
    expect(integer?.value).toBe(9_223_372_036_854_775_807n)

    await Promise.all(
      Array.from({ length: 25 }, () => PostgreSQLCounter.ref("shared").send.increment()),
    )
    await runtime.testing.drain({ roles: ["actors"] })

    await expect(PostgreSQLCounter.ref("shared").snapshot()).resolves.toMatchObject({ count: 25 })
    PostgreSQLCounter.activations = 0
    const worker = runtime.worker()
    const cached = PostgreSQLCounter.ref("cached")
    await cached.send.increment()
    expect(await worker.runOnce()).toBe(1)
    const identity = await cached.send.identity()
    expect(await worker.runOnce()).toBe(1)
    expect(await identity.result()).toEqual({ activation: 1, count: 1 })
    await worker.stop()
    const report = await runtime.doctor.run()
    expect(report.healthy).toBe(true)
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "schema", status: "pass" }),
        expect.objectContaining({
          name: "database",
          status: "pass",
          message: expect.stringMatching(/^PostgreSQL .+ meets the tested minimum$/),
        }),
        expect.objectContaining({ name: "roundTrip", status: "pass" }),
      ]),
    )
  })

  it("reads message outcomes and instance versions in bulk on PostgreSQL", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    database = postgresql({ connectionString, maximumConnections: 10 })
    runtime = configure({
      database,
      tableNamePrefix: "postgresql_test_",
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

  it("reports no error on completed and rejected messages on PostgreSQL", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    database = postgresql({ connectionString, maximumConnections: 10 })
    runtime = configure({
      database,
      tableNamePrefix: "postgresql_test_",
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
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    database = postgresql({ connectionString, maximumConnections: 5 })
    runtime = configure({
      database,
      tableNamePrefix: "postgresql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      logger: quietLogger,
    })
    runtime.register(PostgreSQLMigratingActor)
    await runtime.install()
    const message = await PostgreSQLMigratingActor.ref("migration").send.increment()
    await database.connection((connection) =>
      connection.run(
        `UPDATE ${runtime?.repository.table("instances")} SET state_version = 1
         WHERE actor_type = ? AND actor_id = ?`,
        [PostgreSQLMigratingActor.actorType, "migration"],
      ),
    )
    const worker = runtime.worker()

    expect(await worker.runOnce()).toBe(0)

    expect(await message.status()).toBe("ready")
    const stored = await runtime.repository.findMessage(message.id)
    expect(Number(stored?.attempt_count)).toBe(0)
    PostgreSQLMigratingActor.migrationFails = false
    expect(await worker.runOnce()).toBe(1)
    await expect(message.result()).resolves.toBe(1)
    await worker.stop()
  })

  it("runs outboxes, reconciliation, and retention on PostgreSQL", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    database = postgresql({ connectionString, maximumConnections: 10 })
    runtime = configure({
      database,
      tableNamePrefix: "postgresql_test_",
      authorizeMessage: () => true,
      authorizeQuery: () => true,
      authorizeDestroy: () => true,
      authorizeAdministration: () => true,
      authorizeSubscription: () => true,
      pollingIntervalMilliseconds: 1,
      syncPollingIntervalMilliseconds: 1,
      messageRetentionMilliseconds: 1,
    })
    runtime.register(PostgreSQLWorkflow)
    runtime.registerEffect("echo", async ({ value }) => value)
    await runtime.install()
    const delivered: RealtimeEnvelope[] = []
    const session = runtime.realtime.connect({
      authorizationContext: {},
      send: (envelope) => {
        delivered.push(envelope)
      },
    })
    await session.receive({
      version: 1,
      action: "subscribe",
      actorType: PostgreSQLWorkflow.actorType,
      actorId: "flow",
    })

    await PostgreSQLWorkflow.ref("flow").start()
    await runtime.testing.drain()

    await expect(PostgreSQLWorkflow.ref("flow").snapshot()).resolves.toMatchObject({
      count: 1,
      effectResult: "effect",
      reminderResult: "reminder",
    })
    expect(delivered.filter(({ kind }) => kind === "invalidation").length).toBeGreaterThan(1)
    await expect(
      runtime.reconciliation.statesFor({
        actorType: PostgreSQLWorkflow.actorType,
        actorIds: ["flow", "missing"],
      }),
    ).resolves.toEqual({
      flow: { count: 1, effectResult: "effect", reminderResult: "reminder" },
    })
    await expect(
      runtime.reconciliation.orphaned({
        actorType: PostgreSQLWorkflow.actorType,
        ownerIds: [],
      }),
    ).resolves.toMatchObject({
      items: [expect.objectContaining({ actorId: "flow" })],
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
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const dashboardResponse = await dashboard.fetch(
      new Request("http://example.test/instances?actor_id=low"),
      dashboardContext(),
    )
    expect(dashboardResponse.status).toBe(200)
    expect(await dashboardResponse.text()).toContain("flow")
  })

  it("selects PostgreSQL notifications after a probe notification arrives", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    database = postgresql({ connectionString })
    runtime = configure({
      database,
      tableNamePrefix: "postgresql_test_",
      authorizeMessage: () => true,
      logger: quietLogger,
    })

    const capability = await runtime.wakeUpCapability()
    const adapter = await runtime.wakeUpAdapter()

    expect(capability.adapter).toBe("postgresql_notify")
    expect(capability.crossesProcesses).toBe(true)
    expect(capability.reason).toMatch(/probe notification arrived/i)
    expect(adapter).toBeInstanceOf(PostgreSQLWakeUpAdapter)
  })

  it("wakes a listener from a second connection, which a pooled session could not", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    database = postgresql({ connectionString })
    const listener = database.wakeUp({ channelPrefix: "postgresql_probe_test" })
    try {
      const watch = await listener.watch("actors")
      await database.connection((connection) =>
        connection.run("SELECT pg_notify(?, ?)", [listener.channelFor("actors"), "actors"]),
      )

      expect(await watch.wait({ timeoutMilliseconds: 2_000 })).toBe(true)
    } finally {
      await listener.close()
    }
  })

  it("upgrades a pre-skip reminders table on PostgreSQL", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    const prefix = `pg_skip_${crypto.randomUUID().slice(0, 8)}_`
    const reminders = `${prefix}reminders`
    const instanceId = crypto.randomUUID()
    const latestId = crypto.randomUUID()
    const allId = crypto.randomUUID()
    const skipId = crypto.randomUUID()
    const openRuntime = () =>
      createRuntime({
        database: postgresql({ connectionString, maximumConnections: 2 }),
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
        const checks = await connection.all<{ name: string; def: string }>(
          `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
           WHERE conrelid = ?::regclass AND contype = 'c'`,
          [reminders],
        )
        for (const check of checks.filter(({ def }) => def.includes("missed_policy"))) {
          await connection.run(`ALTER TABLE ${reminders} DROP CONSTRAINT "${check.name}"`)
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
          `SELECT column_name AS name FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = ?`,
          [reminders],
        ),
      )
      const checks = await upgradedDatabase.connection((connection) =>
        connection.all<{ def: string }>(
          `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
           WHERE conrelid = ?::regclass AND contype = 'c'`,
          [reminders],
        ),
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
      expect(checks.filter(({ def }) => def.includes("missed_policy"))).toEqual([
        { def: expect.stringContaining("'skip'") },
      ])
      expect(preserved.map((row) => ({ ...row, occurrence: Number(row.occurrence) }))).toEqual([
        { id: allId, missed_policy: "all", occurrence: 0 },
        { id: latestId, missed_policy: "latest", occurrence: 0 },
      ])
      expect(skipRow).toEqual({ missed_policy: "skip", last_run_at_ms: null })
    } finally {
      try {
        await upgradedDatabase.connection(async (connection) => {
          const tables = await connection.all<{ name: string }>(
            `SELECT table_name AS name FROM information_schema.tables
             WHERE table_schema = current_schema()`,
          )
          const owned = tables.map(({ name }) => name).filter((name) => name.startsWith(prefix))
          if (owned.length > 0) {
            await connection.run(`DROP TABLE IF EXISTS ${owned.join(", ")} CASCADE`)
          }
        })
      } finally {
        await upgraded.close()
      }
    }
  })

  it("adds the claimed instance unique index on PostgreSQL", async () => {
    if (!connectionString) throw new Error("PostgreSQL connection string is required")
    const prefix = `pg_claim_${crypto.randomUUID().slice(0, 8)}_`
    const claimed = `${prefix}claimed_messages`
    const indexName = `${prefix}claimed_instance`
    const openRuntime = () =>
      createRuntime({
        database: postgresql({ connectionString, maximumConnections: 2 }),
        tableNamePrefix: prefix,
        authorizeMessage: () => true,
        authorizeQuery: () => true,
        authorizeDestroy: () => true,
        logger: quietLogger,
      })
    const claimedIndex = async (connection: DatabaseConnection) => {
      const rows = await connection.all<{ name: string; is_unique: boolean }>(
        `SELECT a.attname AS name, ix.indisunique AS is_unique
         FROM pg_index ix
         JOIN pg_class t ON t.oid = ix.indrelid
         JOIN pg_class i ON i.oid = ix.indexrelid
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY (ix.indkey)
         WHERE t.oid = to_regclass(?) AND i.relname = ?`,
        [claimed, indexName],
      )
      if (rows.length === 0) return undefined
      return {
        unique: rows.every(({ is_unique }) => Boolean(is_unique)),
        columns: rows.map(({ name }) => name),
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
        await connection.run(`DELETE FROM ${prefix}schema_migrations WHERE version = 16`)
        await connection.run(`DROP INDEX ${indexName}`)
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
      ).rejects.toThrow(/duplicate key|unique/i)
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
        await connection.run(`DROP INDEX ${indexName}`)
        await connection.run(`CREATE INDEX ${indexName} ON ${claimed} (instance_id)`)
      })
      await expect(upgraded.install()).rejects.toThrow(
        `cannot record schema version 16: index ${indexName} on ${claimed} already exists as non-unique on (instance_id) instead of a unique index on (instance_id). Drop or repair the existing index before running install again.`,
      )
      expect(await upgradedDatabase.connection(versions)).toEqual(
        SCHEMA_VERSIONS.filter((version) => version <= 15),
      )
      await upgradedDatabase.connection(async (connection) => {
        await connection.run(`DROP INDEX ${indexName}`)
        await connection.run(`CREATE UNIQUE INDEX ${indexName} ON ${claimed} (instance_id)`)
      })
      await upgraded.install()
      expect(await upgradedDatabase.connection(versions)).toEqual([...SCHEMA_VERSIONS])
    } finally {
      try {
        await upgradedDatabase.connection(async (connection) => {
          const tables = await connection.all<{ name: string }>(
            `SELECT table_name AS name FROM information_schema.tables
             WHERE table_schema = current_schema()`,
          )
          const owned = tables.map(({ name }) => name).filter((name) => name.startsWith(prefix))
          if (owned.length > 0) {
            await connection.run(`DROP TABLE IF EXISTS ${owned.join(", ")} CASCADE`)
          }
        })
      } finally {
        await upgraded.close()
      }
    }
  }, 30_000)

  it("rejects async sends inside a PostgreSQL connection callback", async () => {
    const { database: activeDatabase, runtime: activeRuntime } = await installGuardRuntime()
    database = activeDatabase
    runtime = activeRuntime
    const actorId = `connection-send-${crypto.randomUUID()}`
    const counter = PostgreSQLCounter.ref(actorId)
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
          actorType: PostgreSQLCounter.actorType,
          actorId,
          operation: "increment",
        },
      })
    }
    expect(await messageIdsForActor(activeRuntime, PostgreSQLCounter.actorType, actorId)).toEqual(
      [],
    )
  }, 15_000)

  it("clears connectionActive after a PostgreSQL connection callback returns or throws", async () => {
    const { database: activeDatabase, runtime: activeRuntime } = await installGuardRuntime()
    database = activeDatabase
    runtime = activeRuntime
    const actorId = `connection-scope-${crypto.randomUUID()}`
    const counter = PostgreSQLCounter.ref(actorId)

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
    expect(
      await messageIdsForActor(activeRuntime, PostgreSQLCounter.actorType, actorId),
    ).toHaveLength(1)
  }, 15_000)

  it("allows sends from detached work created inside a PostgreSQL connection after it returns", async () => {
    const { database: activeDatabase, runtime: activeRuntime } = await installGuardRuntime()
    database = activeDatabase
    runtime = activeRuntime
    const actorId = `detached-connection-send-${crypto.randomUUID()}`
    const counter = PostgreSQLCounter.ref(actorId)
    let detachedSend: Promise<unknown> | undefined

    await activeDatabase.connection(async () => {
      detachedSend = new Promise((resolve, reject) => {
        setTimeout(() => {
          counter.send.increment().then(resolve, reject)
        }, 0)
      })
    })

    await expect(detachedSend).resolves.toBeDefined()
    expect(
      await messageIdsForActor(activeRuntime, PostgreSQLCounter.actorType, actorId),
    ).toHaveLength(1)
  }, 15_000)

  it("rejects async sends inside a PostgreSQL transaction callback", async () => {
    const { database: activeDatabase, runtime: activeRuntime } = await installGuardRuntime()
    database = activeDatabase
    runtime = activeRuntime
    const actorId = `transaction-send-${crypto.randomUUID()}`
    const counter = PostgreSQLCounter.ref(actorId)

    const error = await activeDatabase.transaction(async () => {
      expect(activeDatabase.transactionActive()).toBe(true)
      return rejectionWithinBound(counter.send.increment())
    })

    expect(activeDatabase.transactionActive()).toBe(false)
    expect(error).toBeInstanceOf(SyncInsideTransaction)
    expect(error).toMatchObject({
      details: {
        actorType: PostgreSQLCounter.actorType,
        actorId,
        operation: "increment",
      },
    })
    expect(await messageIdsForActor(activeRuntime, PostgreSQLCounter.actorType, actorId)).toEqual(
      [],
    )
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
  database: PostgreSQLDatabase
  runtime: SolidObjectsRuntime
}> {
  if (!connectionString) throw new Error("PostgreSQL connection string is required")
  const activeDatabase = postgresql({ connectionString, maximumConnections: 5 })
  const activeRuntime = configure({
    database: activeDatabase,
    tableNamePrefix: "postgresql_test_",
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    logger: quietLogger,
  })
  activeRuntime.register(PostgreSQLCounter)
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
