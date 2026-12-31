import { SyncInsideTransaction } from "./errors.js"
import type { SolidObjectsRuntime } from "./runtime.js"
import type { LongRunningComponent } from "./types.js"
import { broadcastsEnabled } from "./configuration.js"
import { yieldToEventLoop } from "./yield-to-event-loop.js"

export type TestHelperRole = "actors" | "effects" | "reminders" | "broadcasts"

export interface TestDrainOptions {
  roles?: readonly TestHelperRole[]
  maxPasses?: number
}

export interface RunDueRemindersOptions {
  now: Date
  maxReminders?: number
}

interface TestRunner extends LongRunningComponent {
  runOnce(): Promise<number>
}

export class SolidObjectsTestHelper {
  constructor(private readonly runtime: SolidObjectsRuntime) {}

  async drain(options: TestDrainOptions = {}): Promise<number> {
    this.assertOutsideDatabaseScope("drain")
    const roles = options.roles ?? this.defaultRoles()
    const maxPasses = options.maxPasses ?? 1_000
    if (!Number.isSafeInteger(maxPasses) || maxPasses < 1) {
      throw new TypeError("maxPasses must be a positive safe integer")
    }
    for (const role of roles) assertRole(role)
    const runners = this.buildRunners(roles)
    const sequence = [
      runners.get("reminders"),
      runners.get("actors"),
      runners.get("effects"),
      runners.get("actors"),
      runners.get("broadcasts"),
    ].filter((runner): runner is TestRunner => runner !== undefined)
    let total = 0
    try {
      for (let pass = 0; pass < maxPasses; pass += 1) {
        let processed = 0
        for (const runner of sequence) {
          const count = await runner.runOnce()
          processed += count
          if (count > 0) await yieldToEventLoop()
        }
        if (processed === 0) return total
        total += processed
      }
      return total
    } finally {
      await Promise.allSettled([...new Set(sequence)].map((runner) => runner.stop()))
    }
  }

  reset(): Promise<void> {
    return this.runtime.resetForTesting()
  }

  async runDueReminders(options: RunDueRemindersOptions): Promise<number> {
    this.assertOutsideDatabaseScope("runDueReminders")
    let nowMilliseconds: number
    try {
      nowMilliseconds = Date.prototype.getTime.call(options?.now)
    } catch {
      throw new TypeError("reminder test time must be a valid date")
    }
    if (!Number.isFinite(nowMilliseconds)) {
      throw new TypeError("reminder test time must be a valid date")
    }
    const maxReminders = options.maxReminders ?? 10_000
    if (!Number.isSafeInteger(maxReminders) || maxReminders < 1) {
      throw new TypeError("maxReminders must be a positive safe integer")
    }
    const scheduler = this.runtime.reminderScheduler()
    let processed = 0
    try {
      while (processed < maxReminders) {
        const count = await scheduler.runOnce({ now: options.now })
        if (count === 0) return processed
        processed += count
        await yieldToEventLoop()
      }
      return processed
    } finally {
      await scheduler.stop()
    }
  }

  private assertOutsideDatabaseScope(operation: string): void {
    const database = this.runtime.settings.database
    if (database.transactionActive?.() || database.connectionActive?.()) {
      throw new SyncInsideTransaction({ actorType: "testing", actorId: "", operation })
    }
  }

  private defaultRoles(): readonly TestHelperRole[] {
    const roles: TestHelperRole[] = ["reminders", "actors", "effects"]
    if (broadcastsEnabled(this.runtime.settings)) roles.push("broadcasts")
    return roles
  }

  private buildRunners(roles: readonly TestHelperRole[]): Map<TestHelperRole, TestRunner> {
    const runners = new Map<TestHelperRole, TestRunner>()
    for (const role of new Set(roles)) {
      if (role === "actors") runners.set(role, this.runtime.worker())
      if (role === "effects") runners.set(role, this.runtime.effectWorker())
      if (role === "reminders") runners.set(role, this.runtime.reminderScheduler())
      if (role === "broadcasts") runners.set(role, this.runtime.broadcastWorker())
    }
    return runners
  }
}

function assertRole(role: string): asserts role is TestHelperRole {
  if (role === "actors" || role === "effects" || role === "reminders" || role === "broadcasts") {
    return
  }
  throw new TypeError(`unknown test helper role ${JSON.stringify(role)}`)
}
