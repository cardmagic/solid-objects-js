import type { DatabaseSync } from "node:sqlite"
import type { SolidObjectsRuntime } from "solid-objects"
import { Account } from "./account.js"
import { markDispatched, pendingInboxRows, type InboxRow } from "./inbox.js"
import { inboxJob } from "./inbox-runtime.js"

export async function dispatchRow({
  runtime,
  row,
}: {
  runtime: SolidObjectsRuntime
  row: InboxRow
}): Promise<void> {
  await runtime
    .ref(Account, row.actorId)
    .send.with({ authorizationContext: inboxJob, idempotencyKey: `inbox:${row.id}` })
    .credit(JSON.parse(row.payload) as { amountCents: number })
}

export async function redispatchPending({
  runtime,
  database,
  batchSize = 100,
}: {
  runtime: SolidObjectsRuntime
  database: DatabaseSync
  batchSize?: number
}): Promise<number> {
  let marked = 0
  for (
    let rows = pendingInboxRows({ database, limit: batchSize });
    rows.length > 0;
    rows = pendingInboxRows({ database, limit: batchSize })
  ) {
    for (const row of rows) {
      await dispatchRow({ runtime, row })
      if (markDispatched({ database, id: row.id })) marked += 1
    }
  }
  return marked
}
