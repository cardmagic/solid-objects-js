import { afterEach, describe, expect, it } from "vitest"
import { Actor, type ReminderOptions } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

const FUTURE = new Date(Date.UTC(2031, 0, 1))
const INVALID_MESSAGE = "reminder time must be valid"
const INVALID_OPTIONS = [
  ["a date string", { at: "2030-01-02" }],
  ["an epoch number", { at: Date.parse("2030-01-02") }],
  ["a null at", { at: null }],
  ["a missing at", {}],
  ["a plain object at", { at: { milliseconds: Date.parse("2030-01-02") } }],
  ["null options", null],
] as const

class ReminderTimes extends Actor {
  static override readonly actorType = "reminder-times"

  scheduleOptions({ options }: { options: (typeof INVALID_OPTIONS)[number][1] }): void {
    this.schedule(options as ReminderOptions).increment()
  }

  scheduleInvalidDate(): void {
    this.schedule({ at: new Date(Number.NaN) }).increment()
  }

  scheduleFuture(): void {
    this.schedule({ at: FUTURE }).increment()
  }

  scheduleFutureSubclass(): void {
    class FutureDate extends Date {}
    this.schedule({ at: new FutureDate(FUTURE.getTime()) }).increment()
  }

  increment(): void {}
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

async function start(): Promise<SolidObjectsRuntime> {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    maxAttempts: 1,
  })
  runtime.register(ReminderTimes)
  await runtime.install()
  return runtime
}

async function reminderRows(
  started: SolidObjectsRuntime,
): Promise<{ operation: string; run_at_ms: number }[]> {
  const rows = await started.settings.database.connection((connection) =>
    connection.all<{ operation: string; run_at_ms: number | bigint }>(
      `SELECT operation, run_at_ms FROM ${started.repository.table("reminders")} ORDER BY operation`,
    ),
  )
  return rows.map((row) => ({ operation: row.operation, run_at_ms: Number(row.run_at_ms) }))
}

describe("reminder schedule time validation", () => {
  it.each(INVALID_OPTIONS)("rejects %s options", async (_label, options) => {
    const started = await start()

    await expect(ReminderTimes.ref("alice").scheduleOptions({ options })).rejects.toMatchObject({
      details: { name: "TypeError", message: INVALID_MESSAGE },
    })
    expect(await reminderRows(started)).toEqual([])
  })

  it("rejects an invalid Date", async () => {
    const started = await start()

    await expect(ReminderTimes.ref("alice").scheduleInvalidDate()).rejects.toMatchObject({
      details: { name: "TypeError", message: INVALID_MESSAGE },
    })
    expect(await reminderRows(started)).toEqual([])
  })

  it("stores a reminder scheduled with a valid Date", async () => {
    const started = await start()

    await ReminderTimes.ref("alice").scheduleFuture()

    expect(await reminderRows(started)).toEqual([
      { operation: "increment", run_at_ms: FUTURE.getTime() },
    ])
  })

  it("stores a reminder scheduled with a Date subclass", async () => {
    const started = await start()

    await ReminderTimes.ref("alice").scheduleFutureSubclass()

    expect(await reminderRows(started)).toEqual([
      { operation: "increment", run_at_ms: FUTURE.getTime() },
    ])
  })
})
