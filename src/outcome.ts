import type { DeepReadonly, JsonObject, JsonValue, MessageStatus } from "./types.js"

export interface ErrorRecord {
  readonly name: string
  readonly message: string
}

export interface RejectionRecord {
  readonly code: string
  readonly message: string
  readonly details: DeepReadonly<JsonObject>
}

export interface Outcome<Result = JsonValue> {
  readonly status: MessageStatus
  readonly result: DeepReadonly<Result> | undefined
  readonly error: ErrorRecord | undefined
  readonly rejection: RejectionRecord | undefined
  readonly attempts: number
}

// A completed or rejected message reports no error, even when an earlier attempt failed or an
// older version stored one. Only dead messages, and ready or claimed ones waiting to retry, do.
export function statusReportsError(status: MessageStatus): boolean {
  return status !== "completed" && status !== "rejected"
}
