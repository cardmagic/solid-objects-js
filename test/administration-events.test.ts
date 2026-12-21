import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { Unauthorized } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class AuditPaymentActor extends Actor {
  static override readonly actorType = "AdministrationEventActor"

  placed = 0

  place(): void {
    this.placed += 1
    this.emit("settle", { arguments: { order: "one" } })
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("administration events", () => {
  it("returns an empty frozen list when nothing has been administered", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    const events = await runtime.administrationEvents.all()

    expect(events).toEqual([])
    expect(Object.isFrozen(events)).toBe(true)
  })

  it("lists retry and redrive events newest first with parsed filters", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const { effectId, taskId } = await recordEvents(runtime)

    const events = await runtime.administrationEvents.all()

    expect(events.map(({ action, kind, subjectId }) => ({ action, kind, subjectId }))).toEqual([
      { action: "redrive.cancel", kind: "effect", subjectId: taskId },
      { action: "redrive.start", kind: "effect", subjectId: taskId },
      { action: "dead_letter.retry", kind: "effect", subjectId: effectId },
      { action: "dead_letter.retry", kind: "effect", subjectId: effectId },
    ])
    expect(events.map(({ actor }) => actor)).toEqual(["id:op", "id:op", "id:op", "id:op"])
    expect(events[0]?.filters).toEqual({
      actorType: AuditPaymentActor.actorType,
      failedAfter: null,
      limit: 5,
    })
    expect(events[1]?.filters).toEqual({
      actorType: AuditPaymentActor.actorType,
      failedAfter: null,
      limit: 5,
    })
    expect(events[2]?.filters).toBeNull()
    expect(events[3]?.filters).toBeNull()
    expect(events.every(({ occurredAt }) => occurredAt instanceof Date)).toBe(true)
    expect(events.map(({ occurredAt }) => occurredAt.getTime())).toEqual(
      [...events.map(({ occurredAt }) => occurredAt.getTime())].sort((left, right) => right - left),
    )
  })

  it("returns frozen records with frozen filters", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await recordEvents(runtime)

    const events = await runtime.administrationEvents.all()

    expect(Object.isFrozen(events)).toBe(true)
    expect(events.every((event) => Object.isFrozen(event))).toBe(true)
    expect(Object.isFrozen(events[0]?.filters)).toBe(true)
  })

  it("narrows events by action, kind, and subject id", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const { effectId, taskId } = await recordEvents(runtime)

    const retries = await runtime.administrationEvents.all({ action: "dead_letter.retry" })
    expect(retries).toHaveLength(2)
    expect(retries.every((event) => event.subjectId === effectId)).toBe(true)

    const redriveStart = await runtime.administrationEvents.all({
      action: "redrive.start",
      subjectId: taskId,
    })
    expect(redriveStart.map(({ action }) => action)).toEqual(["redrive.start"])

    const effects = await runtime.administrationEvents.all({ kind: "effect", limit: 2 })
    expect(effects.map(({ action }) => action)).toEqual(["redrive.cancel", "redrive.start"])

    expect(await runtime.administrationEvents.all({ kind: "message" })).toEqual([])
    expect(await runtime.administrationEvents.all({ subjectId: "missing" })).toEqual([])
  })

  it("returns at most limit events", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await recordEvents(runtime)

    const events = await runtime.administrationEvents.all({ limit: 1 })

    expect(events).toHaveLength(1)
    expect(events[0]?.action).toBe("redrive.cancel")
  })

  it("returns the newest 100 events by default and accepts a larger limit", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await deadEffects(runtime, 1)
    const effectId = (await runtime.deadLetters.effects.all())[0]!.id
    for (let index = 0; index < 102; index += 1) {
      await runtime.deadLetters.effects.retry(effectId, { authorizationContext: "op" })
    }

    const newest = await runtime.administrationEvents.all()
    const all = await runtime.administrationEvents.all({ limit: 1000 })

    expect(newest).toHaveLength(100)
    expect(all).toHaveLength(102)
    expect(newest.map(({ id }) => id)).toEqual(all.slice(0, 100).map(({ id }) => id))
  })

  it("rejects an invalid limit with a RangeError", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    for (const limit of [0, 1001, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(runtime.administrationEvents.all({ limit })).rejects.toThrow(
        new RangeError("administration event limit must be an integer between 1 and 1000"),
      )
    }
  })

  it("authorizes inspection of administration events", async () => {
    const seen: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        seen.push(input)
        return true
      },
    })
    await runtime.install()

    await runtime.administrationEvents.all({ authorizationContext: "auditor" })

    expect(seen).toEqual([
      { action: "inspect", resource: "administration_events", authorizationContext: "auditor" },
    ])
  })

  it("refuses an unauthorized caller before validating the limit", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => false })
    await runtime.install()

    await expect(runtime.administrationEvents.all()).rejects.toBeInstanceOf(Unauthorized)
    await expect(runtime.administrationEvents.all({ limit: 0 })).rejects.toBeInstanceOf(
      Unauthorized,
    )
  })

  it("does not change the audit row count when listing", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await recordEvents(runtime)
    const before = await auditRowCount(runtime)

    await runtime.administrationEvents.all()
    await runtime.administrationEvents.all({ action: "redrive.cancel" })

    expect(before).toBe(4)
    expect(await auditRowCount(runtime)).toBe(before)
  })
})

async function recordEvents(
  active: SolidObjectsRuntime,
): Promise<{ effectId: string; taskId: string }> {
  await deadEffects(active, 3)
  const effectId = (await active.deadLetters.effects.all())[0]!.id
  await active.deadLetters.effects.retry(effectId, { authorizationContext: "op" })
  await active.deadLetters.effects.retry(effectId, { authorizationContext: "op" })
  const task = await active.deadLetters.effects.redrive({
    actorType: AuditPaymentActor.actorType,
    limit: 5,
    authorizationContext: "op",
  })
  await task.cancel({ authorizationContext: "op" })
  return { effectId, taskId: task.id }
}

async function deadEffects(active: SolidObjectsRuntime, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await active.ref(AuditPaymentActor, `order-${index}`).send.place()
  }
  await active.worker().runUntilIdle()
  await active.settings.database.transaction(async (connection) => {
    const now = await connection.nowMilliseconds()
    await connection.run(
      `UPDATE ${active.repository.table("effects")} SET status = 'dead', failed_at_ms = ?
       WHERE status <> 'dead'`,
      [now],
    )
  })
  expect(await active.deadLetters.effects.all()).toHaveLength(count)
}

async function auditRowCount(active: SolidObjectsRuntime): Promise<number> {
  const row = await active.settings.database.connection((connection) =>
    connection.get<{ total: number | bigint }>(
      `SELECT COUNT(*) AS total FROM ${active.repository.table("administration_events")}`,
    ),
  )
  return Number(row?.total ?? 0)
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  const created = configure({
    database: sqlite({ path: ":memory:" }),
    maxAttempts: 1,
    retryDelayMilliseconds: () => 0,
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    administrationIdentity: (context) => `id:${String(context)}`,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  })
  created.register(AuditPaymentActor)
  created.registerEffect("settle", () => {
    throw new Error("declined")
  })
  return created
}
