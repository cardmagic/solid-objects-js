import { createRuntime } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"
import { FencedLedger } from "./ledger.ts"

const databasePath = process.argv[2]
if (!databasePath) throw new TypeError("pass the SQLite file path as the first argument")

const runtime = createRuntime({
  database: sqlite({ path: databasePath }),
  singleOwner: false,
  leaseDurationMilliseconds: 500,
  leaseRenewalIntervalMilliseconds: 100,
  // Local demo only: these callbacks allow every call, so replace them before the app
  // accepts actor IDs from a caller.
  authorizeMessage: () => true,
  authorizeQuery: () => true,
  instrumentation: ({ name, attributes }) => {
    if (process.connected) process.send?.({ name, attributes })
  },
})
runtime.register(FencedLedger)
await runtime.install()

const controller = new AbortController()
process.once("SIGTERM", () => controller.abort())
process.once("disconnect", () => controller.abort())
await runtime.run(controller.signal)
await runtime.close()
if (process.connected) process.disconnect?.()
