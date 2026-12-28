import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  Actor,
  Unauthorized,
  broadcastInvalidation,
  broadcastValue,
  configure,
  type DeepReadonly,
  type JsonObject,
  type RealtimeConnectionOptions,
  type RealtimeSession,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

// Derive the envelope type from the public `send` callback so the example only
// imports from "solid-objects".
type RealtimeEnvelope = Parameters<RealtimeConnectionOptions<string>["send"]>[0]

export class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  increment(): number {
    this.count += 1
    return this.count
  }

  override observables(): Record<string, unknown> {
    return {
      count: broadcastValue(this.count),
      secret: broadcastInvalidation({ count: this.count, token: "hidden-invalidation-token" }),
    }
  }
}

export interface BroadcastRecord {
  version: 1
  kind: "invalidation"
  actorType: string
  actorId: string
  revision: string
  observables: DeepReadonly<JsonObject>
  invalidations: string[]
}

export interface UnauthorizedErrorRecord {
  name: string
  message: string
}

export interface BroadcastSubscriptionSummary {
  subscribeSnapshot: BroadcastRecord
  envelopesBeforeDrain: number
  drainedAfterFirstIncrement: number
  firstChange: BroadcastRecord
  drainedAfterSecondIncrement: number
  secondChange: BroadcastRecord
  hiddenTokenDelivered: boolean
  drainedAfterUnsubscribe: number
  envelopesAfterUnsubscribe: number
  countAfterUnsubscribe: number
  unauthorizedError: UnauthorizedErrorRecord
  unauthorizedEnvelopes: number
  temporaryStateRemoved: boolean
}

function recordInvalidation(envelope: RealtimeEnvelope): BroadcastRecord {
  assert.ok(envelope.kind === "invalidation", "expected an invalidation envelope")
  return {
    version: envelope.version,
    kind: envelope.kind,
    actorType: envelope.actorType,
    actorId: envelope.actorId,
    revision: envelope.revision,
    observables: envelope.observables,
    invalidations: [...(envelope.invalidations ?? [])],
  }
}

function envelopeAt(envelopes: readonly RealtimeEnvelope[], index: number): RealtimeEnvelope {
  const envelope = envelopes[index]
  assert.ok(envelope, `expected a delivered envelope at index ${index}`)
  return envelope
}

export async function proveBroadcastSubscription(): Promise<BroadcastSubscriptionSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-broadcast-subscription-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    // Local demo only: these callbacks accept every message and query, and reject
    // only the actor ID "private" so the example can show a refused subscription.
    // Replace them before the app accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeSubscription: ({ actorId }) => actorId !== "private",
  })

  const sessions: RealtimeSession[] = []
  let summary: Omit<BroadcastSubscriptionSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    runtime.register(Counter)

    const delivered: RealtimeEnvelope[] = []
    const session = runtime.realtime.connect({
      authorizationContext: "viewer",
      send: (envelope) => {
        delivered.push(envelope)
      },
    })
    sessions.push(session)

    await session.receive({
      version: 1,
      action: "subscribe",
      actorType: Counter.actorType,
      actorId: "a",
    })
    assert.equal(delivered.length, 1)
    const subscribeSnapshot = recordInvalidation(envelopeAt(delivered, 0))
    assert.deepEqual(subscribeSnapshot, {
      version: 1,
      kind: "invalidation",
      actorType: "Counter",
      actorId: "a",
      revision: "0",
      observables: { count: 0 },
      invalidations: ["secret"],
    })

    await Counter.ref("a").increment()
    const envelopesBeforeDrain = delivered.length
    assert.equal(envelopesBeforeDrain, 1)

    const drainedAfterFirstIncrement = await runtime.testing.drain()
    assert.equal(drainedAfterFirstIncrement, 1)
    assert.equal(delivered.length, 2)
    const firstChange = recordInvalidation(envelopeAt(delivered, 1))
    assert.deepEqual(firstChange, {
      version: 1,
      kind: "invalidation",
      actorType: "Counter",
      actorId: "a",
      revision: "1",
      observables: { count: 1 },
      invalidations: ["secret"],
    })

    await Counter.ref("a").increment()
    const drainedAfterSecondIncrement = await runtime.testing.drain()
    assert.equal(drainedAfterSecondIncrement, 1)
    assert.equal(delivered.length, 3)
    const secondChange = recordInvalidation(envelopeAt(delivered, 2))
    assert.deepEqual(secondChange, {
      version: 1,
      kind: "invalidation",
      actorType: "Counter",
      actorId: "a",
      revision: "2",
      observables: { count: 2 },
      invalidations: ["secret"],
    })

    const hiddenTokenDelivered = delivered.some((envelope) =>
      JSON.stringify(envelope).includes("hidden-invalidation-token"),
    )
    assert.equal(hiddenTokenDelivered, false)

    await session.receive({
      version: 1,
      action: "unsubscribe",
      actorType: Counter.actorType,
      actorId: "a",
    })
    const countAfterUnsubscribe = await Counter.ref("a").increment()
    assert.equal(countAfterUnsubscribe, 3)
    const drainedAfterUnsubscribe = await runtime.testing.drain()
    assert.equal(drainedAfterUnsubscribe, 1)
    const envelopesAfterUnsubscribe = delivered.length
    assert.equal(envelopesAfterUnsubscribe, 3)

    const unauthorizedEnvelopes: RealtimeEnvelope[] = []
    const unauthorizedSession = runtime.realtime.connect({
      authorizationContext: "viewer",
      send: (envelope) => {
        unauthorizedEnvelopes.push(envelope)
      },
    })
    sessions.push(unauthorizedSession)
    let unauthorizedError: UnauthorizedErrorRecord | undefined
    try {
      await unauthorizedSession.receive({
        version: 1,
        action: "subscribe",
        actorType: Counter.actorType,
        actorId: "private",
      })
    } catch (error) {
      assert.ok(error instanceof Unauthorized)
      assert.ok(error.message.startsWith("actor subscription is not authorized"))
      assert.match(error.message, /authorizeSubscription/)
      assert.match(error.message, /authorization denies by default/)
      unauthorizedError = { name: error.name, message: error.message }
    }
    assert.ok(unauthorizedError, "expected the private subscription to be rejected")
    assert.deepEqual(unauthorizedError, {
      name: "Unauthorized",
      message:
        "actor subscription is not authorized: authorizeSubscription returned false; authorization denies by default, so set authorizeSubscription in configure()",
    })
    assert.equal(unauthorizedEnvelopes.length, 0)

    summary = {
      subscribeSnapshot,
      envelopesBeforeDrain,
      drainedAfterFirstIncrement,
      firstChange,
      drainedAfterSecondIncrement,
      secondChange,
      hiddenTokenDelivered,
      drainedAfterUnsubscribe,
      envelopesAfterUnsubscribe,
      countAfterUnsubscribe,
      unauthorizedError,
      unauthorizedEnvelopes: unauthorizedEnvelopes.length,
    }
  } finally {
    for (const session of sessions) session.close()
    runtime.realtime.close()
    await runtime.close()
    await rm(directory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  return { ...summary, temporaryStateRemoved: true }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveBroadcastSubscription()
  console.log(JSON.stringify(summary, null, 2))
}
