import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import type { ReminderHandle, ScheduledReminder } from "../src/types.js"

const FUTURE = new Date(Date.UTC(2031, 0, 1))

class ReminderKeys extends Actor {
  static override readonly actorType = "reminder-keys"

  handle: ReminderHandle | null = null

  scheduleUnkeyed(): void {
    this.handle = this.schedule({ at: FUTURE }).increment()
  }

  scheduleKeyed({ key }: { key: string | number }): void {
    this.schedule({ at: FUTURE, key }).increment()
  }

  scheduleUnkeyedThenNullKey(): void {
    this.schedule({ at: FUTURE }).increment()
    this.schedule({ at: FUTURE, key: null as never }).increment()
  }

  scheduleObjectKey(): void {
    this.schedule({ at: FUTURE, key: {} as never }).increment()
  }

  scheduleArrayKey(): void {
    this.schedule({ at: FUTURE, key: [] as never }).increment()
  }

  scheduleBooleanKey(): void {
    this.schedule({ at: FUTURE, key: true as never }).increment()
  }

  scheduleEmptyKey(): void {
    this.schedule({ at: FUTURE, key: "" }).increment()
  }

  async readWithNullKey(): Promise<ScheduledReminder | null> {
    return (await this.reminder("increment", { key: null as never })) ?? null
  }

  async readByHandleWithNullKey(): Promise<ScheduledReminder | null> {
    if (!this.handle) throw new Error("no reminder handle")
    return (await this.reminder(this.handle, { key: null as never })) ?? null
  }

  unscheduleWithNullKey(): void {
    this.unschedule("increment", { key: null as never })
  }

  unscheduleByHandleWithNullKey(): void {
    if (!this.handle) throw new Error("no reminder handle")
    this.unschedule(this.handle, { key: null as never })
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
  runtime.register(ReminderKeys)
  await runtime.install()
  return runtime
}

async function reminderNames(started: SolidObjectsRuntime): Promise<string[]> {
  const rows = await started.settings.database.connection((connection) =>
    connection.all<{ operation: string }>(
      `SELECT operation FROM ${started.repository.table("reminders")} ORDER BY operation`,
    ),
  )
  return rows.map((row) => row.operation)
}

describe("reminder key validation", () => {
  it("treats a null key like no key when scheduling", async () => {
    const started = await start()
    await ReminderKeys.ref("alice").scheduleUnkeyedThenNullKey()

    expect(await reminderNames(started)).toEqual(["increment"])
  })

  it("reads the unkeyed reminder when the key is null", async () => {
    const started = await start()
    const reference = ReminderKeys.ref("alice")
    await reference.scheduleUnkeyed()

    expect(await reference.readWithNullKey()).toMatchObject({ name: "increment", key: null })
    expect(await reminderNames(started)).toEqual(["increment"])
  })

  it("reads the unkeyed reminder by handle when the key is null", async () => {
    await start()
    const reference = ReminderKeys.ref("alice")
    await reference.scheduleUnkeyed()

    expect(await reference.readByHandleWithNullKey()).toMatchObject({
      name: "increment",
      key: null,
    })
  })

  it("cancels the unkeyed reminder when the key is null", async () => {
    const started = await start()
    const reference = ReminderKeys.ref("alice")
    await reference.scheduleUnkeyed()
    await reference.unscheduleWithNullKey()

    expect(await reminderNames(started)).toEqual([])
  })

  it("cancels the unkeyed reminder by handle when the key is null", async () => {
    const started = await start()
    const reference = ReminderKeys.ref("alice")
    await reference.scheduleUnkeyed()
    await reference.unscheduleByHandleWithNullKey()

    expect(await reminderNames(started)).toEqual([])
  })

  it("still creates keyed reminders for string and numeric keys", async () => {
    const started = await start()
    const reference = ReminderKeys.ref("alice")
    await reference.scheduleKeyed({ key: "a" })
    await reference.scheduleKeyed({ key: 0 })

    expect(await reminderNames(started)).toEqual(["increment:0", "increment:a"])
  })

  it("still rejects an empty string key", async () => {
    await start()

    await expect(ReminderKeys.ref("alice").scheduleEmptyKey()).rejects.toMatchObject({
      details: { name: "TypeError", message: "reminder key must not be empty" },
    })
  })

  it.each([
    ["an object", "scheduleObjectKey"],
    ["an array", "scheduleArrayKey"],
    ["a boolean", "scheduleBooleanKey"],
  ] as const)("rejects %s key", async (_label, method) => {
    const started = await start()

    await expect(ReminderKeys.ref("alice")[method]()).rejects.toMatchObject({
      details: { name: "TypeError", message: "reminder key must be a string or number" },
    })
    expect(await reminderNames(started)).toEqual([])
  })
})
