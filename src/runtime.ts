import type { SnapshotWithIncarnation } from "./actor-runtime.js"
import { actorDiagnostics, type DiagnosticOptions, type ActorDiagnostics } from "./diagnostics.js"
import { telemetryEvent, deliverTelemetry, type EventObserver } from "./telemetry.js"
import type { Actor, ActorClass, ObservableProjection } from "./actor.js"
import { BroadcastWorker } from "./broadcast-worker.js"
import {
  buildSettings,
  broadcastsEnabled,
  deadProcessCleanupScheduled,
  validateComponent,
  type BroadcastEvent,
  type ComponentRegistration,
  type SolidObjectsConfiguration,
} from "./configuration.js"
import {
  currentActor,
  withActorContext,
  withActorProjection,
  withApplicationWritesForbidden,
} from "./context.js"
import { randomUUID } from "./platform/uuid.js"
import {
  statusReportsError,
  type ErrorRecord,
  type Outcome,
  type RejectionRecord,
} from "./outcome.js"
import { DeadLetterManager, type DeadLetter } from "./dead-letters.js"
import type { DeadLetterKind, RedriveFilters } from "./dead-letter-scopes.js"
import { RedriveManager, RedriveScheduler } from "./redrive.js"
import { Doctor } from "./doctor.js"
import { clearDefaultRuntime, setDefaultRuntime } from "./default-runtime.js"
import {
  actorState,
  hydrateActor,
  initialStateFor,
  migrateState,
  validateDefinition,
  type ValidatedActorDefinition,
} from "./definition.js"
import {
  ActorCallCycle,
  ActorSetupFailed,
  ActorDestroyed,
  DatabaseDeadlineExceeded,
  InvalidPayloadBroadcast,
  InvalidActor,
  LostActivation,
  MessageFailed,
  MessagePruned,
  NonRetryableError,
  QueryMutatedState,
  Rejected,
  SingleOwnerConflict,
  SyncTimeout,
  SyncEnqueueTimeout,
  SyncInsideTransaction,
  Unauthorized,
  UnknownCommitAction,
  UnknownDeadLetter,
  UnknownEffect,
  UnknownActorType,
  UnknownOperation,
  UnknownPayloadBroadcast,
} from "./errors.js"
import { UnknownInstance } from "./unknown-instance.js"
import {
  ActorReferenceCore,
  createActorReference,
  MessageReference,
  messageReferenceOperation,
  type ActorReference,
  type ActorSnapshot,
} from "./reference.js"
import {
  ReconciliationManager,
  type OrphanedReconciliationOptions,
  type QuietReconciliationOptions,
  type ReconciliationInstance,
  type ReconciliationInstancesOptions,
  type ReconciliationInstanceSummary,
  type ReconciliationOutcome,
  type ReconciliationOutcomesOptions,
  type ReconciliationPage,
  type ReconciliationPageOptions,
  type ReconciliationStatesOptions,
} from "./reconciliation.js"
import { AdministrationEventManager } from "./administration-events.js"
import { Repository, type MessageOutcomeRow } from "./repository.js"
import {
  AdministrationManager,
  ProcessManager,
  type ProcessCleanupResult,
  type ProcessMetadata,
  type ProcessRecord,
} from "./process-administration.js"
import { RealtimeManager } from "./realtime.js"
import type { PayloadEnvelope } from "./browser/index.js"
import { MaintenanceScheduler } from "./maintenance-scheduler.js"
import { DueWork } from "./due-work.js"
import { LocalSignal } from "./local-signal.js"
import { WallClockWatch } from "./wall-clock-watch.js"
import type {
  BroadcastRow,
  ClaimedTurn,
  DeadLetterRow,
  EffectRow,
  InstanceRow,
  MessageRow,
  ReminderRow,
} from "./records.js"
import { ReminderScheduler } from "./reminder-scheduler.js"
import {
  ReminderManager,
  type ReminderPage,
  type ReminderPageOptions,
  type ReminderRecord,
  type ResumeReminderOptions,
} from "./reminder-administration.js"
import { RetentionManager, type RetentionOptions, type RetentionResult } from "./retention.js"
import {
  deepCopy,
  jsonObject,
  normalizeJson,
  readonlyCopy,
  stableJson,
  utf8ByteLength,
} from "./serialization.js"
import { installSchema } from "./schema.js"
import type {
  ActorIdentifier,
  AdministrationOptions,
  AsyncInvocationOptions,
  CommitActionContext,
  DeepReadonly,
  DestroyOptions,
  EffectContext,
  InvocationOptions,
  JsonObject,
  JsonValue,
  LongRunningComponent,
  MessageContext,
  MessageStatus,
  SnapshotOptions,
  ScheduledReminder,
} from "./types.js"
import { SolidObjectsTestHelper } from "./test-helper.js"
import { waitFor, Worker } from "./worker.js"
import { EffectWorker } from "./effect-worker.js"
import type { WakeUpAdapter, WakeUpCapability, WakeUpRole, WakeUpWatch } from "./wake-up.js"
import { notifyWakeUp } from "./wake-up-notification.js"
import { selectWakeUp, singleOwnerWakeUp, type SelectedWakeUp } from "./wake-up-selection.js"
import { withDatabaseDeadline } from "./database/deadline.js"
import type { DatabaseConnection } from "./database/types.js"
import { evaluateActorTurn, readActorObservables } from "./turn.js"

interface RegisteredActor {
  actorClass: ActorClass
  definition: ValidatedActorDefinition
  operations: ReadonlySet<string>
  queries: ReadonlySet<string>
}

export type { SnapshotWithIncarnation } from "./actor-runtime.js"

interface PayloadProjectionSnapshot {
  state: JsonObject
  instanceId: string
  revision: string
}

interface ComponentSlot {
  readonly factory: () => LongRunningComponent
  component: LongRunningComponent
  cleanupAttempted: boolean
}

type ComponentRunOutcome =
  { status: "fulfilled" } | { status: "rejected"; error: unknown } | { status: "timeout" }

type EffectHandler = (
  argumentsValue: JsonObject,
  context: EffectContext,
) => unknown | Promise<unknown>
type CommitActionHandler = (
  argumentsValue: JsonObject,
  context: CommitActionContext,
) => unknown | Promise<unknown>

function scheduledReminderOf(row: ReminderRow): ScheduledReminder {
  const operation = row.message_operation ?? row.operation
  const name = row.operation
  const parsedError = row.error === null ? null : jsonObject(JSON.parse(row.error))
  return {
    name,
    operation,
    key: name === operation ? null : name.slice(operation.length + 1),
    runAtMilliseconds: Number(row.run_at_ms),
    intervalMilliseconds: row.interval_ms === null ? null : Number(row.interval_ms),
    missedPolicy: row.missed_policy,
    status: row.status,
    handle: { name },
    lastRunAtMilliseconds: row.last_run_at_ms == null ? null : Number(row.last_run_at_ms),
    occurrence: Number(row.occurrence),
    errorName: typeof parsedError?.name === "string" ? parsedError.name : null,
  }
}

let administrationEventCounter = 0

function administrationEventId(occurredAtMilliseconds: number): string {
  administrationEventCounter = (administrationEventCounter + 1) % 1_000_000
  const stamp = String(occurredAtMilliseconds).padStart(15, "0")
  const counter = String(administrationEventCounter).padStart(6, "0")
  return `${stamp}-${counter}-${randomUUID()}`
}

export class SolidObjectsRuntime {
  readonly settings
  readonly repository
  readonly dueWork
  readonly redriveSignal = new LocalSignal()
  readonly deadLetters
  readonly redrives
  readonly reconciliation
  readonly retention
  readonly doctor
  readonly testing
  readonly reminders
  readonly realtime
  readonly processes
  readonly administration
  readonly administrationEvents
  private readonly observers = new Set<EventObserver>()
  private readonly registry = new Map<string, RegisteredActor>()
  private readonly effects = new Map<string, EffectHandler>()
  private readonly commitActions = new Map<string, CommitActionHandler>()
  private readonly additionalComponents: ComponentRegistration[] = []
  private readonly callerWorkers = new Set<Worker>()
  private readonly idleCallerWorkers: Worker[] = []
  private running = false
  private pollingOnlyWakeUpWarningEmitted = false
  private pollingOnlyWakeUpWarningCheck: Promise<void> | undefined
  private wakeUpSelection: Promise<SelectedWakeUp> | undefined
  private wakeUpSelectionFailureLogged = false

  constructor(configuration: SolidObjectsConfiguration) {
    this.settings = buildSettings(configuration)
    this.repository = new Repository(this.settings, {
      wakeUpAdapter: () => this.wakeUpAdapter(),
    })
    this.dueWork = new DueWork(this.settings)
    this.deadLetters = new DeadLetterManager(this)
    this.redrives = new RedriveManager(this)
    this.reconciliation = new ReconciliationManager(this)
    this.retention = new RetentionManager(this)
    this.doctor = new Doctor(this)
    this.testing = new SolidObjectsTestHelper(this)
    this.reminders = new ReminderManager(this)
    this.realtime = new RealtimeManager(this)
    this.processes = new ProcessManager(this)
    this.administration = new AdministrationManager(this)
    this.administrationEvents = new AdministrationEventManager(this)
  }

  async install(): Promise<void> {
    this.assertOutsideDatabaseScope({
      actorType: "schema",
      actorId: "",
      operation: "install",
    })
    await this.settings.database.transaction((connection) =>
      installSchema({
        connection,
        family: this.settings.database.family,
        prefix: this.settings.tableNamePrefix,
        schemaIdentity: this.settings.database.schemaIdentity,
      }),
    )
  }

  register<ActorType extends Actor>(actorClass: ActorClass<ActorType>): ActorClass<ActorType> {
    const existing = this.registry.get(actorClass.actorType)
    if (existing?.actorClass === actorClass) return actorClass
    const definition = validateDefinition(actorClass)
    const conflicting = this.registry.get(definition.type)
    if (conflicting && conflicting.actorClass !== actorClass) {
      throw new InvalidActor(`actor type ${definition.type} is already registered`)
    }
    const operations = new Set(definition.operations)
    const queries = new Set(definition.queries)
    this.registry.set(definition.type, { actorClass, definition, operations, queries })
    return actorClass
  }

  ref<ActorType extends Actor>(
    actorClass: ActorClass<ActorType>,
    actorId: ActorIdentifier,
  ): ActorReference<ActorType> {
    this.register(actorClass)
    const entry = this.registry.get(actorClass.actorType)
    if (!entry) throw new UnknownActorType(actorClass.actorType)
    if (actorId === null || actorId === undefined)
      throw new InvalidActor("actor ID cannot be empty")
    const normalizedActorId = String(actorId)
    if (normalizedActorId === "") throw new InvalidActor("actor ID cannot be empty")
    return createActorReference({
      runtime: this,
      actorClass,
      actorType: entry.definition.type,
      actorId: normalizedActorId,
      operations: entry.operations,
      queries: entry.queries,
    })
  }

  registerEffect(name: string, handler: EffectHandler): void {
    if (this.effects.has(name)) throw new TypeError(`effect ${name} is already registered`)
    this.effects.set(name, handler)
  }

  registerCommitAction(name: string, handler: CommitActionHandler): void {
    if (this.commitActions.has(name))
      throw new TypeError(`commit action ${name} is already registered`)
    this.commitActions.set(name, handler)
  }

  registerComponent(factory: () => LongRunningComponent, options: { count?: number } = {}): void {
    const count = options.count ?? 1
    if (!Number.isSafeInteger(count) || count < 1)
      throw new TypeError("component count must be positive")
    this.additionalComponents.push({ count, factory })
  }

  worker(): Worker {
    return new Worker(this)
  }

  effectWorker(): EffectWorker {
    return new EffectWorker(this)
  }

  reminderScheduler(): ReminderScheduler {
    return new ReminderScheduler(this)
  }

  broadcastWorker(): BroadcastWorker {
    if (!broadcastsEnabled(this.settings))
      throw new TypeError("realtime delivery is not configured")
    return new BroadcastWorker(this)
  }

  async run(signal: AbortSignal): Promise<void> {
    if (this.running) throw new Error("Solid Objects runtime is already running")
    if (signal.aborted) return
    this.running = true
    this.emitInstrumentation("runtime.started", {
      workerCount: this.settings.workerCount,
      effectWorkerCount: this.settings.effectWorkerCount,
      reminderSchedulerCount: this.settings.reminderSchedulerCount,
      broadcastWorkerCount: broadcastsEnabled(this.settings)
        ? this.settings.broadcastWorkerCount
        : 0,
      retentionEnabled: this.settings.retentionIntervalMilliseconds > 0,
      deadProcessCleanupEnabled: deadProcessCleanupScheduled(this.settings),
    })
    const controller = new AbortController()
    let shutdownDeadline: number | undefined
    const abort = () => {
      shutdownDeadline ??= performance.now() + this.settings.shutdownTimeoutMilliseconds
      controller.abort(signal.reason)
    }
    signal.addEventListener("abort", abort, { once: true })
    let slots: ComponentSlot[] = []

    try {
      if (this.settings.singleOwner) await this.claimSingleOwnership()
      slots = await this.buildComponentSlots()
      await Promise.all(
        slots.map((slot) =>
          this.supervise({
            slot,
            signal: controller.signal,
            shutdownDeadline: () => shutdownDeadline,
          }),
        ),
      )
    } finally {
      abort()
      await Promise.allSettled(
        slots
          .filter(({ cleanupAttempted }) => !cleanupAttempted)
          .map(({ component }) =>
            this.stopComponent(component, {
              shutdown: {
                signal: controller.signal,
                deadline: () => shutdownDeadline,
              },
            }),
          ),
      )
      signal.removeEventListener("abort", abort)
      this.running = false
      this.emitInstrumentation("runtime.stopped", {})
    }
  }

  async sendMessage<Result = unknown>(options: {
    reference: ActorReferenceCore<Actor>
    operation: string
    argumentsValue?: JsonObject
    options?: AsyncInvocationOptions
  }): Promise<MessageReference<Result>> {
    if (currentActor()) {
      throw new ActorCallCycle("actors must use this.sendTo(reference) for transactional delivery")
    }
    const { reference, operation, argumentsValue = {}, options: invocationOptions = {} } = options
    const actor = this.fetchActor(reference.actorType)
    if (!actor.operations.has(operation)) {
      throw new UnknownOperation(
        actor.queries.has(operation)
          ? cannotSendQueryMessage(actor, operation)
          : operationGuidance({ actor, operation, subject: "unknown operation" }),
      )
    }
    const argumentsObject = jsonObject(argumentsValue, { maxBytes: this.settings.maxPayloadBytes })
    await this.authorize({
      kind: "message",
      reference,
      operation,
      argumentsValue: argumentsObject,
      authorizationContext: invocationOptions.authorizationContext,
    })
    this.assertOutsideDatabaseScope({
      actorType: reference.actorType,
      actorId: reference.actorId,
      operation,
    })
    return this.enqueue<Result>({
      reference,
      operation,
      deliveryMode: "async",
      argumentsValue: argumentsObject,
      options: invocationOptions,
    })
  }

  async invoke<Result = unknown>(options: {
    reference: ActorReferenceCore<Actor>
    operation: string
    argumentsValue?: JsonObject
    options?: InvocationOptions
  }): Promise<DeepReadonly<Result>> {
    if (currentActor())
      throw new ActorCallCycle("actors cannot synchronously wait for another actor")
    const { reference, operation, argumentsValue = {}, options: invocationOptions = {} } = options
    const actor = this.fetchActor(reference.actorType)
    const query = this.isQuery(actor.definition, operation)
    const message = actor.operations.has(operation)
    if (!query && !message)
      throw new UnknownOperation(
        operationGuidance({ actor, operation, subject: "unknown actor operation" }),
      )
    const argumentsObject = jsonObject(argumentsValue, { maxBytes: this.settings.maxPayloadBytes })
    await this.authorize({
      kind: query ? "query" : "message",
      reference,
      operation,
      argumentsValue: argumentsObject,
      authorizationContext: invocationOptions.authorizationContext,
    })
    this.assertOutsideDatabaseScope({
      actorType: reference.actorType,
      actorId: reference.actorId,
      operation,
    })
    const timeout = invocationTimeout(invocationOptions)
    const deadline = performance.now() + timeout
    let messageReference: MessageReference<Result>
    try {
      messageReference = await withDatabaseDeadline({ timeoutMilliseconds: timeout }, () =>
        this.enqueue<Result>({
          reference,
          operation,
          deliveryMode: "sync",
          argumentsValue: argumentsObject,
          options: invocationOptions,
        }),
      )
    } catch (error) {
      if (!(error instanceof DatabaseDeadlineExceeded)) throw error
      this.emitInstrumentation("sync.enqueue_timeout", {
        actorType: reference.actorType,
        actorId: reference.actorId,
        operation,
        timeoutMilliseconds: timeout,
      })
      throw new SyncEnqueueTimeout({
        timeoutMilliseconds: timeout,
        actorType: reference.actorType,
        actorId: reference.actorId,
        operation,
      })
    }
    return this.waitForResult(messageReference, { timeout, deadline })
  }

  private assertOutsideDatabaseScope(options: {
    actorType: string
    actorId: string
    operation: string
  }): void {
    if (
      this.settings.database.transactionActive?.() ||
      this.settings.database.connectionActive?.()
    ) {
      throw new SyncInsideTransaction(options)
    }
  }

  async wait<Result>(
    messageReference: MessageReference<Result>,
    options: InvocationOptions = {},
  ): Promise<DeepReadonly<Result>> {
    this.assertOutsideDatabaseScope({
      actorType: messageReference.actorType,
      actorId: messageReference.actorId,
      operation: messageReferenceOperation(messageReference),
    })
    const timeout = invocationTimeout(options)
    const deadline = performance.now() + timeout
    try {
      await withDatabaseDeadline({ timeoutMilliseconds: timeout }, () =>
        this.authorizeMessageReference(messageReference, options.authorizationContext),
      )
    } catch (error) {
      if (!(error instanceof DatabaseDeadlineExceeded)) throw error
      throw this.databaseContentionTimeout({
        messageReference,
        timeout,
        operation: "unknown",
      })
    }
    return this.waitForResult(messageReference, { timeout, deadline })
  }

  private async waitForResult<Result>(
    messageReference: MessageReference<Result>,
    options: { timeout: number; deadline: number },
  ): Promise<DeepReadonly<Result>> {
    while (performance.now() < options.deadline) {
      let snapshot: { message: MessageRow | undefined; status: MessageStatus }
      try {
        snapshot = await this.messageSnapshotBeforeDeadline(messageReference, options.deadline)
      } catch (error) {
        if (!(error instanceof DatabaseDeadlineExceeded)) throw error
        break
      }
      const { message, status } = snapshot
      if (!message || message.request_id !== messageReference.requestId) {
        throw actorDestroyedWhileWaiting()
      }
      if (message.rejection !== null) throw rejectionFromMessage(message)
      if (status === "completed")
        return readonlyCopy(parseResult(message.result)) as DeepReadonly<Result>
      if (status === "dead") throw messageFailure(message)
      const processed = await this.assistCaller()
      const remaining = options.deadline - performance.now()
      if (processed === 0 && remaining > 0)
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(this.settings.syncPollingIntervalMilliseconds, remaining)),
        )
    }

    let finalSnapshot: { message: MessageRow | undefined; status: MessageStatus }
    try {
      finalSnapshot = await withDatabaseDeadline(
        { timeoutMilliseconds: Math.max(this.settings.syncPollingIntervalMilliseconds, 100) },
        () => this.repository.messageSnapshot(messageReference.id),
      )
    } catch (error) {
      if (!(error instanceof DatabaseDeadlineExceeded)) throw error
      throw this.databaseContentionTimeout({
        messageReference,
        timeout: options.timeout,
        operation: "unknown",
      })
    }
    const { message: finalMessage, status: finalStatus } = finalSnapshot
    if (!finalMessage || finalMessage.request_id !== messageReference.requestId) {
      throw actorDestroyedWhileWaiting()
    }
    if (finalMessage.rejection !== null) throw rejectionFromMessage(finalMessage)
    if (finalStatus === "completed") {
      return readonlyCopy(parseResult(finalMessage.result)) as DeepReadonly<Result>
    }
    if (finalStatus === "dead") {
      throw messageFailure(finalMessage)
    }
    throw await this.syncTimeout(messageReference, options.timeout)
  }

  private async assistCaller(): Promise<number> {
    const worker = this.idleCallerWorkers.pop() ?? new Worker(this, { setupFailure: "throw" })
    this.callerWorkers.add(worker)
    try {
      return await worker.runOnce({ activationRetention: "release" })
    } finally {
      if (!worker.stopped()) this.idleCallerWorkers.push(worker)
    }
  }

  private async stopCallerWorkers(): Promise<void> {
    await Promise.all([...this.callerWorkers].map((worker) => worker.stop()))
    this.callerWorkers.clear()
    this.idleCallerWorkers.length = 0
  }

  private messageSnapshotBeforeDeadline(
    messageReference: MessageReference,
    deadline: number,
  ): Promise<{ message: MessageRow | undefined; status: MessageStatus }> {
    const remaining = Math.max(Math.floor(deadline - performance.now()), 0)
    return withDatabaseDeadline({ timeoutMilliseconds: remaining }, () =>
      this.repository.messageSnapshot(messageReference.id),
    )
  }

  private async syncTimeout(
    messageReference: MessageReference,
    timeoutMilliseconds: number,
  ): Promise<SyncTimeout> {
    let diagnostics
    try {
      diagnostics = await withDatabaseDeadline(
        { timeoutMilliseconds: Math.max(this.settings.syncPollingIntervalMilliseconds, 100) },
        () => this.repository.syncDiagnostics(messageReference.id),
      )
    } catch (error) {
      if (!(error instanceof DatabaseDeadlineExceeded)) throw error
      return this.databaseContentionTimeout({
        messageReference,
        timeout: timeoutMilliseconds,
        operation: "unknown",
      })
    }
    if (!diagnostics || diagnostics.message.request_id !== messageReference.requestId) {
      throw actorDestroyedWhileWaiting()
    }
    const { instance, message, process, blocker } = diagnostics
    const activationLive =
      instance.activation_owner_id !== null &&
      instance.activation_expires_at_ms !== null &&
      Number(instance.activation_expires_at_ms) > diagnostics.nowMilliseconds
    const waitingOn =
      Number(instance.paused) !== 0
        ? ("actorPaused" as const)
        : activationLive
          ? ("activationHeld" as const)
          : blocker
            ? ("earlierMessage" as const)
            : diagnostics.status === "claimed"
              ? ("messageClaimed" as const)
              : diagnostics.readyAvailableAtMilliseconds !== undefined &&
                  diagnostics.readyAvailableAtMilliseconds > diagnostics.nowMilliseconds
                ? ("notYetAvailable" as const)
                : diagnostics.status === "ready"
                  ? ("readyUnclaimed" as const)
                  : ("unknown" as const)
    const error = new SyncTimeout({
      details: {
        timeoutMilliseconds,
        actorType: message.actor_type,
        actorId: message.actor_id,
        operation: message.operation,
        messageId: message.id,
        requestId: message.request_id,
        sequence: BigInt(message.sequence),
        status: diagnostics.status,
        waitingOn,
        activation: Object.freeze({
          ownerId: instance.activation_owner_id,
          generation: BigInt(instance.activation_generation),
          expiresAt:
            instance.activation_expires_at_ms === null
              ? null
              : new Date(Number(instance.activation_expires_at_ms)),
          process: process
            ? Object.freeze({
                kind: process.kind,
                heartbeatAt: new Date(Number(process.heartbeat_at_ms)),
                shutdownState: process.shutdown_state,
              })
            : null,
        }),
        blocker: blocker
          ? Object.freeze({
              messageId: blocker.id,
              sequence: BigInt(blocker.sequence),
              operation: blocker.operation,
              status: blocker.membership_status,
            })
          : null,
      },
      messageReference,
    })
    this.emitInstrumentation("sync.timeout", {
      messageId: message.id,
      requestId: message.request_id,
      actorType: message.actor_type,
      actorId: message.actor_id,
      sequence: String(message.sequence),
      status: diagnostics.status,
      waitingOn,
      activationOwnerId: instance.activation_owner_id,
      activationGeneration: String(instance.activation_generation),
    })
    return error
  }

  private databaseContentionTimeout(options: {
    messageReference: MessageReference
    timeout: number
    operation: string
  }): SyncTimeout {
    const { messageReference, timeout, operation } = options
    const error = new SyncTimeout({
      details: {
        timeoutMilliseconds: timeout,
        actorType: messageReference.actorType,
        actorId: messageReference.actorId,
        operation,
        messageId: messageReference.id,
        requestId: messageReference.requestId,
        sequence: messageReference.sequence,
        status: "unknown",
        waitingOn: "databaseContention",
        activation: Object.freeze({
          ownerId: null,
          generation: 0n,
          expiresAt: null,
          process: null,
        }),
        blocker: null,
      },
      messageReference,
    })
    this.emitInstrumentation("sync.timeout", {
      messageId: messageReference.id,
      requestId: messageReference.requestId,
      actorType: messageReference.actorType,
      actorId: messageReference.actorId,
      sequence: String(messageReference.sequence),
      status: "unknown",
      waitingOn: "databaseContention",
      activationOwnerId: null,
      activationGeneration: null,
    })
    return error
  }

  // A request id is unique across the table, so the runtime answers it. An
  // idempotency key is unique per actor, so a reference supplies that scope.
  async findBy(input: {
    reference?: ActorReferenceCore<Actor>
    requestId?: string
    idempotencyKey?: string
    authorizationContext?: AdministrationOptions["authorizationContext"]
  }): Promise<MessageReference | undefined> {
    const named = [input.requestId, input.idempotencyKey].filter(
      (value) => value !== undefined,
    ).length
    if (named !== 1) {
      throw new TypeError("findBy expects exactly one of requestId or idempotencyKey")
    }
    if (input.idempotencyKey !== undefined && !input.reference) {
      throw new TypeError("findBy with idempotencyKey requires reference")
    }
    this.assertOutsideDatabaseScope({
      actorType: input.reference?.actorType ?? "unknown",
      actorId: input.reference?.actorId ?? "",
      operation: "findBy",
    })

    const message = await this.lookedUpMessage(input)
    if (!message) return await this.absentMessage(input)
    if (!(await this.readableMessage(message, input.authorizationContext))) return undefined

    return this.messageReferenceFromRow(message)
  }

  async messageOutcome<Result>(
    messageReference: MessageReference<Result>,
    options: SnapshotOptions = {},
  ): Promise<Outcome<Result>> {
    this.assertOutsideDatabaseScope({
      actorType: messageReference.actorType,
      actorId: messageReference.actorId,
      operation: messageReferenceOperation(messageReference),
    })
    const message = await this.authorizeMessageReference(
      messageReference,
      options.authorizationContext,
    )
    const found = await this.repository.messageWithStatus(message.id)
    if (!found) {
      return Object.freeze({
        status: "unknown" as const,
        result: undefined,
        error: undefined,
        rejection: undefined,
        attempts: 0,
      })
    }

    const snapshot = found.message
    return Object.freeze({
      status: found.status,
      result:
        snapshot.result === null
          ? undefined
          : (readonlyCopy(normalizeJson(JSON.parse(snapshot.result))) as DeepReadonly<Result>),
      error: reportedError(found.status, snapshot.error),
      rejection:
        snapshot.rejection === null
          ? undefined
          : readonlyCopy(JSON.parse(snapshot.rejection) as RejectionRecord),
      attempts: Number(snapshot.attempt_count),
    })
  }

  async messageStatus(
    messageReference: MessageReference,
    options: SnapshotOptions = {},
  ): Promise<MessageStatus> {
    this.assertOutsideDatabaseScope({
      actorType: messageReference.actorType,
      actorId: messageReference.actorId,
      operation: messageReferenceOperation(messageReference),
    })
    const message = await this.authorizeMessageReference(
      messageReference,
      options.authorizationContext,
    )
    return this.repository.messageStatus(message.id)
  }

  async messageResult<Result>(
    messageReference: MessageReference<Result>,
    options: SnapshotOptions = {},
  ): Promise<DeepReadonly<Result> | undefined> {
    this.assertOutsideDatabaseScope({
      actorType: messageReference.actorType,
      actorId: messageReference.actorId,
      operation: messageReferenceOperation(messageReference),
    })
    const message = await this.authorizeMessageReference(
      messageReference,
      options.authorizationContext,
    )
    if (message.rejection !== null) throw rejectionFromMessage(message)
    if ((await this.repository.messageStatus(message.id)) === "dead") {
      throw messageFailure(message)
    }
    if (message.result === null) return undefined
    return readonlyCopy(parseResult(message.result)) as DeepReadonly<Result>
  }

  async snapshot<ActorType extends Actor>(
    reference: ActorReferenceCore<ActorType>,
    options: SnapshotOptions = {},
  ): Promise<ActorSnapshot<ActorType>> {
    this.assertOutsideDatabaseScope({
      actorType: reference.actorType,
      actorId: reference.actorId,
      operation: "snapshot",
    })
    await this.authorize({
      kind: "query",
      reference,
      operation: "__snapshot__",
      argumentsValue: {},
      authorizationContext: options.authorizationContext,
    })
    const built = await this.buildSnapshotWithIncarnation(reference)
    return built.snapshot
  }

  async snapshotWithIncarnation<ActorType extends Actor>(
    reference: ActorReferenceCore<ActorType>,
    options: SnapshotOptions = {},
  ): Promise<SnapshotWithIncarnation<ActorType>> {
    this.assertOutsideDatabaseScope({
      actorType: reference.actorType,
      actorId: reference.actorId,
      operation: "snapshotWithIncarnation",
    })
    await this.authorize({
      kind: "query",
      reference,
      operation: "__snapshot__",
      argumentsValue: {},
      authorizationContext: options.authorizationContext,
    })
    return this.buildSnapshotWithIncarnation(reference)
  }

  private async buildSnapshotWithIncarnation<ActorType extends Actor>(
    reference: ActorReferenceCore<ActorType>,
  ): Promise<SnapshotWithIncarnation<ActorType>> {
    const registered = this.fetchActor(reference.actorType)
    const instance = await this.repository.findInstanceByIdentity(
      reference.actorType,
      reference.actorId,
    )
    const state = instance
      ? migrateState({
          definition: registered.definition,
          storedVersion: Number(instance.state_version),
          storedState: jsonObject(JSON.parse(instance.state)),
        })
      : initialStateFor(registered.definition)
    const actor = hydrateActor({
      definition: registered.definition,
      actorId: reference.actorId,
      state,
      readReminders: async () =>
        instance === undefined
          ? []
          : (await this.repository.remindersForInstance(instance.id)).map(scheduledReminderOf),
    })
    const stateBefore = stableJson(actorState(actor, registered.definition.stateKeys))
    const intentsBefore = actor.intentSnapshot()
    const snapshot: Record<string, JsonValue> = { ...state }
    await withActorProjection({ actor, runtime: this }, async () => {
      for (const query of registered.definition.queries) {
        if (registered.definition.stateKeys.includes(query)) continue
        const value = await (actor as unknown as Record<string, unknown>)[query]
        snapshot[query] = normalizeJson(value === undefined ? null : value, {
          maxBytes: this.settings.maxResultBytes,
        })
      }
    })
    if (
      stableJson(actorState(actor, registered.definition.stateKeys)) !== stateBefore ||
      actor.intentSnapshot() !== intentsBefore
    ) {
      throw new QueryMutatedState("snapshot getters must not mutate actor state or stage work")
    }
    this.emitInstrumentation("snapshot.read", {
      actorType: reference.actorType,
      actorId: reference.actorId,
      instanceId: instance?.id ?? null,
      revision: String(instance?.state_revision ?? 0),
    })
    return {
      snapshot: readonlyCopy(snapshot) as ActorSnapshot<ActorType>,
      instanceId: instance?.id ?? "0",
      revision: String(instance?.state_revision ?? 0),
      createdAtMs: Number(instance?.created_at_ms ?? 0),
    }
  }

  async subscriptionSnapshot(options: {
    actorType: string
    actorId: string
    authorizationContext: unknown
    onAuthorized?: () => void
  }): Promise<BroadcastEvent> {
    this.assertOutsideDatabaseScope({
      actorType: options.actorType,
      actorId: options.actorId,
      operation: "subscribe",
    })
    const authorized = await this.settings.authorizeSubscription(options)
    if (!authorized) throw this.unauthorizedDenial("subscription")
    options.onAuthorized?.()
    const registered = this.fetchActor(options.actorType)
    const instance = await this.repository.findInstanceByIdentity(
      options.actorType,
      options.actorId,
    )
    const state = instance
      ? migrateState({
          definition: registered.definition,
          storedVersion: Number(instance.state_version),
          storedState: jsonObject(JSON.parse(instance.state)),
        })
      : initialStateFor(registered.definition)
    const actor = hydrateActor({
      definition: registered.definition,
      actorId: options.actorId,
      state,
      ...(instance === undefined
        ? {}
        : {
            readReminders: async () =>
              (await this.repository.remindersForInstance(instance.id)).map(scheduledReminderOf),
          }),
    })
    return readonlyCopy({
      actorType: options.actorType,
      actorId: options.actorId,
      instanceId: instance?.id ?? "0",
      revision: String(instance?.state_revision ?? 0),
      ...broadcastProjection(this.readObservables({ actor, definition: registered.definition })),
    })
  }

  async subscriptionPayloads(options: {
    actorType: string
    actorId: string
    payloadNames: readonly string[]
    authorizationContext: unknown
  }): Promise<PayloadEnvelope[]> {
    this.assertOutsideDatabaseScope({
      actorType: options.actorType,
      actorId: options.actorId,
      operation: "subscribe",
    })
    if (options.payloadNames.length === 0) return []
    const registered = this.fetchActor(options.actorType)
    const payloadNames = this.validatePayloadNames(registered, options.payloadNames)
    const snapshot = await this.payloadProjectionSnapshot({
      registered,
      actorType: options.actorType,
      actorId: options.actorId,
    })
    const payloads: PayloadEnvelope[] = []
    for (const name of payloadNames) {
      const payload = await this.projectSubscriptionPayload({
        registered,
        snapshot,
        actorType: options.actorType,
        actorId: options.actorId,
        name,
        authorizationContext: options.authorizationContext,
      })
      if (payload) payloads.push(payload)
    }
    return payloads
  }

  async destroy(
    reference: ActorReferenceCore<Actor>,
    options: DestroyOptions = {},
  ): Promise<boolean> {
    if (currentActor())
      throw new ActorCallCycle("actors cannot synchronously destroy another actor")
    this.assertOutsideDatabaseScope({
      actorType: reference.actorType,
      actorId: reference.actorId,
      operation: "destroy",
    })
    const authorized = await this.settings.authorizeDestroy({
      actorType: reference.actorType,
      actorId: reference.actorId,
      authorizationContext: options.authorizationContext,
    })
    if (!authorized) throw this.unauthorizedDenial("destruction")
    const destroyed = await this.repository.destroy(reference.actorType, reference.actorId)
    if (destroyed) {
      this.emitInstrumentation("actor.destroyed", {
        actorType: reference.actorType,
        actorId: reference.actorId,
      })
    }
    return destroyed
  }

  wakeUpAfterRevival(kind: DeadLetterKind): void {
    this.wakeUp(kind === "effect" ? "effects" : "broadcasts")
  }

  async administrationIdentity(
    authorizationContext: AdministrationOptions["authorizationContext"],
  ): Promise<string | null> {
    const identity = await this.settings.administrationIdentity(authorizationContext)
    return identity === null || identity === undefined ? null : String(identity).slice(0, 255)
  }

  async writeAdministrationEvent(input: {
    connection: DatabaseConnection
    action: string
    kind: string
    subjectId?: string
    filters?: RedriveFilters
    actor: string | null
  }): Promise<void> {
    const occurredAt = await input.connection.nowMilliseconds()
    await input.connection.run(
      `INSERT INTO ${this.repository.table("administration_events")}
       (id, action, kind, subject_id, filters, actor, occurred_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        administrationEventId(occurredAt),
        input.action,
        input.kind,
        input.subjectId ?? null,
        input.filters === undefined ? null : JSON.stringify(input.filters),
        input.actor,
        occurredAt,
      ],
    )
  }

  async inspectDeadLetters(options: AdministrationOptions = {}): Promise<readonly DeadLetter[]> {
    this.assertOutsideDatabaseScope({
      actorType: "dead_letters",
      actorId: "",
      operation: "inspect",
    })
    await this.authorizeAdministration({
      action: "inspect",
      resource: "dead_letters",
      authorizationContext: options.authorizationContext,
    })
    const deadLetters = await this.repository.listDeadLetters()
    return Object.freeze(deadLetters.map(deadLetterFromRow))
  }

  async retryDeadLetter(
    id: string,
    options: AdministrationOptions = {},
  ): Promise<MessageReference> {
    this.assertOutsideDatabaseScope({
      actorType: "dead_letters",
      actorId: id,
      operation: "retry",
    })
    await this.authorizeAdministration({
      action: "retry",
      resource: "dead_letters",
      resourceId: id,
      authorizationContext: options.authorizationContext,
    })
    const deadLetter = await this.repository.findDeadLetter(id)
    if (!deadLetter) throw new UnknownDeadLetter(`unknown dead letter ${id}`)
    const actor = this.fetchActor(deadLetter.actor_type)
    if (!actor.operations.has(deadLetter.operation)) {
      throw new UnknownOperation(
        operationGuidance({
          actor,
          operation: deadLetter.operation,
          subject: "unknown dead-letter operation",
        }),
      )
    }
    const actorIdentity = await this.administrationIdentity(options.authorizationContext)
    const message = await this.repository.retryDeadLetter({
      id,
      initialState: initialStateFor(actor.definition),
      stateVersion: actor.definition.stateVersion,
      audit: (connection) =>
        this.writeAdministrationEvent({
          connection,
          action: "dead_letter.retry",
          kind: "message",
          subjectId: id,
          actor: actorIdentity,
        }),
    })
    this.emitInstrumentation("dead_letter.retried", {
      deadLetterId: id,
      messageId: message.id,
      actorType: message.actor_type,
      actorId: message.actor_id,
      operation: message.operation,
    })
    this.wakeUp("actors")
    return this.messageReferenceFromRow(message)
  }

  async activeInstances(options: ReconciliationPageOptions = {}): Promise<ReconciliationPage> {
    this.assertOutsideDatabaseScope({
      actorType: "instances",
      actorId: "",
      operation: "active",
    })
    await this.authorizeAdministration({
      action: "active",
      resource: "instances",
      authorizationContext: options.authorizationContext,
    })
    const limit = reconciliationLimit(options.limit)
    const rows = await this.repository.activeInstances({
      limit,
      ...(options.actorType === undefined ? {} : { actorType: options.actorType }),
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    })
    return reconciliationPage(rows, limit)
  }

  async pausedInstances(options: ReconciliationPageOptions = {}): Promise<ReconciliationPage> {
    this.assertOutsideDatabaseScope({
      actorType: "instances",
      actorId: "",
      operation: "paused",
    })
    await this.authorizeAdministration({
      action: "paused",
      resource: "instances",
      authorizationContext: options.authorizationContext,
    })
    const limit = reconciliationLimit(options.limit)
    const rows = await this.repository.pausedInstances({
      limit,
      ...(options.actorType === undefined ? {} : { actorType: options.actorType }),
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    })
    return reconciliationPage(rows, limit)
  }

  async inspectProcesses(options: AdministrationOptions = {}): Promise<readonly ProcessRecord[]> {
    this.assertOutsideDatabaseScope({
      actorType: "processes",
      actorId: "",
      operation: "inspect",
    })
    await this.authorizeAdministration({
      action: "inspect",
      resource: "processes",
      authorizationContext: options.authorizationContext,
    })
    const result = await this.repository.listProcesses()
    return Object.freeze(
      result.rows.map((row) =>
        Object.freeze({
          id: row.id,
          kind: row.kind,
          hostname: row.hostname,
          hostProcessId: Number(row.host_process_id),
          metadata: processMetadata(row.metadata),
          shutdownState: row.shutdown_state,
          shutdownRequestedAt:
            row.shutdown_requested_at_ms === null
              ? null
              : new Date(Number(row.shutdown_requested_at_ms)),
          stale:
            row.shutdown_state !== "stopped" &&
            Number(row.heartbeat_at_ms) <= result.staleAtMilliseconds,
          startedAt: new Date(Number(row.started_at_ms)),
          heartbeatAt: new Date(Number(row.heartbeat_at_ms)),
          stoppedAt: row.stopped_at_ms === null ? null : new Date(Number(row.stopped_at_ms)),
        }),
      ),
    )
  }

  async cleanupProcesses(options: AdministrationOptions = {}): Promise<ProcessCleanupResult> {
    this.assertOutsideDatabaseScope({
      actorType: "processes",
      actorId: "",
      operation: "cleanup",
    })
    await this.authorizeAdministration({
      action: "cleanup",
      resource: "processes",
      authorizationContext: options.authorizationContext,
    })
    const cleaned = await this.cleanupStaleProcesses()
    return Object.freeze({ cleaned })
  }

  private async claimSingleOwnership(): Promise<void> {
    const live = await this.repository.liveProcesses({
      excludedProcessIds: [...this.callerWorkers].map((worker) => worker.processId),
    })
    if (live.length > 0) {
      throw new SingleOwnerConflict({
        processes: live.map((row) => ({
          id: row.id,
          kind: row.kind,
          hostname: row.hostname,
          hostProcessId: Number(row.host_process_id),
          heartbeatAt: new Date(Number(row.heartbeat_at_ms)),
          staleAt: new Date(
            Number(row.heartbeat_at_ms) + this.settings.processAliveThresholdMilliseconds,
          ),
        })),
      })
    }
    await this.cleanupStaleProcesses()
  }

  private async cleanupStaleProcesses(): Promise<number> {
    const cleaned = await this.repository.cleanupStaleProcesses()
    if (cleaned > 0) {
      this.wakeUp("actors")
      this.wakeUp("effects")
      this.wakeUp("reminders")
      this.wakeUp("broadcasts")
      this.emitInstrumentation("processes.cleaned", { count: cleaned })
    }
    return cleaned
  }

  async instancesWithoutPendingWork(
    options: QuietReconciliationOptions,
  ): Promise<ReconciliationPage> {
    this.assertOutsideDatabaseScope({
      actorType: "instances",
      actorId: "",
      operation: "withoutPendingWork",
    })
    await this.authorizeAdministration({
      action: "withoutPendingWork",
      resource: "instances",
      authorizationContext: options.authorizationContext,
    })
    if (!Number.isFinite(options.quietForMilliseconds) || options.quietForMilliseconds < 0) {
      throw new TypeError("quietForMilliseconds must be a non-negative number")
    }
    const limit = reconciliationLimit(options.limit)
    const rows = await this.repository.instancesWithoutPendingWork({
      limit,
      quietForMilliseconds: options.quietForMilliseconds,
      ...(options.actorType === undefined ? {} : { actorType: options.actorType }),
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    })
    return reconciliationPage(rows, limit)
  }

  async instanceStatesFor(
    options: ReconciliationStatesOptions,
  ): Promise<DeepReadonly<Record<string, JsonObject>>> {
    this.assertOutsideDatabaseScope({
      actorType: "instances",
      actorId: "",
      operation: "statesFor",
    })
    await this.authorizeAdministration({
      action: "statesFor",
      resource: "instances",
      authorizationContext: options.authorizationContext,
    })
    const actorIds = reconciliationIds(options.actorIds, "actorIds")
    if (actorIds.length > 1_000) {
      throw new TypeError("statesFor accepts at most 1000 actor IDs per batch")
    }
    const actor = this.fetchActor(options.actorType)
    const rows = await this.repository.instanceStatesFor({ actorType: options.actorType, actorIds })
    const states = Object.fromEntries(
      rows.map((row) => [
        row.actor_id,
        migrateState({
          definition: actor.definition,
          storedVersion: Number(row.state_version),
          storedState: jsonObject(JSON.parse(row.state)),
        }),
      ]),
    )
    return readonlyCopy(states)
  }

  async instanceSummariesFor(
    options: ReconciliationInstancesOptions,
  ): Promise<Readonly<Record<string, ReconciliationInstanceSummary>>> {
    this.assertOutsideDatabaseScope({
      actorType: "instances",
      actorId: "",
      operation: "instancesFor",
    })
    await this.authorizeAdministration({
      action: "instancesFor",
      resource: "instances",
      authorizationContext: options.authorizationContext,
    })
    const actorIds = reconciliationIds(options.actorIds, "actorIds")
    if (actorIds.length > 1_000) {
      throw new TypeError("instancesFor accepts at most 1000 actor IDs per batch")
    }
    const rows = await this.repository.instanceSummariesFor({
      actorType: options.actorType,
      actorIds,
    })
    return Object.freeze(
      Object.fromEntries(
        rows.map((row) => [
          row.actor_id,
          Object.freeze({
            stateVersion: Number(row.state_version),
            revision: String(row.state_revision),
            status: Number(row.paused) === 0 ? ("active" as const) : ("paused" as const),
          }),
        ]),
      ),
    )
  }

  async messageOutcomesFor(
    options: ReconciliationOutcomesOptions,
  ): Promise<Readonly<Record<string, ReconciliationOutcome>>> {
    this.assertOutsideDatabaseScope({
      actorType: "messages",
      actorId: "",
      operation: "outcomesFor",
    })
    await this.authorizeAdministration({
      action: "outcomesFor",
      resource: "messages",
      authorizationContext: options.authorizationContext,
    })
    const messageIds = [...new Set(options.messageIds.map(String))]
    if (messageIds.length > 1_000) {
      throw new TypeError("outcomesFor accepts at most 1000 message IDs per batch")
    }
    const rows = await this.repository.messageOutcomesFor(messageIds)
    const candidateIds = [...new Set(rows.flatMap((row) => callbackKeyCandidates(row)))]
    const ownedEffects = new Set(
      (await this.repository.effectActorsFor(candidateIds)).map(
        (row) => `${row.id}\0${row.actor_type}\0${row.actor_id}`,
      ),
    )
    return Object.freeze(
      Object.fromEntries(
        rows.map((row) => [
          row.id,
          Object.freeze({
            status: row.membership_status,
            error: reportedError(row.membership_status, row.error),
            rejection:
              row.rejection === null
                ? undefined
                : readonlyCopy(JSON.parse(row.rejection) as RejectionRecord),
            attempts: Number(row.attempt_count),
            retriedMessageId: row.retried_message_id ?? null,
            deadLetterId: row.dead_letter_id ?? null,
            idempotencyKey: row.idempotency_key ?? null,
            effectId: confirmedEffectId(row, ownedEffects),
          }),
        ]),
      ),
    )
  }

  async orphanedInstances(options: OrphanedReconciliationOptions): Promise<ReconciliationPage> {
    this.assertOutsideDatabaseScope({
      actorType: "instances",
      actorId: "",
      operation: "orphaned",
    })
    await this.authorizeAdministration({
      action: "orphaned",
      resource: "instances",
      authorizationContext: options.authorizationContext,
    })
    const limit = reconciliationLimit(options.limit)
    const rows = await this.repository.orphanedInstances({
      actorType: options.actorType,
      ownerIds: reconciliationIds(options.ownerIds, "ownerIds"),
      limit,
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    })
    return reconciliationPage(rows, limit)
  }

  async previewRetention(options: RetentionOptions): Promise<RetentionResult> {
    assertRetentionTarget(options.target)
    this.assertOutsideDatabaseScope({
      actorType: options.target,
      actorId: "",
      operation: "preview",
    })
    await this.authorizeAdministration({
      action: "inspect",
      resource: options.target,
      authorizationContext: options.authorizationContext,
    })
    return Object.freeze({
      target: options.target,
      count: await this.repository.previewRetention(options.target),
    })
  }

  async pruneRetention(options: RetentionOptions): Promise<RetentionResult> {
    assertRetentionTarget(options.target)
    this.assertOutsideDatabaseScope({
      actorType: options.target,
      actorId: "",
      operation: "prune",
    })
    await this.authorizeAdministration({
      action: "prune",
      resource: options.target,
      authorizationContext: options.authorizationContext,
    })
    const result = Object.freeze({
      target: options.target,
      count: await this.repository.pruneRetention(options.target),
    })
    this.emitInstrumentation(`${options.target}.pruned`, { count: result.count })
    return result
  }

  async inspectReminders(options: ReminderPageOptions = {}): Promise<ReminderPage> {
    this.assertOutsideDatabaseScope({
      actorType: "reminders",
      actorId: "",
      operation: "inspect",
    })
    await this.authorizeAdministration({
      action: "inspect",
      resource: "reminders",
      authorizationContext: options.authorizationContext,
    })
    if (
      options.status !== undefined &&
      options.status !== "scheduled" &&
      options.status !== "paused" &&
      options.status !== "completed"
    ) {
      throw new TypeError(`unknown reminder status ${JSON.stringify(options.status)}`)
    }
    const limit = reminderPageLimit(options.limit)
    const rows = await this.repository.listReminders({
      limit,
      ...(options.actorType === undefined ? {} : { actorType: options.actorType }),
      ...(options.actorId === undefined ? {} : { actorId: options.actorId }),
      ...(options.status === undefined ? {} : { status: options.status }),
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    })
    return reminderPage(rows, limit)
  }

  async resumeReminder(id: string, options: ResumeReminderOptions = {}): Promise<ReminderRecord> {
    this.assertOutsideDatabaseScope({
      actorType: "reminders",
      actorId: id,
      operation: "resume",
    })
    await this.authorizeAdministration({
      action: "resume",
      resource: "reminders",
      resourceId: id,
      authorizationContext: options.authorizationContext,
    })
    let runAtMilliseconds: number | undefined
    if (options.runAt !== undefined) {
      try {
        runAtMilliseconds = Date.prototype.getTime.call(options.runAt)
      } catch {
        throw new TypeError("reminder runAt must be a valid date")
      }
    }
    if (runAtMilliseconds !== undefined && !Number.isFinite(runAtMilliseconds)) {
      throw new TypeError("reminder runAt must be a valid date")
    }
    // Resolve the identity only when the reminder is paused, and before the transaction opens:
    // the identity callback may query the database and would otherwise wait behind the
    // transaction's access lock. If the reminder pauses or resumes between this read and the
    // transaction, the audit callback below refuses to move it without recording a row.
    const paused = (await this.repository.findReminder(id))?.status === "paused"
    const actorIdentity = paused
      ? await this.administrationIdentity(options.authorizationContext)
      : null
    const result = await this.repository.resumeReminder({
      id,
      ...(runAtMilliseconds === undefined ? {} : { runAtMilliseconds }),
      audit: async (connection) => {
        if (!paused) throw new Error(`reminder ${id} changed while resuming`)
        await this.writeAdministrationEvent({
          connection,
          action: "reminder.resume",
          kind: "reminder",
          subjectId: id,
          actor: actorIdentity,
        })
      },
    })
    if (result.resumed) {
      this.emitInstrumentation("reminder.resumed", {
        reminderId: result.reminder.id,
        actorType: result.reminder.actor_type,
        actorId: result.reminder.actor_id,
        operation: result.reminder.message_operation ?? result.reminder.operation,
        runAt: new Date(Number(result.reminder.run_at_ms)).toISOString(),
      })
      this.wakeUp("reminders")
    }
    return reminderRecord(result.reminder)
  }

  async setInstancePaused(
    options: AdministrationOptions & {
      actorType: string
      actorId: string
      paused: boolean
    },
  ): Promise<{ actorType: string; actorId: string; paused: boolean; changed: boolean }> {
    this.assertOutsideDatabaseScope({
      actorType: options.actorType,
      actorId: options.actorId,
      operation: options.paused ? "pause" : "resume",
    })
    await this.authorizeAdministration({
      action: options.paused ? "pause" : "resume",
      resource: "instances",
      resourceId: JSON.stringify([options.actorType, options.actorId]),
      authorizationContext: options.authorizationContext,
    })
    const instance = await this.repository.findInstanceByIdentity(
      options.actorType,
      options.actorId,
    )
    if (!instance) {
      throw new UnknownInstance(`unknown instance ${options.actorType} ${options.actorId}`)
    }
    // Resolve the identity only when the instance changes, and before the transaction opens:
    // the identity callback may query the database and would otherwise wait behind the
    // transaction's access lock. If the instance changes between this read and the transaction,
    // the audit callback below refuses to move it without recording a row.
    const changing = Number(instance.paused) !== (options.paused ? 1 : 0)
    const actorIdentity = changing
      ? await this.administrationIdentity(options.authorizationContext)
      : null
    const result = await this.repository.setInstancePaused({
      actorType: options.actorType,
      actorId: options.actorId,
      paused: options.paused,
      audit: async (connection, audited) => {
        if (!changing) {
          throw new Error(
            `instance ${options.actorType} ${options.actorId} changed while ${options.paused ? "pausing" : "resuming"}`,
          )
        }
        await this.writeAdministrationEvent({
          connection,
          action: options.paused ? "instance.pause" : "instance.resume",
          kind: "instance",
          subjectId: audited.id,
          actor: actorIdentity,
        })
      },
    })
    if (!options.paused && result.changed) this.wakeUp("actors")
    return {
      actorType: result.instance.actor_type,
      actorId: result.instance.actor_id,
      paused: Number(result.instance.paused) === 1,
      changed: result.changed,
    }
  }

  async executeTurn(
    turn: ClaimedTurn,
    cachedActor?: Actor,
  ): Promise<{ actor: Actor; retainActivation: boolean; activated: boolean }> {
    let registered: RegisteredActor
    let state: JsonObject
    let actor: Actor
    try {
      registered = this.fetchActor(turn.message.actor_type)
      const definition = registered.definition
      state = migrateState({
        definition,
        storedVersion: Number(turn.instance.state_version),
        storedState: jsonObject(JSON.parse(turn.instance.state)),
      })
      actor =
        cachedActor ??
        hydrateActor({
          definition,
          actorId: turn.message.actor_id,
          state: deepCopy(state),
          readReminders: async () =>
            (await this.repository.remindersForInstance(turn.instance.id)).map(scheduledReminderOf),
        })
    } catch (error) {
      this.emitInstrumentation("activation.failed", {
        ...activationInstrumentation(turn),
        errorName: error instanceof Error ? error.name : "Error",
      })
      throw new ActorSetupFailed(error)
    }
    const definition = registered.definition
    let activated = cachedActor !== undefined
    const messageContext = actorMessageContext(turn.message)
    const renewalController = new AbortController()
    let renewalError: unknown
    const renewal = this.renewLease(turn, renewalController.signal).catch((error: unknown) => {
      renewalError = error
    })
    let stateBefore: JsonObject | undefined

    if (!activated) {
      try {
        this.emitInstrumentation("activation.started", activationInstrumentation(turn))
        await withActorContext({ actor, runtime: this }, () => actor.activate())
        activated = true
        this.emitInstrumentation("activation.completed", activationInstrumentation(turn))
      } catch (error) {
        renewalController.abort()
        await renewal
        actor.discardIntents()
        this.emitInstrumentation("activation.failed", {
          ...activationInstrumentation(turn),
          errorName: error instanceof Error ? error.name : "Error",
        })
        throw new ActorSetupFailed(renewalError ?? error)
      }
    }

    const startedAt = performance.now()
    if (Number(turn.message.attempt_count) > 1 && turn.message.error === null)
      this.emitInstrumentation("recovery.reclaimed", messageInstrumentation(turn.message))
    this.emitInstrumentation("message.started", messageInstrumentation(turn.message))
    try {
      stateBefore = deepCopy(actorState(actor, definition.stateKeys))
      const evaluated = await evaluateActorTurn({
        actor,
        definition,
        runtime: this,
        message: messageContext,
        operation: turn.message.operation,
        argumentsValue: jsonObject(JSON.parse(turn.message.arguments)),
        stateBefore,
        maxStateBytes: this.settings.maxStateBytes,
        maxResultBytes: this.settings.maxResultBytes,
      })
      const committedState = evaluated.state
      const committed = evaluated.stateJson
      const result = evaluated.result
      const broadcastProjectionValue = evaluated.broadcast
      renewalController.abort()
      await renewal
      if (renewalError) throw renewalError
      const intents = actor.drainIntents()
      const completion = await this.repository.complete(turn, {
        state: committedState,
        stateVersion: definition.stateVersion,
        result,
        ...(broadcastProjectionValue === undefined
          ? {}
          : { broadcastProjection: broadcastProjectionValue }),
        intents,
        executeCommitAction: async (intent, connection) => {
          const handler = this.commitActions.get(intent.name)
          if (!handler)
            throw new UnknownCommitAction(`unknown commit action ${JSON.stringify(intent.name)}`)
          const attributes = {
            commitAction: intent.name,
            activationGeneration: String(turn.activationGeneration),
            ...messageInstrumentation(turn.message),
          }
          this.emitInstrumentation("commit_action.started", attributes)
          try {
            await withApplicationWritesForbidden(() =>
              handler(intent.arguments, {
                actorType: turn.message.actor_type,
                actorId: turn.message.actor_id,
                messageId: turn.message.id,
                requestId: turn.message.request_id,
                sequence: BigInt(turn.message.sequence),
                activationGeneration: turn.activationGeneration,
                connection,
              }),
            )
            this.emitInstrumentation("commit_action.completed", attributes)
          } catch (error) {
            this.emitInstrumentation("commit_action.failed", {
              ...attributes,
              errorName: error instanceof Error ? error.name : "Error",
            })
            throw error
          }
        },
      })
      if (intents.outboundMessages.length > 0 || (intents.effectRecoveries?.length ?? 0) > 0)
        this.wakeUp("actors")
      if (intents.effects.length > 0) this.wakeUp("effects")
      if (intents.reminders.length > 0) this.wakeUp("reminders")
      if (broadcastProjectionValue !== undefined) this.wakeUp("broadcasts")
      for (const replacement of completion.reminderReplacements) {
        this.emitInstrumentation("reminder.replaced", {
          reminderId: replacement.reminderId,
          actorType: turn.message.actor_type,
          actorId: turn.message.actor_id,
          operation: replacement.operation,
          previousRunAt: new Date(replacement.previousRunAtMilliseconds).toISOString(),
          nextRunAt: new Date(replacement.nextRunAtMilliseconds).toISOString(),
        })
      }
      if (recoveryMessage(turn.message))
        this.emitInstrumentation("recovery.completed", messageInstrumentation(turn.message))
      this.warnAboutLargeState(turn.message, committed)
      this.emitInstrumentation("message.completed", {
        ...messageInstrumentation(turn.message),
        revision: String(turn.message.sequence),
        durationMilliseconds: performance.now() - startedAt,
      })
      return { actor, retainActivation: true, activated }
    } catch (error) {
      renewalController.abort()
      await renewal
      actor.discardIntents()
      if (stateBefore) restoreActorState({ actor, definition, state: stateBefore })
      try {
        if (error instanceof LostActivation) throw error
        if (error instanceof Rejected) {
          await this.repository.reject(turn, {
            code: error.code,
            message: error.message,
            details: error.details,
          })
          this.emitInstrumentation("message.rejected", {
            ...messageInstrumentation(turn.message),
            code: error.code,
            durationMilliseconds: performance.now() - startedAt,
          })
          return { actor, retainActivation: activated, activated }
        }
        const retryable = !(error instanceof NonRetryableError)
        const outcome = await this.repository.fail(turn, {
          error,
          retryable,
        })
        this.emitInstrumentation("message.failed", {
          ...messageInstrumentation(turn.message),
          retryable,
          errorName: error instanceof Error ? error.name : "Error",
          durationMilliseconds: performance.now() - startedAt,
          outcome,
        })
        if (outcome === "retrying")
          this.emitInstrumentation("message.retry", messageInstrumentation(turn.message))
        if (outcome === "retrying" && this.settings.singleOwner) this.wakeUp("actors")
        if (outcome === "dead" && recoveryMessage(turn.message))
          this.emitInstrumentation("recovery.failed", messageInstrumentation(turn.message))
        if (outcome === "dead")
          this.emitInstrumentation("dead_letter.created", messageInstrumentation(turn.message))
        return { actor, retainActivation: activated, activated }
      } catch (outcomeError) {
        if (!(outcomeError instanceof LostActivation)) throw outcomeError
        this.emitInstrumentation("activation.lost", {
          ...messageInstrumentation(turn.message),
          durationMilliseconds: performance.now() - startedAt,
        })
        return { actor, retainActivation: false, activated }
      }
    }
  }

  async deactivateActor(options: {
    turn: ClaimedTurn
    actor?: Actor
    lifecycle: "activated" | "unactivated"
  }): Promise<void> {
    const { turn, actor } = options
    try {
      if (actor && options.lifecycle === "activated") {
        await withActorContext({ actor, runtime: this }, () => actor.deactivate())
      }
    } catch (error) {
      this.emitInstrumentation("activation.deactivation_failed", {
        actorType: turn.message.actor_type,
        actorId: turn.message.actor_id,
        instanceId: turn.instance.id,
        generation: String(turn.activationGeneration),
        errorName: error instanceof Error ? error.name : "Error",
      })
      this.settings.logger.error({
        event: "solid_objects.activation.deactivation_failed",
        actorType: turn.message.actor_type,
        actorId: turn.message.actor_id,
        errorName: error instanceof Error ? error.name : "Error",
      })
    } finally {
      actor?.discardIntents()
      const released = await this.repository.releaseActivation({
        instanceId: turn.instance.id,
        processId: turn.processId,
        activationToken: turn.activationToken,
        activationGeneration: turn.activationGeneration,
      })
      if (released.readyMessagesWaiting) this.wakeUp("actors")
    }
  }

  async close(): Promise<void> {
    if (this.running)
      throw new Error("abort runtime.run() and wait for it before closing the runtime")
    await this.stopCallerWorkers()
    this.realtime.close()
    await this.closeWakeUp()
    this.observers.clear()
    await this.settings.database.close()
    clearDefaultRuntime(this)
  }

  async wakeUpAdapter(): Promise<WakeUpAdapter> {
    return (await this.resolveWakeUp()).adapter
  }

  async wakeUpCapability(): Promise<WakeUpCapability> {
    return (await this.resolveWakeUp()).capability
  }

  async watchWakeUp(role: WakeUpRole): Promise<WakeUpWatch> {
    return await (await this.wakeUpAdapter()).watch(role)
  }

  async warnIfPollingIsOnlyCrossProcessWakeUp(): Promise<void> {
    if (this.pollingOnlyWakeUpWarningEmitted) return
    if (this.pollingOnlyWakeUpWarningCheck) return this.pollingOnlyWakeUpWarningCheck
    const check = this.checkPollingOnlyCrossProcessWakeUp()
    this.pollingOnlyWakeUpWarningCheck = check
    try {
      await check
    } finally {
      if (this.pollingOnlyWakeUpWarningCheck === check) {
        this.pollingOnlyWakeUpWarningCheck = undefined
      }
    }
  }

  private async checkPollingOnlyCrossProcessWakeUp(): Promise<void> {
    if ((await this.wakeUpCapability()).crossesProcesses) return
    if (!(await this.repository.hasLiveProcessOutsideCurrentHostProcess())) return
    if (this.pollingOnlyWakeUpWarningEmitted) return
    this.pollingOnlyWakeUpWarningEmitted = true
    const attributes = {
      pollingIntervalMilliseconds: this.settings.pollingIntervalMilliseconds,
      idlePollingIntervalMilliseconds: this.settings.idlePollingIntervalMilliseconds,
    }
    this.settings.logger.warn({
      event: "solid_objects.polling_only_cross_process_wake_up",
      ...attributes,
    })
    this.emitInstrumentation("polling.only_cross_process_wake_up", attributes)
  }

  async resetForTesting(): Promise<void> {
    this.assertOutsideDatabaseScope({
      actorType: "testing",
      actorId: "",
      operation: "reset",
    })
    if (this.running) throw new Error("abort runtime.run() before resetting test state")
    await this.stopCallerWorkers()
    this.realtime.close()
    await this.discardWakeUp()
    await this.repository.resetForTesting()
  }

  async diagnostics(
    reference: ActorReferenceCore<Actor>,
    options: DiagnosticOptions = {},
  ): Promise<ActorDiagnostics> {
    this.assertOutsideDatabaseScope({
      actorType: reference.actorType,
      actorId: reference.actorId,
      operation: "diagnostics",
    })
    return actorDiagnostics({
      runtime: this,
      actorType: reference.actorType,
      actorId: reference.actorId,
      options,
    })
  }

  async observe(
    reference: ActorReferenceCore<Actor>,
    options: {
      onEvent: EventObserver
      authorizationContext?: SnapshotOptions["authorizationContext"]
    },
  ): Promise<() => void> {
    await this.authorizeAdministration({
      action: "observe",
      resource: "actor_diagnostics",
      resourceId: JSON.stringify([reference.actorType, reference.actorId]),
      authorizationContext: options.authorizationContext,
    })
    if (this.observers.size >= 1000)
      throw new RangeError("at most 1000 local observers may be registered")
    const observer: EventObserver = (event) => {
      if (event.actorType === reference.actorType && event.actorId === reference.actorId)
        return options.onEvent(event)
    }
    this.observers.add(observer)
    return () => {
      this.observers.delete(observer)
    }
  }

  emitInstrumentation(name: string, attributes: JsonObject): void {
    if (!this.settings.instrumentation && this.observers.size === 0) return
    try {
      const event = telemetryEvent({ name, adapter: this.settings.database.family, attributes })
      if (this.settings.instrumentation)
        deliverTelemetry({
          observer: this.settings.instrumentation,
          event,
          logger: this.settings.logger,
        })
      for (const observer of this.observers)
        deliverTelemetry({ observer, event, logger: this.settings.logger })
    } catch {}
  }

  async executeEffect(effect: EffectRow): Promise<void> {
    try {
      this.emitInstrumentation("outbox.age", {
        ...effectInstrumentation(effect),
        outboxKind: "effect",
        ageMilliseconds: Math.max(0, Date.now() - Number(effect.available_at_ms)),
      })
      const handler = this.effects.get(effect.name)
      if (!handler) throw new UnknownEffect(`unknown effect ${JSON.stringify(effect.name)}`)
      const result = normalizeJson(
        (await handler(jsonObject(JSON.parse(effect.arguments)), {
          id: effect.id,
          attempt: Number(effect.attempt_count),
          actorType: effect.actor_type,
          actorId: effect.actor_id,
          sourceMessageId: effect.message_id,
        })) ?? null,
        { maxBytes: this.settings.maxResultBytes },
      )
      await this.repository.completeEffect(effect, result)
      if (effect.success_operation) this.wakeUp("actors")
      this.emitInstrumentation("effect.completed", effectInstrumentation(effect))
    } catch (error) {
      await this.repository.failEffect({
        effect,
        error,
        retryable: !(error instanceof NonRetryableError),
      })
      const exhausted =
        error instanceof NonRetryableError ||
        Number(effect.attempt_count) >= Number(effect.max_attempts)
      if (exhausted && effect.failure_operation) this.wakeUp("actors")
      this.emitInstrumentation("effect.failed", {
        ...effectInstrumentation(effect),
        errorName: error instanceof Error ? error.name : "Error",
      })
    }
  }

  async executeReminder(
    reminder: ReminderRow,
    options: { nowMilliseconds?: number } = {},
  ): Promise<void> {
    const message = await this.repository.enqueueReminder(reminder, {
      ...options,
      beforeEnqueue: (claimed) => {
        const actor = this.fetchActor(claimed.actor_type)
        const dispatchOperation = claimed.message_operation ?? claimed.operation
        if (!actor.operations.has(dispatchOperation)) {
          throw new UnknownOperation(
            operationGuidance({
              actor,
              operation: dispatchOperation,
              subject: "unknown reminder operation",
            }),
          )
        }
      },
    })
    if (!message) return

    this.wakeUp("actors")
    this.emitInstrumentation("reminder.enqueued", {
      reminderId: reminder.id,
      messageId: message.id,
      attempt: Number(message.attempt_count),
      actorType: reminder.actor_type,
      actorId: reminder.actor_id,
      operation: reminder.operation,
      instanceId: reminder.instance_id,
      latenessMilliseconds: Math.max(
        0,
        (options.nowMilliseconds ?? Date.now()) - Number(reminder.run_at_ms),
      ),
      occurrence: Number(reminder.occurrence),
    })
  }

  async executeBroadcast(broadcast: BroadcastRow): Promise<void> {
    const deliver = this.settings.broadcast
    try {
      this.emitInstrumentation("outbox.age", {
        ...broadcastInstrumentation(broadcast),
        outboxKind: "broadcast",
        ageMilliseconds: Math.max(0, Date.now() - Number(broadcast.available_at_ms)),
      })
      const event = readonlyCopy({
        actorType: broadcast.actor_type,
        actorId: broadcast.actor_id,
        instanceId: broadcast.instance_id,
        revision: String(broadcast.state_revision),
        observables: jsonObject(JSON.parse(broadcast.observables)),
        invalidations: stringArray(normalizeJson(JSON.parse(broadcast.invalidations ?? "[]"))),
      })
      await this.realtime.publish(event)
      await deliver?.(event)
      await this.repository.completeBroadcast(broadcast)
      this.emitInstrumentation("broadcast.delivered", broadcastInstrumentation(broadcast))
    } catch (error) {
      await this.repository.failBroadcast(broadcast, error)
      this.emitInstrumentation("broadcast.failed", {
        ...broadcastInstrumentation(broadcast),
        errorName: error instanceof Error ? error.name : "Error",
      })
    }
  }

  async enqueueInternalMessage<Result = unknown>(options: {
    actorType: string
    actorId: string
    operation: string
    argumentsValue?: JsonObject
    idempotencyKey?: string
  }): Promise<MessageReference<Result>> {
    const { actorType, actorId, operation, argumentsValue = {}, idempotencyKey } = options
    this.assertOutsideDatabaseScope({ actorType, actorId, operation })
    const actor = this.fetchActor(actorType)
    if (!actor.operations.has(operation)) {
      throw new UnknownOperation(
        operationGuidance({ actor, operation, subject: "unknown operation" }),
      )
    }
    const argumentsObject = jsonObject(argumentsValue, { maxBytes: this.settings.maxPayloadBytes })
    const message = await this.repository.enqueue({
      actorType,
      actorId,
      operation,
      deliveryMode: "internal",
      arguments: argumentsObject,
      initialState: initialStateFor(actor.definition),
      stateVersion: actor.definition.stateVersion,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    })
    this.announceInternalMessage(message)
    return this.messageReferenceFromRow<Result>(message)
  }

  async enqueueInternalMessageInTransaction(
    connection: DatabaseConnection,
    options: {
      actorType: string
      actorId: string
      operation: string
      argumentsValue?: JsonObject
      idempotencyKey?: string
    },
  ): Promise<MessageRow> {
    const { actorType, actorId, operation, argumentsValue = {}, idempotencyKey } = options
    const actor = this.fetchActor(actorType)
    if (!actor.operations.has(operation)) {
      throw new UnknownOperation(
        operationGuidance({ actor, operation, subject: "unknown operation" }),
      )
    }
    const argumentsObject = jsonObject(argumentsValue, { maxBytes: this.settings.maxPayloadBytes })
    return this.repository.enqueueInTransaction(connection, {
      actorType,
      actorId,
      operation,
      deliveryMode: "internal",
      arguments: argumentsObject,
      initialState: initialStateFor(actor.definition),
      stateVersion: actor.definition.stateVersion,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    })
  }

  announceInternalMessage(message: MessageRow): void {
    this.emitInstrumentation("message.enqueued", messageInstrumentation(message))
    this.wakeUp("actors")
  }

  private async enqueue<Result>(options: {
    reference: ActorReferenceCore<Actor>
    operation: string
    deliveryMode: "async" | "sync" | "internal"
    argumentsValue: JsonObject
    options: AsyncInvocationOptions | InvocationOptions
  }): Promise<MessageReference<Result>> {
    const {
      reference,
      operation,
      deliveryMode,
      argumentsValue,
      options: invocationOptions,
    } = options
    const requestedAvailableAt =
      "availableAt" in invocationOptions ? invocationOptions.availableAt : undefined
    let availableAtMilliseconds: number | undefined
    if (requestedAvailableAt !== undefined) {
      try {
        availableAtMilliseconds = Date.prototype.getTime.call(requestedAvailableAt)
      } catch {
        throw new TypeError("availableAt must be a valid date")
      }
    }
    if (availableAtMilliseconds !== undefined && !Number.isFinite(availableAtMilliseconds)) {
      throw new TypeError("availableAt must be a valid date")
    }
    const registered = this.fetchActor(reference.actorType)
    const message = await this.repository.enqueue({
      actorType: reference.actorType,
      actorId: reference.actorId,
      operation,
      deliveryMode,
      arguments: argumentsValue,
      initialState: initialStateFor(registered.definition),
      stateVersion: registered.definition.stateVersion,
      ...(invocationOptions.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: invocationOptions.idempotencyKey }),
      ...(availableAtMilliseconds === undefined ? {} : { availableAtMilliseconds }),
    })
    this.emitInstrumentation("message.enqueued", messageInstrumentation(message))
    this.wakeUp("actors")
    return this.messageReferenceFromRow<Result>(message)
  }

  private async lookedUpMessage(input: {
    reference?: ActorReferenceCore<Actor>
    requestId?: string
    idempotencyKey?: string
  }): Promise<MessageRow | undefined> {
    if (input.requestId !== undefined) {
      return await this.repository.findMessageByRequestId(input.requestId)
    }
    return await this.repository.findMessageByIdempotencyKey({
      actorType: input.reference!.actorType,
      actorId: input.reference!.actorId,
      idempotencyKey: input.idempotencyKey!,
    })
  }

  // An actor remembers the idempotency keys of its own finished turns, so a
  // key it remembers and no longer has a row for was pruned. A request id is
  // generated by the runtime, so no actor remembers one and both cases read
  // the same. A caller the policy refuses learns nothing either way.
  private async absentMessage(input: {
    reference?: ActorReferenceCore<Actor>
    idempotencyKey?: string
    authorizationContext?: AdministrationOptions["authorizationContext"]
  }): Promise<undefined> {
    if (input.idempotencyKey === undefined) return undefined

    const reference = input.reference!
    const remembered = await this.repository.rememberedIdempotencyKey({
      actorType: reference.actorType,
      actorId: reference.actorId,
      idempotencyKey: input.idempotencyKey,
    })
    if (!remembered) return undefined
    const readable = await this.readableOperation({
      actorType: reference.actorType,
      actorId: reference.actorId,
      operation: remembered.operation,
      argumentsValue: remembered.arguments,
      authorizationContext: input.authorizationContext,
    })
    if (!readable) return undefined

    throw new MessagePruned(input.idempotencyKey)
  }

  private async readableOperation(input: {
    actorType: string
    actorId: string
    operation: string
    argumentsValue: JsonObject
    authorizationContext: AdministrationOptions["authorizationContext"]
  }): Promise<boolean> {
    try {
      const registered = this.fetchActor(input.actorType)
      if (!registered.operations.has(input.operation) && !registered.queries.has(input.operation))
        return false

      await this.authorize({
        kind: this.isQuery(registered.definition, input.operation) ? "query" : "message",
        reference: new ActorReferenceCore({
          runtime: this,
          actorClass: registered.actorClass,
          actorType: input.actorType,
          actorId: input.actorId,
          operations: registered.operations,
          queries: registered.queries,
        }),
        operation: input.operation,
        argumentsValue: input.argumentsValue,
        authorizationContext: input.authorizationContext,
      })
      return true
    } catch (error) {
      if (error instanceof Unauthorized || error instanceof UnknownActorType) return false
      throw error
    }
  }

  // A lookup answers a question, so an absent row, an actor this process no
  // longer registers, and a caller the policy refuses all read the same. A
  // request id that threw where it was refused would be a way to ask whether
  // one exists.
  private async readableMessage(
    message: MessageRow,
    authorizationContext: AdministrationOptions["authorizationContext"],
  ): Promise<boolean> {
    try {
      const registered = this.fetchActor(message.actor_type)
      if (
        !registered.operations.has(message.operation) &&
        !registered.queries.has(message.operation)
      )
        return false

      await this.authorize({
        kind: this.isQuery(registered.definition, message.operation) ? "query" : "message",
        reference: new ActorReferenceCore({
          runtime: this,
          actorClass: registered.actorClass,
          actorType: message.actor_type,
          actorId: message.actor_id,
          operations: registered.operations,
          queries: registered.queries,
        }),
        operation: message.operation,
        argumentsValue: jsonObject(JSON.parse(message.arguments)),
        authorizationContext,
      })
      return true
    } catch (error) {
      if (error instanceof Unauthorized || error instanceof UnknownActorType) return false
      throw error
    }
  }

  private messageReferenceFromRow<Result = unknown>(message: MessageRow): MessageReference<Result> {
    return new MessageReference<Result>({
      runtime: this,
      id: message.id,
      requestId: message.request_id,
      actorType: message.actor_type,
      actorId: message.actor_id,
      sequence: BigInt(message.sequence),
      operation: message.operation,
      databaseTransactionActive: () => this.settings.database.transactionActive?.() ?? false,
      databaseConnectionActive: () => this.settings.database.connectionActive?.() ?? false,
    })
  }

  private async renewLease(turn: ClaimedTurn, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await waitFor(this.settings.leaseRenewalIntervalMilliseconds, signal)
      if (signal.aborted) return
      await this.repository.renewTurn(turn)
    }
  }

  private async buildComponentSlots(): Promise<ComponentSlot[]> {
    const factories: Array<() => LongRunningComponent> = [
      ...Array.from({ length: this.settings.workerCount }, () => () => this.worker()),
      ...Array.from({ length: this.settings.effectWorkerCount }, () => () => this.effectWorker()),
      ...Array.from(
        { length: this.settings.reminderSchedulerCount },
        () => () => this.reminderScheduler(),
      ),
      ...(broadcastsEnabled(this.settings)
        ? Array.from(
            { length: this.settings.broadcastWorkerCount },
            () => () => this.broadcastWorker(),
          )
        : []),
      () => new RedriveScheduler(this),
      ...(this.settings.singleOwner
        ? [() => new WallClockWatch({ onJump: () => this.wakeUpEveryRole() })]
        : []),
      ...(this.settings.retentionIntervalMilliseconds > 0
        ? [
            () =>
              new MaintenanceScheduler({
                runtime: this,
                intervalMilliseconds: this.settings.retentionIntervalMilliseconds,
                failureEvent: "supervisor.retention_failed",
                operation: () => this.pruneExpiredRecords(),
              }),
          ]
        : []),
      ...(deadProcessCleanupScheduled(this.settings)
        ? [
            () =>
              new MaintenanceScheduler({
                runtime: this,
                intervalMilliseconds: this.settings.deadProcessCleanupIntervalMilliseconds,
                failureEvent: "supervisor.process_cleanup_failed",
                operation: () => this.cleanupStaleProcesses().then(() => undefined),
              }),
          ]
        : []),
    ]

    for (const { count, factory } of this.additionalComponents) {
      for (let index = 0; index < count; index += 1) factories.push(factory)
    }

    const slots: ComponentSlot[] = []

    try {
      for (const factory of factories) {
        const component = factory()
        slots.push({ factory, component, cleanupAttempted: false })
        validateComponent(component)
      }
      return slots
    } catch (error) {
      await Promise.allSettled(slots.map(({ component }) => this.stopComponent(component)))
      throw error
    }
  }

  private async pruneExpiredRecords(): Promise<void> {
    for (const target of ["messages", "processes"] as const) {
      const count = await this.repository.pruneRetention(target)
      this.emitInstrumentation(`${target}.pruned`, { count })
    }
  }

  private async supervise(options: {
    slot: ComponentSlot
    signal: AbortSignal
    shutdownDeadline: () => number | undefined
  }): Promise<void> {
    const { slot, signal, shutdownDeadline } = options
    let failureCount = 0
    let replacementErrorName: string | null = null

    while (!signal.aborted) {
      const component = slot.component
      const requestShutdown = () => {
        try {
          component.requestShutdown()
        } catch (error) {
          this.emitInstrumentation("supervisor.component_cleanup_failed", {
            role: component.constructor.name,
            errorName: error instanceof Error ? error.name : "Error",
          })
        }
      }
      signal.addEventListener("abort", requestShutdown, { once: true })
      const outcome = await this.waitForComponent({ component, signal, shutdownDeadline })
      signal.removeEventListener("abort", requestShutdown)
      if (outcome.status === "timeout") {
        this.emitInstrumentation("supervisor.component_shutdown_timeout", {
          role: component.constructor.name,
          phase: "run",
          timeoutMilliseconds: this.settings.shutdownTimeoutMilliseconds,
        })
        return
      }
      await this.stopComponent(component, {
        shutdown: { signal, deadline: shutdownDeadline },
      })
      slot.cleanupAttempted = true
      if (outcome.status === "fulfilled") {
        replacementErrorName = null
      } else {
        replacementErrorName = outcome.error instanceof Error ? outcome.error.name : "Error"
      }
      if (signal.aborted) return

      while (!signal.aborted) {
        failureCount += 1
        await waitFor(this.supervisorRestartDelay(failureCount), signal)
        if (signal.aborted) return

        let replacement: LongRunningComponent | undefined
        try {
          replacement = slot.factory()
          validateComponent(replacement)
          slot.component = replacement
          slot.cleanupAttempted = false
          this.emitInstrumentation("supervisor.role_replaced", {
            role: component.constructor.name,
            errorName: replacementErrorName,
            failureCount,
          })
          break
        } catch (error) {
          if (replacement) await this.stopComponent(replacement)
          replacementErrorName = error instanceof Error ? error.name : "Error"
          this.emitInstrumentation("supervisor.role_replacement_failed", {
            role: component.constructor.name,
            errorName: replacementErrorName,
            failureCount,
          })
        }
      }
    }
  }

  private waitForComponent(options: {
    component: LongRunningComponent
    signal: AbortSignal
    shutdownDeadline: () => number | undefined
  }): Promise<ComponentRunOutcome> {
    const { component, signal, shutdownDeadline } = options
    return new Promise((resolve) => {
      let settled = false
      let timeout: ReturnType<typeof setTimeout> | undefined
      const finish = (outcome: ComponentRunOutcome) => {
        if (settled) return
        settled = true
        if (timeout) clearTimeout(timeout)
        signal.removeEventListener("abort", beginShutdown)
        resolve(outcome)
      }
      const beginShutdown = () => {
        const deadline = shutdownDeadline()
        if (deadline === undefined) return
        timeout = setTimeout(
          () => finish({ status: "timeout" }),
          Math.max(deadline - performance.now(), 0),
        )
      }
      signal.addEventListener("abort", beginShutdown, { once: true })
      if (signal.aborted) beginShutdown()
      void Promise.resolve()
        .then(() => component.run(signal))
        .then(
          () => finish({ status: "fulfilled" }),
          (error: unknown) => finish({ status: "rejected", error }),
        )
    })
  }

  private async stopComponent(
    component: LongRunningComponent,
    options: {
      shutdown?: { signal: AbortSignal; deadline: () => number | undefined }
    } = {},
  ): Promise<void> {
    try {
      component.requestShutdown()
    } catch (error) {
      this.reportComponentCleanupFailure(component, error)
    }
    try {
      const stopping = Promise.resolve().then(() => component.stop())
      if (options.shutdown === undefined) {
        await stopping
        return
      }
      const stopped = await promiseBeforeShutdownDeadline(stopping, options.shutdown)
      if (stopped) return
      this.emitInstrumentation("supervisor.component_shutdown_timeout", {
        role: component.constructor.name,
        phase: "stop",
        timeoutMilliseconds: this.settings.shutdownTimeoutMilliseconds,
      })
    } catch (error) {
      this.reportComponentCleanupFailure(component, error)
    }
  }

  private reportComponentCleanupFailure(component: LongRunningComponent, error: unknown): void {
    this.emitInstrumentation("supervisor.component_cleanup_failed", {
      role: component.constructor.name,
      errorName: error instanceof Error ? error.name : "Error",
    })
  }

  private supervisorRestartDelay(failureCount: number): number {
    const exponent = Math.min(failureCount - 1, 16)
    return Math.min(
      this.settings.supervisorRestartDelayMilliseconds * 2 ** exponent,
      this.settings.supervisorMaximumRestartDelayMilliseconds,
    )
  }

  /**
   * `stateJson` is the stable encoding of the state at the call, which the
   * commit path already holds. The guard still reads the state after
   * `observables()` returns, because only that read sees a mutation.
   */
  private readObservables(options: {
    actor: Actor
    definition: ValidatedActorDefinition
    stateJson?: string
  }): ObservableProjection {
    return readActorObservables({ ...options, runtime: this })
  }

  private validatePayloadNames(
    registered: RegisteredActor,
    requestedNames: readonly string[],
  ): string[] {
    const names = [...new Set(requestedNames)]
    for (const name of names) {
      if (registered.definition.payloads[name]) continue
      throw new UnknownPayloadBroadcast(`unknown payload broadcast ${JSON.stringify(name)}`)
    }
    return names
  }

  private async payloadProjectionSnapshot(options: {
    registered: RegisteredActor
    actorType: string
    actorId: string
  }): Promise<PayloadProjectionSnapshot> {
    const instance = await this.repository.findInstanceByIdentity(
      options.actorType,
      options.actorId,
    )
    if (!instance) {
      return {
        state: initialStateFor(options.registered.definition),
        instanceId: "0",
        revision: "0",
      }
    }
    return {
      state: migrateState({
        definition: options.registered.definition,
        storedVersion: Number(instance.state_version),
        storedState: jsonObject(JSON.parse(instance.state)),
      }),
      instanceId: instance.id,
      revision: String(instance.state_revision),
    }
  }

  private async projectSubscriptionPayload(options: {
    registered: RegisteredActor
    snapshot: PayloadProjectionSnapshot
    actorType: string
    actorId: string
    name: string
    authorizationContext: unknown
  }): Promise<PayloadEnvelope | undefined> {
    try {
      const authorized = await this.settings.authorizeQuery({
        actorType: options.actorType,
        actorId: options.actorId,
        operation: options.name,
        arguments: {},
        authorizationContext: options.authorizationContext,
      })
      if (!authorized) return undefined

      const actor = hydrateActor({
        definition: options.registered.definition,
        actorId: options.actorId,
        state: deepCopy(options.snapshot.state),
      })
      const stateBefore = stableJson(actorState(actor, options.registered.definition.stateKeys))
      const intentsBefore = actor.intentSnapshot()
      const handler = options.registered.definition.payloads[options.name]
      if (!handler) {
        throw new UnknownPayloadBroadcast(`unknown payload broadcast ${options.name}`)
      }
      const rawPayload = await withActorProjection({ actor, runtime: this }, () =>
        handler(actor, options.authorizationContext),
      )
      if (
        stableJson(actorState(actor, options.registered.definition.stateKeys)) !== stateBefore ||
        actor.intentSnapshot() !== intentsBefore
      ) {
        throw new QueryMutatedState("payload broadcasts must not mutate actor state or stage work")
      }
      const payload = normalizeJson(rawPayload, { maxBytes: this.settings.maxPayloadBytes })
      if (!Array.isArray(payload) && (typeof payload !== "object" || payload === null)) {
        throw new InvalidPayloadBroadcast(
          `payload broadcast ${JSON.stringify(options.name)} must return a JSON object or array`,
        )
      }
      return readonlyCopy({
        version: 1,
        kind: "payload",
        actorType: options.actorType,
        actorId: options.actorId,
        instanceId: options.snapshot.instanceId,
        revision: options.snapshot.revision,
        name: options.name,
        payload,
      })
    } catch (error) {
      this.emitInstrumentation("payload_broadcast.failed", {
        actorType: options.actorType,
        actorId: options.actorId,
        payload: options.name,
        errorName: error instanceof Error ? error.name : "Error",
      })
      return undefined
    }
  }

  private fetchActor(actorType: string): RegisteredActor {
    const actor = this.registry.get(actorType)
    if (!actor) {
      throw new UnknownActorType(
        `unknown actor type ${actorType}: this process has not registered the actor class; ` +
          `call runtime.register(<ActorClass>) before using it`,
      )
    }
    return actor
  }

  private isQuery(definition: ValidatedActorDefinition, name: string): boolean {
    return definition.queries.includes(name)
  }

  /**
   * The event reports the size of the committed image, never the image itself.
   * A stable encoding holds the same characters as the stored encoding, so its
   * byte count is the byte count of the row the runtime writes. The caller
   * reports only after the commit succeeds, so a rolled-back turn stays silent.
   */
  private warnAboutLargeState(message: MessageRow, committed: string): void {
    if (!this.settings.instrumentation) return
    const byteCount = utf8ByteLength(committed)
    if (byteCount <= this.settings.warnStateBytes) return

    this.emitInstrumentation("state.large", {
      actorType: message.actor_type,
      actorId: message.actor_id,
      byteCount,
      thresholdBytes: this.settings.warnStateBytes,
    })
  }

  private resolveWakeUp(): Promise<SelectedWakeUp> {
    if (this.settings.singleOwner) {
      this.wakeUpSelection ??= Promise.resolve(singleOwnerWakeUp())
      return this.wakeUpSelection
    }
    this.wakeUpSelection ??= selectWakeUp({
      setting: this.settings.wakeUp,
      database: this.settings.database,
      idlePollingIntervalMilliseconds: this.settings.idlePollingIntervalMilliseconds,
      logger: this.settings.logger,
    })
    return this.wakeUpSelection
  }

  private async closeWakeUp(): Promise<void> {
    const selection = this.wakeUpSelection
    if (!selection) return
    const selected = await selection.catch(() => undefined)
    await selected?.adapter.close()
  }

  private async discardWakeUp(): Promise<void> {
    await this.closeWakeUp()
    this.wakeUpSelection = undefined
    this.wakeUpSelectionFailureLogged = false
  }

  private wakeUp(role: WakeUpRole): void {
    void this.notifyWhenSelected(role)
  }

  private wakeUpEveryRole(): void {
    this.wakeUp("actors")
    this.wakeUp("effects")
    this.wakeUp("reminders")
    this.wakeUp("broadcasts")
    this.redriveSignal.notify()
  }

  private async notifyWhenSelected(role: WakeUpRole): Promise<void> {
    try {
      const selected = await this.resolveWakeUp()
      notifyWakeUp({ adapter: selected.adapter, logger: this.settings.logger, role })
    } catch (error) {
      this.reportWakeUpSelectionFailure(error instanceof Error ? error.name : "Error")
    }
  }

  private reportWakeUpSelectionFailure(errorName: string): void {
    if (this.wakeUpSelectionFailureLogged) return
    this.wakeUpSelectionFailureLogged = true
    this.settings.logger.error({ event: "solid_objects.wake_up.selection_failed", errorName })
  }

  private unauthorizedDenial(
    kind: "message" | "query" | "subscription" | "destruction" | "administration",
  ): Unauthorized {
    const callback = {
      message: "authorizeMessage",
      query: "authorizeQuery",
      subscription: "authorizeSubscription",
      destruction: "authorizeDestroy",
      administration: "authorizeAdministration",
    }[kind]
    return new Unauthorized(
      `actor ${kind} is not authorized: ${callback} returned false; ` +
        `authorization denies by default, so set ${callback} in configure()`,
    )
  }

  private async authorize(options: {
    kind: "message" | "query"
    reference: ActorReferenceCore<Actor>
    operation: string
    argumentsValue: JsonObject
    authorizationContext: unknown
  }): Promise<void> {
    const { kind, reference, operation, argumentsValue, authorizationContext } = options
    const policy = kind === "query" ? this.settings.authorizeQuery : this.settings.authorizeMessage
    const authorized = await policy({
      actorType: reference.actorType,
      actorId: reference.actorId,
      operation,
      arguments: argumentsValue,
      authorizationContext,
    })
    if (!authorized) throw this.unauthorizedDenial(kind)
  }

  async authorizeAdministration(options: {
    action: string
    resource: string
    resourceId?: string
    authorizationContext: unknown
  }): Promise<void> {
    const authorized = await this.settings.authorizeAdministration(options)
    if (!authorized) throw this.unauthorizedDenial("administration")
  }

  private async authorizeMessageReference(
    messageReference: MessageReference,
    authorizationContext: unknown,
  ): Promise<ClaimedTurn["message"]> {
    const message = await this.repository.findMessage(messageReference.id)
    if (!message || message.request_id !== messageReference.requestId) {
      throw new Unauthorized("message result is not authorized")
    }
    const registered = this.fetchActor(message.actor_type)
    const reference = new ActorReferenceCore({
      runtime: this,
      actorClass: registered.actorClass,
      actorType: message.actor_type,
      actorId: message.actor_id,
      operations: registered.operations,
      queries: registered.queries,
    })
    const query = this.isQuery(registered.definition, message.operation)
    await this.authorize({
      kind: query ? "query" : "message",
      reference,
      operation: message.operation,
      argumentsValue: jsonObject(JSON.parse(message.arguments)),
      authorizationContext,
    })
    return message
  }
}

export function createRuntime(configuration: SolidObjectsConfiguration): SolidObjectsRuntime {
  return new SolidObjectsRuntime(configuration)
}

export function configure(configuration: SolidObjectsConfiguration): SolidObjectsRuntime {
  const runtime = createRuntime(configuration)
  setDefaultRuntime(runtime)
  return runtime
}

function parseResult(value: string | null): JsonValue {
  if (value === null) return null
  return normalizeJson(JSON.parse(value))
}

function selectBroadcastProjection(
  projection: ObservableProjection,
  names: readonly string[],
): { observables: JsonObject; invalidations: string[] } {
  const observables: JsonObject = {}
  const invalidations: string[] = []
  for (const name of names) {
    if (projection.modes[name] === "invalidation") {
      invalidations.push(name)
      continue
    }
    const value = projection.values[name]
    if (value !== undefined) observables[name] = value
  }
  return { observables, invalidations }
}

function broadcastProjection(projection: ObservableProjection): {
  observables: JsonObject
  invalidations: string[]
} {
  return selectBroadcastProjection(projection, Object.keys(projection.values))
}

function stringArray(value: JsonValue): string[] {
  if (!isStringArray(value)) {
    throw new TypeError("broadcast invalidations must be an array of strings")
  }
  return [...new Set(value)]
}

function isStringArray(value: JsonValue): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

function invocationTimeout(options: InvocationOptions): number {
  const timeout = options.timeoutMilliseconds ?? 5_000
  if (!Number.isFinite(timeout) || timeout < 0) {
    throw new TypeError("timeoutMilliseconds must be a non-negative number")
  }
  return timeout
}

function rejectionFromMessage(message: ClaimedTurn["message"]): Rejected {
  const rejection = JSON.parse(message.rejection ?? "{}") as {
    code: string
    message: string
    details: Record<string, unknown>
  }
  const error = new Rejected(rejection)
  error.messageId = message.id
  return error
}

function messageFailure(message: MessageRow): MessageFailed {
  const details = jsonObject(JSON.parse(message.error ?? "{}"))
  return new MessageFailed({ messageId: message.id, details })
}

function actorDestroyedWhileWaiting(): ActorDestroyed {
  return new ActorDestroyed("actor was destroyed while waiting for its result")
}

function recoveryMessage(message: MessageRow): boolean {
  return (
    message.delivery_mode === "internal" &&
    message.idempotency_key?.startsWith("effect:") === true &&
    message.idempotency_key.endsWith(":recovery")
  )
}

function messageInstrumentation(message: MessageRow): JsonObject {
  return {
    instanceId: message.instance_id,
    messageId: message.id,
    requestId: message.request_id,
    actorType: message.actor_type,
    actorId: message.actor_id,
    sequence: String(message.sequence),
    operation: message.operation,
    deliveryMode: message.delivery_mode,
    attempt: Number(message.attempt_count),
  }
}

function activationInstrumentation(turn: ClaimedTurn): JsonObject {
  return {
    ...messageInstrumentation(turn.message),
    generation: String(turn.activationGeneration),
    ownerId: turn.processId,
  }
}

function actorMessageContext(message: MessageRow): MessageContext {
  return Object.freeze({
    id: message.id,
    requestId: message.request_id,
    idempotencyKey: message.idempotency_key,
    enqueuedAt: new Date(Number(message.created_at_ms)),
    actorType: message.actor_type,
    actorId: message.actor_id,
    sequence: BigInt(message.sequence),
    attempt: Number(message.attempt_count),
  })
}

function restoreActorState(options: {
  actor: Actor
  definition: ValidatedActorDefinition
  state: JsonObject
}): void {
  const target = options.actor as unknown as Record<string, unknown>
  for (const key of options.definition.stateKeys) target[key] = deepCopy(options.state[key])
}

function effectInstrumentation(effect: EffectRow): JsonObject {
  return {
    instanceId: effect.instance_id,
    effectId: effect.id,
    effectName: effect.name,
    messageId: effect.message_id,
    actorType: effect.actor_type,
    actorId: effect.actor_id,
    attempt: Number(effect.attempt_count),
  }
}

function broadcastInstrumentation(broadcast: BroadcastRow): JsonObject {
  return {
    instanceId: broadcast.instance_id,
    broadcastId: broadcast.id,
    messageId: broadcast.message_id,
    actorType: broadcast.actor_type,
    actorId: broadcast.actor_id,
    revision: String(broadcast.state_revision),
    attempt: Number(broadcast.attempt_count),
  }
}

function reminderPageLimit(value: number | undefined): number {
  const limit = value ?? 100
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
    throw new TypeError("reminder limit must be an integer between 1 and 1000")
  }
  return limit
}

function reminderPage(rows: ReminderRow[], limit: number): ReminderPage {
  const pageRows = rows.slice(0, limit)
  const items = Object.freeze(pageRows.map(reminderRecord))
  const last = pageRows.at(-1)
  return Object.freeze({
    items,
    nextCursor: rows.length > limit && last ? last.id : null,
  })
}

function reminderRecord(row: ReminderRow): ReminderRecord {
  const parsedError = row.error === null ? null : jsonObject(JSON.parse(row.error))
  return Object.freeze({
    id: row.id,
    actorType: row.actor_type,
    actorId: row.actor_id,
    name: row.operation,
    operation: row.message_operation ?? row.operation,
    runAt: new Date(Number(row.run_at_ms)),
    intervalMilliseconds: row.interval_ms === null ? null : Number(row.interval_ms),
    missedPolicy: row.missed_policy,
    occurrence: Number(row.occurrence),
    status: row.status,
    errorName: typeof parsedError?.name === "string" ? parsedError.name : null,
  })
}

function reportedError(status: MessageStatus, error: string | null): ErrorRecord | undefined {
  if (error === null || !statusReportsError(status)) return undefined
  return readonlyCopy(JSON.parse(error) as ErrorRecord)
}

function deadLetterFromRow(row: DeadLetterRow): DeadLetter {
  return Object.freeze({
    id: row.id,
    messageId: row.message_id,
    actorType: row.actor_type,
    actorId: row.actor_id,
    operation: row.operation,
    deliveryMode: row.delivery_mode,
    arguments: readonlyCopy(jsonObject(JSON.parse(row.arguments))),
    attempts: Number(row.attempts),
    error: readonlyCopy(jsonObject(JSON.parse(row.error))),
    createdAt: new Date(Number(row.created_at_ms)),
    retriedMessageId: row.retried_message_id,
  })
}

const effectCallbackPrefix = "effect:"
const effectCallbackSuffixes = [":success", ":failure"] as const

type OutcomeEffectFields = Pick<
  MessageOutcomeRow,
  "delivery_mode" | "idempotency_key" | "actor_type" | "actor_id"
>

function callbackKeyCandidates(row: OutcomeEffectFields): string[] {
  if (row.delivery_mode !== "internal" || row.idempotency_key === null) return []
  if (!row.idempotency_key.startsWith(effectCallbackPrefix)) return []
  for (const suffix of effectCallbackSuffixes) {
    if (
      row.idempotency_key.endsWith(suffix) &&
      row.idempotency_key.length > effectCallbackPrefix.length + suffix.length
    ) {
      return [row.idempotency_key.slice(effectCallbackPrefix.length, -suffix.length)]
    }
  }
  return []
}

function confirmedEffectId(
  row: OutcomeEffectFields,
  ownedEffects: ReadonlySet<string>,
): string | null {
  const [candidate] = callbackKeyCandidates(row)
  if (candidate === undefined) return null
  return ownedEffects.has(`${candidate}\0${row.actor_type}\0${row.actor_id}`) ? candidate : null
}

function reconciliationIds(values: unknown, name: string): string[] {
  if (!Array.isArray(values)) {
    throw new TypeError(`${name} must be an array of actor IDs`)
  }
  const ids = new Set<string>()
  for (const value of values) {
    if ((typeof value !== "string" && typeof value !== "number") || value === "") {
      throw new TypeError(`${name} must contain only non-empty string or number actor IDs`)
    }
    ids.add(String(value))
  }
  return [...ids]
}

function reconciliationLimit(value: number | undefined): number {
  const limit = value ?? 100
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
    throw new TypeError("reconciliation limit must be an integer between 1 and 1000")
  }
  return limit
}

function reconciliationPage(rows: InstanceRow[], limit: number): ReconciliationPage {
  const pageRows = rows.slice(0, limit)
  const items = Object.freeze(pageRows.map(reconciliationInstanceFromRow))
  const last = pageRows.at(-1)
  return Object.freeze({
    items,
    nextCursor: rows.length > limit && last ? last.id : null,
  })
}

function reconciliationInstanceFromRow(row: InstanceRow): ReconciliationInstance {
  return Object.freeze({
    id: row.id,
    actorType: row.actor_type,
    actorId: row.actor_id,
    stateVersion: Number(row.state_version),
    revision: String(row.state_revision),
    status: Number(row.paused) === 0 ? "active" : "paused",
    createdAt: new Date(Number(row.created_at_ms)),
    updatedAt: new Date(Number(row.updated_at_ms)),
  })
}

function processMetadata(value: string): ProcessMetadata {
  const metadata = jsonObject(JSON.parse(value))
  if (
    typeof metadata.solidObjectsVersion !== "string" ||
    typeof metadata.nodeVersion !== "string"
  ) {
    throw new TypeError("invalid process metadata")
  }
  return Object.freeze({
    solidObjectsVersion: metadata.solidObjectsVersion,
    nodeVersion: metadata.nodeVersion,
  })
}

function assertRetentionTarget(value: string): void {
  if (value === "messages" || value === "instances" || value === "processes") return
  throw new TypeError(`unknown retention target ${JSON.stringify(value)}`)
}

function operationGuidance(options: {
  actor: RegisteredActor
  operation: string
  subject: string
}): string {
  const { actor, operation, subject } = options
  return `${subject} ${JSON.stringify(operation)} on ${actor.definition.type}; available operations: ${sortedNames(actor.operations)}; available queries: ${sortedNames(actor.queries)}`
}

function cannotSendQueryMessage(actor: RegisteredActor, operation: string): string {
  return `cannot send query ${JSON.stringify(operation)} on ${actor.definition.type}; queries are read directly, so use runtime.invoke() or reference.${operation}; available operations: ${sortedNames(actor.operations)}`
}

function sortedNames(names: ReadonlySet<string>): string {
  return [...names].sort().join(", ") || "none"
}

async function promiseBeforeShutdownDeadline(
  promise: Promise<unknown>,
  shutdown: { signal: AbortSignal; deadline: () => number | undefined },
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let settled = false
    let timeout: ReturnType<typeof setTimeout> | undefined
    const finish = (result: boolean) => {
      if (settled) return
      settled = true
      if (timeout) clearTimeout(timeout)
      shutdown.signal.removeEventListener("abort", beginShutdown)
      resolve(result)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      if (timeout) clearTimeout(timeout)
      shutdown.signal.removeEventListener("abort", beginShutdown)
      reject(error)
    }
    const beginShutdown = () => {
      const deadline = shutdown.deadline()
      if (deadline === undefined) return
      timeout = setTimeout(() => finish(false), Math.max(deadline - performance.now(), 0))
    }
    shutdown.signal.addEventListener("abort", beginShutdown, { once: true })
    if (shutdown.signal.aborted) beginShutdown()
    void promise.then(() => finish(true), fail)
  })
}
