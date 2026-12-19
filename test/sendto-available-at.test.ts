import { afterEach, describe, expect, it } from "vitest"
import { Actor, type OutboundMessageOptions } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

const LATER = new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000)
const PAST = new Date(Date.UTC(2020, 0, 1))

const INVALID_AVAILABLE_AT = [
  ["null", null],
  ["a date string", LATER.toISOString()],
  ["a number", LATER.getTime()],
  ["a plain object", { milliseconds: LATER.getTime() }],
] as const

class AuditLog extends Actor {
  static override readonly actorType = "audit-log"

  events: string[] = []

  record({ eventName }: { eventName: string }): void {
    this.events = [...this.events, eventName]
  }
}

class Account extends Actor {
  static override readonly actorType = "account"

  sendImmediate({ auditLogId }: { auditLogId: string }): void {
    this.sendTo(AuditLog.ref(auditLogId)).record({ eventName: "immediate" })
  }

  sendWithUndefined({ auditLogId }: { auditLogId: string }): void {
    // JavaScript callers can still pass an explicit undefined under exactOptionalPropertyTypes.
    const options: OutboundMessageOptions = {}
    Reflect.set(options, "availableAt", undefined)
    this.sendTo(AuditLog.ref(auditLogId), options).record({
      eventName: "immediate",
    })
  }

  sendLater({ auditLogId }: { auditLogId: string }): void {
    this.sendTo(AuditLog.ref(auditLogId), { availableAt: LATER }).record({
      eventName: "later",
    })
  }

  sendPast({ auditLogId }: { auditLogId: string }): void {
    this.sendTo(AuditLog.ref(auditLogId), { availableAt: PAST }).record({
      eventName: "past",
    })
  }

  sendWithInvalid({
    auditLogId,
    availableAt,
  }: {
    auditLogId: string
    availableAt: (typeof INVALID_AVAILABLE_AT)[number][1]
  }): void {
    const options: OutboundMessageOptions = {}
    Reflect.set(options, "availableAt", availableAt)
    this.sendTo(AuditLog.ref(auditLogId), options).record({
      eventName: "invalid",
    })
  }

  sendWithInvalidDate({ auditLogId }: { auditLogId: string }): void {
    this.sendTo(AuditLog.ref(auditLogId), { availableAt: new Date(Number.NaN) }).record({
      eventName: "invalid",
    })
  }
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
  runtime.register(Account)
  runtime.register(AuditLog)
  await runtime.install()
  return runtime
}

async function targetAvailability(started: SolidObjectsRuntime): Promise<Map<string, number>> {
  const rows = await started.settings.database.connection((connection) =>
    connection.all<{ actor_id: string; available_at_ms: number | bigint }>(
      `SELECT messages.actor_id, ready_messages.available_at_ms
       FROM ${started.repository.table("messages")} messages
       JOIN ${started.repository.table("ready_messages")} ready_messages
         ON ready_messages.message_id = messages.id
       WHERE messages.actor_type = ?`,
      [AuditLog.actorType],
    ),
  )
  return new Map(rows.map((row) => [row.actor_id, Number(row.available_at_ms)]))
}

describe("Actor#sendTo availableAt validation", () => {
  it.each(INVALID_AVAILABLE_AT)(
    "rejects %s availableAt with a clear TypeError",
    async (_label, availableAt) => {
      const started = await start()

      await expect(
        Account.ref("source").sendWithInvalid({ auditLogId: "audit", availableAt }),
      ).rejects.toMatchObject({
        details: { name: "TypeError", message: "message availability time must be valid" },
      })
      expect(await targetAvailability(started)).toEqual(new Map())
    },
  )

  it("rejects an invalid Date availableAt with a clear TypeError", async () => {
    const started = await start()

    await expect(
      Account.ref("source").sendWithInvalidDate({ auditLogId: "audit" }),
    ).rejects.toMatchObject({
      details: { name: "TypeError", message: "message availability time must be valid" },
    })
    expect(await targetAvailability(started)).toEqual(new Map())
  })

  it("still stages outbound messages for omitted, undefined, future, and past Date availability", async () => {
    const started = await start()
    const reference = Account.ref("source")

    await reference.sendImmediate({ auditLogId: "omitted" })
    await reference.sendWithUndefined({ auditLogId: "undefined" })
    await reference.sendLater({ auditLogId: "valid" })
    await reference.sendPast({ auditLogId: "past" })
    await started.testing.drain({ roles: ["actors"] })

    expect((await AuditLog.ref("omitted").snapshot()).events).toEqual(["immediate"])
    expect((await AuditLog.ref("undefined").snapshot()).events).toEqual(["immediate"])
    expect((await AuditLog.ref("past").snapshot()).events).toEqual(["past"])
    const availability = await targetAvailability(started)
    expect([...availability.keys()]).toEqual(["valid"])
    expect(availability.get("valid")).toBe(LATER.getTime())
  })
})
