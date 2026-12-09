import { once } from "node:events"
import {
  markDispatched,
  openInbox,
  pendingInboxRows,
} from "../../examples/guides/inbox-redispatch/inbox.js"
import { inboxRuntime } from "../../examples/guides/inbox-redispatch/inbox-runtime.js"
import {
  dispatchRow,
  redispatchPending,
} from "../../examples/guides/inbox-redispatch/redispatch.js"

type Instructions = { runtimePath: string; inboxPath: string }

const [instructions] = (await once(process, "message")) as [Instructions]
const runtime = inboxRuntime({ path: instructions.runtimePath })
const database = openInbox({ path: instructions.inboxPath })
await runtime.install()
process.send?.({ event: "ready" })

await once(process, "message")
const rows = pendingInboxRows({ database, limit: 100 })
process.send?.({ event: "read", ids: rows.map((row) => row.id) })

await once(process, "message")
let marked = 0
for (const row of rows) {
  await dispatchRow({ runtime, row })
  if (markDispatched({ database, id: row.id })) marked += 1
}
marked += await redispatchPending({ runtime, database })
database.close()
await runtime.close()
process.send?.({ event: "done", marked })
