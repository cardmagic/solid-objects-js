import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Actor, configure, type ReminderStatus } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

const MINUTE_MILLISECONDS = 60 * 1000
const RECURRING_INTERVAL_MILLISECONDS = MINUTE_MILLISECONDS

export type MissedPolicy = "latest" | "all" | "skip"
export type PolicyName = "default" | MissedPolicy

export class Ticker extends Actor {
  static override readonly actorType = "Ticker"

  runs: number[] = []

  arm(options: { at: number; policy?: MissedPolicy }): void {
    this.schedule({
      at: new Date(options.at),
      everyMilliseconds: RECURRING_INTERVAL_MILLISECONDS,
      key: "t",
      ...(options.policy === undefined ? {} : { missed: options.policy }),
    }).tick()
  }

  tick(): void {
    this.runs = [...this.runs, this.runs.length + 1]
  }
}

export interface ReminderState {
  status: ReminderStatus
  occurrence: number
  /** Whole minutes after the first due time, so the summary does not depend on the wall clock. */
  runAtOffsetMinutes: number
}

export type ReminderStates = Record<PolicyName, ReminderState>

export interface PolicyCheckpoint {
  runs: Record<PolicyName, number>
  reminders: ReminderStates
}

export interface ReminderPassSummary extends PolicyCheckpoint {
  remindersDue: number
  drained: number
}

export interface RecurringReminderMissedPoliciesSummary {
  armed: PolicyCheckpoint
  latePass: ReminderPassSummary
  repeatedLatePass: { remindersDue: number; drained: number }
  onTimePass: ReminderPassSummary
  secondLatePass: ReminderPassSummary
  temporaryStateRemoved: boolean
}

export async function proveRecurringReminderMissedPolicies(): Promise<RecurringReminderMissedPoliciesSummary> {
  const directory = await mkdtemp(
    join(tmpdir(), "solid-objects-recurring-reminder-missed-policies-"),
  )
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })

  let summary: Omit<RecurringReminderMissedPoliciesSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const authorizationContext = "operator"

    // Pick a first due time on a whole-minute boundary, ten minutes ahead, so the
    // wall clock does not shift the stored run times or the offsets below.
    const firstDueAt =
      Math.ceil((Date.now() + 10 * MINUTE_MILLISECONDS) / MINUTE_MILLISECONDS) * MINUTE_MILLISECONDS
    await Ticker.ref("default").arm({ at: firstDueAt })
    await Ticker.ref("latest").arm({ at: firstDueAt, policy: "latest" })
    await Ticker.ref("all").arm({ at: firstDueAt, policy: "all" })
    await Ticker.ref("skip").arm({ at: firstDueAt, policy: "skip" })

    const runCounts = async (): Promise<Record<PolicyName, number>> => ({
      default: (await Ticker.ref("default").runs).length,
      latest: (await Ticker.ref("latest").runs).length,
      all: (await Ticker.ref("all").runs).length,
      skip: (await Ticker.ref("skip").runs).length,
    })

    const reminderStates = async (): Promise<ReminderStates> => {
      const page = await runtime.reminders.all({ authorizationContext })
      const state = (policy: PolicyName): ReminderState => {
        const reminder = page.items.find(
          (item) => item.actorType === Ticker.actorType && item.actorId === policy,
        )
        assert.ok(reminder, `expected a reminder for ${policy}`)
        return {
          status: reminder.status,
          occurrence: reminder.occurrence,
          runAtOffsetMinutes: (reminder.runAt.getTime() - firstDueAt) / MINUTE_MILLISECONDS,
        }
      }
      return {
        default: state("default"),
        latest: state("latest"),
        all: state("all"),
        skip: state("skip"),
      }
    }

    const runPass = async (now: Date): Promise<ReminderPassSummary> => {
      const remindersDue = await runtime.testing.runDueReminders({ now })
      const drained = await runtime.testing.drain()
      return {
        remindersDue,
        drained,
        runs: await runCounts(),
        reminders: await reminderStates(),
      }
    }

    const armed = { runs: await runCounts(), reminders: await reminderStates() }
    assert.deepEqual(armed, {
      runs: { default: 0, latest: 0, all: 0, skip: 0 },
      reminders: {
        default: { status: "scheduled", occurrence: 0, runAtOffsetMinutes: 0 },
        latest: { status: "scheduled", occurrence: 0, runAtOffsetMinutes: 0 },
        all: { status: "scheduled", occurrence: 0, runAtOffsetMinutes: 0 },
        skip: { status: "scheduled", occurrence: 0, runAtOffsetMinutes: 0 },
      },
    })

    // Late pass at t0 + 3.5 minutes: the default and latest policies run once,
    // all catches up with every occurrence from t0 through t0 + 3 minutes, and
    // skip waits for the next scheduled time. runDueReminders counts the skipped
    // reminder as processed, while drain counts only actor turns.
    const latePass = await runPass(new Date(firstDueAt + 3.5 * MINUTE_MILLISECONDS))
    assert.deepEqual(latePass, {
      remindersDue: 7,
      drained: 6,
      runs: { default: 1, latest: 1, all: 4, skip: 0 },
      reminders: {
        default: { status: "scheduled", occurrence: 1, runAtOffsetMinutes: 4 },
        latest: { status: "scheduled", occurrence: 1, runAtOffsetMinutes: 4 },
        all: { status: "scheduled", occurrence: 4, runAtOffsetMinutes: 4 },
        skip: { status: "scheduled", occurrence: 0, runAtOffsetMinutes: 4 },
      },
    })

    // The same late time again: nothing is due, so no actor runs.
    const repeatedLatePass = {
      remindersDue: await runtime.testing.runDueReminders({
        now: new Date(firstDueAt + 3.5 * MINUTE_MILLISECONDS),
      }),
      drained: await runtime.testing.drain(),
    }
    assert.deepEqual(repeatedLatePass, { remindersDue: 0, drained: 0 })

    // On-time pass at t0 + 4.5 minutes: every policy runs the t0 + 4 minute
    // occurrence, including skip.
    const onTimePass = await runPass(new Date(firstDueAt + 4.5 * MINUTE_MILLISECONDS))
    assert.deepEqual(onTimePass, {
      remindersDue: 4,
      drained: 4,
      runs: { default: 2, latest: 2, all: 5, skip: 1 },
      reminders: {
        default: { status: "scheduled", occurrence: 2, runAtOffsetMinutes: 5 },
        latest: { status: "scheduled", occurrence: 2, runAtOffsetMinutes: 5 },
        all: { status: "scheduled", occurrence: 5, runAtOffsetMinutes: 5 },
        skip: { status: "scheduled", occurrence: 1, runAtOffsetMinutes: 5 },
      },
    })

    // Late pass at t0 + 6 minutes: all catches up with the t0 + 5 and t0 + 6
    // minute occurrences, while skip drops the t0 + 5 minute occurrence because
    // it is a whole interval behind.
    const secondLatePass = await runPass(new Date(firstDueAt + 6 * MINUTE_MILLISECONDS))
    assert.deepEqual(secondLatePass, {
      remindersDue: 5,
      drained: 4,
      runs: { default: 3, latest: 3, all: 7, skip: 1 },
      reminders: {
        default: { status: "scheduled", occurrence: 3, runAtOffsetMinutes: 7 },
        latest: { status: "scheduled", occurrence: 3, runAtOffsetMinutes: 7 },
        all: { status: "scheduled", occurrence: 7, runAtOffsetMinutes: 7 },
        skip: { status: "scheduled", occurrence: 1, runAtOffsetMinutes: 7 },
      },
    })

    summary = {
      armed,
      latePass,
      repeatedLatePass,
      onTimePass,
      secondLatePass,
    }
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  return { ...summary, temporaryStateRemoved: true }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveRecurringReminderMissedPolicies()
  console.log(JSON.stringify(summary, null, 2))
}
