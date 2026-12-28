import type { ErrorRecord, RejectionRecord } from "./outcome.js"
import type { SolidObjectsRuntime } from "./runtime.js"
import type {
  ActorIdentifier,
  AdministrationOptions,
  DeepReadonly,
  JsonObject,
  MessageStatus,
} from "./types.js"

export interface ReconciliationInstance {
  readonly id: string
  readonly actorType: string
  readonly actorId: string
  readonly stateVersion: number
  readonly revision: string
  readonly status: "active" | "paused"
  readonly createdAt: Date
  readonly updatedAt: Date
}

export interface ReconciliationPage {
  readonly items: readonly ReconciliationInstance[]
  readonly nextCursor: string | null
}

export interface ReconciliationPageOptions extends AdministrationOptions {
  actorType?: string
  cursor?: string
  limit?: number
}

export interface QuietReconciliationOptions extends ReconciliationPageOptions {
  quietForMilliseconds: number
}

export interface ReconciliationStatesOptions extends AdministrationOptions {
  actorType: string
  actorIds: readonly ActorIdentifier[]
}

export interface ReconciliationInstancesOptions extends AdministrationOptions {
  actorType: string
  actorIds: readonly ActorIdentifier[]
}

export interface ReconciliationInstanceSummary {
  readonly stateVersion: number
  readonly revision: string
  readonly status: "active" | "paused"
}

export interface ReconciliationOutcomesOptions extends AdministrationOptions {
  messageIds: readonly string[]
}

export interface ReconciliationOutcome {
  readonly status: MessageStatus
  readonly error: ErrorRecord | undefined
  readonly rejection: RejectionRecord | undefined
  readonly attempts: number
  readonly retriedMessageId: string | null
  readonly deadLetterId: string | null
  readonly idempotencyKey: string | null
  readonly effectId: string | null
}

export interface OrphanedReconciliationOptions extends ReconciliationPageOptions {
  actorType: string
  ownerIds: readonly ActorIdentifier[]
}

export class ReconciliationManager {
  constructor(private readonly runtime: SolidObjectsRuntime) {}

  active(options: ReconciliationPageOptions = {}): Promise<ReconciliationPage> {
    return this.runtime.activeInstances(options)
  }

  paused(options: ReconciliationPageOptions = {}): Promise<ReconciliationPage> {
    return this.runtime.pausedInstances(options)
  }

  withoutPendingWork(options: QuietReconciliationOptions): Promise<ReconciliationPage> {
    return this.runtime.instancesWithoutPendingWork(options)
  }

  statesFor(
    options: ReconciliationStatesOptions,
  ): Promise<DeepReadonly<Record<string, JsonObject>>> {
    return this.runtime.instanceStatesFor(options)
  }

  instancesFor(
    options: ReconciliationInstancesOptions,
  ): Promise<Readonly<Record<string, ReconciliationInstanceSummary>>> {
    return this.runtime.instanceSummariesFor(options)
  }

  outcomesFor(
    options: ReconciliationOutcomesOptions,
  ): Promise<Readonly<Record<string, ReconciliationOutcome>>> {
    return this.runtime.messageOutcomesFor(options)
  }

  orphaned(options: OrphanedReconciliationOptions): Promise<ReconciliationPage> {
    return this.runtime.orphanedInstances(options)
  }
}
