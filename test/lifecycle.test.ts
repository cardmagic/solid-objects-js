import { afterEach, describe, expect, it, vi } from "vitest"
import { Actor } from "../src/actor.js"
import type { InstrumentationEvent, SolidObjectsConfiguration } from "../src/configuration.js"
import { StateMigrationError } from "../src/errors.js"
import type { JsonObject } from "../src/types.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import { sqlite } from "../src/database/sqlite.js"
import type { Database, DatabaseConnection } from "../src/database/types.js"
import { expectPortableEvents } from "./support/portable-telemetry.js"

class LifecycleCounter extends Actor {
  static override readonly actorType = "LifecycleCounter"

  count = 0

  increment(): number {
    this.count += 1
    return this.count
  }

  async incrementSlowly(): Promise<number> {
    await new Promise((resolve) => setTimeout(resolve, 60))
    this.count += 1
    return this.count
  }
}

class FairActor extends Actor {
  static override readonly actorType = "FairActor"
  static runs: string[] = []

  record(): void {
    FairActor.runs.push(this.actorId)
  }

  async recordSlowly(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 20))
    FairActor.runs.push(this.actorId)
  }
}

class CachedActor extends Actor {
  static override readonly actorType = "CachedActor"
  static activations = 0
  static deactivations = 0

  count = 0
  #activation = 0

  protected override onActivate(): void {
    this.#activation = ++CachedActor.activations
  }

  protected override onDeactivate(): void {
    CachedActor.deactivations += 1
  }

  increment(): { activation: number; count: number } {
    this.count += 1
    return { activation: this.#activation, count: this.count }
  }

  failAfterMutation(): void {
    this.count += 1
    throw new Error("rollback")
  }

  readIdentity(): { activation: number; count: number } {
    return { activation: this.#activation, count: this.count }
  }
}

class FailingLifecycleActor extends Actor {
  static override readonly actorType = "FailingLifecycleActor"

  static activationFailure = false

  protected override onActivate(): void {
    if (FailingLifecycleActor.activationFailure) throw new Error("activation failed")
  }

  protected override onDeactivate(): void {
    throw new Error("deactivation failed")
  }

  work(): string {
    return "done"
  }
}

class SlowDeactivationActor extends Actor {
  static override readonly actorType = "SlowDeactivationActor"
  static deactivationStarted: () => void = () => {}
  static deactivationFinished: Promise<void> = Promise.resolve()

  run(): void {}

  protected override async onDeactivate(): Promise<void> {
    SlowDeactivationActor.deactivationStarted()
    await SlowDeactivationActor.deactivationFinished
  }
}

class MigratingActor extends Actor {
  static override readonly actorType = "MigratingActor"
  static override readonly stateVersion = 2
  static migrationFails = true
  static override readonly migrations = [
    {
      from: 1,
      to: 2,
      migrate: (state: JsonObject): JsonObject => {
        if (MigratingActor.migrationFails) throw new Error("broken migration")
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

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  vi.useRealTimers()
  await runtime?.close()
  runtime = undefined
  FairActor.runs = []
  CachedActor.activations = 0
  CachedActor.deactivations = 0
  FailingLifecycleActor.activationFailure = false
  SlowDeactivationActor.deactivationStarted = () => {}
  SlowDeactivationActor.deactivationFinished = Promise.resolve()
  MigratingActor.migrationFails = true
})

describe("runtime lifecycle", () => {
  it("runs configured workers until the abort signal and stops their processes", async () => {
    runtime = configuredRuntime({
      workerCount: 2,
      effectWorkerCount: 0,
      reminderSchedulerCount: 0,
      broadcastWorkerCount: 0,
    })
    await runtime.install()
    const message = await LifecycleCounter.ref("supervised").send.increment()
    const controller = new AbortController()
    const running = runtime.run(controller.signal)

    await eventually(async () => (await message.status()) === "completed")
    controller.abort()
    await running

    expect(await message.result()).toBe(1)
    const processes = await runtime.settings.database.connection((connection) =>
      connection.all<{
        shutdown_state: string
      }>(`SELECT shutdown_state FROM ${runtime?.repository.table("processes")}`),
    )
    expect(processes).toHaveLength(2)
    expect(processes.every((process) => process.shutdown_state === "stopped")).toBe(true)
  })

  it("records draining while a worker finishes graceful shutdown", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    runtime.register(SlowDeactivationActor)
    await runtime.install()
    const worker = runtime.worker()
    await SlowDeactivationActor.ref("slow-stop").send.run()
    expect(await worker.runOnce()).toBe(1)
    let reportDeactivationStarted: () => void = () => {}
    const deactivationStarted = new Promise<void>((resolve) => {
      reportDeactivationStarted = resolve
    })
    let finishDeactivation: () => void = () => {}
    SlowDeactivationActor.deactivationStarted = reportDeactivationStarted
    SlowDeactivationActor.deactivationFinished = new Promise<void>((resolve) => {
      finishDeactivation = resolve
    })

    const stopping = worker.stop()
    await deactivationStarted

    const draining = await runtime.processes.all()
    expect(draining).toEqual([
      expect.objectContaining({
        id: worker.processId,
        shutdownState: "draining",
        shutdownRequestedAt: expect.any(Date),
      }),
    ])

    finishDeactivation()
    await stopping
    expect(await runtime.processes.all()).toEqual([
      expect.objectContaining({ id: worker.processId, shutdownState: "stopped" }),
    ])
  })

  it("returns a message to ready when actor hydration fails", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    runtime = configuredRuntime({ logger })
    runtime.register(MigratingActor)
    await runtime.install()
    const message = await MigratingActor.ref("migration").send.increment()
    await runtime.settings.database.connection((connection) =>
      connection.run(
        `UPDATE ${runtime?.repository.table("instances")} SET state_version = 1
         WHERE actor_type = ? AND actor_id = ?`,
        [MigratingActor.actorType, "migration"],
      ),
    )
    const worker = runtime.worker()

    expect(await worker.runOnce()).toBe(0)

    expect(await message.status()).toBe("ready")
    const failedSetup = await runtime.settings.database.connection(async (connection) => ({
      instance: await connection.get<{ activation_owner_id: string | null }>(
        `SELECT activation_owner_id FROM ${runtime?.repository.table("instances")}
         WHERE actor_type = ? AND actor_id = ?`,
        [MigratingActor.actorType, "migration"],
      ),
      message: await connection.get<{ attempt_count: number | bigint }>(
        `SELECT attempt_count FROM ${runtime?.repository.table("messages")} WHERE id = ?`,
        [message.id],
      ),
    }))
    expect(failedSetup.instance?.activation_owner_id).toBeNull()
    expect(Number(failedSetup.message?.attempt_count)).toBe(0)
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "solid_objects.worker.setup_failed",
        errorName: "StateMigrationError",
      }),
    )

    MigratingActor.migrationFails = false
    expect(await worker.runOnce()).toBe(1)
    await expect(message.result()).resolves.toBe(1)
    await worker.stop()
  })

  it("surfaces actor hydration failure to a waiting caller without consuming an attempt", async () => {
    runtime = configuredRuntime()
    runtime.register(MigratingActor)
    await runtime.install()
    const message = await MigratingActor.ref("caller-migration").send.increment()
    await runtime.settings.database.connection((connection) =>
      connection.run(
        `UPDATE ${runtime?.repository.table("instances")} SET state_version = 1
         WHERE actor_type = ? AND actor_id = ?`,
        [MigratingActor.actorType, "caller-migration"],
      ),
    )

    await expect(message.wait()).rejects.toThrow(StateMigrationError)

    expect(await message.status()).toBe("ready")
    const stored = await runtime.repository.findMessage(message.id)
    expect(Number(stored?.attempt_count)).toBe(0)
  })

  it("does not start workers for an already-aborted signal", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const controller = new AbortController()
    controller.abort()

    await runtime.run(controller.signal)

    const processes = await runtime.settings.database.connection((connection) =>
      connection.all(`SELECT id FROM ${runtime?.repository.table("processes")}`),
    )
    expect(processes).toEqual([])
  })

  it("refuses to close while supervised workers are running", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const controller = new AbortController()
    const running = runtime.run(controller.signal)

    await expect(runtime.close()).rejects.toThrow("abort runtime.run()")
    controller.abort()
    await running
  })

  it("cleans up constructed components and resets after a factory fails", async () => {
    runtime = configuredRuntime()
    const requestShutdown = vi.fn()
    const stop = vi.fn()
    runtime.registerComponent(() => ({
      run: async () => {},
      requestShutdown,
      stopped: () => false,
      stop,
    }))
    runtime.registerComponent(() => {
      throw new Error("component construction failed")
    })

    await expect(runtime.run(new AbortController().signal)).rejects.toThrow(
      "component construction failed",
    )
    expect(requestShutdown).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledOnce()
    await expect(runtime.run(new AbortController().signal)).rejects.toThrow(
      "component construction failed",
    )
  })

  it("rebuilds a component through its factory after an unexpected exit", async () => {
    const events: string[] = []
    let builds = 0
    let runs = 0
    runtime = configuredRuntime({
      supervisorRestartDelayMilliseconds: 1,
      instrumentation: ({ name }) => events.push(name),
    })
    runtime.registerComponent(() => {
      builds += 1
      let stopping = false
      return {
        run: async (signal) => {
          runs += 1
          if (runs === 1) throw new Error("component crashed")
          await aborted(signal)
          stopping = true
        },
        requestShutdown: () => {
          stopping = true
        },
        stopped: () => stopping,
        stop: () => {
          stopping = true
        },
      }
    })
    await runtime.install()
    const controller = new AbortController()
    const running = runtime.run(controller.signal)

    await eventually(() => builds >= 2 && runs >= 2)
    controller.abort()
    await running

    expect(events).toContain("solid_objects.supervisor.role_replaced")
  })

  it("paces a component factory that keeps failing", async () => {
    let builds = 0
    const buildTimes: number[] = []
    let fourthBuild: (() => void) | undefined
    const builtFourTimes = new Promise<void>((resolve) => {
      fourthBuild = resolve
    })
    runtime = configuredRuntime({
      supervisorRestartDelayMilliseconds: 10,
      supervisorMaximumRestartDelayMilliseconds: 20,
    })
    runtime.registerComponent(() => {
      builds += 1
      buildTimes.push(performance.now())
      if (builds === 4) fourthBuild?.()
      if (builds > 1) throw new Error("factory unavailable")
      return {
        run: async () => {
          throw new Error("component unavailable")
        },
        requestShutdown: () => {},
        stopped: () => true,
        stop: () => {},
      }
    })
    await runtime.install()
    const controller = new AbortController()
    const running = runtime.run(controller.signal)

    await builtFourTimes
    controller.abort()
    await running

    expect(builds).toBe(4)
    expect((buildTimes[3] ?? 0) - (buildTimes[0] ?? 0)).toBeGreaterThanOrEqual(40)
  })

  it("does not replace a failed component after shutdown", async () => {
    let builds = 0
    let fail: (() => void) | undefined
    runtime = configuredRuntime({ supervisorRestartDelayMilliseconds: 1 })
    runtime.registerComponent(() => {
      builds += 1
      return {
        run: () =>
          new Promise<void>((_resolve, reject) => {
            fail = () => reject(new Error("late failure"))
          }),
        requestShutdown: () => fail?.(),
        stopped: () => false,
        stop: () => {},
      }
    })
    await runtime.install()
    const controller = new AbortController()
    const running = runtime.run(controller.signal)
    await eventually(() => fail !== undefined)

    controller.abort()
    await running
    const buildsAtShutdown = builds

    expect(builds).toBe(buildsAtShutdown)
  })

  it("bounds shutdown when a component ignores cancellation", async () => {
    const events: Array<{ name: string; attributes: Record<string, unknown> }> = []
    let releaseRun: (() => void) | undefined
    let componentStarted: (() => void) | undefined
    const stop = vi.fn()
    const started = new Promise<void>((resolve) => {
      componentStarted = resolve
    })
    runtime = configuredRuntime({
      shutdownTimeoutMilliseconds: 20,
      instrumentation: (event) => events.push(event),
    })
    runtime.registerComponent(() => ({
      run: () =>
        new Promise<void>((resolve) => {
          releaseRun = resolve
          componentStarted?.()
        }),
      requestShutdown: () => {},
      stopped: () => false,
      stop,
    }))
    await runtime.install()
    const controller = new AbortController()
    const running = runtime.run(controller.signal)
    await started

    controller.abort()
    const outcome = await Promise.race([
      running.then(() => "stopped"),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 200)),
    ])
    releaseRun?.()
    await running

    expect(outcome).toBe("stopped")
    expect(stop).toHaveBeenCalledOnce()
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "solid_objects.supervisor.component_shutdown_timeout",
        attributes: expect.objectContaining({ phase: "run" }),
      }),
    )
  })

  it("bounds a component stop that never settles", async () => {
    const events: Array<{ name: string; attributes: Record<string, unknown> }> = []
    runtime = configuredRuntime({
      shutdownTimeoutMilliseconds: 20,
      instrumentation: (event) => events.push(event),
    })
    runtime.registerComponent(() => ({
      run: (signal) => aborted(signal),
      requestShutdown: () => {},
      stopped: () => false,
      stop: () => new Promise<void>(() => {}),
    }))
    await runtime.install()
    const controller = new AbortController()
    const running = runtime.run(controller.signal)
    controller.abort()

    const outcome = await Promise.race([
      running.then(() => "stopped"),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 200)),
    ])

    expect(outcome).toBe("stopped")
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "solid_objects.supervisor.component_shutdown_timeout",
        attributes: expect.objectContaining({ phase: "stop" }),
      }),
    )
  })

  it("renews the activation lease while a long message is running", async () => {
    useControlledClock()
    runtime = configuredRuntime(
      {
        leaseDurationMilliseconds: 30,
        leaseRenewalIntervalMilliseconds: 5,
      },
      { controlledClock: true },
    )
    await runtime.install()

    expect(await advanceUntil(LifecycleCounter.ref("slow").incrementSlowly(), 100)).toBe(1)
  })

  it("reuses a hydrated actor while its activation is idle", async () => {
    runtime = configuredRuntime()
    runtime.register(CachedActor)
    await runtime.install()
    const worker = runtime.worker()
    const reference = CachedActor.ref("cached")
    const first = await reference.send.increment()

    expect(await worker.runOnce()).toBe(1)
    expect(await first.result()).toEqual({ activation: 1, count: 1 })

    const second = await reference.send.increment()
    expect(await worker.runOnce()).toBe(1)

    expect(await second.result()).toEqual({ activation: 1, count: 2 })
    expect(CachedActor.activations).toBe(1)
    await worker.stop()
    expect(CachedActor.deactivations).toBe(1)
  })

  it("claims another actor when an earlier candidate loses its lease race", async () => {
    runtime = configuredRuntime({ claimScanLimit: 2 })
    await runtime.install()
    const first = await LifecycleCounter.ref("first-candidate").send.increment()
    const second = await LifecycleCounter.ref("second-candidate").send.increment()
    await runtime.settings.database.connection(async (connection) => {
      await connection.run(
        `UPDATE ${runtime?.repository.table("ready_messages")} SET available_at_ms = 0 WHERE message_id = ?`,
        [first.id],
      )
      await connection.run(
        `UPDATE ${runtime?.repository.table("ready_messages")} SET available_at_ms = 1 WHERE message_id = ?`,
        [second.id],
      )
    })
    await runtime.repository.registerProcess("race-winner", "worker")
    const originalRun = runtime.settings.database.transaction.bind(runtime.settings.database)
    let leaseUpdates = 0
    const transaction = vi
      .spyOn(runtime.settings.database, "transaction")
      .mockImplementation((callback) =>
        originalRun((connection) =>
          callback({
            get: connection.get.bind(connection),
            all: connection.all.bind(connection),
            nowMilliseconds: connection.nowMilliseconds.bind(connection),
            run: async (sql, parameters) => {
              if (sql.includes("SET activation_owner_id")) {
                leaseUpdates += 1
                if (leaseUpdates === 1) return { changes: 0 }
              }
              return connection.run(sql, parameters)
            },
          }),
        ),
      )

    const turn = await runtime.repository.claim("race-winner")

    expect(turn?.message.id).toBe(second.id)
    expect(await first.status()).toBe("ready")
    expect(await second.status()).toBe("claimed")
    transaction.mockRestore()
  })

  it("restores cached state after a failed turn", async () => {
    runtime = configuredRuntime({ maxAttempts: 1 })
    runtime.register(CachedActor)
    await runtime.install()
    const worker = runtime.worker()
    const reference = CachedActor.ref("rollback")
    const failed = await reference.send.failAfterMutation()

    expect(await worker.runOnce()).toBe(1)
    await expect(failed.result()).rejects.toMatchObject({ details: { message: "rollback" } })

    const identity = await reference.send.readIdentity()
    expect(await worker.runOnce()).toBe(1)
    expect(await identity.result()).toEqual({ activation: 1, count: 0 })
    await worker.stop()
  })

  it("releases an activation after its idle timeout", async () => {
    runtime = configuredRuntime({ idleDeactivationTimeoutMilliseconds: 0 })
    runtime.register(CachedActor)
    await runtime.install()
    const worker = runtime.worker()
    await CachedActor.ref("idle").send.increment()

    expect(await worker.runOnce()).toBe(1)
    expect(await worker.runOnce()).toBe(0)

    const instance = await runtime.settings.database.connection((connection) =>
      connection.get<{ activation_owner_id: string | null }>(
        `SELECT activation_owner_id FROM ${runtime?.repository.table("instances")}
         WHERE actor_type = ? AND actor_id = ?`,
        [CachedActor.actorType, "idle"],
      ),
    )
    expect(instance?.activation_owner_id).toBeNull()
    expect(CachedActor.deactivations).toBe(1)
  })

  it("renews an idle cached activation before its lease expires", async () => {
    useControlledClock()
    runtime = configuredRuntime(
      {
        leaseDurationMilliseconds: 40,
        leaseRenewalIntervalMilliseconds: 10,
        idleDeactivationTimeoutMilliseconds: 100,
      },
      { controlledClock: true },
    )
    runtime.register(CachedActor)
    await runtime.install()
    const worker = runtime.worker()
    const reference = CachedActor.ref("renewed")
    await reference.send.increment()
    expect(await worker.runOnce()).toBe(1)
    await vi.advanceTimersByTimeAsync(20)

    expect(await worker.runOnce()).toBe(0)
    await vi.advanceTimersByTimeAsync(25)
    const message = await reference.send.increment()
    expect(await worker.runOnce()).toBe(1)

    expect(await message.result()).toEqual({ activation: 1, count: 2 })
    await worker.stop()
  })

  it("wakes a polling worker in time to renew an idle activation", async () => {
    useControlledClock()
    runtime = configuredRuntime(
      {
        pollingIntervalMilliseconds: 1_000,
        leaseDurationMilliseconds: 40,
        leaseRenewalIntervalMilliseconds: 10,
        idleDeactivationTimeoutMilliseconds: 100,
      },
      { controlledClock: true },
    )
    runtime.register(CachedActor)
    await runtime.install()
    const reference = CachedActor.ref("polling")
    const controller = new AbortController()
    const running = runtime.run(controller.signal)

    expect(await advanceUntil(reference.increment(), 1_000)).toEqual({ activation: 1, count: 1 })
    await vi.advanceTimersByTimeAsync(55)
    expect(await advanceUntil(reference.increment(), 1_000)).toEqual({ activation: 1, count: 2 })

    controller.abort()
    await running
  })

  it("releases leases when lifecycle hooks fail", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    runtime = configuredRuntime({ logger, maxAttempts: 1 })
    runtime.register(FailingLifecycleActor)
    await runtime.install()
    FailingLifecycleActor.activationFailure = true
    const activationFailure = await FailingLifecycleActor.ref("activate").send.work()

    await expect(runtime.worker().runUntilIdle()).rejects.toThrow("activation failed")
    expect(await activationFailure.status()).toBe("ready")
    const stored = await runtime.repository.findMessage(activationFailure.id)
    expect(Number(stored?.attempt_count)).toBe(0)

    FailingLifecycleActor.activationFailure = false
    await expect(activationFailure.wait()).resolves.toBe("done")
    const owners = await runtime.settings.database.connection((connection) =>
      connection.all<{ activation_owner_id: string | null }>(
        `SELECT activation_owner_id FROM ${runtime?.repository.table("instances")}
         WHERE actor_type = ?`,
        [FailingLifecycleActor.actorType],
      ),
    )
    expect(owners.every(({ activation_owner_id }) => activation_owner_id === null)).toBe(true)
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: "solid_objects.activation.deactivation_failed" }),
    )
  })

  it("recovers an expired claimed message", async () => {
    const events: InstrumentationEvent[] = []
    runtime = configuredRuntime({
      instrumentation: (event) => {
        events.push(event)
      },
    })
    await runtime.install()
    const reference = LifecycleCounter.ref("recovered")
    const message = await reference.send.increment()
    await runtime.repository.registerProcess("abandoned", "worker")
    const abandonedTurn = await runtime.repository.claim("abandoned")
    expect(abandonedTurn?.message.id).toBe(message.id)
    await runtime.settings.database.connection((connection) =>
      connection.run(
        `UPDATE ${runtime?.repository.table("instances")}
       SET activation_expires_at_ms = 0 WHERE id = ?`,
        [abandonedTurn?.instance.id],
      ),
    )

    expect(await runtime.worker().runUntilIdle()).toBe(1)

    expect(await message.result()).toBe(1)
    const stored = await runtime.repository.findMessage(message.id)
    expect(Number(stored?.attempt_count)).toBe(2)
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "solid_objects.recovery.reclaimed",
          attempt: 2,
          messageId: message.id,
        }),
      ]),
    )
    expectPortableEvents(events, ["recovery.reclaimed"])
  })

  it("drains a bounded activation pass before yielding", async () => {
    runtime = configuredRuntime({ maxMessagesPerActivationPass: 2 })
    runtime.register(FairActor)
    await runtime.install()
    const actor = FairActor.ref("hot")
    await actor.send.record()
    await actor.send.record()
    await actor.send.record()

    expect(await runtime.worker().runOnce()).toBe(2)
    expect(FairActor.runs).toEqual(["hot", "hot"])
    expect(await runtime.worker().runUntilIdle()).toBe(1)
  })

  it("bounds an activation pass by elapsed time", async () => {
    runtime = configuredRuntime({
      maxMessagesPerActivationPass: 50,
      maxActivationDurationMilliseconds: 5,
    })
    runtime.register(FairActor)
    await runtime.install()
    const actor = FairActor.ref("slow")
    await actor.send.recordSlowly()
    await actor.send.record()
    const worker = runtime.worker()

    expect(await worker.runOnce()).toBe(1)
    expect(FairActor.runs).toEqual(["slow"])
    expect(await worker.runUntilIdle()).toBe(1)
  })

  it("yields a hot actor so an older waiting actor runs next", async () => {
    runtime = configuredRuntime({ maxMessagesPerActivationPass: 1 })
    runtime.register(FairActor)
    await runtime.install()
    await FairActor.ref("hot").send.record()
    await FairActor.ref("hot").send.record()
    await FairActor.ref("waiting").send.record()
    await runtime.settings.database.connection(async (connection) => {
      await connection.run(
        `UPDATE ${runtime?.repository.table("ready_messages")}
         SET available_at_ms = CASE
           WHEN instance_id = (SELECT id FROM ${runtime?.repository.table("instances")} WHERE actor_id = 'hot') THEN 0
           ELSE 1
         END`,
      )
    })
    const worker = runtime.worker()

    expect(await worker.runOnce()).toBe(1)
    expect(await worker.runOnce()).toBe(1)

    expect(FairActor.runs).toEqual(["hot", "waiting"])
  })

  it("closes idempotently", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await runtime.close()
    await runtime.close()
  })
})

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
  options: { controlledClock?: boolean } = {},
): SolidObjectsRuntime {
  const database = sqlite({ path: ":memory:" })
  return configure({
    database: options.controlledClock ? clockedDatabase(database) : database,
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    maxAttempts: 3,
    ...overrides,
  })
}

function useControlledClock(): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate", "performance", "Date"],
  })
}

function clockedDatabase(database: Database): Database {
  const clockedConnection = (connection: DatabaseConnection): DatabaseConnection => ({
    run: connection.run.bind(connection),
    get: connection.get.bind(connection),
    all: connection.all.bind(connection),
    nowMilliseconds: async () => Date.now(),
  })
  return {
    family: database.family,
    schemaIdentity: database.schemaIdentity,
    transactionActive: () => database.transactionActive?.() ?? false,
    connection: (callback) =>
      database.connection((connection) => callback(clockedConnection(connection))),
    transaction: (callback, options) =>
      database.transaction((connection) => callback(clockedConnection(connection)), options),
    close: () => database.close(),
  }
}

async function advanceUntil<Value>(
  promise: Promise<Value>,
  maximumMilliseconds: number,
): Promise<Value> {
  let settled = false
  let failed = false
  let value: Value | undefined
  let failure: unknown
  void promise.then(
    (result) => {
      settled = true
      value = result
    },
    (error: unknown) => {
      settled = true
      failed = true
      failure = error
    },
  )
  for (let elapsed = 0; elapsed < maximumMilliseconds && !settled; elapsed += 1) {
    await vi.advanceTimersByTimeAsync(1)
  }
  if (!settled) throw new Error(`operation did not settle within ${maximumMilliseconds}ms`)
  if (failed) throw failure
  return value as Value
}

async function eventually(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (await condition()) return
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error("condition was not met")
}

function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
}
