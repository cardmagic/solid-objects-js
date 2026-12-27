import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Signal } from "signal-polyfill"
import {
  Actor,
  broadcastInvalidation,
  broadcastValue,
  configure,
  type ActorSnapshot,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"
// Type-only import so the example type-checks from source. A published app
// writes `import type { LiveSignal } from "solid-objects/signals"`.
import type { LiveSignal } from "../../src/signals.js"

export class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0
  note = "quiet"

  increment(): number {
    this.count += 1
    return this.count
  }

  annotate({ note }: { note: string }): void {
    this.note = note
  }

  override observables(): Record<string, unknown> {
    return {
      count: broadcastValue(this.count),
      note: broadcastInvalidation(this.note),
    }
  }
}

export class Cart extends Actor {
  static override readonly actorType = "Cart"
  static override readonly payloads = {
    doubled: (actor: Cart) => ({ value: actor.count * 2 }),
  }

  count = 0

  increment(): number {
    this.count += 1
    return this.count
  }

  override observables(): Record<string, unknown> {
    return { count: broadcastValue(this.count) }
  }
}

export interface InactiveErrorRecord {
  name: string
  message: string
}

export interface CounterSnapshotRecord {
  count: number
  note: string
}

export interface LiveSignalsSummary {
  inactiveError: InactiveErrorRecord
  beforeWatch: { countIsUndefined: boolean; subscriptions: number }
  watched: {
    initialCountIsUndefined: boolean
    initialSnapshotIsUndefined: boolean
    count: number | undefined
    noteIsUndefined: boolean
    snapshot: CounterSnapshotRecord | undefined
    subscriptions: number
    entries: number
  }
  sharedReference: { sameCountSignal: boolean; subscriptions: number; entries: number }
  beforeDrain: {
    count: number | undefined
    secondCount: number | undefined
    snapshot: CounterSnapshotRecord | undefined
  }
  afterDrain: {
    count: number | undefined
    secondCount: number | undefined
    snapshot: CounterSnapshotRecord | undefined
  }
  afterAnnotate: {
    count: number | undefined
    noteIsUndefined: boolean
    snapshot: CounterSnapshotRecord | undefined
  }
  payloads: {
    afterWatch: number | undefined
    beforeDrain: number | undefined
    afterDrain: number | undefined
  }
  readOnly: { countSet: string; snapshotSet: string }
  afterLinger: { duringLinger: number; subscriptions: number }
  temporaryStateRemoved: boolean
}

function countValue(signal: LiveSignal<unknown>): number | undefined {
  return signal.get() as number | undefined
}

function counterSnapshot(
  signal: LiveSignal<ActorSnapshot<Counter> | undefined>,
): CounterSnapshotRecord | undefined {
  const snapshot = signal.get()
  if (!snapshot) return undefined
  return { count: snapshot.count, note: snapshot.note }
}

function payloadValue(signal: LiveSignal<unknown>): number | undefined {
  const payload = signal.get() as { value?: number } | undefined
  return payload?.value
}

function signalSet(signal: unknown): string {
  return typeof (signal as { set?: unknown }).set
}

async function eventually(condition: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (condition()) return
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10))
  }
  throw new Error(`timed out waiting for ${description}`)
}

export async function proveLiveSignals(): Promise<LiveSignalsSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-live-signals-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    // Local demo only: these callbacks accept every message, query, and
    // subscription. Replace them before the app accepts callers you do not trust.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeSubscription: () => true,
  })

  const watchers: Array<{
    watcher: InstanceType<typeof Signal.subtle.Watcher>
    signals: LiveSignal<unknown>[]
  }> = []
  let summary: Omit<LiveSignalsSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    runtime.register(Counter)
    runtime.register(Cart)

    // Until the signals module is loaded, ref.live refuses to hand out signals.
    const counter = runtime.ref(Counter, "a")
    let inactiveError: InactiveErrorRecord | undefined
    try {
      void counter.live
    } catch (error) {
      assert.ok(error instanceof Error)
      inactiveError = { name: error.name, message: error.message }
    }
    assert.ok(inactiveError, "expected ref.live to throw before the signals import")
    assert.deepEqual(inactiveError, {
      name: "Error",
      message: 'ref.live is inactive; import "solid-objects/signals" once to enable live signals',
    })

    await counter.increment()

    // Loading the signals module installs the live signals factory. In an app
    // that imports the built package this line is simply:
    //   import "solid-objects/signals"
    //   import { activeLiveSubscriptionCount, configureLiveSignals, liveEntryCount } from "solid-objects/signals"
    // The example loads the source module directly because the repo's source
    // hooks do not map the solid-objects/signals subpath and a fresh checkout
    // has no dist build.
    const { activeLiveSubscriptionCount, configureLiveSignals, liveEntryCount } =
      await import("../../src/signals.js")
    configureLiveSignals({ lingerMilliseconds: 50, retryMilliseconds: 50 })

    const count = counter.live.count!
    const snapshot = counter.live.snapshot
    const note = counter.live.note!
    const beforeWatch = {
      countIsUndefined: count.get() === undefined,
      subscriptions: activeLiveSubscriptionCount(),
    }
    assert.deepEqual(beforeWatch, { countIsUndefined: true, subscriptions: 0 })

    // Watching opens one subscription; the committed count replays into it.
    const counterWatcher = new Signal.subtle.Watcher(() => {})
    watchers.push({ watcher: counterWatcher, signals: [count, snapshot, note] })
    counterWatcher.watch(count as never)
    counterWatcher.watch(snapshot as never)
    counterWatcher.watch(note as never)
    const initialCountIsUndefined = count.get() === undefined
    const initialSnapshotIsUndefined = snapshot.get() === undefined

    await eventually(
      () => countValue(count) === 1 && counterSnapshot(snapshot)?.count === 1,
      "the committed count to replay into the watched signals",
    )
    const watched = {
      initialCountIsUndefined,
      initialSnapshotIsUndefined,
      count: countValue(count),
      noteIsUndefined: note.get() === undefined,
      snapshot: counterSnapshot(snapshot),
      subscriptions: activeLiveSubscriptionCount(),
      entries: liveEntryCount(runtime),
    }
    assert.deepEqual(watched, {
      initialCountIsUndefined: true,
      initialSnapshotIsUndefined: true,
      count: 1,
      noteIsUndefined: true,
      snapshot: { count: 1, note: "quiet" },
      subscriptions: 1,
      entries: 1,
    })

    // A second reference to the same actor shares one canonical entry, one
    // subscription, and one mirror signal.
    const second = runtime.ref(Counter, "a")
    const sameCountSignal = second.live.count === count
    assert.equal(sameCountSignal, true)
    const secondWatcher = new Signal.subtle.Watcher(() => {})
    watchers.push({ watcher: secondWatcher, signals: [second.live.count!] })
    secondWatcher.watch(second.live.count! as never)
    second.live.count!.get()
    await eventually(
      () => countValue(second.live.count!) === 1,
      "the second reference to read the shared count signal",
    )
    const sharedReference = {
      sameCountSignal,
      subscriptions: activeLiveSubscriptionCount(),
      entries: liveEntryCount(runtime),
    }
    assert.deepEqual(sharedReference, { sameCountSignal: true, subscriptions: 1, entries: 1 })

    // A later commit stays invisible to live signals until the broadcast drain
    // publishes it.
    await counter.increment()
    const beforeDrain = {
      count: countValue(count),
      secondCount: countValue(second.live.count!),
      snapshot: counterSnapshot(snapshot),
    }
    assert.deepEqual(beforeDrain, {
      count: 1,
      secondCount: 1,
      snapshot: { count: 1, note: "quiet" },
    })

    await runtime.testing.drain({ roles: ["actors", "broadcasts"] })
    await eventually(
      () =>
        countValue(count) === 2 &&
        countValue(second.live.count!) === 2 &&
        counterSnapshot(snapshot)?.count === 2,
      "the drained broadcast to update the live signals",
    )
    const afterDrain = {
      count: countValue(count),
      secondCount: countValue(second.live.count!),
      snapshot: counterSnapshot(snapshot),
    }
    assert.deepEqual(afterDrain, {
      count: 2,
      secondCount: 2,
      snapshot: { count: 2, note: "quiet" },
    })

    // annotate() changes only the invalidation-only observable: live.snapshot
    // refreshes after the drain while live.note stays undefined.
    await counter.annotate({ note: "loud" })
    assert.deepEqual(counterSnapshot(snapshot), { count: 2, note: "quiet" })
    await runtime.testing.drain({ roles: ["actors", "broadcasts"] })
    await eventually(
      () => counterSnapshot(snapshot)?.note === "loud",
      "the invalidation-only commit to refresh live.snapshot",
    )
    const afterAnnotate = {
      count: countValue(count),
      noteIsUndefined: note.get() === undefined,
      snapshot: counterSnapshot(snapshot),
    }
    assert.deepEqual(afterAnnotate, {
      count: 2,
      noteIsUndefined: true,
      snapshot: { count: 2, note: "loud" },
    })

    // Signals are read-only mirrors: there is no setter a caller could write through.
    const readOnly = { countSet: signalSet(count), snapshotSet: signalSet(snapshot) }
    assert.deepEqual(readOnly, { countSet: "undefined", snapshotSet: "undefined" })
    assert.equal("set" in count, false)

    // A payload signal arrives on the subscription for its own actor and
    // follows a later commit after the broadcast drain.
    const cart = runtime.ref(Cart, "cart")
    await cart.increment()
    await cart.increment()
    const doubled = cart.live.payloads.doubled!
    const cartWatcher = new Signal.subtle.Watcher(() => {})
    watchers.push({ watcher: cartWatcher, signals: [doubled] })
    cartWatcher.watch(doubled as never)
    doubled.get()
    await eventually(() => payloadValue(doubled) === 4, "the doubled payload to replay")
    const payloadAfterWatch = payloadValue(doubled)
    assert.equal(payloadAfterWatch, 4)
    assert.equal(activeLiveSubscriptionCount(), 2)

    await cart.increment()
    const payloadBeforeDrain = payloadValue(doubled)
    assert.equal(payloadBeforeDrain, 4)
    await runtime.testing.drain({ roles: ["actors", "broadcasts"] })
    await eventually(() => payloadValue(doubled) === 6, "the drained payload to update")
    const payloadAfterDrain = payloadValue(doubled)
    assert.equal(payloadAfterDrain, 6)
    assert.equal(activeLiveSubscriptionCount(), 2)

    const payloads = {
      afterWatch: payloadAfterWatch,
      beforeDrain: payloadBeforeDrain,
      afterDrain: payloadAfterDrain,
    }

    // Dropping the last watcher leaves each subscription open through the
    // linger; only after the linger passes do they close.
    for (const { watcher, signals } of watchers) {
      for (const signal of signals) watcher.unwatch(signal as never)
    }
    watchers.length = 0
    const duringLinger = activeLiveSubscriptionCount()
    assert.equal(duringLinger, 2)
    await eventually(
      () => activeLiveSubscriptionCount() === 0,
      "every live subscription to release after the linger",
    )
    const afterLinger = { duringLinger, subscriptions: activeLiveSubscriptionCount() }
    assert.deepEqual(afterLinger, { duringLinger: 2, subscriptions: 0 })

    summary = {
      inactiveError,
      beforeWatch,
      watched,
      sharedReference,
      beforeDrain,
      afterDrain,
      afterAnnotate,
      payloads,
      readOnly,
      afterLinger,
    }
  } finally {
    for (const { watcher, signals } of watchers) {
      for (const signal of signals) watcher.unwatch(signal as never)
    }
    watchers.length = 0
    runtime.realtime.close()
    await runtime.close()
    await rm(directory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  return { ...summary, temporaryStateRemoved: true }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveLiveSignals()
  console.log(JSON.stringify(summary, null, 2))
}
