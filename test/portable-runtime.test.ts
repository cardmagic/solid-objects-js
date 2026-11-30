import { afterEach, beforeEach, describe } from "vitest"
import { sqlite } from "../src/database/sqlite.js"
import { createRuntime, type SolidObjectsRuntime } from "../src/runtime.js"
import { PortableCounter } from "./support/portable-actor.js"
import { PortableReminders } from "./support/portable-reminders.js"
import { portableRuntimeContract } from "./support/portable-runtime-contract.js"
import { portableSchedulingContract } from "./support/portable-scheduling-contract.js"

const authorizeAllowed = (input: { authorizationContext?: unknown }) =>
  input.authorizationContext === "allowed"

describe("SQL portable runtime contract", () => {
  let runtime: SolidObjectsRuntime
  let controller: AbortController
  let running: Promise<void>
  beforeEach(async () => {
    runtime = createRuntime({
      database: sqlite({ path: ":memory:" }),
      authorizeMessage: authorizeAllowed,
      authorizeQuery: authorizeAllowed,
      authorizeDestroy: authorizeAllowed,
      syncPollingIntervalMilliseconds: 1,
      pollingIntervalMilliseconds: 1,
    })
    runtime.register(PortableCounter)
    runtime.register(PortableReminders)
    await runtime.install()
    controller = new AbortController()
    running = runtime.run(controller.signal)
  })
  afterEach(async () => {
    controller?.abort()
    await running
    await runtime?.close()
  })
  portableRuntimeContract(() => runtime)
})

describe("SQL portable scheduling contract", () => {
  let runtime: SolidObjectsRuntime
  beforeEach(async () => {
    runtime = createRuntime({
      database: sqlite({ path: ":memory:" }),
      authorizeMessage: authorizeAllowed,
      authorizeQuery: authorizeAllowed,
      authorizeDestroy: authorizeAllowed,
      syncPollingIntervalMilliseconds: 1,
      pollingIntervalMilliseconds: 1,
    })
    runtime.register(PortableCounter)
    runtime.register(PortableReminders)
    await runtime.install()
  })
  afterEach(async () => {
    await runtime?.close()
  })

  portableSchedulingContract(() => runtime, {
    async driveDueWork() {
      const scheduler = runtime.reminderScheduler()
      const worker = runtime.worker()
      try {
        await scheduler.runUntilIdle()
        await worker.runUntilIdle()
      } finally {
        await scheduler.stop()
        await worker.stop()
      }
    },

    async pauseArmedReminder(actorId: string) {
      await runtime.settings.database.transaction(async (connection) => {
        const now = await connection.nowMilliseconds()
        await connection.run(
          `UPDATE ${runtime.repository.table("reminders")}
           SET message_operation = 'notAnOperation', run_at_ms = ?
           WHERE operation = 'tick' AND instance_id = (
             SELECT id FROM ${runtime.repository.table("instances")}
             WHERE actor_type = ? AND actor_id = ?
           )`,
          [now, "PortableReminders", actorId],
        )
      })
      await this.driveDueWork(actorId)
    },

    async interruptClaim(actorId: string) {
      await runtime.settings.database.transaction(async (connection) => {
        const now = await connection.nowMilliseconds()
        await connection.run(
          `UPDATE ${runtime.repository.table("reminders")}
           SET claimed_by = ?, claimed_at_ms = ?
           WHERE operation = 'tick' AND instance_id = (
             SELECT id FROM ${runtime.repository.table("instances")}
             WHERE actor_type = ? AND actor_id = ?
           )`,
          ["missing-owner", now, "PortableReminders", actorId],
        )
      })
    },

    async assertAlarmContract(actorId: string) {
      await this.driveDueWork(actorId)
    },

    async resumePausedReminder(actorId: string, runAt: Date) {
      const reminder = await runtime.settings.database.connection((connection) =>
        connection.get<{ id: string }>(
          `SELECT reminders.id AS id FROM ${runtime.repository.table("reminders")} reminders
           JOIN ${runtime.repository.table("instances")} instances
             ON instances.id = reminders.instance_id
           WHERE reminders.operation = 'tick' AND instances.actor_type = ? AND instances.actor_id = ?`,
          ["PortableReminders", actorId],
        ),
      )
      if (!reminder) throw new Error(`expected a paused reminder for ${actorId}`)
      await runtime.repository.resumeReminder({
        id: reminder.id,
        runAtMilliseconds: runAt.getTime(),
      })
    },

    async allowReplaceOfPausedReminder() {},
  })
})
