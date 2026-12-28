import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { sqliteWasm, type SQLiteWasmDatabase } from "../src/database/sqlite-wasm.js"
import { SyncInsideTransaction } from "../src/errors.js"
import type { ActorReference } from "../src/reference.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "WriteScopeCounter"

  count = 0

  inc(): number {
    this.count += 1
    return this.count
  }
}

class OrderActor extends Actor {
  static override readonly actorType = "WriteScopeOrderActor"

  count = 0
  orders = 0

  place(): void {
    this.orders += 1
    this.emit("write-scope-settle", { arguments: { order: "one" } })
  }

  touch(): void {
    this.count += 1
  }

  override observables(): { count: number } {
    return { count: this.count }
  }
}

class PoisonActor extends Actor {
  static override readonly actorType = "WriteScopePoisonActor"

  run(): void {
    throw new Error("poison message")
  }
}

class ReminderActor extends Actor {
  static override readonly actorType = "WriteScopeReminderActor"

  count = 0

  arm({ at }: { at: string }): void {
    this.schedule({ at: new Date(at) }).increment()
  }

  increment(): void {
    this.count += 1
  }
}

type SettleArguments = { order?: string; operation?: string }

const WRITE_BOUND_MILLISECONDS = 500
const IDEMPOTENCY_KEY = "write-inside-database-scope"

type DatabaseScope = "transaction" | "connection"

interface WriteGuardContext {
  runtime: SolidObjectsRuntime
  counter: ActorReference<Counter>
}

interface WriteCase {
  name: string
  write: (context: WriteGuardContext) => Promise<unknown>
  details: (actorId: string) => { actorType: string; actorId: string; operation: string }
}

const writeCases: readonly WriteCase[] = [
  {
    name: "reference.destroy",
    write: ({ counter }) => counter.destroy(),
    details: (actorId) => ({ actorType: Counter.actorType, actorId, operation: "destroy" }),
  },
  {
    name: "runtime.destroy",
    write: ({ runtime, counter }) => runtime.destroy(counter),
    details: (actorId) => ({ actorType: Counter.actorType, actorId, operation: "destroy" }),
  },
  {
    name: "runtime.administration.pause",
    write: ({ runtime, counter }) =>
      runtime.administration.pause({ actorType: Counter.actorType, actorId: counter.actorId }),
    details: (actorId) => ({ actorType: Counter.actorType, actorId, operation: "pause" }),
  },
  {
    name: "runtime.administration.resume",
    write: ({ runtime, counter }) =>
      runtime.administration.resume({ actorType: Counter.actorType, actorId: counter.actorId }),
    details: (actorId) => ({ actorType: Counter.actorType, actorId, operation: "resume" }),
  },
  {
    name: "runtime.deadLetters.retry",
    write: ({ runtime }) => runtime.deadLetters.retry("missing"),
    details: () => ({ actorType: "dead_letters", actorId: "missing", operation: "retry" }),
  },
  {
    name: "runtime.deadLetters.effects.retry",
    write: ({ runtime }) => runtime.deadLetters.effects.retry("missing"),
    details: () => ({ actorType: "effect_dead_letters", actorId: "missing", operation: "retry" }),
  },
  {
    name: "runtime.deadLetters.broadcasts.retry",
    write: ({ runtime }) => runtime.deadLetters.broadcasts.retry("missing"),
    details: () => ({
      actorType: "broadcast_dead_letters",
      actorId: "missing",
      operation: "retry",
    }),
  },
  {
    name: "runtime.deadLetters.effects.redrive",
    write: ({ runtime }) => runtime.deadLetters.effects.redrive(),
    details: () => ({ actorType: "redrives", actorId: "", operation: "start" }),
  },
  {
    name: "runtime.deadLetters.broadcasts.redrive",
    write: ({ runtime }) => runtime.deadLetters.broadcasts.redrive(),
    details: () => ({ actorType: "redrives", actorId: "", operation: "start" }),
  },
  {
    name: "runtime.redrives.start",
    write: ({ runtime }) =>
      runtime.redrives.start({
        kind: "effect",
        filters: { actorType: null, failedAfter: null, limit: null },
      }),
    details: () => ({ actorType: "redrives", actorId: "", operation: "start" }),
  },
  {
    name: "runtime.redrives.cancel",
    write: ({ runtime }) => runtime.redrives.cancel("missing"),
    details: () => ({ actorType: "redrives", actorId: "missing", operation: "cancel" }),
  },
  {
    name: "runtime.redrives.advance",
    write: ({ runtime }) => runtime.redrives.advance(),
    details: () => ({ actorType: "redrives", actorId: "", operation: "advance" }),
  },
  {
    name: "runtime.reminders.resume",
    write: ({ runtime }) => runtime.reminders.resume("missing"),
    details: () => ({ actorType: "reminders", actorId: "missing", operation: "resume" }),
  },
  {
    name: "runtime.retention.prune",
    write: ({ runtime }) => runtime.retention.prune({ target: "messages" }),
    details: () => ({ actorType: "messages", actorId: "", operation: "prune" }),
  },
  {
    name: "runtime.processes.cleanup",
    write: ({ runtime }) => runtime.processes.cleanup(),
    details: () => ({ actorType: "processes", actorId: "", operation: "cleanup" }),
  },
  {
    name: "runtime.cleanupProcesses",
    write: ({ runtime }) => runtime.cleanupProcesses(),
    details: () => ({ actorType: "processes", actorId: "", operation: "cleanup" }),
  },
  {
    name: "runtime.install",
    write: ({ runtime }) => runtime.install(),
    details: () => ({ actorType: "schema", actorId: "", operation: "install" }),
  },
  {
    name: "runtime.enqueueInternalMessage",
    write: ({ runtime, counter }) =>
      runtime.enqueueInternalMessage({
        actorType: Counter.actorType,
        actorId: counter.actorId,
        operation: "inc",
      }),
    details: (actorId) => ({ actorType: Counter.actorType, actorId, operation: "inc" }),
  },
  {
    name: "runtime.testing.reset",
    write: ({ runtime }) => runtime.testing.reset(),
    details: () => ({ actorType: "testing", actorId: "", operation: "reset" }),
  },
]

let runtime: SolidObjectsRuntime | undefined
let wasmDatabase: SQLiteWasmDatabase | undefined
let settle: (argumentsValue: SettleArguments) => void = () => {}
let deliver: () => void = () => {}

afterEach(async () => {
  try {
    await runtime?.close()
    await wasmDatabase?.close()
  } finally {
    runtime = undefined
    wasmDatabase = undefined
    settle = () => {}
    deliver = () => {}
  }
})

for (const scope of ["transaction", "connection"] as const) {
  describe(`writes inside a sqlite ${scope} callback`, () => {
    it.each(writeCases)(`rejects $name with SyncInsideTransaction`, async (testCase) => {
      const actorId = `sqlite-${scope}-write`
      const context = await guardContext(actorId)

      await expectRejectedWrite(
        context.runtime.settings.database,
        scope,
        testCase,
        context,
        actorId,
      )
    })
  })
}

for (const scope of ["transaction", "connection"] as const) {
  describe(`writes inside a sqlite-wasm ${scope} callback`, () => {
    it.each(writeCases)(`rejects $name with SyncInsideTransaction`, async (testCase) => {
      wasmDatabase = await sqliteWasm({ path: ":memory:" })
      const actorId = `wasm-${scope}-write`
      const context = await guardContext(actorId, wasmDatabase)

      await expectRejectedWrite(wasmDatabase, scope, testCase, context, actorId)
    })
  })
}

describe("write guards inside a sqlite transaction callback", () => {
  it("reject before asking authorization hooks", async () => {
    let authorizationCalls = 0
    const activeRuntime = configuredRuntime({
      authorizeMessage: () => {
        authorizationCalls += 1
        return true
      },
      authorizeQuery: () => {
        authorizationCalls += 1
        return true
      },
      authorizeDestroy: () => {
        authorizationCalls += 1
        return true
      },
      authorizeAdministration: () => {
        authorizationCalls += 1
        return true
      },
      authorizeSubscription: () => {
        authorizationCalls += 1
        return true
      },
    })
    runtime = activeRuntime
    await activeRuntime.install()
    const counter = activeRuntime.ref(Counter, "guard-before-authorization")
    await counter.send.with({ idempotencyKey: IDEMPOTENCY_KEY }).inc()
    authorizationCalls = 0

    const caught: unknown[] = []
    await activeRuntime.settings.database.transaction(async () => {
      const writes: readonly (() => Promise<unknown>)[] = [
        () => counter.destroy(),
        () => activeRuntime.destroy(counter),
        () =>
          activeRuntime.administration.pause({
            actorType: Counter.actorType,
            actorId: counter.actorId,
          }),
        () =>
          activeRuntime.administration.resume({
            actorType: Counter.actorType,
            actorId: counter.actorId,
          }),
        () => activeRuntime.deadLetters.retry("missing"),
        () => activeRuntime.deadLetters.effects.retry("missing"),
        () => activeRuntime.deadLetters.broadcasts.retry("missing"),
        () => activeRuntime.deadLetters.effects.redrive(),
        () => activeRuntime.deadLetters.broadcasts.redrive(),
        () =>
          activeRuntime.redrives.start({
            kind: "effect",
            filters: { actorType: null, failedAfter: null, limit: null },
          }),
        () => activeRuntime.redrives.cancel("missing"),
        () => activeRuntime.redrives.advance(),
        () => activeRuntime.reminders.resume("missing"),
        () => activeRuntime.retention.prune({ target: "messages" }),
        () => activeRuntime.processes.cleanup(),
        () => activeRuntime.cleanupProcesses(),
        () => activeRuntime.install(),
        () =>
          activeRuntime.enqueueInternalMessage({
            actorType: Counter.actorType,
            actorId: counter.actorId,
            operation: "inc",
          }),
        () => activeRuntime.testing.reset(),
      ]
      for (const write of writes) {
        try {
          await settleWithinBound(write())
        } catch (raised) {
          caught.push(raised)
        }
      }
    })

    expect(caught).toHaveLength(19)
    for (const raised of caught) expect(raised).toBeInstanceOf(SyncInsideTransaction)
    expect(authorizationCalls).toBe(0)
  })
})

describe("writes outside a database callback", () => {
  it("succeeds after a transaction and a connection callback return", async () => {
    const actorId = "outside-database-scope"
    const context = await writeContext(actorId)

    let callbacks = 0
    await context.runtime.settings.database.transaction(async () => {
      callbacks += 1
    })
    await context.runtime.settings.database.connection(async () => {
      callbacks += 1
    })
    expect(callbacks).toBe(2)

    await exerciseWrites(context)
  })

  it("succeeds from detached work created inside a connection after it returns", async () => {
    const context = await writeContext("detached-database-write")
    let detachedWrite: Promise<void> | undefined

    await context.runtime.settings.database.connection(async () => {
      detachedWrite = new Promise((resolve, reject) => {
        setTimeout(() => {
          exerciseWrites(context).then(resolve, reject)
        }, 0)
      })
    })

    await expect(detachedWrite).resolves.toBeUndefined()
  })
})

async function exerciseWrites(context: WriteContext): Promise<void> {
  const { runtime: activeRuntime, counter, actorId } = context

  await expect(
    activeRuntime.administration.pause({ actorType: Counter.actorType, actorId }),
  ).resolves.toMatchObject({ paused: true, changed: true })
  await expect(
    activeRuntime.administration.resume({ actorType: Counter.actorType, actorId }),
  ).resolves.toMatchObject({ paused: false, changed: true })
  await expect(activeRuntime.deadLetters.retry(context.deadMessageId)).resolves.toMatchObject({
    id: expect.any(String),
  })
  await expect(
    activeRuntime.deadLetters.effects.retry(context.deadEffectId),
  ).resolves.toMatchObject({ status: "pending" })
  await expect(
    activeRuntime.deadLetters.broadcasts.retry(context.deadBroadcastId),
  ).resolves.toMatchObject({ status: "pending" })

  const effectRedrive = await activeRuntime.deadLetters.effects.redrive()
  await expect(effectRedrive).toMatchObject({ kind: "effect", status: "running" })
  const broadcastRedrive = await activeRuntime.deadLetters.broadcasts.redrive()
  await expect(broadcastRedrive).toMatchObject({ kind: "broadcast", status: "running" })
  await expect(
    activeRuntime.redrives.start({
      kind: "effect",
      filters: { actorType: null, failedAfter: null, limit: null },
    }),
  ).resolves.toMatchObject({ id: effectRedrive.id })
  await expect(activeRuntime.redrives.cancel(effectRedrive.id)).resolves.toMatchObject({
    status: "cancelled",
  })
  await expect(broadcastRedrive.cancel()).resolves.toMatchObject({ status: "cancelled" })
  await expect(activeRuntime.redrives.advance()).resolves.toBe(false)

  await expect(activeRuntime.reminders.resume(context.reminderId)).resolves.toMatchObject({
    status: "scheduled",
  })
  await expect(activeRuntime.retention.prune({ target: "messages" })).resolves.toEqual({
    target: "messages",
    count: 0,
  })
  await expect(activeRuntime.processes.cleanup()).resolves.toEqual({ cleaned: 0 })
  await expect(activeRuntime.cleanupProcesses()).resolves.toEqual({ cleaned: 0 })
  await expect(activeRuntime.install()).resolves.toBeUndefined()
  await activeRuntime.enqueueInternalMessage({
    actorType: Counter.actorType,
    actorId,
    operation: "inc",
  })
  await expect(counter.destroy()).resolves.toBe(true)
  await expect(activeRuntime.testing.reset()).resolves.toBeUndefined()
}

async function expectRejectedWrite(
  database: SolidObjectsRuntime["settings"]["database"],
  scope: DatabaseScope,
  testCase: WriteCase,
  context: WriteGuardContext,
  actorId: string,
): Promise<void> {
  const inside = async (): Promise<unknown> => {
    try {
      await settleWithinBound(testCase.write(context))
    } catch (raised) {
      return raised
    }
    throw new Error(`expected ${testCase.name} to fail inside the ${scope} callback`)
  }
  const error = await (scope === "transaction"
    ? database.transaction(() => inside())
    : database.connection(() => inside()))

  expect(error).toBeInstanceOf(SyncInsideTransaction)
  expect(error).toMatchObject({ details: testCase.details(actorId) })
}

async function guardContext(
  actorId: string,
  database?: SQLiteWasmDatabase,
): Promise<WriteGuardContext> {
  const activeRuntime = database ? configuredRuntime({ database }) : configuredRuntime()
  runtime = activeRuntime
  await activeRuntime.install()
  const counter = activeRuntime.ref(Counter, actorId)
  return { runtime: activeRuntime, counter }
}

interface WriteContext extends WriteGuardContext {
  actorId: string
  deadMessageId: string
  deadEffectId: string
  deadBroadcastId: string
  reminderId: string
}

async function writeContext(actorId: string): Promise<WriteContext> {
  const activeRuntime = configuredRuntime()
  runtime = activeRuntime
  activeRuntime.register(Counter)
  activeRuntime.register(OrderActor)
  activeRuntime.register(PoisonActor)
  activeRuntime.register(ReminderActor)
  activeRuntime.registerEffect("write-scope-settle", (argumentsValue) => settle(argumentsValue))
  await activeRuntime.install()
  const counter = activeRuntime.ref(Counter, actorId)
  await counter.send.with({ idempotencyKey: IDEMPOTENCY_KEY }).inc()

  await activeRuntime.ref(PoisonActor, `${actorId}-poison`).send.run()
  await activeRuntime.worker().runUntilIdle()
  const deadMessage = (await activeRuntime.deadLetters.all())[0]
  if (!deadMessage) throw new Error("expected a dead message")

  settle = () => {
    throw new Error("settlement declined")
  }
  await activeRuntime.ref(OrderActor, `${actorId}-effect`).send.place()
  await activeRuntime.worker().runUntilIdle()
  await activeRuntime.effectWorker().runUntilIdle()
  const deadEffect = (await activeRuntime.deadLetters.effects.all())[0]
  if (!deadEffect) throw new Error("expected a dead effect")

  deliver = () => {
    throw new Error("transport down")
  }
  await activeRuntime.ref(OrderActor, `${actorId}-broadcast`).send.touch()
  await activeRuntime.worker().runUntilIdle()
  await activeRuntime.broadcastWorker().runUntilIdle()
  const deadBroadcast = (await activeRuntime.deadLetters.broadcasts.all())[0]
  if (!deadBroadcast) throw new Error("expected a dead broadcast")

  await activeRuntime
    .ref(ReminderActor, `${actorId}-reminder`)
    .arm({ at: new Date(Date.now() - 1_000).toISOString() })
  await activeRuntime.settings.database.connection((connection) =>
    connection.run(
      `UPDATE ${activeRuntime.repository.table("reminders")} SET message_operation = ?`,
      ["removedOperation"],
    ),
  )
  expect(await activeRuntime.reminderScheduler().runOnce()).toBe(1)
  const paused = await activeRuntime.reminders.all({
    actorType: ReminderActor.actorType,
    status: "paused",
  })
  const reminder = paused.items.find((item) => item.actorId === `${actorId}-reminder`)
  if (!reminder) throw new Error("expected a paused reminder")

  return {
    runtime: activeRuntime,
    counter,
    actorId,
    deadMessageId: deadMessage.id,
    deadEffectId: deadEffect.id,
    deadBroadcastId: deadBroadcast.id,
    reminderId: reminder.id,
  }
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
                `write did not settle within ${WRITE_BOUND_MILLISECONDS}ms; it is waiting for the database access held by the open callback`,
              ),
            ),
          WRITE_BOUND_MILLISECONDS,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  return configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    authorizeSubscription: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    maxAttempts: 1,
    retryDelayMilliseconds: () => 0,
    broadcast: async () => deliver(),
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  })
}
