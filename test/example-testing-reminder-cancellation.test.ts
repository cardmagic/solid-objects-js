import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const run = promisify(execFile)
const examplePath = fileURLToPath(
  new URL("../examples/testing/reminder-cancellation.ts", import.meta.url),
)
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/reminder-cancellation.js", import.meta.url),
)
const sourceHooksPath = fileURLToPath(
  new URL("./support/register-source-hooks.mjs", import.meta.url),
)
const nodeArguments = [
  "--experimental-transform-types",
  "--disable-warning=ExperimentalWarning",
  "--import",
  sourceHooksPath,
  examplePath,
]

interface ReminderCancellationModule {
  proveReminderCancellation: () => Promise<unknown>
}

const scheduledTrial = [{ name: "trialExpired", operation: "trialExpired", status: "scheduled" }]
const trialingSubscription = { status: "trialing", expired: 0, charges: 0, renewal: null }

const expectedSummary = {
  rejectedTurn: {
    rowsBefore: scheduledTrial,
    outcome: {
      status: "rejected",
      attempts: 1,
      rejection: { code: "declined", message: "turn rejected on purpose", details: {} },
    },
    rowsAfterReject: scheduledTrial,
    actorAfterReject: trialingSubscription,
  },
  conversion: {
    rowsBefore: scheduledTrial,
    rowsAfterConvert: [{ name: "chargeRenewal", operation: "chargeRenewal", status: "scheduled" }],
    actorAfterConvert: {
      status: "active",
      expired: 0,
      charges: 0,
      renewal: { name: "chargeRenewal" },
    },
  },
  reschedule: {
    rowsAfterReschedule: scheduledTrial,
    rescheduledTimeKept: true,
  },
  stagedCancel: {
    reminderGoneInsideTurn: true,
    rowsAfterCommit: [],
    actorAfterCommit: trialingSubscription,
  },
  keyed: {
    initialKeys: ["dhl", "fedex", "ups"],
    keysAfterShipped: ["dhl", "ups"],
    keysAfterStopChasing: [],
    rowsAfterStopChasing: [{ name: "audit", operation: "audit", status: "scheduled" }],
  },
  keyedOne: {
    initialKeys: ["dhl", "ups"],
    keysAfterShipped: ["dhl"],
    rowsAfterShipped: [
      { name: "audit", operation: "audit", status: "scheduled" },
      { name: "chaseCarrier:dhl", operation: "chaseCarrier", status: "scheduled" },
    ],
  },
  unknownOperation: {
    rowsBefore: scheduledTrial,
    outcome: {
      status: "dead",
      attempts: 1,
      error: { name: "UnknownOperation", message: 'unknown operation "trialExpire"' },
    },
    rowsAfterDead: scheduledTrial,
  },
  duePass: {
    remindersDue: 4,
    drained: 4,
    rejectedTurn: {
      status: "expired",
      expired: 1,
      charges: 0,
      renewal: null,
    },
    rejectedTurnRows: [{ name: "trialExpired", operation: "trialExpired", status: "completed" }],
    converted: {
      status: "active",
      expired: 0,
      charges: 1,
      renewal: { name: "chargeRenewal" },
    },
    convertedRows: [{ name: "chargeRenewal", operation: "chargeRenewal", status: "scheduled" }],
    rescheduled: trialingSubscription,
    rescheduledRows: scheduledTrial,
    typo: {
      status: "expired",
      expired: 1,
      charges: 0,
      renewal: null,
    },
    typoRows: [{ name: "trialExpired", operation: "trialExpired", status: "completed" }],
    keyedChased: [],
    keyedOneChased: ["dhl"],
    keyedOneRows: [
      { name: "audit", operation: "audit", status: "scheduled" },
      { name: "chaseCarrier:dhl", operation: "chaseCarrier", status: "completed" },
    ],
  },
  handleCancel: {
    actorAfterCancel: {
      status: "cancelled",
      expired: 0,
      charges: 1,
      renewal: { name: "chargeRenewal" },
    },
    rowsAfterCancel: [],
  },
  laterPass: {
    remindersDue: 0,
    drained: 0,
    actorAfterLaterPass: {
      status: "cancelled",
      expired: 0,
      charges: 1,
      renewal: { name: "chargeRenewal" },
    },
    rowsAfterLaterPass: [],
  },
  temporaryStateRemoved: true,
}

describe("testing reminder cancellation example", () => {
  it(
    "proves cancelling a reminder by operation, by key, and through a handle stops due reminders, unscheduleAll clears every key, a rejected turn cancels nothing, a reschedule keeps the new alarm, and an undeclared operation ends dead with UnknownOperation",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as ReminderCancellationModule
      const summary = await example.proveReminderCancellation()

      expect(summary).toEqual(expectedSummary)
    },
  )

  it("runs nothing when imported", { timeout: 30_000 }, async () => {
    const { stdout } = await run(
      process.execPath,
      [
        "--experimental-transform-types",
        "--disable-warning=ExperimentalWarning",
        "--import",
        sourceHooksPath,
        "--input-type=module",
        "--eval",
        `await import(${JSON.stringify(pathToFileURL(examplePath).href)})`,
      ],
      { timeout: 25_000 },
    )

    expect(stdout).toBe("")
  })

  it("prints the summary as JSON when run as a script", { timeout: 30_000 }, async () => {
    const { stdout } = await run(process.execPath, nodeArguments, { timeout: 25_000 })

    expect(JSON.parse(stdout)).toEqual(expectedSummary)
  })
})
