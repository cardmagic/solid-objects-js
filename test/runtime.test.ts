import { afterEach, describe, expect, expectTypeOf, it } from "vitest"
import { Actor } from "../src/actor.js"
import { configure, createRuntime, type SolidObjectsRuntime } from "../src/runtime.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import type { ScheduledOperations } from "../src/reference.js"
import { InvalidActor, UnknownOperation } from "../src/errors.js"
import type { MessageReference } from "../src/reference.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0
  lastAuthorizationContext: string | null = null

  get doubled(): number {
    return this.count * 2
  }

  increment({ amount = 1 }: { amount?: number } = {}): number {
    this.count += amount
    return this.count
  }

  recordOptions(argumentsValue: {
    authorizationContext: string
    timeoutMilliseconds: number
  }): void {
    this.lastAuthorizationContext = `${argumentsValue.authorizationContext}:${argumentsValue.timeoutMilliseconds}`
  }

  arm({ amount }: { amount: number }): void {
    this.schedule({
      at: new Date("2030-01-02T03:04:05.000Z"),
      everyMilliseconds: 60_000,
      missed: "all",
    }).increment({ amount })
  }

  armNaNInterval({ amount }: { amount: number }): void {
    this.schedule({
      at: new Date("2030-01-02T03:04:05.000Z"),
      everyMilliseconds: Number.NaN,
    }).increment({ amount })
  }

  armInfiniteInterval({ amount }: { amount: number }): void {
    this.schedule({
      at: new Date("2030-01-02T03:04:05.000Z"),
      everyMilliseconds: Number.POSITIVE_INFINITY,
    }).increment({ amount })
  }

  armFractionalInterval({ amount }: { amount: number }): void {
    this.schedule({
      at: new Date("2030-01-02T03:04:05.000Z"),
      everyMilliseconds: 1500.5,
    }).increment({ amount })
  }

  armInvalidMissed({ amount, missed }: { amount: number; missed: string }): void {
    this.schedule({
      at: new Date("2030-01-02T03:04:05.000Z"),
      missed: missed as "latest" | "all" | "skip",
    }).increment({ amount })
  }

  armKeyed({ item, at }: { item: string; at: number }): void {
    this.schedule({ at: new Date(at), key: item }).increment({ amount: 1 })
  }

  armEmptyKey(): void {
    this.schedule({ at: new Date("2030-01-02T03:04:05.000Z"), key: "" }).increment({ amount: 1 })
  }

  armOversizedKey(): void {
    this.schedule({ at: new Date("2030-01-02T03:04:05.000Z"), key: "k".repeat(300) }).increment({
      amount: 1,
    })
  }

  armSeparatorKey(): void {
    this.schedule({ at: new Date("2030-01-02T03:04:05.000Z"), key: "group:7" }).increment({
      amount: 1,
    })
  }

  armUnknown(): void {
    const actor: Actor = this
    const operations: ScheduledOperations = actor.schedule({
      at: new Date("2030-01-02T03:04:05.000Z"),
    })
    operations.missing!()
  }
}

class AuditLog extends Actor {
  static override readonly actorType = "AuditLog"

  events: string[] = []

  record({ eventName }: { eventName: string }): number {
    this.events = [...this.events, eventName]
    return this.events.length
  }
}

class Account extends Actor {
  static override readonly actorType = "Account"

  disable({ auditLogId }: { auditLogId: string }): void {
    this.sendTo(AuditLog.ref(auditLogId)).record({ eventName: "account_disabled" })
  }

  disableLater({ auditLogId }: { auditLogId: string }): void {
    this.sendTo(AuditLog.ref(auditLogId), {
      availableAt: new Date("2030-01-02T03:04:05.000Z"),
      idempotencyKey: "account-disabled",
    }).record({ eventName: "account_disabled" })
  }

  failAfterSending({ auditLogId }: { auditLogId: string }): void {
    this.sendTo(AuditLog.ref(auditLogId)).record({ eventName: "should_not_commit" })
    throw new Error("account turn failed")
  }
}

class IsolatedLifecycle extends Actor {
  static override readonly actorType = "IsolatedLifecycle"
  static deactivationTargetType: string | null = null
  static lifecycleHadMessage = false

  count = 0

  protected override onActivate(): void {
    IsolatedLifecycle.lifecycleHadMessage ||= this.currentMessage !== undefined
    this.sendTo(AuditLog.ref("lifecycle")).record({ eventName: "activated" })
  }

  protected override onDeactivate(): void {
    IsolatedLifecycle.lifecycleHadMessage ||= this.currentMessage !== undefined
    IsolatedLifecycle.deactivationTargetType = AuditLog.ref("lifecycle").actorType
  }

  increment(): void {
    this.count += 1
  }

  override observables(): Record<string, unknown> {
    return { count: this.count, targetType: AuditLog.ref("lifecycle").actorType }
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
  IsolatedLifecycle.deactivationTargetType = null
  IsolatedLifecycle.lifecycleHadMessage = false
})

describe("typed actor references", () => {
  it("keeps createRuntime isolated while resolving actor references inside its turns", async () => {
    runtime = createRuntime(configuredSettings())
    runtime.register(Account)
    runtime.register(AuditLog)
    await runtime.install()

    await runtime.ref(Account, "account").disable({ auditLogId: "audit" })

    await expect(runtime.ref(AuditLog, "audit").events).resolves.toEqual(["account_disabled"])
  })

  it("keeps lifecycle and observable callbacks inside their isolated runtime", async () => {
    runtime = createRuntime(configuredSettings())
    runtime.register(IsolatedLifecycle)
    runtime.register(AuditLog)
    await runtime.install()
    const message = await runtime.ref(IsolatedLifecycle, "source").send.increment()

    await runtime.testing.drain({ roles: ["actors"] })

    await expect(message.result()).resolves.toBeNull()
    await expect(runtime.ref(AuditLog, "lifecycle").events).resolves.toEqual(["activated"])
    expect(IsolatedLifecycle.deactivationTargetType).toBe(AuditLog.actorType)
    expect(IsolatedLifecycle.lifecycleHadMessage).toBe(false)
  })

  it("invokes messages and reads fields and getters as committed queries", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("primary")

    expect(await counter.increment({ amount: 3 })).toBe(3)
    expect(await counter.count).toBe(3)
    expect(await counter.doubled).toBe(6)
    const snapshot = await counter.snapshot()
    expect(snapshot).toEqual({ count: 3, lastAuthorizationContext: null, doubled: 6 })
    expect(Object.isFrozen(snapshot)).toBe(true)

    expectTypeOf(counter.increment).returns.toEqualTypeOf<Promise<number>>()
    expectTypeOf(counter).toHaveProperty("count").toEqualTypeOf<Promise<number>>()
    expectTypeOf(snapshot.doubled).toEqualTypeOf<number>()
    expectTypeOf(counter).not.toHaveProperty("async")
    expectTypeOf(counter).not.toHaveProperty("sync")
  })

  it("enqueues through send without creating a second sync API", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("background")

    const message = await counter.send.increment({ amount: 4 })

    expectTypeOf(message).toEqualTypeOf<MessageReference<number>>()
    expect(await message.status()).toBe("ready")
    const stored = await runtime.settings.database.connection((connection) =>
      connection.get<{ operation: string; delivery_mode: string }>(
        `SELECT operation, delivery_mode FROM ${runtime?.repository.table("messages")} WHERE id = ?`,
        [message.id],
      ),
    )
    expect(stored).toEqual({ operation: "increment", delivery_mode: "async" })
    expect(await runtime.worker().runUntilIdle()).toBe(1)
    expect(await message.result()).toBe(4)
  })

  it("separates invocation options from actor arguments", async () => {
    const authorizationContexts: unknown[] = []
    runtime = configuredRuntime({
      authorizeMessage: ({ authorizationContext }) => {
        authorizationContexts.push(authorizationContext)
        return authorizationContext === "allowed"
      },
    })
    await runtime.install()
    const counter = Counter.ref("options")

    await counter
      .with({
        authorizationContext: "allowed",
        timeoutMilliseconds: 1_000,
      })
      .recordOptions({
        authorizationContext: "actor argument",
        timeoutMilliseconds: 42,
      })

    expect(authorizationContexts).toEqual(["allowed"])
    expect(await counter.lastAuthorizationContext).toBe("actor argument:42")
  })

  it("separates send options from actor arguments", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("send-options")
    const availableAt = new Date(Date.now() + 60_000)

    const message = await counter.send
      .with({
        availableAt,
        idempotencyKey: "increment-later",
      })
      .increment({ amount: 2 })

    expect(message.requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(message.requestId).not.toBe("increment-later")
    expect(await message.status()).toBe("ready")
    const row = await runtime.settings.database.connection((connection) =>
      connection.get<{
        available_at_ms: number | bigint
      }>(
        `SELECT available_at_ms FROM ${runtime?.repository.table("ready_messages")} WHERE message_id = ?`,
        [message.id],
      ),
    )
    expect(Number(row?.available_at_ms)).toBe(availableAt.getTime())
  })

  it("rejects an invalid availableAt date in async sends", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const counter = Counter.ref("invalid-available-at")

    await expect(
      counter.send.with({ availableAt: new Date(Number.NaN) }).increment({ amount: 1 }),
    ).rejects.toThrow(new TypeError("availableAt must be a valid date"))
    for (const invalidAvailableAt of [
      null as unknown as Date,
      { getTime: () => 0 } as unknown as Date,
      Object.create(Date.prototype) as Date,
    ]) {
      await expect(
        counter.send.with({ availableAt: invalidAvailableAt }).increment({ amount: 1 }),
      ).rejects.toThrow(new TypeError("availableAt must be a valid date"))
    }

    const counts = await runtime.settings.database.connection((connection) =>
      connection.get<{
        instances: number | bigint
        messages: number | bigint
        ready: number | bigint
      }>(
        `SELECT
           (SELECT COUNT(*) FROM ${runtime?.repository.table("instances")}) AS instances,
           (SELECT COUNT(*) FROM ${runtime?.repository.table("messages")}) AS messages,
           (SELECT COUNT(*) FROM ${runtime?.repository.table("ready_messages")}) AS ready`,
      ),
    )
    expect({
      instances: Number(counts?.instances),
      messages: Number(counts?.messages),
      ready: Number(counts?.ready),
    }).toEqual({ instances: 0, messages: 0, ready: 0 })

    const availableAt = new Date(Date.now() + 60_000)
    const delayed = await counter.send.with({ availableAt }).increment({ amount: 2 })
    const delayedRow = await runtime.settings.database.connection((connection) =>
      connection.get<{ available_at_ms: number | bigint }>(
        `SELECT available_at_ms FROM ${runtime?.repository.table("ready_messages")} WHERE message_id = ?`,
        [delayed.id],
      ),
    )
    expect(Number(delayedRow?.available_at_ms)).toBe(availableAt.getTime())

    const immediate = await counter.send.increment({ amount: 3 })
    const immediateRow = await runtime.settings.database.connection((connection) =>
      connection.get<{ available_at_ms: number | bigint }>(
        `SELECT available_at_ms FROM ${runtime?.repository.table("ready_messages")} WHERE message_id = ?`,
        [immediate.id],
      ),
    )
    expect(Number(immediateRow?.available_at_ms)).toBeLessThanOrEqual(Date.now())
  })

  it("rejects an empty actor ID in references", () => {
    const currentRuntime = configuredRuntime()
    runtime = currentRuntime

    expect(() => currentRuntime.ref(Counter, "")).toThrow(
      new InvalidActor("actor ID cannot be empty"),
    )
    expect(() => Counter.ref("")).toThrow(new InvalidActor("actor ID cannot be empty"))
  })

  it("rejects null and undefined actor IDs in references", () => {
    const currentRuntime = configuredRuntime()
    runtime = currentRuntime

    expect(() => currentRuntime.ref(Counter, null as never)).toThrow(
      new InvalidActor("actor ID cannot be empty"),
    )
    expect(() => currentRuntime.ref(Counter, undefined as never)).toThrow(
      new InvalidActor("actor ID cannot be empty"),
    )
    expect(() => Counter.ref(null as never)).toThrow(new InvalidActor("actor ID cannot be empty"))
    expect(() => Counter.ref(undefined as never)).toThrow(
      new InvalidActor("actor ID cannot be empty"),
    )
  })

  it("keeps non-empty string and numeric actor IDs in references", () => {
    runtime = configuredRuntime()

    expect(runtime.ref(Counter, "a").actorId).toBe("a")
    expect(runtime.ref(Counter, 0).actorId).toBe("0")
    expect(Counter.ref("a").actorId).toBe("a")
    expect(Counter.ref(0).actorId).toBe("0")
  })
})

describe("actor-owned delivery", () => {
  it("stages actor-to-actor messages with the fluent operation shape", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const account = Account.ref("account-1")
    const auditLog = AuditLog.ref("global")

    await account.disable({ auditLogId: auditLog.actorId })
    expect(await runtime.worker().runUntilIdle()).toBe(1)

    expect(await auditLog.events).toEqual(["account_disabled"])
  })

  it("does not persist staged delivery when the source turn fails", async () => {
    runtime = configuredRuntime({ maxAttempts: 1 })
    await runtime.install()
    const account = Account.ref("account-2")
    const auditLog = AuditLog.ref("global")
    const message = await account.send.failAfterSending({ auditLogId: auditLog.actorId })

    expect(await runtime.worker().runUntilIdle()).toBe(1)
    expect(await message.status()).toBe("dead")
    expect(await auditLog.events).toEqual([])
  })

  it("keeps outbound delivery options outside message arguments", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await Account.ref("account-3").disableLater({ auditLogId: "global" })

    const row = await runtime.settings.database.connection((connection) =>
      connection.get<{
        request_id: string
        idempotency_key: string | null
        available_at_ms: number | bigint
      }>(
        `SELECT messages.request_id, messages.idempotency_key, ready.available_at_ms
       FROM ${runtime?.repository.table("messages")} messages
       JOIN ${runtime?.repository.table("ready_messages")} ready ON ready.message_id = messages.id
       WHERE messages.actor_type = ?`,
        [AuditLog.actorType],
      ),
    )
    expect(row?.request_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(row?.idempotency_key).toBe("account-disabled")
    expect(Number(row?.available_at_ms)).toBe(new Date("2030-01-02T03:04:05.000Z").getTime())
  })
})

describe("actor reminders", () => {
  it("preserves dynamic callback validation before staging", () => {
    const actor = new Counter("callbacks")
    actor.prepare(new Set(["increment"]))
    const unknownCallback: string = "missing"

    expect(() => actor.emit("effect", { onFailure: unknownCallback })).toThrow(UnknownOperation)
    expect(() => actor.emit("effect", { onSuccess: unknownCallback })).toThrow(UnknownOperation)
    expect(actor.hasIntents()).toBe(false)
    const handle = actor.emit("effect", { onSuccess: "increment", onFailure: "increment" })
    expect(handle.id).toEqual(expect.any(String))
    expect(actor.drainIntents().effects).toEqual([
      {
        id: handle.id,
        name: "effect",
        arguments: {},
        successOperation: "increment",
        failureOperation: "increment",
      },
    ])
  })

  it("stages the selected message and its arguments", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await Counter.ref("scheduled").arm({ amount: 7 })

    const reminder = await runtime.settings.database.connection((connection) =>
      connection.get<{
        name: string
        arguments: string
        run_at_ms: number | bigint
        interval_ms: number | bigint
        missed_policy: string
      }>(`SELECT * FROM ${runtime?.repository.table("reminders")}`),
    )
    expect(reminder).toMatchObject({
      operation: "increment",
      arguments: JSON.stringify({ amount: 7 }),
      missed_policy: "all",
    })
    expect(Number(reminder?.run_at_ms)).toBe(new Date("2030-01-02T03:04:05.000Z").getTime())
    expect(Number(reminder?.interval_ms)).toBe(60_000)
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1500.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects reminder interval %s before staging",
    (everyMilliseconds) => {
      const actor = new Counter("invalid-interval")
      actor.prepare(new Set(["increment"]))

      expect(() =>
        actor
          .schedule({ at: new Date("2030-01-02T03:04:05.000Z"), everyMilliseconds })
          .increment({ amount: 1 }),
      ).toThrow(TypeError)
      expect(actor.hasIntents()).toBe(false)
    },
  )

  it("stores no reminder when the interval is not a positive integer", async () => {
    runtime = configuredRuntime({ maxAttempts: 1 })
    await runtime.install()
    const reference = Counter.ref("invalid-interval")

    const nan = await reference.send.armNaNInterval({ amount: 1 })
    const infinite = await reference.send.armInfiniteInterval({ amount: 1 })
    const fractional = await reference.send.armFractionalInterval({ amount: 1 })

    await runtime.worker().runUntilIdle()

    expect(await nan.status()).toBe("dead")
    expect(await infinite.status()).toBe("dead")
    expect(await fractional.status()).toBe("dead")

    const reminders = await runtime.settings.database.connection((connection) =>
      connection.all<{ id: string }>(`SELECT id FROM ${runtime?.repository.table("reminders")}`),
    )
    expect(reminders).toHaveLength(0)
  })

  it.each(["last", "", "LATEST", "none", null, 7, true, {}])(
    "rejects missed policy %j before staging",
    (missed) => {
      const actor = new Counter("invalid-missed")
      actor.prepare(new Set(["increment"]))

      expect(() =>
        actor
          .schedule({ at: new Date("2030-01-02T03:04:05.000Z"), missed: missed as never })
          .increment({ amount: 1 }),
      ).toThrow(new TypeError("missed reminder policy must be latest, all, or skip"))
      expect(JSON.parse(actor.intentSnapshot())).toMatchObject({
        intents: { reminders: [] },
        openScheduleCalls: [],
      })
    },
  )

  it.each(["latest", "all", "skip"] as const)("accepts missed policy %s", (missed) => {
    const actor = new Counter("valid-missed")
    actor.prepare(new Set(["increment"]))

    actor.schedule({ at: new Date("2030-01-02T03:04:05.000Z"), missed }).increment({ amount: 1 })

    expect(actor.drainIntents().reminders).toEqual([
      expect.objectContaining({ missedPolicy: missed }),
    ])
  })

  it("defaults the missed policy to latest when omitted or undefined", () => {
    const actor = new Counter("default-missed")
    actor.prepare(new Set(["increment"]))
    const at = new Date("2030-01-02T03:04:05.000Z")

    actor.schedule({ at }).increment({ amount: 1 })
    actor.schedule({ at, missed: undefined as never }).increment({ amount: 1 })

    expect(actor.drainIntents().reminders).toEqual([
      expect.objectContaining({ missedPolicy: "latest" }),
      expect.objectContaining({ missedPolicy: "latest" }),
    ])
  })

  it("stores no reminder when the missed policy is invalid", async () => {
    runtime = configuredRuntime({ maxAttempts: 1 })
    await runtime.install()
    const reference = Counter.ref("invalid-missed")

    const last = await reference.send.armInvalidMissed({ amount: 1, missed: "last" })
    const empty = await reference.send.armInvalidMissed({ amount: 1, missed: "" })

    await runtime.worker().runUntilIdle()

    expect(await last.status()).toBe("dead")
    expect(await empty.status()).toBe("dead")

    const reminders = await runtime.settings.database.connection((connection) =>
      connection.all<{ id: string }>(`SELECT id FROM ${runtime?.repository.table("reminders")}`),
    )
    expect(reminders).toHaveLength(0)
    const failed = await runtime.settings.database.connection((connection) =>
      connection.all<{ error: string | null }>(
        `SELECT error FROM ${runtime?.repository.table("messages")} ORDER BY id`,
      ),
    )
    expect(failed).toHaveLength(2)
    for (const row of failed) {
      expect(row.error).toContain("TypeError")
      expect(row.error).toContain("missed reminder policy must be latest, all, or skip")
    }
  })

  it("gives each key its own alarm", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reference = Counter.ref("keyed")

    await reference.armKeyed({ item: "a", at: new Date("2030-01-02T03:04:05.000Z").getTime() })
    await reference.armKeyed({ item: "b", at: new Date("2030-01-03T03:04:05.000Z").getTime() })

    const reminders = await runtime.settings.database.connection((connection) =>
      connection.all<{ operation: string; message_operation: string | null }>(
        `SELECT operation, message_operation FROM ${runtime?.repository.table("reminders")}
         ORDER BY operation`,
      ),
    )
    expect(reminders.map((reminder) => reminder.operation)).toEqual(["increment:a", "increment:b"])
    expect(reminders.every((reminder) => reminder.message_operation === "increment")).toBe(true)
  })

  it("moves only the alarm whose key is scheduled again", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reference = Counter.ref("keyed-move")
    const moved = new Date("2030-06-01T00:00:00.000Z").getTime()

    await reference.armKeyed({ item: "a", at: new Date("2030-01-02T03:04:05.000Z").getTime() })
    await reference.armKeyed({ item: "b", at: new Date("2030-01-03T03:04:05.000Z").getTime() })
    await reference.armKeyed({ item: "a", at: moved })

    const reminders = await runtime.settings.database.connection((connection) =>
      connection.all<{ operation: string; run_at_ms: number | bigint }>(
        `SELECT operation, run_at_ms FROM ${runtime?.repository.table("reminders")}
         ORDER BY operation`,
      ),
    )
    expect(reminders).toHaveLength(2)
    expect(Number(reminders[0]?.run_at_ms)).toBe(moved)
    expect(Number(reminders[1]?.run_at_ms)).toBe(new Date("2030-01-03T03:04:05.000Z").getTime())
  })

  it("keeps naming an unkeyed alarm for its operation", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await Counter.ref("unkeyed").arm({ amount: 7 })

    const reminder = await runtime.settings.database.connection((connection) =>
      connection.get<{ operation: string; message_operation: string | null }>(
        `SELECT operation, message_operation FROM ${runtime?.repository.table("reminders")}`,
      ),
    )
    expect(reminder?.operation).toBe("increment")
    expect(reminder?.message_operation).toBe("increment")
  })

  it("runs a keyed alarm against the operation it was scheduled with", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reference = Counter.ref("keyed-delivery")
    await reference.armKeyed({ item: "a", at: Date.now() - 1_000 })

    expect(await runtime.reminderScheduler().runOnce()).toBe(1)
    await runtime.worker().runUntilIdle()

    expect(await reference.increment({ amount: 0 })).toBe(1)
  })

  it("refuses an empty key", async () => {
    runtime = configuredRuntime({ maxAttempts: 1 })
    await runtime.install()
    const message = await Counter.ref("keyed-empty").send.armEmptyKey()

    await runtime.worker().runUntilIdle()

    expect(await message.status()).toBe("dead")
  })

  it("allows a key to hold the separator, since the operation may not", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    await Counter.ref("keyed-separator").armSeparatorKey()

    const reminder = await runtime.settings.database.connection((connection) =>
      connection.get<{ operation: string; message_operation: string | null }>(
        `SELECT operation, message_operation FROM ${runtime?.repository.table("reminders")}`,
      ),
    )
    expect(reminder?.operation).toBe("increment:group:7")
    expect(reminder?.message_operation).toBe("increment")
  })

  it("refuses a composed name longer than the database holds", async () => {
    runtime = configuredRuntime({ maxAttempts: 1 })
    await runtime.install()
    const message = await Counter.ref("keyed-long").send.armOversizedKey()

    await runtime.worker().runUntilIdle()

    expect(await message.status()).toBe("dead")
  })

  it("rejects unknown reminder messages before persistence", async () => {
    runtime = configuredRuntime({ maxAttempts: 1 })
    await runtime.install()
    const message = await Counter.ref("invalid-reminder").send.armUnknown()

    expect(await runtime.worker().runUntilIdle()).toBe(1)
    expect(await message.status()).toBe("dead")
    const reminder = await runtime.settings.database.connection((connection) =>
      connection.get(`SELECT id FROM ${runtime?.repository.table("reminders")}`),
    )
    expect(reminder).toBeUndefined()
    expect(UnknownOperation).toBeDefined()
  })
})

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  return configure(configuredSettings(overrides))
}

function configuredSettings(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsConfiguration {
  return {
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    maxAttempts: 2,
    ...overrides,
  }
}
