import { env, runInDurableObject, runDurableObjectAlarm, evictDurableObject } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import { createRuntime, durableObjects } from "../../src/cloudflare/index.js"
import { InvalidActor } from "../../src/errors.js"
import { PortableReminders } from "../support/portable-reminders.js"
import { Counter } from "./worker.js"

const runtime = () => createRuntime({ backend: durableObjects({ namespace: env.ACTORS }) })
const authorizationContext = "allowed"

type ResumeRunAtCase = string | number | null | Date | { getTime: () => number } | object

const INVALID_RESUME_RUN_AT: readonly (readonly [string, ResumeRunAtCase])[] = [
  ["a date string", "2031-01-01"],
  ["an epoch number", Date.UTC(2031, 0, 1)],
  ["null", null],
  ["a plain object", { getTime: () => 0 }],
  ["an object that inherits Date.prototype", Object.create(Date.prototype) as object],
  ["an invalid Date", new Date(Number.NaN)],
]

describe("Durable Objects runtime", () => {
  it("runs portable references and snapshots with durable state", async () => {
    const reference = runtime().ref(Counter, "counter")
    expect(await reference.with({ authorizationContext }).increment({ amount: 2 })).toBe(2)
    expect(await reference.with({ authorizationContext }).doubled).toBe(4)
    const stub = env.ACTORS.getByName(JSON.stringify(["Counter", "counter"]))
    await evictDurableObject(stub)
    expect(await reference.snapshot({ authorizationContext })).toEqual({ count: 2, doubled: 4 })
  })

  it("serializes turns across awaits", async () => {
    const reference = runtime().ref(Counter, "concurrent").with({ authorizationContext })
    const results = await Promise.all(
      Array.from({ length: 8 }, () => reference.incrementAfterAwait()),
    )
    expect(results.sort((left, right) => left - right)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })

  it("denies unauthenticated calls and deduplicates accepted work", async () => {
    const reference = runtime().ref(Counter, "idempotent")
    await expect(reference.increment()).rejects.toMatchObject({ name: "Unauthorized" })
    const options = { authorizationContext, idempotencyKey: "one" }
    expect(await reference.with(options).increment()).toBe(1)
    expect(await reference.with(options).increment()).toBe(1)
    await expect(reference.with(options).increment({ amount: 2 })).rejects.toMatchObject({
      name: "IdempotencyConflict",
    })
  })

  it("rolls back rejected and retried turns", async () => {
    const reference = runtime().ref(Counter, "retry").with({ authorizationContext })
    await expect(reference.rejectChange()).rejects.toMatchObject({
      name: "Rejected",
      code: "unavailable",
    })
    expect(await reference.retry()).toBe(1)
    expect(await reference.count).toBe(1)
  })

  it("reports no error on a completed or rejected message that failed earlier", async () => {
    const reference = runtime().ref(Counter, "settled-errors")
    const send = reference.send.with({ authorizationContext })
    const completed = await send.retry()
    await expect(completed.wait({ authorizationContext })).resolves.toBe(1)
    expect(await completed.outcome({ authorizationContext })).toEqual({
      status: "completed",
      result: 1,
      error: undefined,
      rejection: undefined,
      attempts: 2,
    })

    const rejected = await send.retryThenReject()
    await expect(rejected.wait({ authorizationContext })).rejects.toMatchObject({
      name: "Rejected",
    })
    expect(await rejected.outcome({ authorizationContext })).toMatchObject({
      status: "rejected",
      error: undefined,
      rejection: { code: "unavailable", message: "try something else" },
      attempts: 2,
    })

    const dead = await runtime()
      .ref(Counter, "settled-errors-dead")
      .send.with({ authorizationContext })
      .failPermanently()
    await expect(dead.wait({ authorizationContext })).rejects.toMatchObject({
      name: "MessageFailed",
    })
    expect(await dead.outcome({ authorizationContext })).toMatchObject({
      status: "dead",
      error: { name: "NonRetryableError", message: "permanent failure" },
      attempts: 1,
    })

    await runInDurableObject(
      env.ACTORS.getByName(JSON.stringify(["Counter", "settled-errors"])),
      (_object, state) => {
        const cleared = state.storage.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) AS count FROM messages WHERE id IN (?, ?) AND json_extract(record, '$.error') IS NULL",
            completed.id,
            rejected.id,
          )
          .one()
        expect(cleared.count).toBe(2)
        state.storage.sql.exec(
          "UPDATE messages SET record = json_set(record, '$.error', json(?)) WHERE id IN (?, ?)",
          JSON.stringify({ name: "Error", message: "stale" }),
          completed.id,
          rejected.id,
        )
        const stale = state.storage.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) AS count FROM messages WHERE json_extract(record, '$.error.message') = 'stale'",
          )
          .one()
        expect(stale.count).toBe(2)
      },
    )
    expect(await completed.outcome({ authorizationContext })).toMatchObject({
      status: "completed",
      error: undefined,
      attempts: 2,
    })
    expect(await rejected.outcome({ authorizationContext })).toMatchObject({
      status: "rejected",
      error: undefined,
    })
  })

  it("drives reminders, effects, and cross-actor intents", async () => {
    const source = runtime().ref(Counter, "source").with({ authorizationContext })
    await source.arm({ at: Date.now() })
    await source.effect()
    await source.forward({ target: "destination" })
    const sourceStub = env.ACTORS.getByName(JSON.stringify(["Counter", "source"]))
    for (let attempt = 0; attempt < 10; attempt += 1) await runDurableObjectAlarm(sourceStub)
    expect((await runtime().ref(Counter, "source").snapshot({ authorizationContext })).count).toBe(
      11,
    )
    expect(await runtime().ref(Counter, "destination").with({ authorizationContext }).count).toBe(1)
  })

  it("cancels reminders before the alarm fires", async () => {
    const reference = runtime().ref(Counter, "cancelled").with({ authorizationContext })
    await reference.arm({ at: Date.now() + 60_000 })
    expect(await remainingReminders("cancelled")).toEqual(["increment"])

    await reference.disarm()
    expect(await remainingReminders("cancelled")).toEqual([])

    const stub = env.ACTORS.getByName(JSON.stringify(["Counter", "cancelled"]))
    for (let attempt = 0; attempt < 5; attempt += 1) await runDurableObjectAlarm(stub)
    expect(await runtime().ref(Counter, "cancelled").with({ authorizationContext }).count).toBe(0)
  })

  it("fails a turn that has a schedule call without an operation", async () => {
    const reference = runtime().ref(Counter, "bare-schedule").with({ authorizationContext })

    await expect(reference.armWithoutOperation({ at: Date.now() + 60_000 })).rejects.toMatchObject({
      details: { name: "ScheduleWithoutOperation" },
    })
    expect(await remainingReminders("bare-schedule")).toEqual([])
    expect(
      (await runtime().ref(Counter, "bare-schedule").snapshot({ authorizationContext })).count,
    ).toBe(0)
  })

  it("reads its own schedule inside a durable object", async () => {
    const reference = runtime().ref(Counter, "reads-schedule").with({ authorizationContext })
    expect(await reference.readArmed()).toBeNull()

    await reference.arm({ at: Date.now() + 60_000 })

    expect(await reference.readArmed()).toEqual({ name: "increment", interval: null })
  })

  it("cancels one keyed reminder and every key of an operation", async () => {
    const reference = runtime().ref(Counter, "keyed-cancel").with({ authorizationContext })
    await reference.armKeyed({ at: Date.now() + 60_000, keys: ["a", "b", "c"] })
    await reference.disarmKey({ key: "b" })
    expect(await remainingReminders("keyed-cancel")).toEqual(["increment:a", "increment:c"])

    await reference.disarmAll()
    expect(await remainingReminders("keyed-cancel")).toEqual([])
  })

  it("rejects an empty actor ID in references", () => {
    expect(() => runtime().ref(Counter, "")).toThrow(new InvalidActor("actor ID cannot be empty"))
  })

  it("rejects null and undefined actor IDs in references", () => {
    expect(() => runtime().ref(Counter, null as never)).toThrow(
      new InvalidActor("actor ID cannot be empty"),
    )
    expect(() => runtime().ref(Counter, undefined as never)).toThrow(
      new InvalidActor("actor ID cannot be empty"),
    )
  })

  it("keeps non-empty string and numeric actor IDs in references", () => {
    expect(runtime().ref(Counter, "a").actorId).toBe("a")
    expect(runtime().ref(Counter, 0).actorId).toBe("0")
  })

  it("rejects an invalid availableAt date in async sends", async () => {
    const reference = runtime().ref(Counter, "invalid-available-at")
    const stub = env.ACTORS.getByName(JSON.stringify(["Counter", "invalid-available-at"]))

    for (const availableAt of [
      "2031-01-01" as unknown as Date,
      Date.parse("2031-01-01") as unknown as Date,
      null as unknown as Date,
      { getTime: () => 0 } as unknown as Date,
      Object.create(Date.prototype) as Date,
      new Date(Number.NaN),
    ]) {
      await expect(
        reference.send.with({ authorizationContext, availableAt }).increment(),
      ).rejects.toThrow(new TypeError("availableAt must be a valid date"))
    }

    await runInDurableObject(stub, (_object, state) => {
      const row = state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM messages")
        .one()
      expect(row.count).toBe(0)
    })

    const immediate = await reference.send.with({ authorizationContext }).increment()
    await expect(immediate.wait({ authorizationContext })).resolves.toBe(1)

    const availableAt = new Date(Date.now() + 60_000)
    const delayed = await reference.send.with({ authorizationContext, availableAt }).increment()
    class FutureDate extends Date {}
    const subclassAt = new FutureDate(Date.now() + 60_000)
    const subclassDelayed = await reference.send
      .with({ authorizationContext, availableAt: subclassAt })
      .increment()
    await runInDurableObject(stub, (_object, state) => {
      const storedAvailableAt = (id: string) =>
        state.storage.sql
          .exec<{ available_at: number }>("SELECT available_at FROM messages WHERE id = ?", id)
          .one().available_at
      expect(storedAvailableAt(delayed.id)).toBe(availableAt.getTime())
      expect(storedAvailableAt(subclassDelayed.id)).toBe(subclassAt.getTime())
    })
  })

  it.each(INVALID_RESUME_RUN_AT)(
    "rejects %s runAt when resuming a paused reminder",
    async (label, runAt) => {
      const administration = await pauseReminder(`invalid-run-at-${label.replaceAll(" ", "-")}`)

      await expect(
        administration.resumeReminder({
          name: "tick",
          // @ts-expect-error Exercise invalid JavaScript input.
          runAt,
        }),
      ).rejects.toThrow(new TypeError("reminder runAt must be a valid date"))

      expect(await administration.reminders()).toMatchObject([{ name: "tick", status: "paused" }])
    },
  )

  it("resumes a paused reminder with an omitted, future, or subclassed runAt", async () => {
    const immediate = await pauseReminder("resume-omitted-run-at")
    const startedAt = Date.now()
    const resumedNow = await immediate.resumeReminder({ name: "tick" })
    expect(resumedNow).toMatchObject({ name: "tick", status: "scheduled" })
    expect((resumedNow as { at: number }).at).toBeGreaterThanOrEqual(startedAt)
    expect((resumedNow as { at: number }).at).toBeLessThanOrEqual(Date.now())

    const scheduled = await pauseReminder("resume-future-run-at")
    const runAt = new Date(Date.now() + 60_000)
    expect(await scheduled.resumeReminder({ name: "tick", runAt })).toMatchObject({
      name: "tick",
      status: "scheduled",
      at: runAt.getTime(),
    })

    const subclassed = await pauseReminder("resume-subclass-run-at")
    const subclassTime = Date.now() + 60_000
    class FutureDate extends Date {}
    expect(
      await subclassed.resumeReminder({ name: "tick", runAt: new FutureDate(subclassTime) }),
    ).toMatchObject({ name: "tick", status: "scheduled", at: subclassTime })
  })

  it("retains a recoverable accepted message after caller timeout", async () => {
    const reference = runtime().ref(Counter, "delayed")
    const message = await reference.send
      .with({ authorizationContext, availableAt: new Date(Date.now() + 60_000) })
      .increment()
    await expect(
      message.wait({ authorizationContext, timeoutMilliseconds: 5 }),
    ).rejects.toMatchObject({ name: "SyncTimeout", messageReference: { id: message.id } })
    expect(
      (
        await runtime().lookupMessage({
          actorType: "Counter",
          actorId: "delayed",
          requestId: message.requestId,
          authorizationContext,
        })
      )?.id,
    ).toBe(message.id)
    await runInDurableObject(
      env.ACTORS.getByName(JSON.stringify(["Counter", "delayed"])),
      async (_object, state) => {
        expect(await state.storage.getAlarm()).not.toBeNull()
      },
    )
  })
})

async function remainingReminders(actorId: string): Promise<string[]> {
  const stub = env.ACTORS.getByName(JSON.stringify(["Counter", actorId]))
  return runInDurableObject(stub, (_object, state) =>
    state.storage.sql
      .exec<{ name: string }>("SELECT name FROM reminders ORDER BY name")
      .toArray()
      .map((row) => row.name),
  )
}

async function pauseReminder(actorId: string) {
  const reference = runtime().ref(PortableReminders, actorId).with({ authorizationContext })
  await reference.armFailNext()
  await reference.arm({ at: Date.now() - 1_000 })
  await runDurableObjectAlarm(env.ACTORS.getByName(JSON.stringify(["PortableReminders", actorId])))
  const administration = runtime().actorAdministration({
    actorType: "PortableReminders",
    actorId,
    authorizationContext,
  })
  expect(await administration.reminders()).toMatchObject([{ name: "tick", status: "paused" }])
  return administration
}
