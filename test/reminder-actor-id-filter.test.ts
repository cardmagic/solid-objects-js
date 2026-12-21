import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { Unauthorized } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class ReminderAdministrationActor extends Actor {
  static override readonly actorType = "ReminderAdministrationActor"

  count = 0

  arm({ at }: { at: string }): void {
    this.schedule({ at: new Date(at) }).increment()
  }

  increment(): void {
    this.count += 1
  }
}

class OtherReminderActor extends Actor {
  static override readonly actorType = "OtherReminderActor"

  count = 0

  arm({ at }: { at: string }): void {
    this.schedule({ at: new Date(at) }).increment()
  }

  increment(): void {
    this.count += 1
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("reminder administration actor filters", () => {
  it("filters reminders by actorId across actor types and combines it with actorType and status", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createReminders(runtime)

    const actorOne = await runtime.reminders.all({
      actorId: "one",
      authorizationContext: "operator",
    })
    expect(reminderKeys(actorOne.items)).toEqual([
      "OtherReminderActor one paused",
      "ReminderAdministrationActor one scheduled",
    ])
    expect(actorOne.nextCursor).toBeNull()

    const typed = await runtime.reminders.all({
      actorType: "ReminderAdministrationActor",
      actorId: "one",
      authorizationContext: "operator",
    })
    expect(reminderKeys(typed.items)).toEqual(["ReminderAdministrationActor one scheduled"])

    const scheduled = await runtime.reminders.all({
      actorId: "one",
      status: "scheduled",
      authorizationContext: "operator",
    })
    expect(reminderKeys(scheduled.items)).toEqual(["ReminderAdministrationActor one scheduled"])

    const paused = await runtime.reminders.all({
      actorId: "one",
      status: "paused",
      authorizationContext: "operator",
    })
    expect(reminderKeys(paused.items)).toEqual(["OtherReminderActor one paused"])

    const missing = await runtime.reminders.all({
      actorId: "missing",
      authorizationContext: "operator",
    })
    expect(missing).toMatchObject({ items: [], nextCursor: null })

    const noMatch = await runtime.reminders.all({
      actorType: "OtherReminderActor",
      actorId: "two",
      authorizationContext: "operator",
    })
    expect(noMatch).toMatchObject({ items: [], nextCursor: null })
  })

  it("pages an actorId filter with the cursor and lists every reminder without a filter", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createReminders(runtime)

    const all = await runtime.reminders.all({ authorizationContext: "operator" })
    expect(reminderKeys(all.items)).toEqual([
      "OtherReminderActor one paused",
      "ReminderAdministrationActor one scheduled",
      "ReminderAdministrationActor two scheduled",
    ])

    const first = await runtime.reminders.all({
      actorId: "one",
      limit: 1,
      authorizationContext: "operator",
    })
    expect(first.items).toHaveLength(1)
    expect(first.items[0]).toMatchObject({ actorId: "one" })
    expect(typeof first.nextCursor).toBe("string")

    const second = await runtime.reminders.all({
      actorId: "one",
      cursor: first.nextCursor!,
      limit: 1,
      authorizationContext: "operator",
    })
    expect(second.items).toHaveLength(1)
    expect(second.items[0]).toMatchObject({ actorId: "one" })
    expect(second.nextCursor).toBeNull()
    expect(reminderKeys([...first.items, ...second.items])).toEqual([
      "OtherReminderActor one paused",
      "ReminderAdministrationActor one scheduled",
    ])
  })

  it("requires administration authorization before applying the actorId filter", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        authorizations.push({ action: input.action, resource: input.resource })
        return false
      },
    })
    await runtime.install()
    await createReminders(runtime)

    await expect(runtime.reminders.all({ actorId: "one" })).rejects.toBeInstanceOf(Unauthorized)
    expect(authorizations).toEqual([{ action: "inspect", resource: "reminders" }])
  })
})

async function createReminders(started: SolidObjectsRuntime): Promise<void> {
  await OtherReminderActor.ref("one").arm({ at: new Date(Date.now() - 1_000).toISOString() })
  await started.settings.database.connection((connection) =>
    connection.run(`UPDATE ${started.repository.table("reminders")} SET message_operation = ?`, [
      "removedOperation",
    ]),
  )
  expect(await started.reminderScheduler().runOnce()).toBe(1)
  const future = new Date(Date.now() + 60_000).toISOString()
  await ReminderAdministrationActor.ref("one").arm({ at: future })
  await ReminderAdministrationActor.ref("two").arm({ at: future })
}

function reminderKeys(
  reminders: readonly { actorType: string; actorId: string; status: string }[],
): string[] {
  return reminders
    .map(({ actorType, actorId, status }) => `${actorType} ${actorId} ${status}`)
    .sort()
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
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    ...overrides,
  })
}
