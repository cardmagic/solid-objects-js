import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  Actor,
  IdempotencyConflict,
  NonRetryableError,
  TRANSMIT_EFFECT,
  configure,
  receiveTransmitEnvelope,
  registerTransmit,
  type JsonObject,
  type TransmitEnvelope,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

type CounterArguments = { amount: number }
type AuditLogArguments = { eventName: string }

export class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  increment({ amount }: CounterArguments): number {
    this.count += amount
    this.transmit().increment({ amount })
    return this.count
  }
}

export class ServerCounter extends Actor {
  static override readonly actorType = "Counter"

  count = 0
  applied: number[] = []

  increment({ amount }: CounterArguments): number {
    this.count += amount
    this.applied = [...this.applied, amount]
    return this.count
  }
}

export class AuditLog extends Actor {
  static override readonly actorType = "AuditLog"

  events: string[] = []

  record({ eventName }: AuditLogArguments): number {
    this.events = [...this.events, eventName]
    return this.events.length
  }
}

export class Reporter extends Actor {
  static override readonly actorType = "Reporter"

  report({ eventName }: AuditLogArguments): void {
    this.emit(TRANSMIT_EFFECT, {
      arguments: {
        actorType: "AuditLog",
        actorId: "audit-primary",
        operation: "record",
        arguments: { eventName },
      },
    })
  }
}

export interface CounterState {
  count: number
}

export interface ServerCounterState {
  count: number
  applied: number[]
}

export interface AuditLogState {
  events: string[]
}

export interface DeliveredEnvelope {
  actorType: string
  actorId: string
  operation: string
  arguments: JsonObject
}

export interface TransmitBridgeSummary {
  drainedDelivery: {
    deliverCallsBeforeDrain: number
    localSnapshot: CounterState
    serverSnapshotBeforeDrain: ServerCounterState
    delivered: DeliveredEnvelope[]
    serverSnapshotAfterDrain: ServerCounterState
  }
  offlineBacklog: {
    localSnapshot: CounterState
    serverSnapshotWhileOffline: ServerCounterState
    serverSnapshotAfterReconnect: ServerCounterState
  }
  replay: {
    serverSnapshotAfterReplay: ServerCounterState
    changedReplay: {
      name: string
      message: string
      isIdempotencyConflict: boolean
    }
  }
  ordering: {
    failedDeliveries: number
    serverSnapshot: ServerCounterState
  }
  explicitTarget: {
    delivered: DeliveredEnvelope[]
    serverSnapshot: AuditLogState
  }
  nonRetryable: {
    deliverCalls: number
    deadEffects: number
    actorId: string
    attemptCount: number
    error: { name: string; message: string }
  }
  temporaryStateRemoved: boolean
}

function counterState(snapshot: { readonly count: number }): CounterState {
  return { count: snapshot.count }
}

function serverCounterState(snapshot: {
  readonly count: number
  readonly applied: readonly number[]
}): ServerCounterState {
  return { count: snapshot.count, applied: [...snapshot.applied] }
}

function auditLogState(snapshot: { readonly events: readonly string[] }): AuditLogState {
  return { events: [...snapshot.events] }
}

function envelopeView(envelope: TransmitEnvelope): DeliveredEnvelope {
  return {
    actorType: envelope.actorType,
    actorId: envelope.actorId,
    operation: envelope.operation,
    arguments: envelope.arguments,
  }
}

function incrementAmount(envelope: TransmitEnvelope): unknown {
  return envelope.operation === "increment"
    ? (envelope.arguments as { amount?: unknown }).amount
    : undefined
}

export async function proveTransmitBridge(): Promise<TransmitBridgeSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-transmit-bridge-"))
  const delivered: DeliveredEnvelope[] = []
  let deliverCallCount = 0
  let offline = false
  let orderedFailuresRemaining = 1
  let orderedFailedDeliveries = 0
  let rejectedDeliverCalls = 0
  let replayEnvelope: TransmitEnvelope | undefined

  const local = configure({
    database: sqlite({ path: join(directory, "local.sqlite3") }),
    // A zero retry delay proves the whole flow with runtime.testing.drain() and no sleeps.
    retryDelayMilliseconds: () => 0,
    maxAttempts: 8,
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })
  const server = configure({
    database: sqlite({ path: join(directory, "server.sqlite3") }),
    retryDelayMilliseconds: () => 0,
    maxAttempts: 8,
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })

  const deliver = async (envelope: TransmitEnvelope): Promise<void> => {
    deliverCallCount += 1
    // A permanent server rejection dead-letters the effect instead of retrying it.
    if (envelope.actorId === "rejected") {
      rejectedDeliverCalls += 1
      throw new NonRetryableError("the server answered 422")
    }
    if (offline) throw new Error("offline")
    // Fail the earlier of two queued envelopes once so the later one has a chance to overtake it.
    if (
      envelope.actorId === "ordered" &&
      incrementAmount(envelope) === 4 &&
      orderedFailuresRemaining > 0
    ) {
      orderedFailuresRemaining -= 1
      orderedFailedDeliveries += 1
      throw new Error("network down")
    }
    if (envelope.actorId === "offline" && incrementAmount(envelope) === 3) {
      replayEnvelope = envelope
    }
    delivered.push(envelopeView(envelope))
    // The host authenticates the sender before this call: internal delivery skips
    // authorizeMessage. This example trusts every envelope.
    await receiveTransmitEnvelope({ runtime: server, envelope })
  }

  local.register(Counter)
  local.register(Reporter)
  registerTransmit({ runtime: local, deliver })
  server.register(ServerCounter)
  server.register(AuditLog)

  let summary: Omit<TransmitBridgeSummary, "temporaryStateRemoved"> | undefined
  try {
    await local.install()
    await server.install()

    // 1. this.transmit() stages an effect in the caller's transaction. Nothing reaches the
    // server until the local actors and effects drain.
    const counter = local.ref(Counter, "c1")
    assert.equal(await counter.increment({ amount: 2 }), 2)
    const deliverCallsBeforeDrain = deliverCallCount
    assert.equal(deliverCallsBeforeDrain, 0)
    const drainedLocalSnapshot = counterState(await counter.snapshot())
    assert.deepEqual(drainedLocalSnapshot, { count: 2 })
    const serverSnapshotBeforeDrain = serverCounterState(
      await server.ref(ServerCounter, "c1").snapshot(),
    )
    assert.deepEqual(serverSnapshotBeforeDrain, { count: 0, applied: [] })

    const drainedDeliveryStart = delivered.length
    await local.testing.drain({ roles: ["actors", "effects"] })
    await server.testing.drain({ roles: ["actors"] })
    const drainedDeliveryEnvelopes = delivered.slice(drainedDeliveryStart)
    assert.deepEqual(drainedDeliveryEnvelopes, [
      { actorType: "Counter", actorId: "c1", operation: "increment", arguments: { amount: 2 } },
    ])
    const serverSnapshotAfterDrain = serverCounterState(
      await server.ref(ServerCounter, "c1").snapshot(),
    )
    assert.deepEqual(serverSnapshotAfterDrain, { count: 2, applied: [2] })

    // 2. While delivery is offline, local calls still commit and stage transmits. The
    // backlog drains later in order once delivery is back.
    offline = true
    const offlineCounter = local.ref(Counter, "offline")
    await offlineCounter.increment({ amount: 1 })
    await offlineCounter.increment({ amount: 2 })
    await offlineCounter.increment({ amount: 3 })
    const offlineLocalSnapshot = counterState(await offlineCounter.snapshot())
    assert.deepEqual(offlineLocalSnapshot, { count: 6 })
    await local.testing.drain({ roles: ["actors", "effects"], maxPasses: 5 })
    await server.testing.drain({ roles: ["actors"] })
    const serverSnapshotWhileOffline = serverCounterState(
      await server.ref(ServerCounter, "offline").snapshot(),
    )
    assert.deepEqual(serverSnapshotWhileOffline, { count: 0, applied: [] })

    offline = false
    await local.testing.drain({ roles: ["actors", "effects"], maxPasses: 30 })
    await server.testing.drain({ roles: ["actors"] })
    const serverSnapshotAfterReconnect = serverCounterState(
      await server.ref(ServerCounter, "offline").snapshot(),
    )
    assert.deepEqual(serverSnapshotAfterReconnect, { count: 6, applied: [1, 2, 3] })

    // 3. Replaying the same envelope applies once. Replaying it with changed arguments
    // raises IdempotencyConflict.
    assert.ok(replayEnvelope)
    await receiveTransmitEnvelope({ runtime: server, envelope: replayEnvelope })
    await receiveTransmitEnvelope({ runtime: server, envelope: replayEnvelope })
    await server.testing.drain({ roles: ["actors"] })
    const serverSnapshotAfterReplay = serverCounterState(
      await server.ref(ServerCounter, "offline").snapshot(),
    )
    assert.deepEqual(serverSnapshotAfterReplay, { count: 6, applied: [1, 2, 3] })

    let changedReplayError: unknown
    try {
      await receiveTransmitEnvelope({
        runtime: server,
        envelope: { ...replayEnvelope, arguments: { amount: 99 } },
      })
    } catch (error) {
      changedReplayError = error
    }
    assert.ok(changedReplayError instanceof IdempotencyConflict)
    const changedReplay = {
      name: changedReplayError.name,
      message: changedReplayError.message,
      isIdempotencyConflict: true,
    }

    // 4. An earlier envelope that fails once holds back the later envelope for the same
    // actor, so the server applies them in order.
    const orderedCounter = local.ref(Counter, "ordered")
    await orderedCounter.increment({ amount: 4 })
    await orderedCounter.increment({ amount: 5 })
    await local.testing.drain({ roles: ["actors", "effects"], maxPasses: 20 })
    await server.testing.drain({ roles: ["actors"] })
    assert.equal(orderedFailedDeliveries, 1)
    const orderedServerSnapshot = serverCounterState(
      await server.ref(ServerCounter, "ordered").snapshot(),
    )
    assert.deepEqual(orderedServerSnapshot, { count: 9, applied: [4, 5] })

    // 5. An explicit emit target routes the envelope to another actor than the sender.
    const explicitTargetStart = delivered.length
    await local.ref(Reporter, "reporter-1").report({ eventName: "opened" })
    await local.testing.drain({ roles: ["actors", "effects"] })
    await server.testing.drain({ roles: ["actors"] })
    const explicitTargetEnvelopes = delivered.slice(explicitTargetStart)
    assert.deepEqual(explicitTargetEnvelopes, [
      {
        actorType: "AuditLog",
        actorId: "audit-primary",
        operation: "record",
        arguments: { eventName: "opened" },
      },
    ])
    const explicitTargetSnapshot = auditLogState(
      await server.ref(AuditLog, "audit-primary").snapshot(),
    )
    assert.deepEqual(explicitTargetSnapshot, { events: ["opened"] })

    // 6. A NonRetryableError from deliver dead-letters the effect after one attempt.
    await local.ref(Counter, "rejected").increment({ amount: 1 })
    await local.testing.drain({ roles: ["actors", "effects"], maxPasses: 10 })
    assert.equal(rejectedDeliverCalls, 1)
    const deadEffects = await local.deadLetters.effects.all()
    assert.equal(deadEffects.length, 1)
    const deadEffect = deadEffects[0]
    assert.ok(deadEffect)
    assert.equal(deadEffect.actorType, Counter.actorType)
    assert.equal(deadEffect.actorId, "rejected")
    assert.equal(deadEffect.attemptCount, 1)
    assert.deepEqual(deadEffect.error, {
      name: "NonRetryableError",
      message: "the server answered 422",
    })
    const deadEffectError = {
      name: String(deadEffect.error.name),
      message: String(deadEffect.error.message),
    }

    summary = {
      drainedDelivery: {
        deliverCallsBeforeDrain,
        localSnapshot: drainedLocalSnapshot,
        serverSnapshotBeforeDrain,
        delivered: drainedDeliveryEnvelopes,
        serverSnapshotAfterDrain,
      },
      offlineBacklog: {
        localSnapshot: offlineLocalSnapshot,
        serverSnapshotWhileOffline,
        serverSnapshotAfterReconnect,
      },
      replay: {
        serverSnapshotAfterReplay,
        changedReplay,
      },
      ordering: {
        failedDeliveries: orderedFailedDeliveries,
        serverSnapshot: orderedServerSnapshot,
      },
      explicitTarget: {
        delivered: explicitTargetEnvelopes,
        serverSnapshot: explicitTargetSnapshot,
      },
      nonRetryable: {
        deliverCalls: rejectedDeliverCalls,
        deadEffects: deadEffects.length,
        actorId: deadEffect.actorId,
        attemptCount: deadEffect.attemptCount,
        error: deadEffectError,
      },
    }
  } finally {
    await local.close()
    await server.close()
    await rm(directory, { recursive: true, force: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  return { ...summary, temporaryStateRemoved: true }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  console.log(JSON.stringify(await proveTransmitBridge(), null, 2))
}
