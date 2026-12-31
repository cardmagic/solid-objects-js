import { randomUUID } from "./platform/uuid.js"
import type { Actor } from "./actor.js"
import {
  ActorSetupFailed,
  ApplicationWriteForbidden,
  LostActivation,
  StateMigrationError,
  SyncInsideTransaction,
} from "./errors.js"
import type { ActivationLease, ClaimedTurn } from "./records.js"
import type { SolidObjectsRuntime } from "./runtime.js"
import { PollingBackoff } from "./polling-backoff.js"
import { DueWait, idleWaitMilliseconds } from "./single-owner.js"
import { yieldToEventLoop } from "./yield-to-event-loop.js"

interface CachedActivation {
  actor: Actor
  turn: ClaimedTurn
  lastUsedAt: number
  renewAt: number
}

export class Worker {
  readonly processId = randomUUID()
  private registered = false
  private stopping = false
  private readonly activations = new Map<string, CachedActivation>()
  private readonly pollingBackoff: PollingBackoff
  private readonly dueWait = new DueWait()

  constructor(
    private readonly runtime: SolidObjectsRuntime,
    private readonly options: { setupFailure?: "report" | "throw" } = {},
  ) {
    this.pollingBackoff = new PollingBackoff({
      minimumIntervalMilliseconds: Math.min(
        runtime.settings.pollingIntervalMilliseconds,
        runtime.settings.leaseRenewalIntervalMilliseconds,
      ),
      maximumIntervalMilliseconds: Math.min(
        runtime.settings.idlePollingIntervalMilliseconds,
        runtime.settings.leaseRenewalIntervalMilliseconds,
      ),
      onChange: (transition) =>
        runtime.emitInstrumentation("polling.interval_changed", {
          role: "actors",
          ...transition,
        }),
    })
  }

  get currentPollingIntervalMilliseconds(): number {
    return this.pollingBackoff.currentIntervalMilliseconds
  }

  async runOnce(options: { activationRetention?: "retain" | "release" } = {}): Promise<number> {
    this.assertOutsideDatabaseScope("runOnce")
    try {
      if (this.stopping) return 0
      await this.ensureRegistered()
      await this.maintainCachedActivations()
      let cached: CachedActivation | undefined = await this.claimCachedActivation()
      let turn = cached?.turn ?? (await this.runtime.repository.claim(this.processId))
      if (!turn) return 0
      let processed = 0
      const passStartedAt = performance.now()
      let passExhausted = false
      while (turn) {
        let execution
        try {
          execution = await this.runtime.executeTurn(turn, cached?.actor)
        } catch (error) {
          if (!(error instanceof ActorSetupFailed)) throw error
          await this.releaseFailedSetup(turn)
          if (this.options.setupFailure === "throw") throw error.setupError
          if (!isControlledSetupFailure(error.setupError)) throw error.setupError
          this.reportSetupFailure(turn, error.setupError)
          return processed
        }
        processed += 1
        if (!execution.retainActivation || !execution.actor) {
          await this.releaseActivation({
            turn,
            ...(execution.actor === undefined ? {} : { actor: execution.actor }),
            lifecycle: execution.activated ? "activated" : "unactivated",
          })
          return processed
        }
        const now = performance.now()
        cached = {
          actor: execution.actor,
          turn,
          lastUsedAt: now,
          renewAt:
            cached?.renewAt ??
            passStartedAt + this.runtime.settings.leaseRenewalIntervalMilliseconds,
        }
        this.activations.set(turn.instance.id, cached)
        passExhausted =
          processed >= this.runtime.settings.maxMessagesPerActivationPass ||
          performance.now() - passStartedAt >=
            this.runtime.settings.maxActivationDurationMilliseconds
        if (passExhausted) break
        await this.maintainCachedActivations()
        turn = await this.runtime.repository.claim(this.processId, {
          activation: activationLease(cached.turn),
        })
      }
      if (passExhausted) {
        if (!cached) return processed
        const yielded = await this.runtime.repository.yieldReadyMessages(cached.turn.instance.id)
        if (yielded > 0) {
          this.runtime.emitInstrumentation("activation.yielded", {
            actorType: cached.turn.message.actor_type,
            actorId: cached.turn.message.actor_id,
            processed,
            readyMessages: yielded,
          })
        }
        await this.releaseActivation({
          turn: cached.turn,
          actor: cached.actor,
          lifecycle: "activated",
        })
      }
      return processed
    } finally {
      if (options.activationRetention === "release") await this.releaseCachedActivations()
    }
  }

  async runUntilIdle(options: { maxTurns?: number } = {}): Promise<number> {
    this.assertOutsideDatabaseScope("runUntilIdle")
    const maxTurns = options.maxTurns ?? 10_000
    let processed = 0
    try {
      if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) {
        throw new TypeError("maxTurns must be a positive safe integer")
      }
      while (!this.stopping && processed < maxTurns) {
        const count = await this.runOnce()
        if (count === 0) break
        processed += count
        await yieldToEventLoop()
      }
      return processed
    } finally {
      await this.releaseCachedActivations()
    }
  }

  async run(signal: AbortSignal): Promise<void> {
    this.assertOutsideDatabaseScope("run")
    await this.ensureRegistered()
    await this.runtime.warnIfPollingIsOnlyCrossProcessWakeUp()
    while (!signal.aborted && !this.stopping) {
      const wakeUp = await this.runtime.watchWakeUp("actors")
      const processed = await this.runOnce()
      if (signal.aborted || this.stopping) break
      if (processed > 0) {
        this.pollingBackoff.reset("work")
        await yieldToEventLoop()
        continue
      }
      const notified = await wakeUp.wait({
        timeoutMilliseconds: await this.idleWaitMilliseconds(),
        signal,
      })
      if (notified === false) this.pollingBackoff.recordIdle()
      else this.pollingBackoff.reset("wake_up")
    }
    await this.stop()
  }

  requestShutdown(): void {
    this.stopping = true
  }

  stopped(): boolean {
    return this.stopping
  }

  async stop(): Promise<void> {
    this.assertOutsideDatabaseScope("stop")
    if (this.stopping && !this.registered) return
    this.stopping = true
    if (this.registered) await this.runtime.repository.startDrainingProcess(this.processId)
    await this.releaseCachedActivations()
    if (this.registered) {
      await this.runtime.repository.stopProcess(this.processId)
      this.registered = false
    }
  }

  private assertOutsideDatabaseScope(operation: string): void {
    const database = this.runtime.settings.database
    if (database.transactionActive?.() || database.connectionActive?.()) {
      throw new SyncInsideTransaction({ actorType: "worker", actorId: "", operation })
    }
  }

  private async releaseCachedActivations(): Promise<void> {
    for (const activation of [...this.activations.values()]) {
      await this.releaseActivation({
        turn: activation.turn,
        actor: activation.actor,
        lifecycle: "activated",
      })
    }
  }

  private async idleWaitMilliseconds(): Promise<number> {
    const databaseWait = await idleWaitMilliseconds({
      settings: this.runtime.settings,
      pollingIntervalMilliseconds: this.pollingBackoff.currentIntervalMilliseconds,
      dueWait: this.dueWait,
      untilDue: () => this.runtime.dueWork.untilActorWork({ processId: this.processId }),
    })
    if (!this.runtime.settings.singleOwner) return databaseWait
    return Math.min(databaseWait, this.untilCachedActivationDue())
  }

  private untilCachedActivationDue(): number {
    let earliest = Number.POSITIVE_INFINITY
    for (const activation of this.activations.values()) {
      const deactivateAt =
        activation.lastUsedAt + this.runtime.settings.idleDeactivationTimeoutMilliseconds
      earliest = Math.min(earliest, activation.renewAt, deactivateAt)
    }
    return Math.max(Math.ceil(earliest - performance.now()), 0)
  }

  private async ensureRegistered(): Promise<void> {
    if (this.registered && this.runtime.settings.singleOwner) return
    await this.runtime.repository.registerProcess(this.processId, "worker")
    this.registered = true
  }

  private async claimCachedActivation(): Promise<CachedActivation | undefined> {
    for (const activation of this.activations.values()) {
      const turn = await this.runtime.repository.claim(this.processId, {
        activation: activationLease(activation.turn),
      })
      if (turn) return { ...activation, turn }
    }
    return undefined
  }

  private async maintainCachedActivations(): Promise<void> {
    const now = performance.now()
    for (const activation of [...this.activations.values()]) {
      if (
        now - activation.lastUsedAt >=
        this.runtime.settings.idleDeactivationTimeoutMilliseconds
      ) {
        await this.releaseActivation({
          turn: activation.turn,
          actor: activation.actor,
          lifecycle: "activated",
        })
        continue
      }
      if (now < activation.renewAt) continue
      try {
        await this.runtime.repository.renewActivation(activationLease(activation.turn))
        activation.renewAt = now + this.runtime.settings.leaseRenewalIntervalMilliseconds
      } catch (error) {
        if (!(error instanceof LostActivation)) throw error
        await this.releaseActivation({
          turn: activation.turn,
          actor: activation.actor,
          lifecycle: "activated",
        })
      }
    }
  }

  private async releaseActivation(options: {
    turn: ClaimedTurn
    actor?: Actor
    lifecycle: "activated" | "unactivated"
  }): Promise<void> {
    this.activations.delete(options.turn.instance.id)
    await this.runtime.deactivateActor(options)
  }

  private async releaseFailedSetup(turn: ClaimedTurn): Promise<void> {
    try {
      await this.runtime.repository.releaseFailedTurnSetup(turn)
    } catch (error) {
      if (!(error instanceof LostActivation)) throw error
    }
  }

  private reportSetupFailure(turn: ClaimedTurn, error: unknown): void {
    const errorName = error instanceof Error ? error.name : "Error"
    this.runtime.emitInstrumentation("worker.setup_failed", {
      actorType: turn.message.actor_type,
      actorId: turn.message.actor_id,
      operation: turn.message.operation,
      errorName,
    })
    this.runtime.settings.logger.error({
      event: "solid_objects.worker.setup_failed",
      actorType: turn.message.actor_type,
      actorId: turn.message.actor_id,
      operation: turn.message.operation,
      errorName,
    })
  }
}

function isControlledSetupFailure(error: unknown): boolean {
  return (
    error instanceof StateMigrationError ||
    error instanceof ApplicationWriteForbidden ||
    error instanceof LostActivation
  )
}

function activationLease(turn: ClaimedTurn): ActivationLease {
  return {
    instanceId: turn.instance.id,
    processId: turn.processId,
    activationToken: turn.activationToken,
    activationGeneration: turn.activationGeneration,
  }
}

export function waitFor(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timeout)
      signal?.removeEventListener("abort", finish)
      resolve()
    }
    const timeout = setTimeout(finish, milliseconds)
    signal?.addEventListener("abort", finish, { once: true })
  })
}

export async function withProcessHeartbeat<Result>(options: {
  runtime: SolidObjectsRuntime
  processId: string
  operation: () => Promise<Result>
}): Promise<Result> {
  const { runtime, processId, operation } = options
  const controller = new AbortController()
  let heartbeatError: unknown
  const heartbeat = heartbeatUntilStopped({ runtime, processId, signal: controller.signal }).catch(
    (error: unknown) => {
      heartbeatError = error
    },
  )
  try {
    const result = await operation()
    controller.abort()
    await heartbeat
    if (heartbeatError) throw heartbeatError
    return result
  } finally {
    controller.abort()
    await heartbeat
  }
}

async function heartbeatUntilStopped(options: {
  runtime: SolidObjectsRuntime
  processId: string
  signal: AbortSignal
}): Promise<void> {
  const { runtime, processId, signal } = options
  while (!signal.aborted) {
    await waitFor(runtime.settings.processHeartbeatIntervalMilliseconds, signal)
    if (signal.aborted) return
    try {
      await runtime.repository.heartbeatProcess(processId)
    } catch (error) {
      const attributes = { processId, errorName: error instanceof Error ? error.name : "Error" }
      runtime.settings.logger.warn({
        event: "solid_objects.process.heartbeat_failed",
        ...attributes,
      })
      runtime.emitInstrumentation("process.heartbeat_failed", attributes)
    }
  }
}
