# Correctness and delivery semantics

## Guarantees

- Delivery is ordered per actor identity and at least once.
- Different identities may execute concurrently.
- Sequence allocation and durable enqueue are one transaction.
- An actor reads its own schedule. A read applies the intents staged so far in
  the turn, so it agrees with what the commit will write rather than with what
  the turn began with.
- A reminder can be cancelled. A cancellation commits with the state change that
  decided it, and applies in the order the turn called it. A cancellation cannot
  recall an occurrence the scheduler already turned into a message. It does
  pre-empt one the scheduler claimed but has not yet enqueued, and the scheduler
  treats that as ordinary work rather than a failure.
- Concurrent callers that create the same actor produce one instance row and
  distinct sequences. The mailbox locks that row by its primary key, so MySQL
  does not upgrade a shared lock and the enqueue does not deadlock.
- A retryable failure rolls state and staged intents back and blocks later work.
- A stale activation may finish JavaScript but cannot commit.
  [Prove fencing with two processes](#prove-fencing-with-two-processes) shows
  this with two `runtime.run(signal)` processes on one SQLite file.
- Effects can execute more than once and must deduplicate by their stable id.
- Destruction creates an incarnation boundary; old leases cannot address a
  recreated actor. A caller authorized before destruction receives
  `ActorDestroyed`; an unknown or forged reference remains unauthorized.
- Graceful process shutdown and stale-process cleanup use the same atomic
  ownership release. Claimed messages return to ready membership. The runtime
  unfences the activations. Effect, reminder, and broadcast claims become
  available again. A stale process that drains is recoverable like a stale
  process that runs.
- Permanent operation failure raises `MessageFailed`. The error carries the
  durable message ID and the persisted error details. Actor code text is not the
  public exception contract.
- Operation, lifecycle, observable, and payload callbacks retain their owning
  runtime through async context. Isolated runtimes therefore never fall back to
  a global default while actor-owned code resolves another actor reference.
- Observable outbox rows are claimed in actor revision order. Subscription
  sessions and browser clients reject duplicate or stale revisions within an
  incarnation, while a recreated actor starts a new revision sequence.
- Wake-up notifications happen only after commit and never replace polling,
  except with [`singleOwner`](#single-owner). Workers watch before claiming, so
  an in-process notification between an empty claim and the following wait is
  retained.
- Activation passes are bounded. Yielding changes ready-membership polling
  order only; it neither changes durable message sequence nor makes future work
  due early.
- Idle hydrated actors keep the same renewable lease as their fence. Cache reuse
  never bypasses claim membership or the commit fence. A failed turn restores
  its public fields before reuse. Conditional release cannot clear a newer owner
  or generation.
- Actor setup completes before an attempt begins. A hydration, migration, or
  activation failure restores ready membership, releases its activation fence,
  and restores the attempt count. All three happen in one atomic step. A caller
  that waits receives the setup error.
- `guardApplicationDatabase()` rejects direct application writes during actor
  operations, observable and payload projections, and state migrations. It
  permits only `SELECT` through row-returning methods. Commit actions remain in
  that read-only context and may write only through their supplied fenced
  connection. The guarantee applies only to clients passed through the facade.
- Snapshots hydrate one committed state image and evaluate every inferred getter
  against it. Getter mutation or staged durable work rejects the whole snapshot;
  successful snapshots and their nested JSON values are frozen copies.
- Personalized payloads hydrate committed state separately for every payload
  name and subscriber. Each projection is read-only, size bounded, and fenced
  independently by actor incarnation and revision. One projection that is
  denied, that mutates, or that fails cannot stop its siblings or observable
  delivery. A state change on an actor with payloads creates a revision
  broadcast, even when that actor declares no scalar observables.

## Single owner

With `singleOwner: true`, an idle runtime sends no query, and it still runs all
work when the work arrives or comes due. This guarantee holds only while one
process writes the database.

The guarantee rests on these rules:

- Every write that adds work or moves it earlier happens in this process. After
  the commit, the write notifies an in-process signal for each role that must
  react. A host that enqueues with
  `runtime.enqueueInternalMessageInTransaction()` must call
  `runtime.announceInternalMessage()` after its commit, as it must without the
  option. Without that call, the message waits for the next wake-up.
- A role watches the signal before it claims, so it cannot lose a notification
  that arrives during a pass.
- After an empty pass, a role reads the earliest time at which a claim can take
  something. The read uses the same conditions as the claims: the head of each
  mailbox, lease ends, pending effects, broadcasts, and reminders, claims whose
  owners become stale, and recovery timeouts. The role waits until that time,
  or for at most 24 hours.
- A claim writes the row of the claiming worker in the claim transaction. A
  worker that was idle for longer than `processAliveThresholdMilliseconds`
  therefore never holds work under a stale row, and the alive rule protects
  running work as it does without the option.

Fencing and at-least-once delivery do not change. Claims, activation leases,
the commit fence, retries, dead letters, and effect recovery use the same rows
and the same conditions.

The guarantee has these limits:

- One process only. A write from another process, for example a second
  runtime, a script, or a command, does not wake this runtime. That work waits
  for the next local wake-up or due time, for at most 24 hours.
- The start check reads the process rows once. It sees another writer only
  while that writer's row is fresh, and an idle single owner does not refresh
  its row. Two processes that start at the same moment can both pass the
  check. Only an operating system lock, such as SQLite's exclusive locking
  mode, keeps a second process out.
- A due time runs on a Node timer. A long synchronous handler delays the timer,
  as it delays polling. Node timers stop while the computer sleeps. A watch
  sees the jump of the wall clock within 10 seconds and makes every role read
  its due time again, so work that came due during a sleep runs at most about
  10 seconds after the computer wakes.
- When a due time is now or has passed and a claim still finds nothing, for
  example after an actor setup failure, the role retries after 1 ms and then
  doubles the wait up to its polling interval. Stuck work is then retried at
  the polling interval, as it is without the option.

## Prove fencing with two processes

This recipe proves the stale-activation rule on one SQLite file. Two processes
call `runtime.run(signal)` on the same file, as during a deploy overlap or with
more than one worker process. Copy the recipe, put your own actor in place of
`FencedLedger`, and keep the assertions.

Run it from a clone of this repository:

```sh
pnpm install
pnpm run test:fencing
```

The command builds the package and runs
[`examples/fencing/demo.ts`](../examples/fencing/demo.ts). The script asserts
the results and prints them as JSON. The default SQLite CI job runs the same
script in `test/fencing-recipe.test.ts`.

### Steps

1. The script creates a temporary SQLite file and calls `runtime.install()`. It
   sends two messages to one `FencedLedger` actor: `first`, then `second`.
2. The script starts the first process. The process calls `runtime.run(signal)`
   and claims `first`. On attempt 1, the handler waits for a gate file, so the
   turn stays open.
3. The script pauses the first process with `SIGSTOP`. A paused process does
   not renew its lease and does not write its heartbeat. A slow handler is not
   the same, because the runtime renews the lease while the process runs.
4. The script starts the second process, which also calls `runtime.run(signal)`.
   When the lease of the first process expires, the second process claims
   `first` as attempt 2 and `second` as attempt 1. It commits both.
5. The script opens the gate and resumes the first process with `SIGCONT`. The
   handler finishes, but the turn cannot commit. The worker catches
   `LostActivation` and emits `solid_objects.activation.lost`. The lease
   renewal or the commit fence rejects the turn, and both discard its state.
6. The script stops both processes with `SIGTERM` and an `AbortController`. It
   reads the actor state and the two message outcomes, calls `runtime.close()`,
   and deletes the temporary directory.

The script asserts these results:

- The first process emits `solid_objects.activation.lost` once for `first`. It
  completes no message.
- The second process completes both messages.
- The actor state is `entries: ["first", "second"]`, and `writer` is the
  process ID of the second process. A late commit from the first process would
  leave `entries: ["first"]` and its own process ID.
- `first` is `completed` after 2 attempts, and `second` is `completed` after 1
  attempt. Each entry occurs once, so each message applied once.

Each process runs this script. The first argument is the SQLite file:

```typescript
import { createRuntime } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"
import { FencedLedger } from "./ledger.ts"

const databasePath = process.argv[2]
if (!databasePath) throw new TypeError("pass the SQLite file path as the first argument")

const runtime = createRuntime({
  database: sqlite({ path: databasePath }),
  singleOwner: false,
  leaseDurationMilliseconds: 500,
  leaseRenewalIntervalMilliseconds: 100,
  // Local demo only: these callbacks allow every call, so replace them before the app
  // accepts actor IDs from a caller.
  authorizeMessage: () => true,
  authorizeQuery: () => true,
  instrumentation: ({ name, attributes }) => {
    if (process.connected) process.send?.({ name, attributes })
  },
})
runtime.register(FencedLedger)
await runtime.install()

const controller = new AbortController()
process.once("SIGTERM", () => controller.abort())
process.once("disconnect", () => controller.abort())
await runtime.run(controller.signal)
await runtime.close()
if (process.connected) process.disconnect?.()
```

The actor holds attempt 1 of a message that carries a gate path:

```typescript
import { access } from "node:fs/promises"
import { Actor } from "solid-objects"

export class FencedLedger extends Actor {
  static override readonly actorType = "FencedLedger"

  entries: string[] = []
  writer: number | null = null

  async record({ entry, gate }: { entry: string; gate?: string }): Promise<number> {
    if (gate && this.currentMessage?.attempt === 1) await waitForFile(gate)
    this.entries = [...this.entries, entry]
    this.writer = process.pid
    return this.entries.length
  }
}

async function waitForFile(path: string): Promise<void> {
  for (;;) {
    try {
      await access(path)
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
}
```

### Settings

The recipe changes two timing settings. Production values differ: keep the
defaults, or size the lease for your slowest handler and database call.

| Setting                                | Recipe    | Default  | Why                                                                                               |
| -------------------------------------- | --------- | -------- | ------------------------------------------------------------------------------------------------- |
| `singleOwner`                          | `false`   | `false`  | It must stay off. With `singleOwner: true`, the second `run()` fails with `SingleOwnerConflict`.  |
| `leaseDurationMilliseconds`            | `500`     | `30_000` | The second process takes over in less than a second, not after 30 seconds.                        |
| `leaseRenewalIntervalMilliseconds`     | `100`     | `10_000` | It must be shorter than the lease. A stall longer than 400 ms in a live process can end its turn. |
| `processHeartbeatIntervalMilliseconds` | unchanged | `15_000` | The pause is shorter than the alive threshold, so the takeover comes from lease expiry alone.     |
| `processAliveThresholdMilliseconds`    | unchanged | `60_000` | A shorter threshold lets stale-process cleanup release the claim, which is a different path.      |
| `sqlite({ timeoutMilliseconds })`      | unchanged | `5_000`  | The lock check below makes sure that no lock wait comes from the paused process.                  |
| `sqlite({ lockRetryAttempts })`        | unchanged | `10`     | The same lock check makes the default retries sufficient.                                         |

The recipe allows every message and query. Keep the authorization policies of
your application.

A process that stops inside a SQLite write transaction keeps the write lock.
Then no other process can write, and the recipe proves nothing. After each
pause, the script opens the file with `node:sqlite` and runs `BEGIN IMMEDIATE`
with no busy timeout, then `ROLLBACK`. If the lock is held, the script resumes
the process and pauses it again, at most 50 times. It reads the process state
with `ps` to make sure that the pause took effect.

The takeover has no fixed sleep. Each wait for a process event stops after 30
seconds with an error that names the step. A pause retry waits 20 ms before it
pauses again. The whole run stops after 120 seconds. The script stops both
processes and deletes the temporary directory on success, on failure, at the
120-second limit, and on `SIGTERM` or `SIGINT`.

### What the recipe proves

- It proves fencing on SQLite: after a takeover, a process that lost its lease
  cannot commit, and each message applies once.
- It does not prove the same timing on PostgreSQL or MySQL. Those adapters have
  their own lock waits and deadlines.
- It does not prove that external work runs once. The fence protects only the
  Solid Objects commit. See [Limitations and non-goals](#limitations-and-non-goals).
- `SIGSTOP` and `ps` exist on Linux and macOS, not on Windows.

The recipe uses only public behavior: `createRuntime`, `sqlite()`,
`runtime.install()`, `runtime.run(signal)`, `AbortController`,
`runtime.close()`, the `instrumentation` callback, `snapshot()`, and
`outcome()`. The lock check reads the SQLite file directly and uses no
internal Solid Objects interface.

## Limitations and non-goals

- At-least-once execution means actor code may begin more than once. State and
  staged intents from a failed turn roll back, but arbitrary external work does
  not. External systems need stable idempotency keys. A test shows this
  clause: `pnpm run test:at-least-once` crashes an effect worker between
  the sink write and the acknowledgement, restarts it, and shows the sink
  reading 2 with deduplication off. It then shows a guard on the stable
  effect id absorbing the same duplicate, with the sink reading 1. The
  state commit happens exactly once in both runs.
- The activation fence protects the Solid Objects commit. It cannot revoke or
  undo network calls, files, emails, payments, or other external effects.
- One identity processes one write operation at a time. This is the ordering
  guarantee and also the hot-identity throughput limit.
- A commit is scoped to one actor turn. There is no transaction spanning two
  actor identities.
- Processes with incompatible `stateVersion` definitions cannot safely overlap.
  Once newer code persists a state version, older code rejects that actor.
- The application owns HTTP, WebSocket authentication, rendering, process
  placement, capacity, database backups, and database failover.
- Redis and PostgreSQL notifications reduce wake-up latency. They do not
  replace durable polling, and they hold no authoritative state.
- The browser platform has no `AsyncLocalStorage`. Its context store covers
  only the synchronous part of a callback. After the first `await` inside an
  actor operation, the ambient guards (`applicationWritesForbidden()` and the
  inside-transaction check) read as unset. Durable-state fencing, mailbox
  ordering, and the SQLite WASM deadline enforcement do not depend on those
  guards. The guards are best-effort in the browser and exact in Node.
- `snapshotWithIncarnation` identifies a persisted incarnation by `instanceId`.
  Use exact ID equality, with numeric revision comparison only within that ID.
  `createdAtMs` is millisecond creation metadata; destruction and recreation can
  produce equal timestamps and revisions while their IDs differ. Neither a
  timestamp nor a random UUID provides a total incarnation order. Snapshot
  reads alone do not atomically fence an external write; see
  [Snapshot incarnation identity](api.md#snapshot-incarnation-identity).
- Large documents, bulk pipelines, globally placed edge state, and global
  counters are outside the intended workload. Prefer an ordinary row
  transaction when it completely enforces the invariant.
