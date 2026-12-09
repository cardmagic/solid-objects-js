import { createRuntime, type SolidObjectsRuntime } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"
import { Account } from "./account.js"

export const inboxJob = { service: "inbox-redispatch" }

function isInboxJob(value: unknown): boolean {
  return typeof value === "object" && value !== null && "service" in value
    ? value.service === inboxJob.service
    : false
}

export function inboxRuntime({ path }: { path: string }): SolidObjectsRuntime {
  const runtime = createRuntime({
    database: sqlite({ path }),
    authorizeMessage: ({ actorType, operation, authorizationContext }) =>
      actorType === Account.actorType && operation === "credit" && isInboxJob(authorizationContext),
    authorizeQuery: ({ actorType, authorizationContext }) =>
      actorType === Account.actorType && isInboxJob(authorizationContext),
  })
  runtime.register(Account)
  return runtime
}
