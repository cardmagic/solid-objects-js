import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  Actor,
  UnknownPayloadBroadcast,
  broadcastValue,
  configure,
  type DeepReadonly,
  type JsonObject,
  type PayloadBroadcasts,
  type RealtimeConnectionOptions,
  type RealtimeSession,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export type CartItem = { sku: string; price: number }

export interface CartViewer {
  userId: string
  role: "admin" | "member"
}

type RealtimeEnvelope = Parameters<RealtimeConnectionOptions<CartViewer>["send"]>[0]

export interface InvalidationRecord {
  version: 1
  kind: "invalidation"
  actorType: string
  actorId: string
  revision: string
  observables: DeepReadonly<JsonObject>
  invalidations: string[]
}

export interface PayloadRecord {
  version: 1
  kind: "payload"
  actorType: string
  actorId: string
  revision: string
  name: string
  payload: unknown
}

export type EnvelopeRecord = InvalidationRecord | PayloadRecord

export interface PayloadFailureRecord {
  payload: string
  errorName: string
}

export interface CartSnapshotSummary {
  alice: CartItem[]
  bob: CartItem[]
  views: number
}

export interface UnknownPayloadErrorRecord {
  name: string
  message: string
}

export interface PersonalizedPayloadsSummary {
  aliceSubscription: EnvelopeRecord[]
  adminSubscription: EnvelopeRecord[]
  bobSubscription: EnvelopeRecord[]
  envelopesBeforeDrain: { alice: number; admin: number; bob: number }
  drainedAfterAdd: number
  aliceAfterDrain: EnvelopeRecord[]
  adminAfterDrain: EnvelopeRecord[]
  bobAfterDrain: EnvelopeRecord[]
  payloadFailures: PayloadFailureRecord[]
  finalSnapshot: CartSnapshotSummary
  unknownPayloadError: UnknownPayloadErrorRecord
  unknownPayloadEnvelopes: number
  temporaryStateRemoved: boolean
}

export class Cart extends Actor {
  static override readonly actorType = "Cart"

  static override readonly payloads = {
    mine: (actor, viewer) => ({
      userId: viewer.userId,
      items: actor.items[viewer.userId] ?? [],
    }),
    adminTotals: (actor) => ({
      total: Object.values(actor.items)
        .flat()
        .reduce((total, item) => total + item.price, 0),
    }),
    mutating: (actor) => {
      actor.views += 1
      return { views: actor.views }
    },
    failing: () => {
      throw new Error("projection exploded")
    },
  } satisfies PayloadBroadcasts<Cart, CartViewer>

  items: Record<string, CartItem[]> = {}
  views = 0

  add({ userId, sku, price }: { userId: string; sku: string; price: number }): void {
    this.items[userId] = [...(this.items[userId] ?? []), { sku, price }]
  }

  override observables(): Record<string, unknown> {
    return { itemCount: broadcastValue(Object.values(this.items).flat().length) }
  }
}

function recordEnvelope(envelope: RealtimeEnvelope): EnvelopeRecord {
  if (envelope.kind === "invalidation") {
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
  return {
    version: envelope.version,
    kind: envelope.kind,
    actorType: envelope.actorType,
    actorId: envelope.actorId,
    revision: envelope.revision,
    name: envelope.name,
    payload: envelope.payload,
  }
}

function itemCopies(items: readonly CartItem[] | undefined): CartItem[] {
  return (items ?? []).map(({ sku, price }) => ({ sku, price }))
}

export async function provePersonalizedPayloads(): Promise<PersonalizedPayloadsSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-personalized-payloads-"))
  const payloadFailures: PayloadFailureRecord[] = []
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    instrumentation: (event) => {
      if (event.name !== "solid_objects.payload_broadcast.failed") return
      payloadFailures.push({
        payload: String(event.attributes.payload),
        errorName: String(event.attributes.errorName),
      })
    },
    // Local demo only: these callbacks allow every message and subscription, and
    // let only the admin role read the adminTotals payload, so the example can
    // show a per-payload authorization decision. A real policy must authorize the
    // payload name for the session's fresh server-side subject before the runtime
    // projects it. Replace these callbacks before the app accepts actor IDs from
    // a caller.
    authorizeMessage: () => true,
    authorizeSubscription: () => true,
    authorizeQuery: (input) => {
      if (input.operation === "adminTotals") {
        assert.deepEqual(input.arguments, {})
        return (input.authorizationContext as CartViewer).role === "admin"
      }
      return true
    },
  })

  const sessions: RealtimeSession[] = []
  let summary: Omit<PersonalizedPayloadsSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    runtime.register(Cart)

    const cart = Cart.ref("shop")
    await cart.add({ userId: "alice", sku: "book", price: 12 })
    await cart.add({ userId: "bob", sku: "pen", price: 3 })

    // Each subscriber receives payloads projected for its own session
    // authorization context. A payload whose authorizeQuery callback returns
    // false is omitted by name, and a mutating or failing payload is omitted
    // without disturbing its siblings or the shared invalidation envelope.
    const aliceEnvelopes: RealtimeEnvelope[] = []
    const alice = runtime.realtime.connect({
      authorizationContext: { userId: "alice", role: "member" } satisfies CartViewer,
      send: (envelope) => {
        aliceEnvelopes.push(envelope)
      },
    })
    sessions.push(alice)
    await alice.receive({
      version: 1,
      action: "subscribe",
      actorType: Cart.actorType,
      actorId: "shop",
      payloads: ["mine", "adminTotals", "mutating", "failing"],
    })
    const aliceSubscription = aliceEnvelopes.map(recordEnvelope)
    assert.deepEqual(aliceSubscription, [
      {
        version: 1,
        kind: "invalidation",
        actorType: "Cart",
        actorId: "shop",
        revision: "2",
        observables: { itemCount: 2 },
        invalidations: [],
      },
      {
        version: 1,
        kind: "payload",
        actorType: "Cart",
        actorId: "shop",
        revision: "2",
        name: "mine",
        payload: { userId: "alice", items: [{ sku: "book", price: 12 }] },
      },
    ])

    const adminEnvelopes: RealtimeEnvelope[] = []
    const admin = runtime.realtime.connect({
      authorizationContext: { userId: "root", role: "admin" } satisfies CartViewer,
      send: (envelope) => {
        adminEnvelopes.push(envelope)
      },
    })
    sessions.push(admin)
    await admin.receive({
      version: 1,
      action: "subscribe",
      actorType: Cart.actorType,
      actorId: "shop",
      payloads: ["mine", "adminTotals"],
    })
    const adminSubscription = adminEnvelopes.map(recordEnvelope)
    assert.deepEqual(adminSubscription, [
      {
        version: 1,
        kind: "invalidation",
        actorType: "Cart",
        actorId: "shop",
        revision: "2",
        observables: { itemCount: 2 },
        invalidations: [],
      },
      {
        version: 1,
        kind: "payload",
        actorType: "Cart",
        actorId: "shop",
        revision: "2",
        name: "mine",
        payload: { userId: "root", items: [] },
      },
      {
        version: 1,
        kind: "payload",
        actorType: "Cart",
        actorId: "shop",
        revision: "2",
        name: "adminTotals",
        payload: { total: 15 },
      },
    ])

    const bobEnvelopes: RealtimeEnvelope[] = []
    const bob = runtime.realtime.connect({
      authorizationContext: { userId: "bob", role: "member" } satisfies CartViewer,
      send: (envelope) => {
        bobEnvelopes.push(envelope)
      },
    })
    sessions.push(bob)
    await bob.receive({
      version: 1,
      action: "subscribe",
      actorType: Cart.actorType,
      actorId: "shop",
      payloads: ["mine"],
    })
    const bobSubscription = bobEnvelopes.map(recordEnvelope)
    assert.deepEqual(bobSubscription, [
      {
        version: 1,
        kind: "invalidation",
        actorType: "Cart",
        actorId: "shop",
        revision: "2",
        observables: { itemCount: 2 },
        invalidations: [],
      },
      {
        version: 1,
        kind: "payload",
        actorType: "Cart",
        actorId: "shop",
        revision: "2",
        name: "mine",
        payload: { userId: "bob", items: [{ sku: "pen", price: 3 }] },
      },
    ])

    // A committed write delivers nothing until the broadcast worker drains.
    await cart.add({ userId: "alice", sku: "mug", price: 8 })
    const envelopesBeforeDrain = {
      alice: aliceEnvelopes.length,
      admin: adminEnvelopes.length,
      bob: bobEnvelopes.length,
    }
    assert.deepEqual(envelopesBeforeDrain, { alice: 2, admin: 3, bob: 2 })

    // The two earlier writes were still waiting in the broadcast outbox, so the
    // drain publishes revisions 1, 2, and 3. Each publish projects the committed
    // state at the current revision, so the revision 3 payloads arrive first and
    // the revision 3 invalidation arrives last; stale envelopes are dropped.
    const drainedAfterAdd = await runtime.testing.drain()
    assert.equal(drainedAfterAdd, 3)

    const aliceAfterDrain = aliceEnvelopes.slice(aliceSubscription.length).map(recordEnvelope)
    assert.deepEqual(aliceAfterDrain, [
      {
        version: 1,
        kind: "payload",
        actorType: "Cart",
        actorId: "shop",
        revision: "3",
        name: "mine",
        payload: {
          userId: "alice",
          items: [
            { sku: "book", price: 12 },
            { sku: "mug", price: 8 },
          ],
        },
      },
      {
        version: 1,
        kind: "invalidation",
        actorType: "Cart",
        actorId: "shop",
        revision: "3",
        observables: { itemCount: 3 },
        invalidations: [],
      },
    ])

    const adminAfterDrain = adminEnvelopes.slice(adminSubscription.length).map(recordEnvelope)
    assert.deepEqual(adminAfterDrain, [
      {
        version: 1,
        kind: "payload",
        actorType: "Cart",
        actorId: "shop",
        revision: "3",
        name: "mine",
        payload: { userId: "root", items: [] },
      },
      {
        version: 1,
        kind: "payload",
        actorType: "Cart",
        actorId: "shop",
        revision: "3",
        name: "adminTotals",
        payload: { total: 23 },
      },
      {
        version: 1,
        kind: "invalidation",
        actorType: "Cart",
        actorId: "shop",
        revision: "3",
        observables: { itemCount: 3 },
        invalidations: [],
      },
    ])

    const bobAfterDrain = bobEnvelopes.slice(bobSubscription.length).map(recordEnvelope)
    assert.deepEqual(bobAfterDrain, [
      {
        version: 1,
        kind: "payload",
        actorType: "Cart",
        actorId: "shop",
        revision: "3",
        name: "mine",
        payload: { userId: "bob", items: [{ sku: "pen", price: 3 }] },
      },
      {
        version: 1,
        kind: "invalidation",
        actorType: "Cart",
        actorId: "shop",
        revision: "3",
        observables: { itemCount: 3 },
        invalidations: [],
      },
    ])

    // Every rejected projection reports the failed event with its payload name
    // and error name, and neither keeps the next projection from running.
    assert.deepEqual(payloadFailures, [
      { payload: "mutating", errorName: "QueryMutatedState" },
      { payload: "failing", errorName: "Error" },
      { payload: "mutating", errorName: "QueryMutatedState" },
      { payload: "failing", errorName: "Error" },
      { payload: "mutating", errorName: "QueryMutatedState" },
      { payload: "failing", errorName: "Error" },
      { payload: "mutating", errorName: "QueryMutatedState" },
      { payload: "failing", errorName: "Error" },
    ])

    // The mutating projection never persisted its increment.
    const snapshot = await cart.snapshot()
    assert.deepEqual(snapshot, {
      items: {
        alice: [
          { sku: "book", price: 12 },
          { sku: "mug", price: 8 },
        ],
        bob: [{ sku: "pen", price: 3 }],
      },
      views: 0,
    })
    const finalSnapshot: CartSnapshotSummary = {
      alice: itemCopies(snapshot.items["alice"]),
      bob: itemCopies(snapshot.items["bob"]),
      views: snapshot.views,
    }

    // A subscribe that names an undeclared payload is rejected and delivers nothing.
    const unknownEnvelopes: RealtimeEnvelope[] = []
    const unknownSession = runtime.realtime.connect({
      authorizationContext: { userId: "alice", role: "member" } satisfies CartViewer,
      send: (envelope) => {
        unknownEnvelopes.push(envelope)
      },
    })
    sessions.push(unknownSession)
    let unknownPayloadError: UnknownPayloadErrorRecord | undefined
    try {
      await unknownSession.receive({
        version: 1,
        action: "subscribe",
        actorType: Cart.actorType,
        actorId: "shop",
        payloads: ["nope"],
      })
    } catch (error) {
      assert.ok(error instanceof UnknownPayloadBroadcast)
      unknownPayloadError = { name: error.name, message: error.message }
    }
    assert.ok(unknownPayloadError, "expected the unknown payload subscription to be rejected")
    assert.deepEqual(unknownPayloadError, {
      name: "UnknownPayloadBroadcast",
      message: 'unknown payload broadcast "nope"',
    })
    assert.equal(unknownEnvelopes.length, 0)

    summary = {
      aliceSubscription,
      adminSubscription,
      bobSubscription,
      envelopesBeforeDrain,
      drainedAfterAdd,
      aliceAfterDrain,
      adminAfterDrain,
      bobAfterDrain,
      payloadFailures,
      finalSnapshot,
      unknownPayloadError,
      unknownPayloadEnvelopes: unknownEnvelopes.length,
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
  const summary = await provePersonalizedPayloads()
  console.log(JSON.stringify(summary, null, 2))
}
