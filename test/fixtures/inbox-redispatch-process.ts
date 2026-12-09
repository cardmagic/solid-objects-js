import { openInbox } from "../../examples/guides/inbox-redispatch/inbox.js"
import { inboxRuntime } from "../../examples/guides/inbox-redispatch/inbox-runtime.js"
import { redispatchPending } from "../../examples/guides/inbox-redispatch/redispatch.js"

type Instructions = { runtimePath: string; inboxPath: string }

process.once("message", async (instructions: Instructions) => {
  const runtime = inboxRuntime({ path: instructions.runtimePath })
  const database = openInbox({ path: instructions.inboxPath })
  await runtime.install()
  process.send?.({ event: "ready" })
  process.once("message", async () => {
    const marked = await redispatchPending({ runtime, database, batchSize: 1 })
    database.close()
    await runtime.close()
    process.send?.({ event: "done", marked })
  })
})
