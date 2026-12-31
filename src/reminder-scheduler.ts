import { randomUUID } from "./platform/uuid.js"
import { SyncInsideTransaction, UnknownOperation } from "./errors.js"
import type { SolidObjectsRuntime } from "./runtime.js"
import { PollingBackoff } from "./polling-backoff.js"
import { DueWait, idleWaitMilliseconds } from "./single-owner.js"
import { yieldToEventLoop } from "./yield-to-event-loop.js"

export class ReminderScheduler {
  readonly processId = randomUUID()
  private registered = false
  private stopping = false
  private readonly pollingBackoff: PollingBackoff
  private readonly dueWait = new DueWait()

  constructor(private readonly runtime: SolidObjectsRuntime) {
    this.pollingBackoff = new PollingBackoff({
      minimumIntervalMilliseconds: runtime.settings.pollingIntervalMilliseconds,
      maximumIntervalMilliseconds: runtime.settings.idlePollingIntervalMilliseconds,
      onChange: (transition) =>
        runtime.emitInstrumentation("polling.interval_changed", {
          role: "reminders",
          ...transition,
        }),
    })
  }

  get currentPollingIntervalMilliseconds(): number {
    return this.pollingBackoff.currentIntervalMilliseconds
  }

  async runOnce(options: { now?: Date } = {}): Promise<number> {
    this.assertOutsideDatabaseScope("runOnce")
    if (this.stopping) return 0
    const now = options?.now
    let nowMilliseconds: number | undefined
    if (now !== undefined) {
      try {
        nowMilliseconds = Date.prototype.getTime.call(now)
      } catch {
        throw new TypeError("reminder test time must be a valid date")
      }
    }
    if (nowMilliseconds !== undefined && !Number.isFinite(nowMilliseconds)) {
      throw new TypeError("reminder test time must be a valid date")
    }
    await this.ensureRegistered()
    const reminder = await this.runtime.repository.claimReminder(this.processId, {
      ...(nowMilliseconds === undefined ? {} : { nowMilliseconds }),
    })
    if (!reminder) return 0
    try {
      await this.runtime.executeReminder(reminder, {
        ...(nowMilliseconds === undefined ? {} : { nowMilliseconds }),
      })
    } catch (error) {
      if (error instanceof UnknownOperation) {
        await this.runtime.repository.failReminder(reminder, error)
        this.runtime.settings.logger.error({
          event: "solid_objects.reminder_paused",
          reminderId: reminder.id,
          actorType: reminder.actor_type,
          actorId: reminder.actor_id,
          operation: reminder.message_operation ?? reminder.operation,
          error: error.message,
        })
        return 1
      }
      await this.runtime.repository.releaseReminder(reminder)
      throw error
    }
    return 1
  }

  async runUntilIdle(options: { maxReminders?: number } = {}): Promise<number> {
    this.assertOutsideDatabaseScope("runUntilIdle")
    const maxReminders = options.maxReminders ?? 10_000
    if (!Number.isSafeInteger(maxReminders) || maxReminders < 1) {
      throw new TypeError("maxReminders must be a positive safe integer")
    }
    let processed = 0
    while (!this.stopping && processed < maxReminders) {
      const count = await this.runOnce()
      if (count === 0) break
      processed += count
      await yieldToEventLoop()
    }
    return processed
  }

  async run(signal: AbortSignal): Promise<void> {
    this.assertOutsideDatabaseScope("run")
    await this.ensureRegistered()
    await this.runtime.warnIfPollingIsOnlyCrossProcessWakeUp()
    while (!signal.aborted && !this.stopping) {
      const wakeUp = await this.runtime.watchWakeUp("reminders")
      const processed = await this.runOnce()
      if (signal.aborted || this.stopping) break
      if (processed > 0) {
        this.pollingBackoff.reset("work")
        await yieldToEventLoop()
        continue
      }
      const notified = await wakeUp.wait({
        timeoutMilliseconds: await idleWaitMilliseconds({
          settings: this.runtime.settings,
          pollingIntervalMilliseconds: this.pollingBackoff.currentIntervalMilliseconds,
          dueWait: this.dueWait,
          untilDue: () => this.runtime.dueWork.untilReminderWork(),
        }),
        signal,
      })
      if (notified === false) this.pollingBackoff.recordIdle()
      else this.pollingBackoff.reset("wake_up")
    }
    await this.stop()
  }

  requestShutdown(): void {
    this.stopping = true
  }

  stopped(): boolean {
    return this.stopping
  }

  async stop(): Promise<void> {
    this.assertOutsideDatabaseScope("stop")
    if (this.stopping && !this.registered) return
    this.stopping = true
    if (!this.registered) return
    await this.runtime.repository.startDrainingProcess(this.processId)
    await this.runtime.repository.stopProcess(this.processId)
    this.registered = false
  }

  private assertOutsideDatabaseScope(operation: string): void {
    const database = this.runtime.settings.database
    if (database.transactionActive?.() || database.connectionActive?.()) {
      throw new SyncInsideTransaction({ actorType: "reminder_scheduler", actorId: "", operation })
    }
  }

  private async ensureRegistered(): Promise<void> {
    if (this.registered && this.runtime.settings.singleOwner) return
    await this.runtime.repository.registerProcess(this.processId, "reminder_scheduler")
    this.registered = true
  }
}
