import type { ReminderStatus } from "./reminder-administration.js"

export type JsonPrimitive = null | boolean | number | string
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }
export type JsonObject = { [key: string]: JsonValue }

export type EffectHandle = { readonly id: string }

export type ReminderHandle = { readonly name: string }

export interface ScheduledReminder {
  readonly name: string
  readonly operation: string
  readonly key: string | null
  readonly runAtMilliseconds: number
  readonly intervalMilliseconds: number | null
  readonly missedPolicy: "latest" | "all" | "skip"
  readonly status: ReminderStatus
  readonly handle: ReminderHandle
  readonly lastRunAtMilliseconds: number | null
  readonly occurrence: number
  readonly errorName: string | null
}

export type ReminderReader = () => Promise<readonly ScheduledReminder[]>

export type SerializedError = {
  name: string
  message: string
}

export type EffectFailurePayload<Arguments extends JsonObject = JsonObject> = {
  effectId: string
  arguments: Arguments
  error: SerializedError
}

export type EffectSuccessPayload<
  Arguments extends JsonObject = JsonObject,
  Result extends JsonValue = JsonValue,
> = {
  effectId: string
  arguments: Arguments
  result: Result
}

export type DeepReadonly<Value> = Value extends JsonPrimitive
  ? Value
  : Value extends readonly (infer Item)[]
    ? readonly DeepReadonly<Item>[]
    : Value extends object
      ? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> }
      : Value

export type ActorIdentifier = string | number

export interface InvocationOptions<AuthorizationContext = unknown> {
  authorizationContext?: AuthorizationContext
  idempotencyKey?: string
  timeoutMilliseconds?: number
}

export interface AsyncInvocationOptions<AuthorizationContext = unknown> {
  authorizationContext?: AuthorizationContext
  idempotencyKey?: string
  availableAt?: Date
}

export interface DestroyOptions<AuthorizationContext = unknown> {
  authorizationContext?: AuthorizationContext
}

export interface SnapshotOptions<AuthorizationContext = unknown> {
  authorizationContext?: AuthorizationContext
}

export interface AdministrationOptions<AuthorizationContext = unknown> {
  authorizationContext?: AuthorizationContext
}

export interface MessageContext {
  readonly id: string
  readonly requestId: string
  readonly idempotencyKey: string | null
  readonly enqueuedAt: Date
  readonly actorType: string
  readonly actorId: string
  readonly sequence: bigint
  readonly attempt: number
}

export interface EffectContext {
  readonly id: string
  readonly attempt: number
  readonly sourceMessageId: string
  readonly actorType: string
  readonly actorId: string
}

export interface CommitActionContext {
  readonly actorType: string
  readonly actorId: string
  readonly messageId: string
  readonly requestId: string
  readonly sequence: bigint
  readonly activationGeneration: bigint
  readonly connection: DatabaseConnection
}

export type MessageStatus = "ready" | "claimed" | "completed" | "rejected" | "dead" | "unknown"

export interface Logger {
  debug(entry: Record<string, unknown>): void
  info(entry: Record<string, unknown>): void
  warn(entry: Record<string, unknown>): void
  error(entry: Record<string, unknown>): void
}

export interface LongRunningComponent {
  run(signal: AbortSignal): Promise<void>
  requestShutdown(): void
  stopped(): boolean
  stop(): Promise<void> | void
}
import type { DatabaseConnection } from "./database/types.js"
