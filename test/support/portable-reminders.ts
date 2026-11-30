import {
  Actor,
  NonRetryableError,
  type ReminderOptions,
  type ScheduledReminder,
} from "../../src/core.js"

export type SchedulingMissed = NonNullable<ReminderOptions["missed"]>

export class PortableReminders extends Actor {
  static override readonly actorType = "PortableReminders"

  count = 0
  failNextTick = false

  tick(): number {
    if (this.failNextTick) throw new NonRetryableError("permanent failure")
    this.count += 1
    return this.count
  }

  failPermanently(): void {
    throw new NonRetryableError("permanent failure")
  }

  arm(options: { at: number; everyMilliseconds?: number; missed?: SchedulingMissed }): void {
    this.schedule(scheduleOptions(options)).tick()
  }

  armWithoutOperation(options: { at: number }): void {
    this.schedule({ at: new Date(options.at) })
  }

  armFailNext(): void {
    this.failNextTick = true
  }

  get scheduledTick(): Promise<ScheduledReminder | null> {
    return this.reminder("tick").then((reminder) => reminder ?? null)
  }

  async inspect(): Promise<ScheduledReminder | null> {
    return (await this.reminder("tick")) ?? null
  }

  async inspectAll(): Promise<ScheduledReminder[]> {
    return await this.reminders("tick")
  }

  async replaceAndInspect(options: {
    at: number
    everyMilliseconds?: number
    missed?: SchedulingMissed
  }): Promise<ScheduledReminder | null> {
    this.schedule(scheduleOptions(options)).tick()
    return (await this.reminder("tick")) ?? null
  }

  cancelTick(): unknown {
    return this.unschedule("tick")
  }

  async cancelThenInspect(): Promise<ScheduledReminder | null> {
    this.unschedule("tick")
    return (await this.reminder("tick")) ?? null
  }

  async scheduleThenInspect(options: {
    at: number
    everyMilliseconds?: number
    missed?: SchedulingMissed
  }): Promise<ScheduledReminder | null> {
    this.schedule(scheduleOptions(options)).tick()
    return (await this.reminder("tick")) ?? null
  }
}

function scheduleOptions(options: {
  at: number
  everyMilliseconds?: number
  missed?: SchedulingMissed
}): ReminderOptions {
  return {
    at: new Date(options.at),
    ...(options.everyMilliseconds === undefined
      ? {}
      : { everyMilliseconds: options.everyMilliseconds }),
    ...(options.missed === undefined ? {} : { missed: options.missed }),
  }
}
