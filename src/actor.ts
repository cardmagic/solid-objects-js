import { currentMessage, currentRuntime } from "./context.js"
import { getDefaultRuntime } from "./default-runtime.js"
import type { StateMigration } from "./definition.js"
import {
  InvalidRejectionCode,
  Rejected,
  ScheduleWithoutOperation,
  UnknownOperation,
} from "./errors.js"
import { TRANSMIT_EFFECT } from "./transmit-effect.js"
import { randomUUID } from "./platform/uuid.js"
import {
  createStagedOperationMap,
  createStagedOperations,
  type ActorReference,
  type ScheduledOperations,
  type StagedOperationMap,
  type ScheduledOperationsFor,
  type StagedOperationTarget,
  type TransmittedOperationsFor,
  type StagedOperations,
} from "./reference.js"
import { jsonObject, normalizeJson } from "./serialization.js"
import type {
  ActorIdentifier,
  EffectHandle,
  JsonObject,
  ReminderHandle,
  ReminderReader,
  ScheduledReminder,
  JsonValue,
  MessageContext,
} from "./types.js"

const observableBroadcastMode = Symbol("solid-objects.observable-broadcast-mode")

export type ObservableBroadcast<Value> = Readonly<{
  value: Value
  [observableBroadcastMode]: "invalidation" | "value"
}>

export interface ObservableProjection {
  values: JsonObject
  modes: Readonly<Record<string, "invalidation" | "value">>
}

export function broadcastInvalidation<Value>(value: Value): ObservableBroadcast<Value> {
  return Object.freeze({ value, [observableBroadcastMode]: "invalidation" })
}

export function broadcastValue<Value>(value: Value): ObservableBroadcast<Value> {
  return Object.freeze({ value, [observableBroadcastMode]: "value" })
}

export type PayloadBroadcastValue = JsonObject | JsonValue[]

export type PayloadBroadcasts<ActorType extends Actor, AuthorizationContext> = Readonly<
  Record<
    string,
    (
      actor: ActorType,
      authorizationContext: AuthorizationContext,
    ) => PayloadBroadcastValue | Promise<PayloadBroadcastValue>
  >
>

export interface EffectIntent {
  id?: string
  name: string
  arguments: JsonObject
  successOperation?: string
  failureOperation?: string
  recoveryOperation?: string
  statusOperation?: string
  recoveryTimeoutMilliseconds?: number
}

export interface EffectOptions<
  Success extends string = string,
  Failure extends string = Success,
  Recovery extends string = string,
  Status extends string = string,
> {
  arguments?: Record<string, unknown>
  onSuccess?: Exclude<Success, keyof Actor | "onActivate" | "onDeactivate">
  onFailure?: Exclude<Failure, keyof Actor | "onActivate" | "onDeactivate">
  onRecovery?: Exclude<Recovery, keyof Actor | "onActivate" | "onDeactivate">
  onStatus?: Exclude<Status, keyof Actor | "onActivate" | "onDeactivate">
  recoveryTimeoutMilliseconds?: number
}

export interface EffectRecoveryIntent {
  effectId: string
  requestId: string
}

type CallbackActor<Callback extends string> = string extends Callback
  ? Actor
  : Actor & Record<Callback, (...argumentsValue: never[]) => void>

type InferredActor<Keys extends PropertyKey, ActorType> = Actor &
  Pick<
    ActorType,
    Extract<Exclude<Keys, keyof Actor | "onActivate" | "onDeactivate">, keyof ActorType>
  >

export interface CommitActionIntent {
  name: string
  arguments: JsonObject
}

export interface ReminderIntent {
  cancel?: undefined
  /** Without a key this is the operation. */
  name: string
  operation: string
  atMilliseconds: number
  arguments: JsonObject
  intervalMilliseconds?: number
  missedPolicy: "latest" | "all" | "skip"
}

export interface UnscheduleIntent {
  cancel: "one"
  name: string
}

export interface UnscheduleAllIntent {
  cancel: "all"
  operation: string
}

export type ReminderMutation = ReminderIntent | UnscheduleIntent | UnscheduleAllIntent

export interface OutboundMessageIntent {
  actorType: string
  actorId: string
  operation: string
  arguments: JsonObject
  availableAtMilliseconds?: number
  idempotencyKey?: string
}

export interface ActorIntents {
  effects: EffectIntent[]
  effectRecoveries?: EffectRecoveryIntent[]
  commitActions: CommitActionIntent[]
  reminders: ReminderMutation[]
  outboundMessages: OutboundMessageIntent[]
}

export interface ActorClass<ActorType extends Actor = Actor> {
  new (actorId?: string): ActorType
  readonly actorType: string
  readonly stateVersion?: number
  readonly migrations?: readonly StateMigration[]
  readonly payloads?: Readonly<Record<string, unknown>>
}

export interface ReminderOptions {
  at: Date
  everyMilliseconds?: number
  missed?: "latest" | "all" | "skip"
  /** Your own identifier for the item this alarm waits on, so each item gets one. */
  key?: string | number
}

/** MySQL holds the reminder name in a VARCHAR(255); the other families hold more. */
const REMINDER_NAME_LIMIT = 255
const REMINDER_KEY_SEPARATOR = ":"

interface ScheduleCall {
  atMilliseconds: number
  key: string | undefined
}

function scheduleCallArguments(call: ScheduleCall): string {
  const at = `at: ${new Date(call.atMilliseconds).toISOString()}`
  if (call.key === undefined) return `{ ${at} }`

  return `{ ${at}, key: ${JSON.stringify(call.key)} }`
}

function validatedReminderKey(key: string | number | null | undefined): string | undefined {
  if (key === undefined || key === null) return undefined
  if (typeof key !== "string" && typeof key !== "number") {
    throw new TypeError("reminder key must be a string or number")
  }

  const reminderKey = String(key)
  if (reminderKey.length === 0) throw new TypeError("reminder key must not be empty")

  return reminderKey
}

/**
 * The name is the operation, a colon, and the key. An operation cannot hold a
 * colon of its own, so a keyed name never collides with an unkeyed one.
 *
 * The length is checked on the composed name rather than the key alone, because
 * a long operation and a short key overflow the column just as easily as the
 * reverse, and it is refused here rather than at the insert, once the turn is
 * already doing work.
 */
function handleName(handle: ReminderHandle, key: string | number | undefined): string {
  if (key !== undefined) throw new TypeError("a reminder handle already names its key")

  const name = handle?.name
  if (typeof name !== "string" || name.length === 0) {
    throw new TypeError("a reminder handle returned by schedule is required")
  }

  return name
}

function applyReminderIntent(view: Map<string, ScheduledReminder>, intent: ReminderMutation): void {
  if (intent.cancel === "all") {
    for (const [name, status] of view) {
      if (status.operation === intent.operation) view.delete(name)
    }
    return
  }
  if (intent.cancel === "one") {
    view.delete(intent.name)
    return
  }

  const existing = view.get(intent.name)
  view.set(intent.name, {
    name: intent.name,
    operation: intent.operation,
    key: intent.name === intent.operation ? null : intent.name.slice(intent.operation.length + 1),
    runAtMilliseconds: intent.atMilliseconds,
    intervalMilliseconds: intent.intervalMilliseconds ?? null,
    missedPolicy: intent.missedPolicy,
    status: "scheduled",
    handle: { name: intent.name },
    lastRunAtMilliseconds: existing?.lastRunAtMilliseconds ?? null,
    occurrence: existing?.occurrence ?? 0,
    errorName: null,
  })
}

function reminderName(operation: string, key: string | undefined): string {
  if (key === undefined) return operation

  const name = `${operation}${REMINDER_KEY_SEPARATOR}${key}`
  if (name.length > REMINDER_NAME_LIMIT) {
    throw new TypeError(
      `reminder name ${name.length} characters exceeds the ${REMINDER_NAME_LIMIT} the database holds`,
    )
  }

  return name
}

export interface OutboundMessageOptions {
  availableAt?: Date
  idempotencyKey?: string
}

export abstract class Actor {
  static readonly actorType: string
  static readonly stateVersion?: number
  static readonly migrations?: readonly StateMigration[]
  static readonly payloads: Readonly<Record<string, unknown>> = Object.freeze({})

  static ref<ActorType extends Actor>(
    this: new (actorId?: string) => ActorType,
    actorId: ActorIdentifier,
  ): ActorReference<ActorType> {
    return (currentRuntime() ?? getDefaultRuntime()).ref(this as ActorClass<ActorType>, actorId)
  }

  readonly #actorId: string
  #readReminders: ReminderReader | undefined

  readonly #intents: ActorIntents = {
    effects: [],
    commitActions: [],
    reminders: [],
    outboundMessages: [],
  }
  readonly #openScheduleCalls = new Set<ScheduleCall>()
  #operations: ReadonlySet<string> = new Set()
  #queries: ReadonlySet<string> = new Set()

  constructor(actorId = "") {
    this.#actorId = actorId
  }

  get actorId(): string {
    return this.#actorId
  }

  get currentMessage(): MessageContext | undefined {
    return currentMessage()
  }

  observables(): Record<string, unknown> {
    return {}
  }

  async activate(): Promise<void> {
    await this.onActivate()
  }

  async deactivate(): Promise<void> {
    await this.onDeactivate()
  }

  protected onActivate(): void | Promise<void> {}

  protected onDeactivate(): void | Promise<void> {}

  reject(code: string, options: { message: string; details?: Record<string, unknown> }): never {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(code)) {
      throw new InvalidRejectionCode(
        `invalid rejection code ${JSON.stringify(code)}; expected a letter or underscore followed by letters, digits, or underscores`,
      )
    }
    throw new Rejected({
      code,
      message: options.message,
      ...(options.details === undefined ? {} : { details: options.details }),
    })
  }

  emit<
    const Success extends string = never,
    const Failure extends string = never,
    const Recovery extends string = never,
    const Status extends string = never,
  >(
    this: CallbackActor<NoInfer<Success>> &
      CallbackActor<NoInfer<Failure>> &
      CallbackActor<NoInfer<Recovery>> &
      CallbackActor<NoInfer<Status>>,
    name: string,
    options: EffectOptions<Success, Failure, Recovery, Status> = {},
  ): EffectHandle {
    for (const callback of [
      options.onSuccess,
      options.onFailure,
      options.onRecovery,
      options.onStatus,
    ]) {
      if (callback !== undefined && !this.#operations.has(String(callback))) {
        throw new UnknownOperation(`unknown effect callback operation ${JSON.stringify(callback)}`)
      }
    }
    const timeout = options.recoveryTimeoutMilliseconds
    if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0))
      throw new TypeError("recoveryTimeoutMilliseconds must be a positive safe integer")
    if (timeout !== undefined && options.onRecovery === undefined)
      throw new TypeError("recoveryTimeoutMilliseconds requires onRecovery")
    const id = randomUUID()
    this.#intents.effects.push({
      id,
      name,
      arguments: jsonObject(options.arguments ?? {}),
      ...(options.onSuccess === undefined ? {} : { successOperation: String(options.onSuccess) }),
      ...(options.onFailure === undefined ? {} : { failureOperation: String(options.onFailure) }),
      ...(options.onRecovery === undefined
        ? {}
        : { recoveryOperation: String(options.onRecovery) }),
      ...(options.onStatus === undefined ? {} : { statusOperation: String(options.onStatus) }),
      ...(timeout === undefined ? {} : { recoveryTimeoutMilliseconds: timeout }),
    })
    return { id }
  }

  requestEffectRecovery(handle: EffectHandle): void {
    if (
      typeof handle !== "object" ||
      handle === null ||
      typeof handle.id !== "string" ||
      handle.id.length === 0
    ) {
      throw new TypeError("effect recovery requires an effect handle")
    }
    this.#intents.effectRecoveries ??= []
    this.#intents.effectRecoveries.push({ effectId: handle.id, requestId: randomUUID() })
  }

  transmit<Keys extends keyof this, ActorType>(
    this: Actor & Pick<this, Keys> & (Partial<ActorType> | NoInfer<this>),
  ): TransmittedOperationsFor<InferredActor<Keys, ActorType>>
  transmit(): StagedOperationMap {
    return createStagedOperationMap(this.#stagedOperationTarget(), (operation, argumentsValue) => {
      this.#intents.effects.push({
        name: TRANSMIT_EFFECT,
        arguments: jsonObject({ operation, arguments: argumentsValue }),
      })
    })
  }

  commitAction(name: string, argumentsValue: Record<string, unknown> = {}): void {
    this.#intents.commitActions.push({ name, arguments: jsonObject(argumentsValue) })
  }

  /** See docs/api.md for when to give a reminder a key. */
  schedule<Keys extends keyof this, ActorType>(
    this: Actor & Pick<this, Keys> & (Partial<ActorType> | NoInfer<this>),
    options: ReminderOptions,
  ): ScheduledOperationsFor<InferredActor<Keys, ActorType>>
  schedule(options: ReminderOptions): ScheduledOperations {
    let atMilliseconds: number
    try {
      atMilliseconds = Date.prototype.getTime.call(options?.at)
    } catch {
      throw new TypeError("reminder time must be valid")
    }
    if (!Number.isFinite(atMilliseconds)) throw new TypeError("reminder time must be valid")
    if (options.everyMilliseconds !== undefined && options.everyMilliseconds <= 0) {
      throw new TypeError("reminder interval must be positive")
    }
    if (
      options.everyMilliseconds !== undefined &&
      !Number.isSafeInteger(options.everyMilliseconds)
    ) {
      throw new TypeError("reminder interval must be a positive integer")
    }
    const missedPolicy = options.missed === undefined ? "latest" : options.missed
    if (missedPolicy !== "latest" && missedPolicy !== "all" && missedPolicy !== "skip") {
      throw new TypeError("missed reminder policy must be latest, all, or skip")
    }
    const key = validatedReminderKey(options.key)
    const call: ScheduleCall = { atMilliseconds, key }
    this.#openScheduleCalls.add(call)

    return createStagedOperationMap(this.#stagedOperationTarget(), (operation, argumentsValue) => {
      this.#openScheduleCalls.delete(call)
      const name = reminderName(operation, key)
      this.#intents.reminders.push({
        name,
        operation,
        atMilliseconds,
        arguments: jsonObject(argumentsValue),
        missedPolicy,
        ...(options.everyMilliseconds === undefined
          ? {}
          : { intervalMilliseconds: options.everyMilliseconds }),
      })
      return { name }
    })
  }

  unschedule(operationOrHandle: string | ReminderHandle, options: { key?: string | number } = {}) {
    this.#intents.reminders.push({
      cancel: "one",
      name: this.#reminderNameOf(operationOrHandle, options),
    })
  }

  unscheduleAll(operation: string) {
    this.#assertOperation(operation)
    this.#intents.reminders.push({ cancel: "all", operation })
  }

  async reminder(
    operationOrHandle: string | ReminderHandle,
    options: { key?: string | number } = {},
  ): Promise<ScheduledReminder | undefined> {
    return (await this.#reminderView()).get(this.#reminderNameOf(operationOrHandle, options))
  }

  async reminders(operation: string): Promise<ScheduledReminder[]> {
    this.#assertOperation(operation)
    const view = await this.#reminderView()
    return [...view.values()].filter((status) => status.operation === operation)
  }

  #reminderNameOf(
    operationOrHandle: string | ReminderHandle,
    options: { key?: string | number },
  ): string {
    if (typeof operationOrHandle === "string") {
      this.#assertOperation(operationOrHandle)
      return reminderName(operationOrHandle, validatedReminderKey(options.key))
    }

    return handleName(operationOrHandle, validatedReminderKey(options.key))
  }

  async #reminderView(): Promise<Map<string, ScheduledReminder>> {
    if (!this.#readReminders) {
      throw new TypeError("reading reminders is not available outside an actor turn")
    }
    const view = new Map<string, ScheduledReminder>()
    for (const reminder of await this.#readReminders()) view.set(reminder.name, reminder)
    for (const intent of this.#intents.reminders) applyReminderIntent(view, intent)
    for (const [name, reminder] of view) {
      if (reminder.status === "completed") view.delete(name)
    }
    return view
  }

  #assertOperation(operation: string): void {
    if (this.#operations.has(operation)) return

    throw new UnknownOperation(`unknown operation ${JSON.stringify(operation)}`)
  }

  #stagedOperationTarget(): StagedOperationTarget {
    return {
      actorType: (this.constructor as typeof Actor).actorType,
      operations: this.#operations,
      queries: this.#queries,
    }
  }

  #queryNames(): ReadonlySet<string> {
    const queries = new Set(Object.keys(this))
    let prototype: object | null = Object.getPrototypeOf(this) as object | null
    while (prototype && prototype !== Actor.prototype) {
      for (const name of Object.getOwnPropertyNames(prototype)) {
        if (name === "constructor") continue
        const descriptor = Object.getOwnPropertyDescriptor(prototype, name)
        if (descriptor && typeof descriptor.get === "function") queries.add(name)
      }
      prototype = Object.getPrototypeOf(prototype) as object | null
    }
    for (const name of actorBaseMemberNames) queries.delete(name)
    return queries
  }

  sendTo<TargetActor extends Actor>(
    reference: ActorReference<TargetActor>,
    options: OutboundMessageOptions = {},
  ): StagedOperations<TargetActor> {
    let availableAtMilliseconds: number | undefined
    if (options.availableAt !== undefined) {
      try {
        availableAtMilliseconds = Date.prototype.getTime.call(options.availableAt)
      } catch {
        throw new TypeError("message availability time must be valid")
      }
    }
    if (availableAtMilliseconds !== undefined && !Number.isFinite(availableAtMilliseconds)) {
      throw new TypeError("message availability time must be valid")
    }

    return createStagedOperations(reference, (operation, argumentsValue) => {
      this.#intents.outboundMessages.push({
        actorType: reference.actorType,
        actorId: reference.actorId,
        operation,
        arguments: jsonObject(argumentsValue),
        ...(availableAtMilliseconds === undefined ? {} : { availableAtMilliseconds }),
        ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
      })
    })
  }

  /** @internal */
  prepare(operations: ReadonlySet<string>, readReminders?: ReminderReader): void {
    this.#operations = operations
    this.#queries = this.#queryNames()
    this.#readReminders = readReminders
  }

  /** @internal */
  invoke(operation: string, argumentsValue: JsonObject): unknown {
    const actorOperation = (this as unknown as Record<string, unknown>)[operation]
    if (typeof actorOperation === "function") return actorOperation.call(this, argumentsValue)
    return actorOperation
  }

  /** @internal */
  observableValues(): ObservableProjection {
    const values: JsonObject = {}
    const modes: Record<string, "invalidation" | "value"> = {}
    for (const [name, configured] of Object.entries(this.observables())) {
      if (
        typeof configured !== "object" ||
        configured === null ||
        !isObservableBroadcast(configured)
      ) {
        values[name] = normalizeJson(configured)
        modes[name] = "invalidation"
        continue
      }
      values[name] = normalizeJson(configured.value)
      modes[name] = configured[observableBroadcastMode]
    }
    return { values, modes: Object.freeze(modes) }
  }

  /** @internal */
  drainIntents(): ActorIntents {
    return {
      effects: this.#intents.effects.splice(0),
      effectRecoveries: this.#intents.effectRecoveries?.splice(0) ?? [],
      commitActions: this.#intents.commitActions.splice(0),
      reminders: this.#intents.reminders.splice(0),
      outboundMessages: this.#intents.outboundMessages.splice(0),
    }
  }

  /** @internal */
  discardIntents(): void {
    this.drainIntents()
    this.#openScheduleCalls.clear()
  }

  /** @internal */
  assertScheduleCallsHaveOperations(): void {
    const [call] = this.#openScheduleCalls
    if (!call) return

    throw new ScheduleWithoutOperation(
      `schedule(${scheduleCallArguments(call)}) has no operation after it, so it stores no reminder. ` +
        "Call an operation on the result, for example schedule({ at: time }).expire()",
    )
  }

  /** @internal */
  hasIntents(): boolean {
    return this.intentCount() > 0
  }

  /** @internal */
  intentCount(): number {
    return Object.values(this.#intents).reduce((count, intents) => count + intents.length, 0)
  }

  intentSnapshot(): string {
    return JSON.stringify({
      intents: this.#intents,
      openScheduleCalls: [...this.#openScheduleCalls],
    })
  }
}

const actorBaseMemberNames = new Set(Object.getOwnPropertyNames(Actor.prototype))

function isObservableBroadcast(value: object): value is ObservableBroadcast<JsonValue> {
  return observableBroadcastMode in value
}
