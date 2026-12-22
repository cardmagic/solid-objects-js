import { afterEach, describe, expect, it, vi } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { Unauthorized } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class ReminderAuditActor extends Actor {
  static override readonly actorType = "ReminderAuditActor"

  count = 0

  arm({ at }: { at: string }): void {
    this.schedule({ at: new Date(at) }).increment()
  }

  increment(): void {
    this.count += 1
  }
}

interface AuditRow {
  action: string
  kind: string
  subject_id: string | null
  filters: string | null
  actor: string | null
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("reminder resume audit", () => {
  it("writes one reminder.resume row when resuming a paused reminder", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "paused")

    const resumed = await runtime.reminders.resume(reminderId, {
      authorizationContext: "operator",
    })

    expect(resumed).toMatchObject({ status: "scheduled" })
    const events = await auditRows(runtime)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      action: "reminder.resume",
      kind: "reminder",
      subject_id: reminderId,
      filters: null,
      actor: "operator",
    })
  })

  it("runs the resume transaction at READ COMMITTED", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "read-committed")
    const database = runtime.settings.database
    const originalTransaction = database.transaction.bind(database)
    const transactionOptions: unknown[] = []
    const transaction = vi
      .spyOn(database, "transaction")
      .mockImplementation((callback, options) => {
        transactionOptions.push(options)
        return originalTransaction(callback, options)
      })

    await runtime.reminders.resume(reminderId, { authorizationContext: "operator" })

    expect(transactionOptions).toEqual([{ isolationLevel: "read_committed" }])
    transaction.mockRestore()
  })

  it("writes no second row when the reminder is already scheduled", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "repeat")

    await runtime.reminders.resume(reminderId, { authorizationContext: "operator" })
    const second = await runtime.reminders.resume(reminderId, { authorizationContext: "operator" })

    expect(second).toMatchObject({ status: "scheduled" })
    expect((await auditRows(runtime)).map(({ action }) => action)).toEqual(["reminder.resume"])
  })

  it("records the configured administrationIdentity value", async () => {
    runtime = configuredRuntime({
      administrationIdentity: (context) => `user:${(context as { id: number }).id}`,
    })
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "identity")

    await runtime.reminders.resume(reminderId, { authorizationContext: { id: 42 } })

    expect((await auditRows(runtime))[0]).toMatchObject({ actor: "user:42" })
  })

  it("resolves administrationIdentity only for the resume that writes the row", async () => {
    const contexts: unknown[] = []
    runtime = configuredRuntime({
      administrationIdentity: (context) => {
        contexts.push(context)
        return "operator"
      },
    })
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "identity-scope")

    await runtime.reminders.resume(reminderId, { authorizationContext: "first" })
    await runtime.reminders.resume(reminderId, { authorizationContext: "repeat" })

    expect(contexts).toEqual(["first"])
    expect((await auditRows(runtime)).map(({ actor }) => actor)).toEqual(["operator"])
  })

  it("resolves administrationIdentity before the resume transaction opens", async () => {
    const transactionActive: (boolean | undefined)[] = []
    runtime = configuredRuntime({
      administrationIdentity: () => {
        transactionActive.push(runtime!.settings.database.transactionActive?.())
        return "operator"
      },
    })
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "identity-outside-transaction")

    await runtime.reminders.resume(reminderId, { authorizationContext: "operator" })

    expect(transactionActive).toEqual([false])
    expect((await auditRows(runtime)).map(({ actor }) => actor)).toEqual(["operator"])
  })

  it("lets administrationIdentity read the database while resuming", async () => {
    runtime = configuredRuntime({
      administrationIdentity: async () => {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const read = runtime!.reminders
            .all({ actorType: ReminderAuditActor.actorType, authorizationContext: "operator" })
            .then(() => "operator")
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("administrationIdentity waited for the resume")),
              3_000,
            )
          })
          return await Promise.race([read, timeout])
        } finally {
          clearTimeout(timer)
        }
      },
    })
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "database-identity")

    await runtime.reminders.resume(reminderId, { authorizationContext: "operator" })

    expect((await auditRows(runtime)).map(({ actor }) => actor)).toEqual(["operator"])
  })

  it("writes one row for two concurrent resumes", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "concurrent")

    const resumed = await Promise.all([
      runtime.reminders.resume(reminderId, { authorizationContext: "operator" }),
      runtime.reminders.resume(reminderId, { authorizationContext: "operator" }),
    ])

    expect(resumed.map(({ status }) => status)).toEqual(["scheduled", "scheduled"])
    expect((await auditRows(runtime)).map(({ action }) => action)).toEqual(["reminder.resume"])
  })

  it("rolls back a resume when the reminder state changes after the identity read", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "pre-read-race")
    const reminder = await runtime.repository.findReminder(reminderId)
    expect(reminder?.status).toBe("paused")
    const findReminder = vi
      .spyOn(runtime.repository, "findReminder")
      .mockResolvedValueOnce({ ...reminder!, status: "scheduled" })

    await expect(
      runtime.reminders.resume(reminderId, { authorizationContext: "operator" }),
    ).rejects.toThrow("changed while resuming")

    findReminder.mockRestore()
    expect((await runtime.repository.findReminder(reminderId))?.status).toBe("paused")
    expect(await auditRows(runtime)).toHaveLength(0)
  })

  it("stores the CLI context through the configured administrationIdentity", async () => {
    runtime = configuredRuntime({
      administrationIdentity: (context) => `source:${(context as { source: string }).source}`,
    })
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "cli")
    const output: string[] = []

    const exitCode = await runCli(["resume-reminder", reminderId], {
      loadRuntime: async () => runtime!,
      write: (value) => output.push(value),
      closeRuntime: false,
    })

    expect(exitCode).toBe(0)
    expect(JSON.parse(output.join(""))).toMatchObject({ id: reminderId, status: "scheduled" })
    const events = await auditRows(runtime)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      action: "reminder.resume",
      kind: "reminder",
      subject_id: reminderId,
      actor: "source:cli",
    })
  })

  it("passes an ISO --run-at through the CLI and rejects non-ISO values", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "cli-run-at")
    const output: string[] = []

    for (const runAt of [
      "nonsense",
      "Jan 1 2026",
      "1/1/2026",
      "2026-01-01T00:00:00",
      "2026-02-30",
    ]) {
      await expect(
        runCli(["resume-reminder", reminderId, "--run-at", runAt], {
          loadRuntime: async () => runtime!,
          write: (value) => output.push(value),
          closeRuntime: false,
        }),
      ).rejects.toThrow(new TypeError("--run-at must be an ISO date"))
    }
    expect(await auditRows(runtime)).toHaveLength(0)

    const runAt = "2030-01-02T03:04:05.000Z"
    const exitCode = await runCli(["resume-reminder", reminderId, "--run-at", runAt], {
      loadRuntime: async () => runtime!,
      write: (value) => output.push(value),
      closeRuntime: false,
    })
    expect(exitCode).toBe(0)
    expect(JSON.parse(output.join(""))).toMatchObject({
      id: reminderId,
      status: "scheduled",
      runAt,
    })
    expect(await auditRows(runtime)).toHaveLength(1)
  })

  it("writes no row for a refused caller", async () => {
    runtime = configuredRuntime({
      authorizeAdministration: (input) => input.action !== "resume",
    })
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "refused")

    await expect(
      runtime.reminders.resume(reminderId, { authorizationContext: "operator" }),
    ).rejects.toBeInstanceOf(Unauthorized)

    expect(await auditRows(runtime)).toHaveLength(0)
    const paused = await runtime.reminders.all({
      actorType: ReminderAuditActor.actorType,
      status: "paused",
      authorizationContext: "operator",
    })
    expect(paused.items.map(({ id }) => id)).toEqual([reminderId])
  })

  it("writes no row for an unknown reminder, a completed reminder, or an invalid runAt", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "paused")
    await ReminderAuditActor.ref("completed").arm({
      at: new Date(Date.now() - 1_000).toISOString(),
    })
    expect(await runtime.reminderScheduler().runOnce()).toBe(1)
    const completed = await runtime.reminders.all({
      actorType: ReminderAuditActor.actorType,
      status: "completed",
      authorizationContext: "operator",
    })
    const completedId = completed.items.find((item) => item.actorId === "completed")?.id
    expect(completedId).toBeDefined()

    await expect(
      runtime.reminders.resume("missing", { authorizationContext: "operator" }),
    ).rejects.toThrow("unknown reminder")
    await expect(
      runtime.reminders.resume(completedId!, { authorizationContext: "operator" }),
    ).rejects.toThrow("completed reminder")
    await expect(
      runtime.reminders.resume(reminderId, {
        // @ts-expect-error Exercise invalid JavaScript input.
        runAt: null,
        authorizationContext: "operator",
      }),
    ).rejects.toThrow(new TypeError("reminder runAt must be a valid date"))

    expect(await auditRows(runtime)).toHaveLength(0)
  })

  it("does not consult administrationIdentity when no audit row is written", async () => {
    runtime = configuredRuntime({
      administrationIdentity: () => {
        throw new Error("administrationIdentity must not run")
      },
    })
    await runtime.install()
    await ReminderAuditActor.ref("already-scheduled").arm({
      at: new Date(Date.now() + 60_000).toISOString(),
    })
    const scheduled = await runtime.reminders.all({
      actorType: ReminderAuditActor.actorType,
      status: "scheduled",
      authorizationContext: "operator",
    })
    const scheduledId = scheduled.items.find((item) => item.actorId === "already-scheduled")?.id
    expect(scheduledId).toBeDefined()
    await ReminderAuditActor.ref("completed").arm({
      at: new Date(Date.now() - 1_000).toISOString(),
    })
    expect(await runtime.reminderScheduler().runOnce()).toBe(1)
    const completed = await runtime.reminders.all({
      actorType: ReminderAuditActor.actorType,
      status: "completed",
      authorizationContext: "operator",
    })
    const completedId = completed.items.find((item) => item.actorId === "completed")?.id
    expect(completedId).toBeDefined()

    await expect(
      runtime.reminders.resume(scheduledId!, { authorizationContext: "operator" }),
    ).resolves.toMatchObject({ status: "scheduled" })
    await expect(
      runtime.reminders.resume("missing", { authorizationContext: "operator" }),
    ).rejects.toThrow("unknown reminder")
    await expect(
      runtime.reminders.resume(completedId!, { authorizationContext: "operator" }),
    ).rejects.toThrow("completed reminder")
    await expect(
      runtime.reminders.resume(scheduledId!, {
        // @ts-expect-error Exercise invalid JavaScript input.
        runAt: null,
        authorizationContext: "operator",
      }),
    ).rejects.toThrow(new TypeError("reminder runAt must be a valid date"))
  })

  it("rolls back the resume when the audit write fails", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "rollback")

    await expect(
      runtime.repository.resumeReminder({
        id: reminderId,
        audit: async () => {
          throw new Error("audit write failed")
        },
      }),
    ).rejects.toThrow("audit write failed")

    const paused = await runtime.reminders.all({
      actorType: ReminderAuditActor.actorType,
      status: "paused",
      authorizationContext: "operator",
    })
    expect(paused.items.map(({ id }) => id)).toEqual([reminderId])
    expect(await auditRows(runtime)).toHaveLength(0)
  })
})

async function pauseReminder(started: SolidObjectsRuntime, actorId: string): Promise<string> {
  await ReminderAuditActor.ref(actorId).arm({ at: new Date(Date.now() - 1_000).toISOString() })
  await started.settings.database.connection((connection) =>
    connection.run(`UPDATE ${started.repository.table("reminders")} SET message_operation = ?`, [
      "removedOperation",
    ]),
  )
  expect(await started.reminderScheduler().runOnce()).toBe(1)
  const paused = await started.reminders.all({
    actorType: ReminderAuditActor.actorType,
    status: "paused",
    authorizationContext: "operator",
  })
  const reminder = paused.items.find((item) => item.actorId === actorId)
  expect(reminder).toBeDefined()
  return reminder!.id
}

async function auditRows(active: SolidObjectsRuntime): Promise<AuditRow[]> {
  return await active.settings.database.connection((connection) =>
    connection.all<AuditRow>(
      `SELECT action, kind, subject_id, filters, actor FROM
       ${active.repository.table("administration_events")} ORDER BY id`,
    ),
  )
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
