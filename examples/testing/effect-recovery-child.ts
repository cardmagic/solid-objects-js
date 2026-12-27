import { configure } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

const databasePath = process.argv[2]
if (!databasePath) throw new TypeError("database path is required")

const runtime = configure({
  database: sqlite({ path: databasePath, timeoutMilliseconds: 2_000, lockRetryAttempts: 20 }),
  workerCount: 0,
  broadcastWorkerCount: 0,
  reminderSchedulerCount: 0,
  retentionIntervalMilliseconds: 0,
  deadProcessCleanupIntervalMilliseconds: 0,
})

runtime.registerEffect("build_report", (_argumentsValue, context) => {
  process.send?.({ event: "effect.started", attempt: context.attempt })
  // Never finish: the parent kills this process while the handler is running.
  return new Promise(() => {})
})

await runtime.install()
await runtime.effectWorker().runUntilIdle()
await runtime.close()
