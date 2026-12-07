import { createRuntime } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"
import { RecoverableReport, RecoveryCounter } from "./actor.ts"
import { processMessages } from "./process-messages.ts"

const databasePath = requiredArgument(2)
const runtime = createRuntime({
  database: sqlite({ path: databasePath, timeoutMilliseconds: 2_000, lockRetryAttempts: 20 }),
  pollingIntervalMilliseconds: 10,
  leaseDurationMilliseconds: 250,
  leaseRenewalIntervalMilliseconds: 50,
  processHeartbeatIntervalMilliseconds: 75,
  processAliveThresholdMilliseconds: 300,
  workerCount: 1,
  effectWorkerCount: 0,
  reminderSchedulerCount: 0,
  retentionIntervalMilliseconds: 0,
  deadProcessCleanupIntervalMilliseconds: 0,
  // Local demo only: these callbacks allow every call, so replace them before the app
  // accepts actor IDs from a caller.
  authorizeMessage: () => true,
  authorizeQuery: () => true,
  authorizeAdministration: () => true,
  instrumentation: ({ name, attributes }) => {
    process.send?.({ event: name, attributes })
  },
})

runtime.register(RecoveryCounter)
runtime.register(RecoverableReport)
await runtime.install()
if (process.argv[3] === "retire-effects") {
  await runtime.repository.cleanupStaleProcesses()
  process.send?.({ event: "effects.retired" })
  await new Promise<void>(() => {
    process.on("message", () => {})
  })
}
const worker = runtime.worker()

try {
  const processed = await processMessages(worker)
  process.send?.({ event: "worker.finished", processed })
} finally {
  await worker.stop()
  await runtime.close()
}

function requiredArgument(index: number): string {
  const value = process.argv[index]
  if (!value) throw new TypeError(`argument ${index - 1} is required`)
  return value
}
