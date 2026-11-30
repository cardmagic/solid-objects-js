import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test"
import { describe, expect } from "vitest"
import { createRuntime, durableObjects } from "../../src/cloudflare/index.js"
import type { Reminder } from "../../src/cloudflare/records.js"
import { PortableReminders } from "../support/portable-reminders.js"
import { portableRuntimeContract } from "../support/portable-runtime-contract.js"
import { portableSchedulingContract } from "../support/portable-scheduling-contract.js"

const authorizationContext = "allowed"
const runtime = () => createRuntime({ backend: durableObjects({ namespace: env.ACTORS }) })
const stubOf = (actorId: string) =>
  env.ACTORS.getByName(JSON.stringify(["PortableReminders", actorId]))

describe("Durable Objects portable runtime contract", () => {
  portableRuntimeContract(() =>
    createRuntime({ backend: durableObjects({ namespace: env.ACTORS }) }),
  )
})

describe("Durable Objects portable scheduling contract", () => {
  portableSchedulingContract(runtime, {
    async driveDueWork(actorId: string) {
      const stub = stubOf(actorId)
      await runDurableObjectAlarm(stub)
      for (let pass = 0; pass < 20; pass += 1) {
        const snapshot = await runtime()
          .ref(PortableReminders, actorId)
          .snapshot({ authorizationContext })
        const reminder = snapshot.scheduledTick
        if (
          reminder &&
          reminder.status === "scheduled" &&
          reminder.runAtMilliseconds <= Date.now()
        ) {
          await runDurableObjectAlarm(stub)
          continue
        }
        break
      }
    },

    async pauseArmedReminder(actorId: string) {
      await runtime().ref(PortableReminders, actorId).with({ authorizationContext }).armFailNext()
      const stub = stubOf(actorId)
      await runInDurableObject(stub, (_object, state) => {
        const row = state.storage.sql
          .exec<{ record: string }>("SELECT record FROM reminders WHERE name = ?", "tick")
          .one()
        const reminder = JSON.parse(row.record) as Reminder
        reminder.at = Date.now() - 1_000
        state.storage.sql.exec(
          "UPDATE reminders SET due_at = ?, record = ? WHERE name = ?",
          reminder.at,
          JSON.stringify(reminder),
          "tick",
        )
      })
      await this.driveDueWork(actorId)
    },

    async interruptClaim(actorId: string) {
      await evictDurableObject(stubOf(actorId))
    },

    async assertAlarmContract(actorId: string) {
      const stub = stubOf(actorId)
      const alarmAfterArm = await runInDurableObject(stub, (_object, state) =>
        state.storage.getAlarm(),
      )
      expect(alarmAfterArm).not.toBeNull()

      await runInDurableObject(stub, (_object, state) => state.storage.deleteAlarm())
      await evictDurableObject(stub)
      expect(
        await runInDurableObject(stub, (_object, state) => state.storage.getAlarm()),
      ).toBeNull()

      await runInDurableObject(stub, (object) => hostAlarm(object))
      expect(
        await runInDurableObject(stub, (_object, state) => state.storage.getAlarm()),
      ).not.toBeNull()

      await runInDurableObject(stub, async (object, state) => {
        state.storage.sql.exec("DELETE FROM reminders")
        state.storage.sql.exec("DELETE FROM messages")
        state.storage.sql.exec("DELETE FROM outboxes")
        state.storage.sql.exec("DELETE FROM subscriptions")
        state.storage.sql.exec("DELETE FROM metadata WHERE key = 'receiptCleanupPending'")
        await hostAlarm(object)
      })
      expect(
        await runInDurableObject(stub, (_object, state) => state.storage.getAlarm()),
      ).toBeNull()

      const before = Date.now()
      await expect(
        runInDurableObject(stub, async (object, state) => {
          state.storage.sql.exec(
            "INSERT INTO reminders(name, status, due_at, record) VALUES (?, ?, ?, ?)",
            "tick",
            "scheduled",
            Date.now(),
            "not-json",
          )
          await hostAlarm(object)
        }),
      ).rejects.toThrow()
      const retryAt = await runInDurableObject(stub, (_object, state) => state.storage.getAlarm())
      expect(retryAt).not.toBeNull()
      expect(retryAt!).toBeLessThanOrEqual(before + 30_000 + 1_000)
      await runInDurableObject(stub, (_object, state) => {
        state.storage.sql.exec("DELETE FROM reminders WHERE name = ?", "tick")
      })
    },

    async resumePausedReminder(actorId: string, runAt: Date) {
      await runtime()
        .actorAdministration({
          actorType: "PortableReminders",
          actorId,
          authorizationContext,
        })
        .resumeReminder({ name: "tick", runAt })
    },

    async allowReplaceOfPausedReminder(actorId: string) {
      await runInDurableObject(stubOf(actorId), (_object, state) => {
        const row = state.storage.sql
          .exec<{ value: string }>("SELECT value FROM metadata WHERE key = ?", "instance")
          .one()
        const instance = JSON.parse(row.value) as { paused: boolean }
        instance.paused = false
        state.storage.sql.exec(
          "UPDATE metadata SET value = ? WHERE key = ?",
          JSON.stringify(instance),
          "instance",
        )
      })
    },
  })
})

async function hostAlarm(object: object): Promise<void> {
  const alarm = (object as { alarm?: () => void | Promise<void> }).alarm
  if (typeof alarm !== "function") {
    throw new Error("expected the Durable Object host to expose alarm()")
  }
  await alarm.call(object)
}
