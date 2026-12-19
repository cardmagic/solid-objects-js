import type { MetricSample } from "./telemetry.js"
import { InvalidActor } from "./errors.js"
import type { Database } from "./database/types.js"
import type {
  AdministrationOptions,
  DeepReadonly,
  JsonObject,
  JsonValue,
  Logger,
  LongRunningComponent,
} from "./types.js"
import { WAKE_UP_NAMES, type WakeUpAdapter, type WakeUpSetting } from "./wake-up.js"

const wakeUpNames: readonly string[] = WAKE_UP_NAMES

export interface AuthorizationInput {
  actorType: string
  actorId: string
  operation: string
  arguments: Record<string, JsonValue>
  authorizationContext: unknown
}

export interface DestroyAuthorizationInput {
  actorType: string
  actorId: string
  authorizationContext: unknown
}

export interface AdministrationAuthorizationInput {
  action: string
  resource: string
  resourceId?: string
  authorizationContext: unknown
}

export interface SubscriptionAuthorizationInput {
  actorType: string
  actorId: string
  authorizationContext: unknown
}

export interface InstrumentationEvent {
  readonly schemaVersion: 1
  readonly adapter: string
  readonly actorType: string | null
  readonly actorId: string | null
  readonly incarnation: string | null
  readonly revision: string | null
  readonly messageId: string | null
  readonly attempt: number
  readonly metrics: readonly MetricSample[]
  readonly name: string
  readonly occurredAt: string
  readonly attributes: DeepReadonly<JsonObject>
}

export interface SolidObjectsConfiguration {
  database: Database
  tableNamePrefix?: string
  pollingIntervalMilliseconds?: number
  idlePollingIntervalMilliseconds?: number
  syncPollingIntervalMilliseconds?: number
  leaseDurationMilliseconds?: number
  leaseRenewalIntervalMilliseconds?: number
  idleDeactivationTimeoutMilliseconds?: number
  maxMailboxLength?: number
  maxPayloadBytes?: number
  maxStateBytes?: number
  warnStateBytes?: number
  maxResultBytes?: number
  maxAttempts?: number
  maxMessagesPerActivationPass?: number
  maxActivationDurationMilliseconds?: number
  claimScanLimit?: number
  retryDelayMilliseconds?: (attempt: number) => number
  processHeartbeatIntervalMilliseconds?: number
  processAliveThresholdMilliseconds?: number
  shutdownTimeoutMilliseconds?: number
  supervisorRestartDelayMilliseconds?: number
  supervisorMaximumRestartDelayMilliseconds?: number
  workerCount?: number
  effectWorkerCount?: number
  broadcastWorkerCount?: number
  reminderSchedulerCount?: number
  retentionIntervalMilliseconds?: number
  deadProcessCleanupIntervalMilliseconds?: number
  messageRetentionMilliseconds?: number
  messageRetentionByActorType?: Readonly<Record<string, number>>
  instanceRetentionByActorType?: Readonly<Record<string, number>>
  processRetentionMilliseconds?: number
  pruneBatchSize?: number
  retainedIdempotencyKeys?: number
  retainedIdempotencyKeysBytes?: number
  logger?: Logger
  authorizeMessage?: (input: AuthorizationInput) => boolean | Promise<boolean>
  authorizeQuery?: (input: AuthorizationInput) => boolean | Promise<boolean>
  authorizeDestroy?: (input: DestroyAuthorizationInput) => boolean | Promise<boolean>
  authorizeAdministration?: (input: AdministrationAuthorizationInput) => boolean | Promise<boolean>
  authorizeSubscription?: (input: SubscriptionAuthorizationInput) => boolean | Promise<boolean>
  instrumentation?: (event: InstrumentationEvent) => void
  broadcast?: (event: BroadcastEvent) => Promise<void>
  wakeUp?: WakeUpSetting
  singleOwner?: boolean
  redriveBatchSize?: number
  redriveBatchPauseMilliseconds?: number
  administrationIdentity?: (
    authorizationContext: AdministrationOptions["authorizationContext"],
  ) => string | null | Promise<string | null>
}

export interface BroadcastEvent {
  readonly actorType: string
  readonly actorId: string
  readonly instanceId: string
  readonly revision: string
  readonly observables: DeepReadonly<JsonObject>
  readonly invalidations?: readonly string[]
}

export interface RuntimeSettings extends Required<
  Omit<SolidObjectsConfiguration, "logger" | "broadcast" | "instrumentation" | "wakeUp">
> {
  logger: Logger
  broadcast?: (event: BroadcastEvent) => Promise<void>
  instrumentation?: (event: InstrumentationEvent) => void
  wakeUp: WakeUpSetting
  authorizationPoliciesConfigured: Readonly<Record<string, boolean>>
}

const consoleLogger: Logger = {
  debug: (entry) => console.debug(entry),
  info: (entry) => console.info(entry),
  warn: (entry) => console.warn(entry),
  error: (entry) => console.error(entry),
}

export function buildSettings(configuration: SolidObjectsConfiguration): RuntimeSettings {
  const settings: RuntimeSettings = {
    database: configuration.database,
    tableNamePrefix: configuration.tableNamePrefix ?? "solid_objects_",
    pollingIntervalMilliseconds: configuration.pollingIntervalMilliseconds ?? 100,
    idlePollingIntervalMilliseconds: configuration.idlePollingIntervalMilliseconds ?? 1_000,
    syncPollingIntervalMilliseconds: configuration.syncPollingIntervalMilliseconds ?? 50,
    leaseDurationMilliseconds: configuration.leaseDurationMilliseconds ?? 30_000,
    leaseRenewalIntervalMilliseconds: configuration.leaseRenewalIntervalMilliseconds ?? 10_000,
    idleDeactivationTimeoutMilliseconds:
      configuration.idleDeactivationTimeoutMilliseconds ?? 30_000,
    maxMailboxLength: configuration.maxMailboxLength ?? 10_000,
    maxPayloadBytes: configuration.maxPayloadBytes ?? 1_048_576,
    maxStateBytes: configuration.maxStateBytes ?? 5_242_880,
    warnStateBytes: configuration.warnStateBytes ?? 131_072,
    maxResultBytes: configuration.maxResultBytes ?? 1_048_576,
    maxAttempts: configuration.maxAttempts ?? 5,
    maxMessagesPerActivationPass: configuration.maxMessagesPerActivationPass ?? 50,
    maxActivationDurationMilliseconds: configuration.maxActivationDurationMilliseconds ?? 5_000,
    claimScanLimit: configuration.claimScanLimit ?? 100,
    retryDelayMilliseconds:
      configuration.retryDelayMilliseconds ??
      ((attempt) => Math.min(2 ** (attempt - 1), 60) * 1_000),
    processHeartbeatIntervalMilliseconds:
      configuration.processHeartbeatIntervalMilliseconds ?? 15_000,
    processAliveThresholdMilliseconds: configuration.processAliveThresholdMilliseconds ?? 60_000,
    shutdownTimeoutMilliseconds: configuration.shutdownTimeoutMilliseconds ?? 15_000,
    supervisorRestartDelayMilliseconds: configuration.supervisorRestartDelayMilliseconds ?? 100,
    supervisorMaximumRestartDelayMilliseconds:
      configuration.supervisorMaximumRestartDelayMilliseconds ?? 10_000,
    workerCount: configuration.workerCount ?? 1,
    effectWorkerCount: configuration.effectWorkerCount ?? 1,
    broadcastWorkerCount: configuration.broadcastWorkerCount ?? 1,
    reminderSchedulerCount: configuration.reminderSchedulerCount ?? 1,
    retentionIntervalMilliseconds: configuration.retentionIntervalMilliseconds ?? 3_600_000,
    deadProcessCleanupIntervalMilliseconds:
      configuration.deadProcessCleanupIntervalMilliseconds ?? 60_000,
    messageRetentionMilliseconds: configuration.messageRetentionMilliseconds ?? 30 * 86_400_000,
    messageRetentionByActorType: Object.freeze({
      ...(configuration.messageRetentionByActorType ?? {}),
    }),
    instanceRetentionByActorType: Object.freeze({
      ...(configuration.instanceRetentionByActorType ?? {}),
    }),
    processRetentionMilliseconds: configuration.processRetentionMilliseconds ?? 7 * 86_400_000,
    pruneBatchSize: configuration.pruneBatchSize ?? 1_000,
    retainedIdempotencyKeys: configuration.retainedIdempotencyKeys ?? 64,
    retainedIdempotencyKeysBytes: configuration.retainedIdempotencyKeysBytes ?? 16_384,
    redriveBatchSize: configuration.redriveBatchSize ?? 100,
    redriveBatchPauseMilliseconds: configuration.redriveBatchPauseMilliseconds ?? 50,
    administrationIdentity:
      configuration.administrationIdentity ??
      ((authorizationContext) =>
        authorizationContext === undefined || authorizationContext === null
          ? null
          : String(authorizationContext)),
    logger: configuration.logger ?? consoleLogger,
    wakeUp: configuration.wakeUp ?? "automatic",
    singleOwner: configuration.singleOwner ?? false,
    authorizeMessage: configuration.authorizeMessage ?? (() => false),
    authorizeQuery: configuration.authorizeQuery ?? (() => false),
    authorizeDestroy: configuration.authorizeDestroy ?? (() => false),
    authorizeAdministration: configuration.authorizeAdministration ?? (() => false),
    authorizeSubscription: configuration.authorizeSubscription ?? (() => false),
    authorizationPoliciesConfigured: Object.freeze({
      authorizeMessage: configuration.authorizeMessage !== undefined,
      authorizeQuery: configuration.authorizeQuery !== undefined,
      authorizeDestroy: configuration.authorizeDestroy !== undefined,
      authorizeAdministration: configuration.authorizeAdministration !== undefined,
      authorizeSubscription: configuration.authorizeSubscription !== undefined,
    }),
  }

  if (configuration.broadcast !== undefined) settings.broadcast = configuration.broadcast
  if (configuration.instrumentation !== undefined) {
    settings.instrumentation = configuration.instrumentation
  }
  validateSettings(settings)
  return settings
}

export interface ComponentRegistration {
  count: number
  factory(): LongRunningComponent
}

export function validateComponent(component: LongRunningComponent): void {
  for (const name of ["run", "requestShutdown", "stopped", "stop"] as const) {
    if (typeof component[name] !== "function") {
      throw new InvalidActor(`a registered component must implement ${name}`)
    }
  }
}

function validateWakeUp(setting: WakeUpSetting): void {
  if (typeof setting !== "string") return validateWakeUpAdapter(setting)
  if (wakeUpNames.includes(setting)) return

  throw new TypeError(
    `unknown wakeUp ${JSON.stringify(setting)}, expected one of ${WAKE_UP_NAMES.join(", ")} or an adapter`,
  )
}

function validateWakeUpAdapter(adapter: WakeUpAdapter): void {
  for (const name of ["watch", "notify", "close"] as const) {
    if (typeof adapter[name] === "function") continue

    throw new TypeError(`wakeUp must implement ${name}`)
  }
}

function validateSingleOwner(settings: RuntimeSettings): void {
  if (typeof settings.singleOwner !== "boolean") {
    throw new TypeError("singleOwner must be a boolean")
  }
  if (!settings.singleOwner) return
  if (settings.database.family !== "sqlite") {
    throw new TypeError(
      `singleOwner needs a SQLite database, and this database is ${settings.database.family}`,
    )
  }
  if (typeof settings.wakeUp !== "string") {
    throw new TypeError("singleOwner needs in-process wake-ups, and wakeUp is an adapter")
  }
  if (settings.wakeUp === "automatic" || settings.wakeUp === "in_process") return

  throw new TypeError(
    `singleOwner needs in-process wake-ups, and wakeUp is ${JSON.stringify(settings.wakeUp)}`,
  )
}

function validateSettings(settings: RuntimeSettings): void {
  validateWakeUp(settings.wakeUp)
  validateSingleOwner(settings)
  if (!/^[a-z][a-z0-9_]*$/.test(settings.tableNamePrefix)) {
    throw new TypeError("tableNamePrefix must contain lowercase letters, digits, and underscores")
  }

  const positive: Record<string, number> = {
    pollingIntervalMilliseconds: settings.pollingIntervalMilliseconds,
    idlePollingIntervalMilliseconds: settings.idlePollingIntervalMilliseconds,
    syncPollingIntervalMilliseconds: settings.syncPollingIntervalMilliseconds,
    leaseDurationMilliseconds: settings.leaseDurationMilliseconds,
    leaseRenewalIntervalMilliseconds: settings.leaseRenewalIntervalMilliseconds,
    maxMailboxLength: settings.maxMailboxLength,
    maxPayloadBytes: settings.maxPayloadBytes,
    maxStateBytes: settings.maxStateBytes,
    warnStateBytes: settings.warnStateBytes,
    maxResultBytes: settings.maxResultBytes,
    maxAttempts: settings.maxAttempts,
    maxActivationDurationMilliseconds: settings.maxActivationDurationMilliseconds,
    processHeartbeatIntervalMilliseconds: settings.processHeartbeatIntervalMilliseconds,
    processAliveThresholdMilliseconds: settings.processAliveThresholdMilliseconds,
    shutdownTimeoutMilliseconds: settings.shutdownTimeoutMilliseconds,
    supervisorRestartDelayMilliseconds: settings.supervisorRestartDelayMilliseconds,
    supervisorMaximumRestartDelayMilliseconds: settings.supervisorMaximumRestartDelayMilliseconds,
    messageRetentionMilliseconds: settings.messageRetentionMilliseconds,
    processRetentionMilliseconds: settings.processRetentionMilliseconds,
  }
  for (const name of ["maxMessagesPerActivationPass", "claimScanLimit"] as const) {
    if (!Number.isSafeInteger(settings[name]) || settings[name] < 1) {
      throw new TypeError(`${name} must be a positive safe integer`)
    }
  }
  for (const [name, value] of Object.entries(positive)) {
    if (!Number.isFinite(value) || value <= 0) throw new TypeError(`${name} must be positive`)
  }

  if (settings.leaseDurationMilliseconds <= settings.leaseRenewalIntervalMilliseconds) {
    throw new TypeError("leaseDurationMilliseconds must exceed leaseRenewalIntervalMilliseconds")
  }
  if (
    !Number.isFinite(settings.idleDeactivationTimeoutMilliseconds) ||
    settings.idleDeactivationTimeoutMilliseconds < 0
  ) {
    throw new TypeError("idleDeactivationTimeoutMilliseconds must be non-negative")
  }
  for (const [name, value] of Object.entries({
    retentionIntervalMilliseconds: settings.retentionIntervalMilliseconds,
    deadProcessCleanupIntervalMilliseconds: settings.deadProcessCleanupIntervalMilliseconds,
  })) {
    if (!Number.isFinite(value) || value < 0) throw new TypeError(`${name} must be non-negative`)
  }
  if (
    settings.supervisorMaximumRestartDelayMilliseconds < settings.supervisorRestartDelayMilliseconds
  ) {
    throw new TypeError(
      "supervisorMaximumRestartDelayMilliseconds must be at least supervisorRestartDelayMilliseconds",
    )
  }

  const roleCounts: Record<string, number> = {
    workerCount: settings.workerCount,
    effectWorkerCount: settings.effectWorkerCount,
    broadcastWorkerCount: settings.broadcastWorkerCount,
    reminderSchedulerCount: settings.reminderSchedulerCount,
  }
  for (const [name, value] of Object.entries(roleCounts)) {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new TypeError(`${name} must be a non-negative integer`)
  }

  if (!Number.isSafeInteger(settings.redriveBatchSize) || settings.redriveBatchSize < 1) {
    throw new TypeError("redriveBatchSize must be a positive safe integer")
  }
  if (
    !Number.isFinite(settings.redriveBatchPauseMilliseconds) ||
    settings.redriveBatchPauseMilliseconds < 0
  ) {
    throw new TypeError("redriveBatchPauseMilliseconds must not be negative")
  }
  if (typeof settings.retryDelayMilliseconds !== "function") {
    throw new TypeError("retryDelayMilliseconds must be a function")
  }
  if (typeof settings.administrationIdentity !== "function") {
    throw new TypeError("administrationIdentity must be a function")
  }
  if (!Number.isSafeInteger(settings.pruneBatchSize) || settings.pruneBatchSize < 1) {
    throw new TypeError("pruneBatchSize must be a positive safe integer")
  }
  if (
    !Number.isSafeInteger(settings.retainedIdempotencyKeys) ||
    settings.retainedIdempotencyKeys < 1
  ) {
    throw new TypeError("retainedIdempotencyKeys must be a positive safe integer")
  }
  if (
    !Number.isSafeInteger(settings.retainedIdempotencyKeysBytes) ||
    settings.retainedIdempotencyKeysBytes < 1
  ) {
    throw new TypeError("retainedIdempotencyKeysBytes must be a positive safe integer")
  }
  validateRetentionOverrides("messageRetentionByActorType", settings.messageRetentionByActorType)
  validateRetentionOverrides("instanceRetentionByActorType", settings.instanceRetentionByActorType)

  const roleCount =
    settings.workerCount +
    settings.effectWorkerCount +
    settings.reminderSchedulerCount +
    (broadcastsEnabled(settings) ? settings.broadcastWorkerCount : 0) +
    (settings.retentionIntervalMilliseconds > 0 ? 1 : 0) +
    (deadProcessCleanupScheduled(settings) ? 1 : 0)
  if (roleCount === 0) throw new TypeError("at least one runtime role must be configured")
}

export function deadProcessCleanupScheduled(settings: RuntimeSettings): boolean {
  if (settings.singleOwner) return false
  return settings.deadProcessCleanupIntervalMilliseconds > 0
}

export function broadcastsEnabled(settings: RuntimeSettings): boolean {
  return (
    settings.broadcast !== undefined ||
    settings.authorizationPoliciesConfigured.authorizeSubscription === true
  )
}

function validateRetentionOverrides(
  name: string,
  overrides: Readonly<Record<string, number>>,
): void {
  for (const [actorType, retention] of Object.entries(overrides)) {
    if (actorType.length === 0) throw new TypeError(`${name} actor types must not be empty`)
    if (!Number.isFinite(retention) || retention <= 0) {
      throw new TypeError(`${name} values must be positive`)
    }
  }
}
