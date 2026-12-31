import { randomUUID } from "./platform/uuid.js"
import { SyncInsideTransaction } from "./errors.js"
import type { SolidObjectsRuntime } from "./runtime.js"
import { withProcessHeartbeat } from "./worker.js"
import { PollingBackoff } from "./polling-backoff.js"
import { DueWait, idleWaitMilliseconds } from "./single-owner.js"
import { yieldToEventLoop } from "./yield-to-event-loop.js"

export class BroadcastWorker {
  readonly processId = randomUUID()
  private registered = false
  private stopping = false
  private readonly pollingBackoff: PollingBackoff
  private readonly dueWait = new DueWait()

  constructor(private readonly runtime: SolidObjectsRuntime) {
    this.pollingBackoff = new PollingBackoff({
      minimumIntervalMilliseconds: runtime.settings.pollingIntervalMilliseconds,
      maximumIntervalMilliseconds: runtime.settings.idlePollingIntervalMilliseconds,
      onChange: (transition) =>
        runtime.emitInstrumentation("polling.interval_changed", {
          role: "broadcasts",
          ...transition,
        }),
    })
  }

  get currentPollingIntervalMilliseconds(): number {
    return this.pollingBackoff.currentIntervalMilliseconds
  }

  async runOnce(): Promise<number> {
    this.assertOutsideDatabaseScope("runOnce")
    if (this.stopping) return 0
    await this.ensureRegistered()
    const broadcast = await this.runtime.repository.claimBroadcast(this.processId)
    if (!broadcast) return 0
    await withProcessHeartbeat({
      runtime: this.runtime,
      processId: this.processId,
      operation: () => this.runtime.executeBroadcast(broadcast),
    })
    return 1
  }

  async runUntilIdle(options: { maxBroadcasts?: number } = {}): Promise<number> {
    this.assertOutsideDatabaseScope("runUntilIdle")
    const maxBroadcasts = options.maxBroadcasts ?? 10_000
    if (!Number.isSafeInteger(maxBroadcasts) || maxBroadcasts < 1) {
      throw new TypeError("maxBroadcasts must be a positive safe integer")
    }
    let processed = 0
    while (!this.stopping && processed < maxBroadcasts) {
      const count = await this.runOnce()
      if (count === 0) break
      processed += count
      await yieldToEventLoop()
    }
    return processed
  }

  async run(signal: AbortSignal): Promise<void> {
    this.assertOutsideDatabaseScope("run")
    await this.ensureRegistered()
    await this.runtime.warnIfPollingIsOnlyCrossProcessWakeUp()
    while (!signal.aborted && !this.stopping) {
      const wakeUp = await this.runtime.watchWakeUp("broadcasts")
      const processed = await this.runOnce()
      if (signal.aborted || this.stopping) break
      if (processed > 0) {
        this.pollingBackoff.reset("work")
        await yieldToEventLoop()
        continue
      }
      const notified = await wakeUp.wait({
        timeoutMilliseconds: await idleWaitMilliseconds({
          settings: this.runtime.settings,
          pollingIntervalMilliseconds: this.pollingBackoff.currentIntervalMilliseconds,
          dueWait: this.dueWait,
          untilDue: () => this.runtime.dueWork.untilBroadcastWork(),
        }),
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
    if (!this.registered) return
    await this.runtime.repository.startDrainingProcess(this.processId)
    await this.runtime.repository.stopProcess(this.processId)
    this.registered = false
  }

  private assertOutsideDatabaseScope(operation: string): void {
    const database = this.runtime.settings.database
    if (database.transactionActive?.() || database.connectionActive?.()) {
      throw new SyncInsideTransaction({ actorType: "broadcast_worker", actorId: "", operation })
    }
  }

  private async ensureRegistered(): Promise<void> {
    if (this.registered && this.runtime.settings.singleOwner) return
    await this.runtime.repository.registerProcess(this.processId, "broadcast_worker")
    this.registered = true
  }
}
