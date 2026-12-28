import type { EventObserver } from "./telemetry.js"
import type { ActorDiagnostics, DiagnosticOptions } from "./diagnostics.js"
import type { Actor, ActorClass } from "./actor.js"
import { SyncInsideTransaction, UnknownOperation } from "./errors.js"
import type { Outcome } from "./outcome.js"
import type { ActorRuntime } from "./actor-runtime.js"
import type {
  AsyncInvocationOptions,
  DeepReadonly,
  DestroyOptions,
  InvocationOptions,
  JsonObject,
  JsonValue,
  MessageStatus,
  SnapshotOptions,
  ReminderHandle,
} from "./types.js"

type FunctionKeys<Value> = {
  [Key in keyof Value]-?: Value[Key] extends (...argumentsValue: any[]) => any ? Key : never
}[keyof Value]

type DataKeys<Value> = {
  [Key in keyof Value]-?: Value[Key] extends (...argumentsValue: any[]) => any ? never : Key
}[keyof Value]

export type ActorOperationNames<ActorType extends Actor> = Exclude<
  Extract<FunctionKeys<ActorType>, string>,
  Extract<keyof Actor, string> | "onActivate" | "onDeactivate"
>

export type ActorQueryNames<ActorType extends Actor> = Exclude<
  Extract<DataKeys<ActorType>, string>,
  Extract<keyof Actor, string>
>

export type ActorSnapshot<ActorType extends Actor> = {
  readonly [Key in ActorQueryNames<ActorType>]: DeepReadonly<Awaited<ActorType[Key]>>
}

type MethodResult<Method> = Method extends (...argumentsValue: any[]) => infer Result
  ? Awaited<Result>
  : never

type OperationArguments<Method> = Method extends (...argumentsValue: infer Arguments) => any
  ? Arguments extends []
    ? Arguments
    : Arguments extends [unknown?]
      ? Exclude<Arguments[0], undefined> extends readonly unknown[]
        ? never
        : Exclude<Arguments[0], undefined> extends object
          ? Arguments
          : never
      : never
  : never

type InvokedMethod<Method> = Method extends (...argumentsValue: any[]) => infer Result
  ? [OperationArguments<Method>] extends [never]
    ? never
    : (...argumentsValue: OperationArguments<Method>) => Promise<DeepReadonly<Awaited<Result>>>
  : never

type SentMethod<Method> = Method extends (...argumentsValue: any[]) => any
  ? [OperationArguments<Method>] extends [never]
    ? never
    : (
        ...argumentsValue: OperationArguments<Method>
      ) => Promise<MessageReference<MethodResult<Method>>>
  : never

type StagedMethod<Method> = Method extends (...argumentsValue: any[]) => any
  ? [OperationArguments<Method>] extends [never]
    ? never
    : (...argumentsValue: OperationArguments<Method>) => void
  : never

type ScheduledMethod<Method> = Method extends (...argumentsValue: any[]) => any
  ? [OperationArguments<Method>] extends [never]
    ? never
    : (...argumentsValue: OperationArguments<Method>) => ReminderHandle
  : never

type DirectMessages<ActorType extends Actor> = {
  [Key in ActorOperationNames<ActorType>]: InvokedMethod<ActorType[Key]>
}

type DirectQueries<ActorType extends Actor> = {
  readonly [Key in ActorQueryNames<ActorType>]: Promise<DeepReadonly<Awaited<ActorType[Key]>>>
}

type SentMessages<ActorType extends Actor> = {
  [Key in ActorOperationNames<ActorType>]: SentMethod<ActorType[Key]>
}

export type StagedOperations<ActorType extends Actor> = {
  [
    Key in keyof ActorType as Key extends keyof Actor
      ? never
      : ActorType[Key] extends (...argumentsValue: any[]) => any
        ? Key
        : never
  ]: StagedMethod<ActorType[Key]>
}

export interface ScheduledOperations {
  [operation: string]: (argumentsValue?: Record<string, unknown>) => ReminderHandle
}

export type ScheduledOperationsFor<ActorType extends Actor> = {
  [Key in ActorOperationNames<ActorType>]: ScheduledMethod<ActorType[Key]>
}

export type TransmittedOperationsFor<ActorType extends Actor> = {
  [Key in ActorOperationNames<ActorType>]: StagedMethod<ActorType[Key]>
}

export interface StagedOperationMap {
  [operation: string]: (argumentsValue?: Record<string, unknown>) => void
}

export type ActorReference<ActorType extends Actor> = ActorReferenceCore<ActorType> &
  DirectMessages<ActorType> &
  DirectQueries<ActorType>

export type ActorMessageSender<ActorType extends Actor> = ActorMessageSenderCore<ActorType> &
  SentMessages<ActorType>

export type ActorInvoker<ActorType extends Actor> = DirectMessages<ActorType> &
  DirectQueries<ActorType>

const messageReferenceOperations = new WeakMap<object, string>()

export function messageReferenceOperation(reference: MessageReference): string {
  return messageReferenceOperations.get(reference) ?? "unknown"
}

export class MessageReference<Result = unknown> {
  private readonly runtime: ActorRuntime
  private readonly databaseTransactionActive: () => boolean
  private readonly databaseConnectionActive: () => boolean
  readonly id: string
  readonly requestId: string
  readonly actorType: string
  readonly actorId: string
  readonly sequence: bigint
  private readonly operation: string

  constructor(options: {
    runtime: ActorRuntime
    id: string
    requestId: string
    actorType: string
    actorId: string
    sequence: bigint
    operation?: string
    databaseTransactionActive?: () => boolean
    databaseConnectionActive?: () => boolean
  }) {
    this.runtime = options.runtime
    this.id = options.id
    this.requestId = options.requestId
    this.actorType = options.actorType
    this.actorId = options.actorId
    this.sequence = options.sequence
    this.operation = options.operation ?? "unknown"
    this.databaseTransactionActive = options.databaseTransactionActive ?? (() => false)
    this.databaseConnectionActive = options.databaseConnectionActive ?? (() => false)
    messageReferenceOperations.set(this, this.operation)
    Object.freeze(this)
  }

  status(options: SnapshotOptions = {}): Promise<MessageStatus> {
    return this.runtime.messageStatus(this, options)
  }

  result(options: SnapshotOptions = {}): Promise<DeepReadonly<Result> | undefined> {
    return this.runtime.messageResult<Result>(this, options)
  }

  outcome(options: SnapshotOptions = {}): Promise<Outcome<Result>> {
    return this.runtime.messageOutcome<Result>(this, options)
  }

  wait(options: InvocationOptions = {}): Promise<DeepReadonly<Result>> {
    if (this.databaseTransactionActive() || this.databaseConnectionActive()) {
      throw new SyncInsideTransaction({
        actorType: this.actorType,
        actorId: this.actorId,
        operation: this.operation,
      })
    }
    return this.runtime.wait(this, options)
  }
}

export class ActorMessageSenderCore<ActorType extends Actor> {
  constructor(private readonly reference: ActorReferenceCore<ActorType>) {}

  with(options: AsyncInvocationOptions): ActorMessageSender<ActorType> {
    return createMessageSender(this.reference, options)
  }
}

export interface LiveSignal<Value> {
  get(): Value
}

export type ActorLiveSignals<ActorType extends Actor> = {
  readonly snapshot: LiveSignal<ActorSnapshot<ActorType> | undefined>
  readonly payloads: {
    readonly [name: string]: LiveSignal<DeepReadonly<JsonValue> | undefined>
  }
} & {
  readonly [name: string]: LiveSignal<DeepReadonly<JsonValue> | undefined>
}

export type LiveSignalsFactory = (reference: ActorReferenceCore<Actor>) => object

let liveSignalsFactory: LiveSignalsFactory | undefined

export function installLiveSignals(factory: LiveSignalsFactory): void {
  liveSignalsFactory = factory
}

export class ActorReferenceCore<ActorType extends Actor> {
  readonly send: ActorMessageSender<ActorType>
  readonly runtime: ActorRuntime
  readonly actorClass: ActorClass<ActorType>
  readonly actorType: string
  readonly actorId: string
  readonly operations: ReadonlySet<string>
  readonly queries: ReadonlySet<string>

  constructor(options: {
    runtime: ActorRuntime
    actorClass: ActorClass<ActorType>
    actorType: string
    actorId: string
    operations: ReadonlySet<string>
    queries: ReadonlySet<string>
  }) {
    this.runtime = options.runtime
    this.actorClass = options.actorClass
    this.actorType = options.actorType
    this.actorId = options.actorId
    this.operations = options.operations
    this.queries = options.queries
    this.send = createMessageSender(this, {})
  }

  diagnostics(options: DiagnosticOptions = {}): Promise<ActorDiagnostics> {
    return this.runtime.diagnostics(this, options)
  }

  async observe(options: {
    onEvent: EventObserver
    authorizationContext?: SnapshotOptions["authorizationContext"]
  }): Promise<() => void> {
    assertObserver(options.onEvent)
    return this.runtime.observe(this, options)
  }

  async on(
    name: string,
    options: {
      onEvent: EventObserver
      authorizationContext?: SnapshotOptions["authorizationContext"]
    },
  ): Promise<() => void> {
    assertObserver(options.onEvent)
    return this.observe({
      ...options,
      onEvent: (event) => {
        if (event.name === `solid_objects.${name}`) return options.onEvent(event)
      },
    })
  }

  with(options: InvocationOptions): ActorInvoker<ActorType> {
    return createInvoker(this, options)
  }

  #live: object | undefined

  get live(): ActorLiveSignals<ActorType> {
    if (!liveSignalsFactory) {
      throw new Error(
        'ref.live is inactive; import "solid-objects/signals" once to enable live signals',
      )
    }
    this.#live ??= liveSignalsFactory(this as unknown as ActorReferenceCore<Actor>)
    return this.#live as ActorLiveSignals<ActorType>
  }

  findBy(
    options: { idempotencyKey: string } & SnapshotOptions,
  ): Promise<MessageReference | undefined> {
    return this.runtime.findBy({
      reference: this,
      idempotencyKey: options.idempotencyKey,
      authorizationContext: options.authorizationContext,
    })
  }

  snapshot(options: SnapshotOptions = {}): Promise<ActorSnapshot<ActorType>> {
    return this.runtime.snapshot(this, options) as Promise<ActorSnapshot<ActorType>>
  }

  destroy(options: DestroyOptions = {}): Promise<boolean> {
    return this.runtime.destroy(this, options)
  }
}

export function createActorReference<ActorType extends Actor>(options: {
  runtime: ActorRuntime
  actorClass: ActorClass<ActorType>
  actorType: string
  actorId: string
  operations: ReadonlySet<string>
  queries: ReadonlySet<string>
}): ActorReference<ActorType> {
  const reference = new ActorReferenceCore(options)
  return createReferenceProxy(reference, {})
}

export interface StagedOperationTarget {
  readonly actorType: string
  readonly operations: ReadonlySet<string>
  readonly queries: ReadonlySet<string>
}

export function createStagedOperations<ActorType extends Actor>(
  target: StagedOperationTarget,
  dispatch: (operation: string, argumentsValue: JsonObject) => void,
): StagedOperations<ActorType> {
  return createStagedOperationProxy(target, {
    dispatch,
    unknownMessage: (property) =>
      target.queries.has(property)
        ? cannotSendQueryMessage(target, { property, sender: "sendTo(reference)" })
        : unknownOperationMessage(target, property),
  }) as unknown as StagedOperations<ActorType>
}

export function createStagedOperationMap<Result>(
  target: StagedOperationTarget,
  dispatch: (operation: string, argumentsValue: JsonObject) => Result,
): { [operation: string]: (argumentsValue?: Record<string, unknown>) => Result } {
  return createStagedOperationProxy(target, {
    dispatch,
    unknownMessage: (property) => unknownOperationMessage(target, property),
  })
}

interface StagedOperationHandlers<Result> {
  dispatch: (operation: string, argumentsValue: JsonObject) => Result
  unknownMessage: (property: string) => string
}

function createStagedOperationProxy<Result>(
  target: StagedOperationTarget,
  handlers: StagedOperationHandlers<Result>,
): { [operation: string]: (argumentsValue?: Record<string, unknown>) => Result } {
  return new Proxy(
    {},
    {
      get(_proxyTarget, property) {
        if (typeof property !== "string") return undefined
        if (!target.operations.has(property))
          throw new UnknownOperation(handlers.unknownMessage(property))
        return (...argumentsValue: unknown[]) =>
          handlers.dispatch(property, operationArguments(argumentsValue))
      },
    },
  ) as { [operation: string]: (argumentsValue?: Record<string, unknown>) => Result }
}

function createReferenceProxy<ActorType extends Actor>(
  reference: ActorReferenceCore<ActorType>,
  options: InvocationOptions,
): ActorReference<ActorType> {
  return new Proxy(reference, {
    get(target, property) {
      if (typeof property !== "string") return Reflect.get(target, property)
      if (target.operations.has(property)) {
        return (...argumentsValue: unknown[]) =>
          target.runtime.invoke({
            reference: target,
            operation: property,
            argumentsValue: operationArguments(argumentsValue),
            options,
          })
      }
      if (target.queries.has(property)) {
        return target.runtime.invoke({
          reference: target,
          operation: property,
          argumentsValue: {},
          options,
        })
      }
      if (property === "then" || Reflect.has(target, property)) {
        return Reflect.get(target, property)
      }
      return unknownOperationCall(target, property)
    },
  }) as ActorReference<ActorType>
}

function createInvoker<ActorType extends Actor>(
  reference: ActorReferenceCore<ActorType>,
  options: InvocationOptions,
): ActorInvoker<ActorType> {
  return createReferenceProxy(reference, options) as ActorInvoker<ActorType>
}

function createMessageSender<ActorType extends Actor>(
  reference: ActorReferenceCore<ActorType>,
  options: AsyncInvocationOptions,
): ActorMessageSender<ActorType> {
  const sender = new ActorMessageSenderCore(reference)
  return new Proxy(sender, {
    get(target, property) {
      if (typeof property !== "string") return Reflect.get(target, property)
      if (reference.operations.has(property)) {
        return (...argumentsValue: unknown[]) =>
          reference.runtime.sendMessage({
            reference,
            operation: property,
            argumentsValue: operationArguments(argumentsValue),
            options,
          })
      }
      if (property === "then") return Reflect.get(target, property)
      if (property === "with") return Reflect.get(target, property).bind(target)
      if (reference.queries.has(property)) return cannotSendQueryCall(reference, property)
      if (Reflect.has(target, property)) return Reflect.get(target, property)
      return unknownOperationCall(reference, property)
    },
  }) as ActorMessageSender<ActorType>
}

function assertObserver(onEvent: unknown): void {
  if (typeof onEvent !== "function") {
    throw new TypeError("an actor observer requires an onEvent callback")
  }
}

function cannotSendQueryMessage(
  target: StagedOperationTarget,
  options: { property: string; sender: "reference.send" | "sendTo(reference)" },
): string {
  return `cannot send query ${JSON.stringify(options.property)} on ${target.actorType}; queries are read directly, so use reference.${options.property} instead of ${options.sender}.${options.property}; available operations: ${sortedNames(target.operations)}`
}

function unknownOperationMessage(target: StagedOperationTarget, property: string): string {
  return `unknown operation ${JSON.stringify(property)} on ${target.actorType}; available operations: ${sortedNames(target.operations)}; available queries: ${sortedNames(target.queries)}`
}

function cannotSendQueryCall<ActorType extends Actor>(
  reference: ActorReferenceCore<ActorType>,
  property: string,
): () => never {
  const message = cannotSendQueryMessage(reference, { property, sender: "reference.send" })
  return () => {
    throw new UnknownOperation(message)
  }
}

function unknownOperationCall<ActorType extends Actor>(
  reference: ActorReferenceCore<ActorType>,
  property: string,
): () => never {
  const message = unknownOperationMessage(reference, property)
  return () => {
    throw new UnknownOperation(message)
  }
}

function sortedNames(names: ReadonlySet<string>): string {
  return [...names].sort().join(", ") || "none"
}

function operationArguments(argumentsValue: readonly unknown[]): JsonObject {
  if (argumentsValue.length === 0) return {}
  if (argumentsValue.length > 1)
    throw new TypeError("actor operations accept at most one arguments object")
  const value = argumentsValue[0]
  if (value === undefined) return {}
  if (!isRecord(value)) throw new TypeError("actor operation arguments must be an object")
  return value as JsonObject
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
