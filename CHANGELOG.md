# Changelog

## Unreleased

- **Breaking:** These reads inside a `runtime.settings.database.transaction(...)`
  or `runtime.settings.database.connection(...)` callback now reject with
  `SyncInsideTransaction` instead of waiting on the database: `snapshot()`,
  `snapshotWithIncarnation()`, `findBy()`, `diagnostics()`,
  `runtime.messageOutcomesFor()`, `runtime.reconciliation.outcomesFor()`,
  `message.status()`, `message.result()`, and `message.outcome()`.
  `message.wait()` and `runtime.wait()` inside a connection callback now reject
  the same way they already did inside a transaction. On SQLite and
  sqlite-wasm the reads used to wait on the access slot the callback held and
  never return; on PostgreSQL and MySQL they used to run on a second pooled
  connection while the callback held its own. Call these reads after the
  transaction or connection callback returns. In browser hosts the guard does
  not apply inside a `database.transaction()` callback, because the adapter
  yields before entering it, and applies inside a `database.connection()`
  callback only before the first `await`, because the turn-scoped context is
  restored as soon as the callback returns a promise (see [browser async
  context](docs/api.md)); never await these reads inside a callback there.
- **Breaking:** Additional public runtime reads and `runtime.doctor.run()` now
  reject with `SyncInsideTransaction` inside a
  `runtime.settings.database.transaction(...)` or
  `runtime.settings.database.connection(...)` callback, matching the reads
  above: `runtime.reconciliation.active()`,
  `runtime.reconciliation.withoutPendingWork()`,
  `runtime.reconciliation.statesFor()`,
  `runtime.reconciliation.instancesFor()`, `runtime.reconciliation.orphaned()`,
  `runtime.deadLetters.all()`, `runtime.deadLetters.effects.all()`,
  `runtime.deadLetters.broadcasts.all()`, `runtime.processes.all()`,
  `runtime.administration.processes()`, `runtime.administrationEvents.all()`,
  `runtime.redrives.find()`, `runtime.redrives.all()`,
  `runtime.reminders.all()`, `runtime.retention.preview()`,
  `runtime.subscriptionSnapshot()`, and `runtime.subscriptionPayloads()`.
  `runtime.realtime.publish()` and a realtime session `subscribe` request now
  reject the same way inside either callback, before delivering envelopes or
  changing an existing subscription. Call these methods after the callback
  returns. Browser hosts have the same limits as the reads above: the guard
  does not apply inside a `database.transaction()` callback and applies inside a
  `database.connection()` callback only before the first `await`.
- **Breaking:** `reference.send(...)` and `reference.send.with(...)` called
  inside an open `runtime.settings.database.transaction(...)` now reject with
  `SyncInsideTransaction` before storing a message, matching direct calls and
  `message.wait()`. On SQLite the send used to wait for the transaction to
  release the database access slot, so awaiting it inside the transaction hung.
  On PostgreSQL and MySQL it used to enqueue on a second pooled connection
  outside the caller's transaction. Call the reference after the transaction
  commits, stage actor-owned work through a commit action, or, for host
  packages, call `runtime.enqueueInternalMessageInTransaction()` inside the
  transaction and `runtime.announceInternalMessage()` after commit.
- **Breaking:** `reference.send(...)` and `reference.send.with(...)` awaited
  inside a `runtime.settings.database.connection(...)` callback now reject with
  `SyncInsideTransaction` before storing a message, matching the guard inside
  `runtime.settings.database.transaction(...)`. On SQLite the send used to wait
  for the database access slot that the callback holds, so awaiting it inside
  the connection callback hung forever. On PostgreSQL and MySQL it used to
  enqueue on a second pooled connection while the callback held its own. Call
  the reference after the connection callback returns. Browser hosts do not get
  this guard: their turn-scoped context is restored as soon as the callback
  returns a promise, before `sendMessage` reaches the check (see [browser async
  context](docs/api.md)), so never await a send inside a connection callback
  there.
- **Breaking:** Direct synchronous actor calls and queries, such as
  `await counter.inc()` on a reference, awaited inside a
  `runtime.settings.database.connection(...)` callback now reject with
  `SyncInsideTransaction` before enqueueing, matching the guard inside
  `runtime.settings.database.transaction(...)`. On SQLite and sqlite-wasm the
  call used to wait for the database access slot that the callback holds, so
  awaiting it inside the connection callback stalled until the invocation
  timeout and then failed with `SyncEnqueueTimeout`. On PostgreSQL and MySQL it
  used to enqueue on a second pooled connection while the callback held its
  own. Call the reference after the connection callback returns. Browser hosts
  do not get this guard: their turn-scoped context is restored as soon as the
  callback returns a promise, before `invoke` reaches the check (see [browser
  async context](docs/api.md)), so never await a direct call inside a
  connection callback there.
- **Breaking:** These public writes and administration mutations now reject
  with `SyncInsideTransaction` inside a
  `runtime.settings.database.transaction(...)` or
  `runtime.settings.database.connection(...)` callback, before asking
  authorization or touching the database: `reference.destroy()`,
  `runtime.destroy()`, `runtime.administration.pause()` and `resume()`,
  `runtime.deadLetters.retry()`, `runtime.deadLetters.effects.retry()`,
  `runtime.deadLetters.broadcasts.retry()`,
  `runtime.deadLetters.effects.redrive()`,
  `runtime.deadLetters.broadcasts.redrive()`, `runtime.redrives.start()`,
  `runtime.redrives.cancel()`, `runtime.redrives.advance()`,
  `runtime.reminders.resume()`, `runtime.retention.prune()`,
  `runtime.processes.cleanup()`, `runtime.cleanupProcesses()`,
  `runtime.install()`, `runtime.enqueueInternalMessage()`, and
  `runtime.testing.reset()`. On SQLite and sqlite-wasm
  these calls used to wait for the database access slot the callback held, so
  awaiting them inside the callback hung. On PostgreSQL and MySQL they used to
  run on a second pooled connection outside the caller's transaction. Call
  them after the callback returns. Browser hosts have the same limits as the
  reads above: the guard does not apply inside a `database.transaction()`
  callback and applies inside a `database.connection()` callback only before
  the first `await`.
- **Breaking:** The manual worker methods and test-helper driver calls now
  reject with `SyncInsideTransaction` inside a
  `runtime.settings.database.transaction(...)` or
  `runtime.settings.database.connection(...)` callback, matching the public
  writes above: `runtime.worker()`, `runtime.effectWorker()`,
  `runtime.broadcastWorker()`, and `runtime.reminderScheduler()` each reject
  `runOnce()`, `runUntilIdle()`, `run(signal)`, and `stop()`, and
  `runtime.testing.drain()` and `runtime.testing.runDueReminders()` reject
  before registering a process or touching the database. On SQLite and
  sqlite-wasm these calls used to wait for the database access slot the callback
  held, so awaiting them inside the callback hung. On PostgreSQL and MySQL they
  used to run on other pooled connections outside the caller's transaction. Call
  them after the callback returns. Browser hosts have the same limits as the
  reads above: the guard does not apply inside a `database.transaction()`
  callback and applies inside a `database.connection()` callback only before
  the first `await`.
- Add schema version 16: a unique index `claimed_instance` on
  `claimed_messages(instance_id)`, matching the `idx_so_claimed_instance` index
  that Ruby creates, so an actor has at most one claimed message at a time.
  Stop every process that runs an older runtime before the first
  `runtime.install()` upgrades the database, because an older runtime rejects a
  schema version newer than it knows. If an existing database has two claimed
  messages for one instance, `runtime.install()` fails with an error that names
  up to 20 duplicate instances and records no version 16; the installer leaves
  the existing claim rows untouched. An operator resolves the duplicates by
  keeping one claim per instance, deleting the extra claim rows, and moving
  those messages back to `ready_messages` or finishing them, then runs
  `runtime.install()` again. The upgrade also fails, without recording version
  16, if an index named `claimed_instance` already exists but is not the
  expected unique index on `(instance_id)`.
- New `solid-objects send` and `solid-objects invoke` CLI commands. `send`
  accepts ACTOR_TYPE ACTOR_ID OPERATION plus optional `--args JSON_OBJECT` and
  `--idempotency-key KEY`, enqueues the operation without running it, and
  prints its message id and status. `invoke` takes the same arguments, runs an
  operation or reads a declared query, and prints its result (`null` when it
  returns no value). Both default `--args` to `{}` and authorize with the CLI
  context `{ source: "cli" }` like `snapshot`.
- New `solid-objects outcome MESSAGE_ID` and `solid-objects outcome ACTOR_TYPE
ACTOR_ID --idempotency-key KEY` CLI commands read one message's outcome as
  JSON with `messageId`, `actorType`, `actorId`, `status`, `result`, `error`,
  `rejection`, and `attempts` (undefined fields as null). The first form takes
  the message id printed by `solid-objects send`; the second looks up a message
  by its actor and idempotency key. Ready, claimed, completed, rejected, and
  dead messages print their outcome and exit 0; unknown and unauthorized
  messages fail with the same not-found error, and a pruned idempotency key
  fails with `MessagePruned`. Both forms authorize with `{ source: "cli" }`.
- New `solid-objects init` command adds a `## Solid Objects` pointer section
  to `AGENTS.md` in the current directory. It creates the file when it is
  missing, appends the section to existing content without changing that
  content, and reports when the pointer is already present. The section names
  the agent guide (`node_modules/solid-objects/docs/agents.md`) and the
  packaged skill (`node_modules/solid-objects/skills/solid-objects/SKILL.md`).
  The command does not load `solid-objects.config.js`, so it works before
  configuration exists.
- New `solid-objects dashboard [--port N]` CLI command serves the existing
  read-only operator dashboard at
  `http://127.0.0.1:PORT/solid-objects/dashboard` without mounting it in an
  application. It listens on `127.0.0.1` only, uses port 4777 by default
  (`--port 0` picks a free port), and prints the dashboard URL once listening.
  `GET /` redirects to `/solid-objects/dashboard`, other paths outside the
  dashboard return 404, and requests whose `Host` header is not
  `127.0.0.1:PORT` or `localhost:PORT` return 403. Dashboard pages and data
  routes authorize through `authorizeAdministration` with the CLI context
  `{ source: "cli" }`; the root redirect, static assets, and error responses
  do not require a policy. Because the dashboard is read-only, mutations
  return 405. Stop it with Ctrl-C.
- The operator dashboard instance detail page now has a Destroy instance
  action. Its form posts to `/instances/:id/destroy` with a required
  confirmation checkbox; a confirmed submit calls `runtime.destroy()` with the
  instance's actor identity and the operator's authorization context, then
  redirects to the instances list. The route authorizes action `destroy` on
  resource `instances` and `runtime.destroy()` still runs `authorizeDestroy`.
  Read-only dashboards hide the form and reject the POST with 405, an
  unconfirmed submit renders the detail page again with status 422 and an
  error, and missing or invalid CSRF tokens answer 403.
- Unknown operation errors from `runtime.sendMessage()` and `runtime.invoke()`
  now name the actor type and list the actor's operations and queries, for
  example `unknown operation "ad" on Counter; available operations: add, reset; available queries: count, double`.
  `runtime.invoke()` keeps the `unknown actor operation` prefix, an empty
  list reads `none`, and `solid-objects send` and `solid-objects invoke` show
  the same messages. Sending the name of a declared query with
  `runtime.sendMessage()` now throws `UnknownOperation` with a message that the
  query is read with `runtime.invoke()` or directly from the reference, for
  example `cannot send query "count" on Counter; queries are read directly, so use runtime.invoke() or reference.count; available operations: add, reset`.
  Calling `runtime.invoke()` on a declared query still reads it, and valid
  operations work unchanged.
- Unknown operation errors from `runtime.enqueueInternalMessage()` and
  `runtime.enqueueInternalMessageInTransaction()` now name the actor type and
  list the actor's operations and queries, for example
  `unknown operation "ad" on Counter; available operations: add, reset; available queries: count, double`.
  Retrying a dead letter whose operation is no longer declared and dispatching
  a reminder whose operation is no longer declared include the same actor type
  and lists after their `unknown dead-letter operation` and
  `unknown reminder operation` prefixes. Valid calls work unchanged.
- `runtime.administration.pause()` and `.resume()` now throw `UnknownInstance`,
  a new `SolidObjectsError` subclass exported from the package root, when the
  actor type and ID match no instance, including a destroyed instance. The
  message still reads `unknown instance <actorType> <actorId>`; a refused
  caller still throws `Unauthorized` first, and no audit row is written.
- `SyncInsideTransaction` messages now read `cannot invoke` instead of
  `cannot synchronously invoke` and name both a Solid Objects database
  transaction and a connection callback, for example
  `cannot invoke Counter("counter").increment inside a Solid Objects database transaction or connection callback`.
  The error name and `details` are unchanged.
- Broadcast workers no longer reclaim a stale processing broadcast that the same
  process already holds. `Repository.claimBroadcast()` now skips a stale
  broadcast whose `claimed_by` is the calling process, so the original claim
  stays valid for that process to complete or fail and the broadcast is not
  claimed twice or charged an extra attempt. Another process can still take
  the stale broadcast over once its owner is no longer alive, and pending
  broadcasts, including a broadcast the same process failed and returned to
  pending, remain claimable.
- The `solid-objects` package no longer ships `dist/contracts/`, the
  development-only activation fence contract module whose JavaScript imports the
  development dependency `zod`. `pnpm run pack:check` and `pnpm run test:package`
  now fail when `dist/contracts` is present or when an emitted JavaScript or
  declaration file imports `zod` or a `zod/...` subpath, including dynamic
  imports and re-exports. The contract module and its property tests remain in
  the repository, and the public API is unchanged.
- Packing the repository with `npm pack` or `pnpm pack` no longer includes the
  local `.wrangler/` state directory that running the Cloudflare example writes
  under `examples/cloudflare/`. `pnpm run test:package` now fails if a packed
  path contains a `.wrangler` directory.
- Documentation only. New tested example: `examples/testing/effect-recovery.ts`
  shows how `requestEffectRecovery()` handles an effect left `processing` by a
  SIGKILLed effect worker: while the dead worker's heartbeat is fresh it
  reports `deferred` through `onStatus`, once the heartbeat is stale it retires
  the effect through `onRecovery` and reports `retired` through `onStatus`,
  and a later check reports `alreadyRetired` without calling `onRecovery`
  again. Run the file with Node.js 24.4 or newer to print the JSON summary;
  `proveEffectRecovery()` can also be imported by a test. No runtime change
  and no new public API.
- Documentation only. New tested example: `examples/testing/ordered-jobs.ts`
  shows that async commands sent to one actor apply in enqueue order: a
  withdraw sent before a deposit runs against the zero balance and ends `dead`
  with `insufficient funds` while the later deposit still completes, and the
  same withdraw sent after a deposit completes. Run the file with Node.js 24.4
  or newer to print the JSON summary; `proveOrderedJobs()` can also be
  imported by a test. No runtime change and no new public API.
- Documentation only. New tested example: `examples/testing/oversell-prevention.ts`
  shows that concurrent buys of one `Inventory` actor never oversell: five
  single-unit buys against stock of three succeed three times and reject the
  rest with `insufficient_stock`, a buy larger than stock rejects and leaves the
  snapshot unchanged, restocking allows a fitting multi-quantity buy while an
  oversized one rejects, and the same guarantee holds for async `send.buy`
  messages. Run the file with Node.js 24.4 or newer to print the JSON summary;
  `proveOversellPrevention()` can also be imported by a test. No runtime change
  and no new public API.
- Documentation only. New tested example: `examples/testing/order-saga-compensation.ts`
  shows an order saga across three actors that communicate only through
  `this.sendTo()`: a paid order reserves stock and becomes `confirmed`, a
  declined payment sends a compensating release that restores stock and ends the
  order `cancelled`, cancelling a confirmed order refunds its payment and then
  releases its unit, an order with no stock left becomes `unavailable` without
  contacting payment, and repeated refunds, releases, or charges for a finished
  order change nothing. Run the file with Node.js 24.4 or newer to print the
  JSON summary; `proveOrderSagaCompensation()` can also be imported by a test.
  No runtime change and no new public API.
- The fencing recipe example (`examples/fencing/demo.ts`) now waits up to 30
  seconds for each process event and stops the whole run after 120 seconds,
  up from 10 and 40, so the proof still passes on a busy host. The
  [correctness page](docs/correctness.md#prove-fencing-with-two-processes)
  states the new bounds. No runtime change and no new public API.

## 1.3.0 - 2026-12-26

- **Breaking:** `runtime.reconciliation.statesFor()`, `instancesFor()`, and
  `orphaned()` now reject an `actorIds` or `ownerIds` list that is not an array
  or holds `null`, `undefined`, an empty string, or another non-identifier
  value. A JavaScript caller could pass `actorIds: [null]` and read the state
  of the actor whose ID was `"null"` (or `"undefined"` for `undefined`), or pass
  `ownerIds: [null]` to `orphaned()` and silently leave the `"null"` actor out
  of the orphan list. Now a non-array throws `TypeError` with the message
  "actorIds must be an array of actor IDs" (or `ownerIds`), and such an element
  throws `TypeError` with the message "actorIds must contain only non-empty
  string or number actor IDs" (or `ownerIds`) before any row is read. Valid
  string IDs, numeric IDs (including `0`), and empty arrays still work as
  before. A caller that passed a non-array list or an invalid element must now
  pass an array of non-empty string or number actor IDs.
- **Breaking:** `idempotencyKey` must now be a string on the Cloudflare runtime.
  The TypeScript options already declared `string`, but a JavaScript caller or
  dynamic config could pass another type: a number was stored as `"5"`, so
  `counter.send.with({ idempotencyKey: 5 }).increment()` and a later
  `counter.send.with({ idempotencyKey: "5" }).increment()` on the same actor
  deduplicated against each other, `{}` matched `"[object Object]"`, and `NaN`
  and `true` were accepted and deduplicated on repeat. Now
  `counter.send.with({ idempotencyKey })` and `counter.with({ idempotencyKey })`
  throw `TypeError` with the message "idempotencyKey must be a string" before
  any message is stored, and `reference.findBy({ idempotencyKey })` throws the
  same error for a non-null, non-undefined non-string value before any message
  is read. A value that cannot cross the Durable Object RPC boundary, such as
  a symbol, fails before this check. `Actor#sendTo()` stages the key in the
  outbox without this check, so a non-null JSON-compatible non-string key such
  as `5`, `true`, or `{}` lets the source turn succeed and is rejected only
  during outbound delivery, which can then be retried or dead-lettered (an
  omitted or `null` key falls back to the outbox ID on delivery); a value the
  outbox cannot serialize, such as `NaN`, a function, or a symbol, fails the
  source turn when it is staged. In `counter.send.with(...)` and
  `counter.with(...)`, `undefined` and `null` still mean no key, and an empty
  string still works. A caller that passed a number or other non-string value
  must pass a string.
- **Breaking:** `idempotencyKey` must now be a string on the SQL runtime. The
  TypeScript options already declared `string`, but a JavaScript caller or
  dynamic config could pass another type: a number was stored as `"5.0"` on
  SQLite, so `counter.send.with({ idempotencyKey: 5 }).increment()` and a later
  `counter.send.with({ idempotencyKey: "5" }).increment()` enqueued two messages
  instead of deduplicating, `NaN` stored `NULL` and silently dropped the key,
  and an object failed with the driver error "unsupported SQLite parameter
  object". Now `counter.send.with({ idempotencyKey })` and
  `counter.with({ idempotencyKey })` throw `TypeError` with the message
  "idempotencyKey must be a string" before any message row is written, and
  `this.sendTo(reference, { idempotencyKey })` fails the turn before writing the
  outbound message. `undefined` and `null` still mean no key, and an empty
  string still works. A caller that passed a number or other non-string value
  must pass a string.
- **Breaking:** `schedule()` now treats a `null` reminder `key` like an omitted
  key and rejects any other value that is not a string or number with
  `TypeError`. In a JavaScript caller or dynamic config, `key: null` used to
  compose the name `increment:null`, so
  `this.schedule({ at }).increment()` followed by
  `this.schedule({ at, key: null }).increment()` stored two reminders instead
  of one. An object, array, or boolean key was converted with `String()`, so
  `key: {}` composed `increment:[object Object]`. Now `null` behaves like an
  omitted key in `schedule()`, `reminder()`, and `unschedule()`, and a non-null
  key that is not a string or number throws `TypeError` with the message
  "reminder key must be a string or number" before the turn stages anything.
  String keys (except `""`, which keeps "reminder key must not be empty") and
  numeric keys such as `0` still work. A caller that relied on `null` or a
  non-string value composing a key must pass a string or number.
- **Breaking:** `schedule()` now rejects an unknown `missed` policy with
  `TypeError`. `missed` only declared the type `"latest" | "all" | "skip"`, so
  a JavaScript caller or dynamic config could pass another value: `"last"` or
  `""` failed later on insert, and `null` silently defaulted to `"latest"`.
  Now `this.schedule({ at, missed })` throws `TypeError` with the message
  "missed reminder policy must be latest, all, or skip" before the turn stages
  anything, so a caller that passed `null` must omit `missed` or pass
  `"latest"`, `"all"`, or `"skip"`. Leaving `missed` undefined still defaults
  to `"latest"`.
- **Breaking:** `runtime.ref()` and `Actor.ref()` now reject `null` and
  `undefined` actor IDs with `InvalidActor`, matching the Ruby runtime's
  rejection of `nil`. `null` used to be converted with `String()` to the actor
  ID `"null"` and `undefined` to `"undefined"`, so
  `runtime.ref(ActorClass, null)` and `ActorClass.ref(undefined)` silently
  addressed shared actors keyed `"null"` and `"undefined"`. Now both throw
  `InvalidActor` with the message "actor ID cannot be empty" on the SQL and
  Cloudflare backends before anything is stored. A caller that passed `null` or
  `undefined` must pass a non-empty string or a number; non-empty strings and
  numeric IDs, including `0`, still return a reference whose `actorId` is the
  string form of the ID.
- **Breaking:** `runtime.ref()` and `Actor.ref()` now reject an empty actor ID
  with `InvalidActor`, matching the Ruby runtime. Passing `""` used to return
  a reference to an actor whose ID was the empty string, so messages, state,
  and reminders were stored under `actor_id = ''` and every caller that passed
  `""` addressed the same actor. Now `runtime.ref(ActorClass, "")` and
  `ActorClass.ref("")` throw `InvalidActor` with the message "actor ID cannot
  be empty" before anything is stored, on both the SQL and Cloudflare backends.
  A caller that passed `""` must pass a non-empty actor ID. Non-empty string
  and numeric IDs still return a reference whose `actorId` is the string form
  of the ID, so `0` reports `"0"`.
- **Breaking:** `solid-objects resume-reminder --run-at` now accepts only an ISO
  8601 date or a date-time with a `Z` or numeric UTC offset. A non-ISO value
  used to be converted with `new Date()`: `Jan 1 2026`, `1/1/2026`, and
  `2020-01-01 00:00:00` were read in local time, `2020-01-01T00:00:00` was read
  in the host's local time zone, and `2026-02-30` rolled over to March 2, so a
  resumed reminder could run at an unintended time. Now a malformed value, an
  impossible date, or a date-time without a timezone throws `TypeError` with
  the message "--run-at must be an ISO date" before any reminder is changed,
  and values such as `2026-01-01`, `2026-01-01T00:00:00Z`, and
  `2026-01-01T00:00:00.000+02:00` still work. A caller that passed a non-ISO
  value or a date-time without a timezone must pass an ISO 8601 date or a
  date-time with `Z` or a numeric offset.
- Add `runtime.administration.pause({ actorType, actorId, authorizationContext })`
  and `.resume(...)`, plus `solid-objects pause-instance ACTOR_TYPE ACTOR_ID` and
  `resume-instance`, to pause or resume an actor instance from the runtime API
  or the shell. Both methods authorize with action `pause` or `resume` on
  resource `instances` with `resourceId` set to the JSON pair
  `[actorType, actorId]`, find the instance by actor type and id, and return
  `{ actorType, actorId, paused, changed }`; an unknown instance throws an
  `Error` naming both. A pause sets `paused` to 1 and a resume sets it to 0,
  bumping `updated_at_ms`, and each change writes one `instance.pause` or
  `instance.resume` row to `solid_objects_administration_events` in the same
  transaction with the instance id as subject and the operator identity from
  `administrationIdentity`. Repeating the call is a no-op with `changed: false`
  and no audit row, and a refused caller throws `Unauthorized` without a write.
  After a resume that changed the row, the runtime wakes the `actors` role so
  queued messages for the resumed actor can run. The CLI prints the returned
  object as JSON with the `{ source: "cli" }` authorization context and lists
  both commands in `--help`.
- Show actor diagnostics on the operator dashboard's instance detail page.
  `GET /instances/:id` now renders a Diagnostics panel with the same data
  `runtime.diagnostics()` returns: the mailbox, claimed, outbox, reminders,
  retries, and recovery failure summaries with their count and oldest age, the
  effects and broadcasts pending and processing breakdown, and the activation
  state, generation, and last completed time. A truncated summary (more rows
  than the diagnostic limit) ends with a trailing `+` (for example `100+`), and
  a missing oldest age or last completed time renders as `none`. The route
  reads diagnostics with the
  request's authorization context: an operator allowed to view instances but
  refused `inspect` on `actor_diagnostics` still gets the instance page with
  "Diagnostics are not authorized" in place of the panel. The panel adds no
  form or action and leaves read-only dashboard modes and mounted dashboards
  unchanged.
- Pause and resume instances from the operator dashboard through the audited
  runtime path. `POST /instances/:id/pause` and `POST /instances/:id/resume`
  now call `runtime.administration.pause()` and `.resume()` with the request's
  authorization context instead of updating the row directly, so each change
  writes one `instance.pause` or `instance.resume` row to
  `solid_objects_administration_events` with the instance id as subject and the
  identity from `administrationIdentity`, and a resume wakes the `actors` role
  so queued messages can run. The existing `pause` and `resume` route policies
  on `instances` still apply, an authorization refusal returns 403 Forbidden, an
  unknown instance returns 404, and repeating a click is a no-op with no audit
  row.
- Add `runtime.administrationEvents.all()` to read the `administration_events`
  audit trail through the public API. The list is newest first and frozen,
  accepts optional `action`, `kind`, `subjectId`, and `limit` filters (`limit`
  defaults to 100 and accepts 1 to 1,000), and parses each row's stored
  `filters` JSON into an object or `null`. Each `AdministrationEvent` carries
  `id`, `action`, `kind`, `subjectId`, `filters`, `actor`, and `occurredAt`. It
  authorizes with `action: "inspect"` and `resource: "administration_events"`,
  rejects an invalid `limit` with `RangeError` ("administration event limit
  must be an integer between 1 and 1000"), and writes nothing.
  `AdministrationEventManager` and its record types are exported for TypeScript
  callers.
- Add `solid-objects redrives [--status running|completed|cancelled]` and
  `solid-objects cancel-redrive ID` to inspect and stop background dead-letter
  redrives over `runtime.redrives`. `redrives` prints the same task list as
  `runtime.redrives.all()` as JSON, optionally filtered by status, and
  `cancel-redrive` prints the resulting task, matching
  `runtime.redrives.cancel()` and its `redrive.cancel` audit row. Both commands
  authorize with the `{ source: "cli" }` authorization context; an unknown
  redrive ID fails with `UnknownRedrive` and a denied caller with `Unauthorized`.
- Add `solid-objects start-redrive effects|broadcasts` (options
  `[--actor-type TYPE] [--failed-after ISO_DATE] [--limit N]`) and
  `solid-objects dead-letters --kind effects|broadcasts` so an operator can
  list the dead effects or broadcasts in a scope and start a background
  dead-letter redrive from the shell without writing a script. `start-redrive`
  calls the same authorized API as `runtime.deadLetters.effects.redrive()` or
  `.broadcasts.redrive()`, prints the new task as JSON matching
  `solid-objects redrives` without its `cancel` method, and writes the
  `redrive.start` audit row; starting the same scope with the same filters
  again returns the running task. `dead-letters --kind` prints the dead effects
  or dead broadcasts currently in that scope, filtered by `--actor-type` and/or
  `--actor-id` when given, and leaves plain `solid-objects dead-letters`
  listing message dead letters. Both commands authorize with the `{ source: "cli" }`
  authorization context; a denied caller fails with `Unauthorized`, an unknown
  kind fails with `TypeError`, and an invalid
  `--limit` fails with `TypeError` ("limit must be a positive safe integer").
  `--failed-after` accepts only an ISO 8601 date or a date-time with a `Z` or
  numeric UTC offset; a malformed value, an impossible date such as
  `2026-02-30`, or a date-time without a timezone fails with `TypeError`
  ("--failed-after must be an ISO date").
- Add an optional `--kind effects|broadcasts` option to
  `solid-objects retry-dead-letter ID` so an operator can retry one dead effect
  or broadcast from the shell. Without `--kind`, the command still retries one
  dead actor message and prints `{ messageId, requestId }`; with `--kind`, it
  calls `runtime.deadLetters.effects.retry()` or `.broadcasts.retry()` with the
  `{ source: "cli" }` authorization context and prints the returned dead-letter
  row as JSON (a dead row comes back with status `pending`). Repeating the
  retry is idempotent. Any other `--kind` value fails with `TypeError`
  ("retry-dead-letter kind must be effects or broadcasts"); with `--kind`, an
  unknown ID fails with `UnknownDeadRow`, and a denied caller fails with
  `Unauthorized`.
- Add `solid-objects audit-events` to print the SQL administration audit trail
  as JSON, matching `runtime.administrationEvents.all()`. It accepts
  `--action ACTION`, `--kind KIND`, `--subject-id ID`, and `--limit N`, so an
  operator can look up one action (for example `dead_letter.retry` or
  `redrive.start`), one kind (such as `effect`, `broadcast`, `message`, or
  `reminder`), or one subject such as a dead-letter or redrive ID, with `--limit`
  between 1 and 1,000 (default 100).
  The list is newest first. The command authorizes with `action: "inspect"`,
  `resource: "administration_events"`, and the `{ source: "cli" }` authorization
  context; an invalid `--limit` fails with the runtime `RangeError` and a
  refused caller fails with `Unauthorized`. It is listed in `--help`, and every
  option also accepts the `--option=value` form.
- Add `solid-objects inspect ACTOR_TYPE ACTOR_ID [--limit N]` to print one
  actor's diagnostics as JSON, matching `runtime.diagnostics()`: incarnation,
  revision, adapter, and bounded mailbox, claimed, outbox, reminder, retry, and
  recovery-failure summaries. The command authorizes with `action: "inspect"`
  and `resource: "actor_diagnostics"` and passes `{ source: "cli" }` as the
  authorization context. `--limit` accepts 1 to 100 and defaults to 100. Write
  `--` before a flag-like argument, for example
  `solid-objects inspect Counter -- --shard`.
- Add `solid-objects reconciliation active`, `quiet`, and `orphaned` to list
  actor instances from the shell, matching `runtime.reconciliation`. `active`
  takes `--actor-type TYPE`, `--cursor CURSOR`, and `--limit N` and prints the
  active instance page as JSON. `quiet` also requires `--quiet-for-ms MS` and
  lists instances with no pending work that have been quiet for at least that
  long. `orphaned ACTOR_TYPE [OWNER_ID ...]` lists instances of that type whose
  actor ID is not one of the owner IDs (omit the owner IDs to list every
  instance of the type) and accepts `--cursor` and `--limit`. Each prints the
  same page shape as the API, including `nextCursor` for paging. The commands
  authorize with the `{ source: "cli" }` authorization context; an unknown view,
  unexpected option, or missing actor type for `orphaned` fails with `TypeError`,
  an invalid limit or missing `--quiet-for-ms` fails with the runtime `TypeError`,
  and a refused caller fails with `Unauthorized`. They are listed in `--help`,
  and every option also accepts the `--option=value` form.
- Add `solid-objects reconciliation outcomes MESSAGE_ID [MESSAGE_ID ...]` and
  `solid-objects reconciliation instances ACTOR_TYPE ACTOR_ID [ACTOR_ID ...]`
  to read message outcomes and instance summaries in one batch from the shell,
  matching `runtime.reconciliation.outcomesFor()` and `instancesFor()`. The
  `outcomes` view prints a map keyed by message ID with the stored outcome for
  each known message (unknown IDs are omitted), and `instances` prints a map
  keyed by actor ID with `stateVersion`, `revision`, and `status` for each known
  instance (unknown IDs are omitted). Both views authorize with the
  `{ source: "cli" }` authorization context; they do not accept `--cursor`,
  `--limit`, or `--actor-type`, a missing message ID or actor ID fails with
  `TypeError`, runtime errors such as a batch over 1,000 IDs or `Unauthorized`
  propagate unchanged, and both are listed in `--help`.
- Actor diagnostics now report claimed messages separately. On the SQL runtime,
  `reference.diagnostics()`, `runtime.diagnostics()`, and `solid-objects inspect`
  return a `claimed` summary with `sampled`, `truncated`, and
  `oldestAgeMilliseconds`, and the Durable Objects host's
  `reference.diagnostics()` returns the same `claimed` summary, so an operator
  can tell messages waiting in the mailbox from messages a worker has claimed.
  `mailbox` still counts ready and claimed messages together.
  `outboxBreakdown` and `activation` remain SQL-only.
- Actor diagnostics on the SQL runtime now report `outboxBreakdown`, which
  splits the combined `outbox` summary into `effects.pending`,
  `effects.processing`, `broadcasts.pending`, and `broadcasts.processing`
  summaries. Each has `sampled`, `truncated`, and `oldestAgeMilliseconds`, so an
  operator can tell effect backpressure from broadcast backpressure and pending
  work from work a worker holds. `outbox` still counts pending and processing
  effects and broadcasts together. The Durable Objects host omits the
  `outboxBreakdown` summary.
- Actor diagnostics on the SQL runtime now report an `activation` object.
  `reference.diagnostics()`, `runtime.diagnostics()`, and `solid-objects inspect`
  return `paused` (whether an operator paused the actor), `active` (whether a
  worker holds an unexpired activation lease), `generation` (the activation
  generation as a decimal string), and `lastCompletedAt` (the UTC ISO 8601
  completion time of the latest completed, rejected, or dead message still
  retained, or null). Message retention can remove older message rows, so
  `lastCompletedAt` becomes null once the last completed message is pruned.
  The Durable Objects host omits the `activation` object.
- `runtime.deadLetters.all()` now accepts optional `actorType` and `actorId`
  filters, so an operator can ask for only the dead letters of one actor type or
  one actor ID. `all({ authorizationContext, actorType: "Order" })` and
  `all({ authorizationContext, actorId: "order-42" })` keep the existing order,
  both filters combine when given, and the filtered list is frozen like the
  unfiltered one. The filters apply after `authorizeAdministration`, so a denied
  caller still receives `Unauthorized`. `DeadLetterListOptions` is exported for
  TypeScript callers, and `all()` with no filters returns the same list as
  before.
- `solid-objects dead-letters` now accepts `--actor-type TYPE` and
  `--actor-id ID` filters, so an operator can list only the dead letters of one
  actor type or one actor ID. Both filters combine when given, the command keeps
  its JSON output and order, and an unknown option or a missing value is refused
  like the other commands. Every long option that takes a value also accepts
  the `--option=value` form, so an option value that begins with `-` can be
  passed, for example `solid-objects dead-letters --actor-id=--shard`. It
  authorizes with `action: "inspect"`, `resource: "dead_letters"`, and the
  `{ source: "cli" }` authorization context.
- `runtime.deadLetters.effects.all()` and `.broadcasts.all()` now accept optional
  `actorType` and `actorId` filters, so an operator can list only the dead
  effects or broadcasts of one actor type or one actor ID.
  `all({ authorizationContext, actorType: "Order" })` and
  `all({ authorizationContext, actorId: "order-42" })` keep the existing order,
  both filters combine when given, and a filter that matches nothing returns an
  empty frozen list. The filters apply after `authorizeAdministration`, so a
  denied caller still receives `Unauthorized`. `DeadRowListOptions` is exported
  for TypeScript callers, and `all()` with no filters returns the same list as
  before. `solid-objects dead-letters --kind effects|broadcasts` accepts the same
  `--actor-type TYPE` and `--actor-id ID` filters, keeps its JSON output and
  order, and every long option still accepts the `--option=value` form, for
  example `solid-objects dead-letters --kind effects --actor-id=--shard`.
- `runtime.reminders.all()` and `solid-objects reminders` now accept an optional
  actor ID filter, so an operator can list only the reminders of one actor.
  `runtime.reminders.all({ authorizationContext, actorId: "order-42" })` matches
  across actor types and combines with the existing actor type and status
  filters, cursor, and limit; `solid-objects reminders --actor-id order-42`
  takes the same filter alongside `--actor-type` and `--status`. The CLI keeps
  its JSON output and order, refuses an unknown option or a missing value like
  the other commands, and also accepts the `--option=value` form for a flag-like
  ID, for example `solid-objects reminders --actor-id=--shard`. The filter
  applies after `authorizeAdministration`, so a denied caller still receives
  `Unauthorized`, and `all()` with no filter returns the same list as before.
- Retry dead effects and broadcasts from the operator dashboard. `/effects` and
  `/broadcasts` now show an Actions column with a Retry form on dead rows, and
  `POST /effects/:id/retry` or `POST /broadcasts/:id/retry` revives the row as
  pending and redirects back to the list with its query string. Read-only
  dashboards hide the form and refuse the POST. An unknown row returns 404
  (`UnknownDeadRow`); an authorization refusal returns 403 Forbidden, and any
  other runtime refusal renders the list again with status 422 and the error. A
  valid retry writes one `dead_letter.retry` administration event with the
  effect or broadcast kind, matching the CLI and runtime API.
- Resume a paused reminder from the operator dashboard. `/reminders` now shows
  an Actions column with a Resume form on paused rows, and
  `POST /reminders/:id/resume` calls `runtime.reminders.resume()` with the
  request's authorization context before redirecting back to the list. Read-only
  dashboards hide the form and refuse the POST. If the runtime refuses the
  resume, the reminders list renders again with status 422 and the error.
- Filter the operator dashboard Reminders page by actor type and actor ID.
  `/reminders` now shows Actor and Actor ID columns and a GET form with Actor
  type and Actor ID inputs next to the status select, matching
  `solid-objects reminders --actor-type/--actor-id`: the exact actor filters
  combine with status, keep their filled-in values, and carry through pagination
  links and the Resume form so a resumed reminder redirects back to the same
  filtered list. The count reflects the filters, and read-only dashboards show
  the same filters and columns.
- Filter the operator dashboard Dead letters page by actor type and actor ID.
  `/dead-letters` now shows a GET form with Actor type and Actor ID inputs above
  the table, matching `solid-objects dead-letters --actor-type/--actor-id`: the
  exact actor filters apply alone or together, keep their filled-in values, and
  carry through pagination links. The count reflects the filters, rows stay
  ordered by newest first with the same page size of 25 (at most 200), and the
  unfiltered page is unchanged. Read-only dashboards show the same filter form.
- Filter the operator dashboard Effects and Broadcasts pages by actor type and
  exact actor ID. `/effects` and `/broadcasts` now show a GET form with Actor
  type and Actor ID inputs next to the status select, matching
  `solid-objects dead-letters --kind effects|broadcasts --actor-type/--actor-id`:
  the exact actor filters combine with status, keep their filled-in values, and
  carry through pagination links and the Retry redirect. The Effects list also
  shows Actor and Actor ID columns for each effect's owning instance, matching
  the Reminders and Dead letters lists. The count reflects the filters,
  unfiltered rows keep the same newest-first order and page size, and read-only
  dashboards show the same filters and columns while hiding Retry.
- Filter the operator dashboard Mailbox page by actor type and exact actor ID.
  `/mailbox` now shows an Actor column before Actor ID and adds Actor type and
  Actor ID inputs to the membership filter form: the exact actor filters combine
  with Ready/Claimed membership, keep their filled-in values, and carry through
  pagination links. The count reflects the filters; rows keep the same order and
  page size of 25 (at most 200), and blank filter values are ignored. Read-only
  dashboards show the same filters and columns.
- Resuming a paused reminder now writes one `reminder.resume` row to
  `solid_objects_administration_events` on the SQL runtime, with the reminder id
  as the subject and the operator identity from `administrationIdentity`.
  `runtime.reminders.resume()`, `solid-objects resume-reminder`, and the
  dashboard Resume action share the row, written in the same transaction as the
  move back to `scheduled`; a repeated resume, a refused caller, an unknown or
  completed reminder, or an invalid `runAt` writes nothing.
- Add a read-only Audit events page to the operator dashboard. The navigation
  now includes an Audit events tab, and `/audit-events` lists the same
  newest-first rows as `runtime.administrationEvents.all()` with Time, Action,
  Kind, Subject, Actor, and Filters columns. A GET form filters by `action`,
  `kind`, `subject_id`, and `limit` and keeps the submitted values. The route
  declares `action: "index"` on `administration_events`, and the runtime list
  requires `action: "inspect"` on the same resource with the request's
  authorization context. A `limit` that is not an integer from 1 to 1000 renders
  the page with status 422 and the runtime `RangeError` message. Authorized
  read-only dashboards serve the page. In `public-read-only` mode the route
  check is skipped, but the runtime list authorization still runs, so a policy
  that denies administration checks returns 403.
- Add a read-only Redrives page to the operator dashboard. The navigation now
  includes a Redrives tab, and `/redrives` lists the same newest-first tasks as
  `runtime.redrives.all()` with ID, Kind, Status, Moved, Remaining, Filters,
  Started, and Finished columns. A GET form filters by `status` (`running`,
  `completed`, or `cancelled`) and keeps the submitted value. Any other status
  renders the page with status 422 and the CLI's `TypeError` message without
  calling the runtime list. The route declares `action: "index"` on `redrives`,
  and the runtime list requires `action: "inspect"` on the same resource with
  the request's authorization context. Authorized read-only dashboards serve
  the page, and the page has no start or cancel controls.
- Add a read-only Reconciliation page to the operator dashboard. The navigation
  now includes a Reconciliation tab, and `/reconciliation` lists the same rows as
  `runtime.reconciliation.active()` with Instance, Actor type, Actor ID, State
  version, Revision, Status, Created, and Updated columns; the actor type links
  to the instance detail page. A GET form filters by `view` (`active` or
  `quiet`, defaulting to `active`), `actor_type`, and `quiet_for_ms` and keeps
  the submitted values; the quiet view calls
  `runtime.reconciliation.withoutPendingWork()` with `quiet_for_ms` defaulting
  to `0`. `limit` and `cursor` page through either view and the Next link keeps
  the current filters. An unknown view renders the page with status 422 without
  calling the runtime, and a limit or quiet time the runtime rejects renders the
  page with status 422 and the runtime `TypeError` message. The route declares
  `action: "index"` on `instances`; the runtime read requires `active` or
  `withoutPendingWork` on `instances` with the request's authorization context,
  and `Unauthorized` still returns 403. Authorized read-only dashboards serve
  the page, and the page has no write controls.
- Add a read-only Doctor page to the operator dashboard. The navigation now
  includes a Doctor tab, and `/doctor` runs
  `runtime.doctor.run({ roundTrip: "skip" })` and shows an overall Healthy or
  Unhealthy result plus one row per check with Check, Status, Message, and
  Details columns; `details` is rendered as escaped JSON when present, and every
  value is escaped. The route declares `action: "doctor"` on `runtime`, the same
  policy the doctor's authorization check probes, and a refused caller returns
  403 Forbidden. The page still renders when the database schema is missing or
  incomplete, showing the failed schema check instead of a server error. Opening
  the page never writes probe instance or process rows, and the page has no
  forms or write controls. Authorized read-only dashboards
  serve the page; in `public-read-only` mode the route policy is skipped like
  the other read pages.
- Add a repository-root Agent Skill at `skills/solid-objects/SKILL.md` and
  Claude Code plugin manifests at `.claude-plugin/plugin.json` and
  `.claude-plugin/marketplace.json`. The skill covers when Solid Objects fits,
  requirements, install, deny-by-default authorization, same-transaction commit
  actions, at-least-once effects, the background runtime process, crash
  recovery, verification, and limits, with relative links to the repository
  documentation.
- The published npm package now includes the Agent Skill and Claude Code plugin
  manifests. `package.json` `files` now lists `skills` and `.claude-plugin`, so
  `npm install solid-objects` ships `skills/solid-objects/SKILL.md`,
  `.claude-plugin/plugin.json`, and `.claude-plugin/marketplace.json`, and the
  skill's relative links to `docs/` and `README.md` resolve inside the installed
  package.
- Add a read-only `backlog` check to `runtime.doctor.run()` and
  `solid-objects doctor`. It reports counts of dead actor messages
  (`dead_letters`), dead effects, dead broadcasts, paused reminders, and running
  redrives in `details`, and warns when any count is above zero while keeping
  `healthy` true. A fresh runtime passes with zero counts. The check runs after
  the schema check and reports `skip` with "schema check failed" when the schema
  check fails.
- Extend the read-only `runtime` check of `runtime.doctor.run()` and
  `solid-objects doctor` to report stale process rows. `details` now includes
  `staleProcesses` (the total count) and `staleRoles` (counts by process kind)
  next to `roles`. When a process row is not `stopped` and its heartbeat is at
  or before `now - processAliveThresholdMilliseconds`, the check warns with a
  message listing the counts by kind and pointing at `solid-objects status` and
  `solid-objects cleanup`, while `healthy` stays true. A fresh runtime still
  reports zero stale rows with its existing message, and the check never writes
  rows or calls `cleanup()`.
- Fix `startTabHost()` leaving an unhandled `InvalidStateError` rejection when
  the leader closes while it is still answering an invocation. The late result
  was posted to the already closed `BroadcastChannel`, producing
  `InvalidStateError: BroadcastChannel is closed.` in the background. A host
  that has begun closing now drops the late result and ignores new invocation
  requests.
- Fix `sqlite()` silently disabling lock waiting for a negative
  `timeoutMilliseconds` and leaking the raw `node:sqlite` argument error for
  other invalid values. `sqlite({ path, timeoutMilliseconds: -1 })` used to open
  with `PRAGMA busy_timeout` set to `0`, so a locked database failed at once
  instead of waiting, while a fractional number, `Number.NaN`,
  `Number.POSITIVE_INFINITY`, or a string such as `"100"` threw Node's error
  that the `options.timeout` argument must be an integer. Now
  `sqlite({ path, timeoutMilliseconds })` throws `TypeError` with the message
  "timeoutMilliseconds must be a non-negative safe integer" before opening the
  database. `0` (explicit no-wait, including `-0`), `1`, and integers up to
  2147483647 still work, and larger safe integers throw `TypeError` with the
  message "timeoutMilliseconds must be at most 2147483647" because Node's SQLite
  timeout is a 32-bit integer. Omitting the option or passing `null` still uses
  the 5,000 ms default.
- Fix `schedule()` failing with a raw property or call error when `at` is
  missing, `null`, or not a `Date`. Passing `at: "2030-01-02"`, an epoch
  number, `at: null`, omitting `at`, or calling `schedule(null)` failed inside
  actor execution with messages such as
  "Cannot read properties of null (reading 'getTime')" or
  "options.at.getTime is not a function" instead of a clear argument error.
  Now `this.schedule({ at })` throws `TypeError` with the message
  "reminder time must be valid" before the turn stages anything. An invalid
  `Date` still throws that error, while a valid `Date` (including a `Date`
  subclass) still schedules the reminder.
- Fix `schedule()` accepting a reminder interval that is not a positive
  integer. It rejected only `everyMilliseconds <= 0`, so
  `everyMilliseconds: Number.NaN` passed and the recurring reminder was
  stored as a one-shot with no interval, while `Number.POSITIVE_INFINITY`
  and fractional values such as `1500.5` failed at insert and left the
  message retrying until it became a dead letter. Now
  `this.schedule({ at, everyMilliseconds })` throws `TypeError` before the
  turn stages anything unless the interval is a positive safe integer. Zero
  and negative values keep the error "reminder interval must be positive",
  and leaving `everyMilliseconds` undefined still schedules a one-shot.
- Fix async sends with an invalid `availableAt` not being rejected before the
  insert. Passing `availableAt: new Date(Number.NaN)` or
  `availableAt: new Date("not a date")` reached the SQL insert with a `NaN`
  available time instead of a clear argument error. Now
  `runtime.ref(Actor, id).send.with({ availableAt })` rejects a `Date` whose
  time is `NaN`, and any non-`Date` value other than `undefined`, with
  `TypeError` and the message "availableAt must be a valid date" before any
  row is written, matching the Cloudflare backend's error for an invalid
  `Date`. A future `Date` still delays the message, and omitting `availableAt`
  still enqueues it for delivery now.
- Fix `Actor#sendTo()` accepting a non-`Date` `availableAt` and failing with a
  raw property or call error. Passing `availableAt: null`, a date string, a
  number, or a plain object failed inside actor execution with
  "Cannot read properties of null (reading 'getTime')" or
  "options.availableAt.getTime is not a function" instead of a clear argument
  error. Now `this.sendTo(reference, { availableAt })` throws `TypeError` with
  the message "message availability time must be valid" before the turn stages
  any outbound message, matching the async send validation. An invalid `Date`
  still throws that error, while omitting `availableAt`, passing `undefined`,
  or passing a valid `Date` (including a past date) stages the message as
  before.
- Fix the Cloudflare runtime async send accepting `availableAt: null` and
  failing with a raw property or call error for another non-`Date` value.
  Passing `availableAt: null` silently dropped the delay and ran the send
  immediately, while a date string such as `"2031-01-01"` or an epoch number
  failed with "options.options.availableAt?.getTime is not a function". Now
  `runtime.ref(Actor, id).send.with({ availableAt })` on the Cloudflare backend
  rejects any non-`Date` value other than `undefined` and any invalid `Date`
  with `TypeError` and the message "availableAt must be a valid date" before
  any message is enqueued, matching the SQL backend. A valid `Date`, including
  a `Date` subclass, still delays the message, and omitting `availableAt`
  still enqueues it for delivery now.
- Fix a non-function `retryDelayMilliseconds` setting not being rejected by
  `configure()`. A JavaScript caller or dynamic config that passed a number
  such as `retryDelayMilliseconds: 1000` configured without error, then threw
  "retryDelayMilliseconds is not a function" inside the retry path when a
  message, effect, or broadcast failed. `configure()` now throws `TypeError`
  with the message "retryDelayMilliseconds must be a function". Omitting the
  setting still uses the default exponential backoff, and a custom function
  keeps working unchanged.
- Fix a non-function `retryDelayMilliseconds` setting not being rejected by the
  Cloudflare runtime configuration. A JavaScript caller or dynamic config that
  returned a number such as `retryDelayMilliseconds: 1000` from
  `createDurableObjectsHost({ configure })` built settings without error, then
  threw "retryDelayMilliseconds is not a function" inside the retry path when a
  message, effect, or broadcast failed. The Cloudflare host configuration now
  throws `TypeError` with the message "retryDelayMilliseconds must be a
  function". Omitting the setting still uses the default exponential backoff,
  and a custom function keeps working unchanged.
- Fix `runtime.testing.runDueReminders()` accepting a non-`Date` or missing
  `now` and failing with a raw property or call error. Passing
  `now: "2031-01-01"`, `now: Date.parse("2031-01-01")`, or `now: null`, or
  calling `runDueReminders(undefined)`, failed with errors such as
  "options.now.getTime is not a function" instead of a clear argument error.
  Now `runDueReminders({ now })` throws `TypeError` with the message
  "reminder test time must be a valid date" for a missing option, a missing or
  non-`Date` `now` (including strings, numbers, `null`, and plain objects), and
  an invalid `Date`. A valid `Date`, including a `Date` subclass, still runs
  due reminders as before.
- Fix `runtime.reminders.resume()` accepting `runAt: null` and failing with a
  raw property or call error for another non-`Date` `runAt`. Passing
  `runAt: null` silently resumed the reminder for immediate execution, while a
  date string such as `"2031-01-01"` or an epoch number failed with
  "options.runAt?.getTime is not a function". Now
  `runtime.reminders.resume(id, { runAt })` rejects any non-`Date` value other
  than `undefined` (including strings, numbers, and `null`) and any invalid
  `Date` with `TypeError` and the message "reminder runAt must be a valid
  date", leaving the reminder paused. A valid `Date`, including a `Date`
  subclass, still resumes the reminder at that time, while omitting `runAt`
  still resumes it now.
- Fix `deadLetters.effects.redrive()` and `deadLetters.broadcasts.redrive()`
  failing with a raw property or call error for a non-`Date` `failedAfter`.
  Passing `failedAfter: "2031-01-01"`, an epoch number, or `failedAfter: null`
  failed with errors such as "failedAfter.getTime is not a function" or
  "Cannot read properties of null (reading 'getTime')" instead of a clear
  argument error. Now `redrive({ failedAfter })` rejects any non-`Date` value
  other than `undefined` (including strings, numbers, and `null`) and any
  invalid `Date` with `TypeError` and the message "failedAfter must be a valid
  Date", and starts no redrive task. A valid `Date`, including a `Date`
  subclass, and an omitted `failedAfter` still start a redrive as before.
- Fix the Cloudflare runtime's `actorAdministration().resumeReminder()`
  accepting `runAt: null` and failing with a raw property or call error for
  another non-`Date` `runAt`. Passing `runAt: null` silently resumed the paused
  reminder for immediate execution, while a date string such as `"2031-01-01"`,
  an epoch number, or a plain object failed with
  "request.runAt?.getTime is not a function", and an object that inherits
  `Date.prototype` failed with "this is not a Date object.". Now
  `runtime.actorAdministration({ actorType, actorId, authorizationContext }).resumeReminder({ name, runAt })`
  rejects any non-`Date` value other than `undefined` (including strings,
  numbers, and `null`) and any invalid `Date` with `TypeError` and the message
  "reminder runAt must be a valid date" before contacting the actor, leaving
  the reminder paused, matching the SQL runtime's `runtime.reminders.resume()`.
  A valid `Date`, including a `Date` subclass, still resumes the reminder at
  that time, while omitting `runAt` still resumes it now.
- Fix `ReminderScheduler#runOnce()` accepting a non-`Date` or `null` `now` and
  failing with a raw property or call error for other invalid values.
  `now: null` was treated as omitted and ran the due reminder with the current
  time, a plain object with a `getTime()` method was accepted, and a date
  string, an epoch number, or an object inheriting `Date.prototype` failed
  with errors such as "options.now?.getTime is not a function" or "this is not
  a Date object.". Now `runtime.reminderScheduler().runOnce({ now })` throws
  `TypeError` with the message "reminder test time must be a valid date" for a
  `null`, non-`Date`, or invalid `Date` `now` before any reminder is claimed. A
  valid `Date`, including a `Date` subclass, still runs the due reminder,
  omitting `now` still uses the current time, and a `null` options object is
  treated as omitting `now`.
- Fix `Worker#runUntilIdle()` accepting a `maxTurns` that is not a positive safe
  integer. `maxTurns: 0`, a negative value, or `Number.NaN` resolved 0 and ran
  nothing, `maxTurns: 1.5` ran more turns than the caller asked for, and
  `Number.POSITIVE_INFINITY` and the string `"3"` were accepted. Now
  `runtime.worker().runUntilIdle({ maxTurns })` throws `TypeError` with the
  message "maxTurns must be a positive safe integer" before any message is
  claimed, matching `runtime.testing.drain({ maxPasses })`. Positive safe
  integers and an omitted, `undefined`, or `null` `maxTurns` still work as
  before.
- Fix `EffectWorker#runUntilIdle()` accepting a `maxEffects` that is not a
  positive safe integer. `maxEffects: 0`, a negative value, or `Number.NaN`
  resolved 0 and ran nothing, `maxEffects: 1.5` ran more effects than the
  caller asked for, and `Number.POSITIVE_INFINITY` and the string `"3"` were
  accepted. Now `runtime.effectWorker().runUntilIdle({ maxEffects })` throws
  `TypeError` with the message "maxEffects must be a positive safe integer"
  before any effect is claimed, matching `runtime.testing.drain({ maxPasses })`
  and `runtime.worker().runUntilIdle({ maxTurns })`. Positive safe integers and
  an omitted, `undefined`, or `null` `maxEffects` still work as before.
- Fix `BroadcastWorker#runUntilIdle()` accepting a `maxBroadcasts` that is not a
  positive safe integer. `maxBroadcasts: 0`, a negative value, or `Number.NaN`
  resolved 0 and delivered nothing, `maxBroadcasts: 1.5` delivered more
  broadcasts than the caller asked for, and `Number.POSITIVE_INFINITY`, a value
  above the safe integer range, and the string `"3"` were accepted. Now
  `runtime.broadcastWorker().runUntilIdle({ maxBroadcasts })` throws `TypeError`
  with the message "maxBroadcasts must be a positive safe integer" before any
  broadcast is claimed, matching `runtime.worker().runUntilIdle({ maxTurns })`
  and `runtime.effectWorker().runUntilIdle({ maxEffects })`. Positive safe
  integers and an omitted, `undefined`, or `null` `maxBroadcasts` still work as
  before.
- Fix `ReminderScheduler#runUntilIdle()` accepting a `maxReminders` that is not
  a positive safe integer. `maxReminders: 0`, a negative value, or `Number.NaN`
  resolved 0 and ran nothing, `maxReminders: 1.5` ran more reminders than the
  caller asked for, and `Number.POSITIVE_INFINITY`, a value above the safe
  integer range, and the string `"3"` were accepted. Now
  `runtime.reminderScheduler().runUntilIdle({ maxReminders })` throws `TypeError`
  with the message "maxReminders must be a positive safe integer" before any
  reminder is claimed, matching `runtime.testing.runDueReminders({ now, maxReminders })`
  and `runtime.worker().runUntilIdle({ maxTurns })`. Positive safe integers and
  an omitted, `undefined`, or `null` `maxReminders` still work as before.
- Fix the Cloudflare runtime's `openWebSocket()` failing with a raw property or
  call error when `expiresAt` is missing, `null`, or not a `Date`. Passing
  `expiresAt: null` failed with "Cannot read properties of null (reading
  'getTime')", a date string such as `"2031-01-01"` or an epoch number failed
  with "options.expiresAt.getTime is not a function", and omitting `expiresAt`
  or calling `openWebSocket()` with no options failed with
  "Cannot read properties of undefined". Now
  `runtime.openWebSocket({ sessionId, expiresAt })` rejects any non-`Date`
  value (including `undefined`, `null`, strings, numbers, plain objects, and
  objects that inherit `Date.prototype`) with `TypeError` and the message
  "session expiresAt must be a valid date" before contacting the session
  Durable Object. A past or invalid `Date` still rejects with the message
  "session expiry must be in the future", and a future `Date`, including a
  `Date` subclass, still opens the session.
- Fix the operator dashboard's dead-letter Retry action reporting an
  authorization refusal as a 422 error page instead of a 403 response.
  `POST /dead-letters/:id/retry` now returns 403 Forbidden when the runtime's
  `authorizeAdministration` policy refuses the retry, matching the reminder
  Resume action, while other refusals such as `UnknownOperation` still re-render
  the dead letter with status 422.
- Documentation only. New tested example:
  `examples/testing/ticket-hold-expiry.ts` shows how to prove that a ticket hold
  expires and frees the ticket with `runtime.testing` and no sleeps. It holds a
  ticket for `ann`, refuses `bob`, checks that nothing runs before the 10-minute
  deadline, runs the expiry reminder and actor turn through
  `runtime.testing.runDueReminders()` and `runtime.testing.drain()`, and shows
  `bob` can hold the freed ticket. Run the file with Node.js 24.4 or newer to
  print the JSON summary; `proveTicketHoldExpiry()` can also be imported by a
  test. No runtime change and no new public API.
- Documentation only. [Errors and recovery](docs/errors-and-recovery.md) now
  documents `ActorSetupFailed`, which the Cloudflare backend throws when an
  actor cannot start. The stored message stays in the mailbox, and the actor
  tries it again. The page also states that this package never throws
  `InvalidStreamToken`, `InvalidComponentToken`, `UnknownComponent`, or
  `UnknownComponentDependency`, and names the failure to handle for each one. No
  runtime change and no new public API.
- Documentation only. [Errors and recovery](docs/errors-and-recovery.md) now
  documents `EnqueueOutcomeUnknown` and `UnsupportedCapability`. For
  `EnqueueOutcomeUnknown`, the page names the `details` fields that
  `lookupMessage()` needs to recover the message, and links the authorization
  rules. `UnsupportedCapability` rejects a facility that the Cloudflare backend
  does not support, such as one that requires the shared SQL runtime. No runtime
  change and no new public API.
- Documentation only. The caller-facing table of
  [Errors and recovery](docs/errors-and-recovery.md) now has a row for
  `MessagePruned`. `reference.findBy({ idempotencyKey })` throws it for a key
  that the actor remembers and whose message retention removed, and returns
  `undefined` for a key that no caller ever sent. No runtime change and no new
  public API.
- Documentation only. The agent guide, `docs/agents.md`, now lists the
  [inbox redispatch guide](docs/guides/inbox-redispatch.md) with the other
  problem guides. No runtime change and no new public API.
- Documentation only. New page: [One actor per account in a Hono app](docs/hono.md).
  A Hono middleware looks up the caller's session on the server, builds
  `runtime.ref(Account, accountId).with({ authorizationContext: principal })`,
  and passes it to the route handlers as `c.var.account`. Concurrent requests
  for one account apply one at a time. The policy binds the principal to the
  actor type, the actor ID, and the operation, so a session for one account that
  names another account in the URL gets the library's `Unauthorized`, which the
  middleware returns as 403. A request without a session gets 401. The page
  shows where `runtime.run(signal)` starts and stops with the server. The
  example runs on Node.js 24.4 or newer with the SQLite adapter, and a test
  drives it with `app.request()`. Solid Objects does not depend on Hono. No
  runtime change and no new public API.
- Documentation only. New guide: [Save an order and call an outside service
  together](docs/guides/transactional-outbox.md). An application that saves an
  order row and then calls a provider can lose the call or repeat it when the
  process stops in between. The guide shows that failure, the plain outbox fix
  (an outbox row in the same SQL transaction and a relay loop), and an actor
  version. One turn writes the actor state, writes the order row through
  `runtime.registerCommitAction()` and `this.commitAction()`, and stages the
  shipment with `this.emit()`. The effect handler uses `context.id` as the
  provider idempotency key. The guide states the scope of
  `guardApplicationDatabase()`, the rerun of a commit action after a rollback,
  the dead letter that the message becomes when its retries stop, the
  Cloudflare and browser limits, and that delivery is at least once. A test
  runs each case. No runtime change and no new public API.
- Documentation only. New guide: [Re-dispatch stored inbox rows to actors after a
  crash](docs/guides/inbox-redispatch.md). An application that stores each inbound
  item in its own table before it delivers the item to an actor can lose or repeat
  an item when the process stops in between. The guide gives a loop that selects
  pending rows in batches, dispatches each with `send.with({ idempotencyKey })`
  and a key derived from the row ID, and marks the row. It shows both crash
  points, states the idempotency rule (the runtime compares the operation and the
  arguments after a JSON round-trip, and different arguments for the same key
  throw `IdempotencyConflict`), and states the window in terms of
  `messageRetentionMilliseconds` and `retainedIdempotencyKeys`. A test runs the
  loop, including two processes at once. No runtime change and no new public API.
- Documentation only. The README "Read more" list now links
  [Authorization](docs/authorization.md). That page has a tested example policy
  that checks the actor type, the actor ID, and the operation for each caller.
  No runtime change and no new public API.
- Documentation only. New tested example:
  `examples/testing/effect-retry-and-dedup.ts` shows how to prove that an effect
  handler runs at least once, that `context.id` deduplicates a retried effect,
  and that a `NonRetryableError` dead-letters an effect, using
  `runtime.testing.drain()` and no sleeps. With `retryDelayMilliseconds: () => 0`,
  a provider that loses its first reply is called twice with the same
  `context.id`, creates and stores one shipment, and the actor's `onSuccess`
  callback records the shipment ID. An order whose provider throws
  `NonRetryableError("provider rejected the order")` is called once, its
  `onFailure` callback runs, and `runtime.deadLetters.effects.all()` holds the
  dead effect with `attemptCount: 1` and the error name and message. Run the
  file with Node.js 24.4 or newer to print the JSON summary;
  `proveEffectRetryAndDedup()` can also be imported by a test. No runtime change
  and no new public API.
- Documentation only. New tested example:
  `examples/testing/instance-pause-and-resume.ts` shows how to prove with
  `runtime.testing.drain()` and `runtime.testing.runDueReminders()` and no
  sleeps that a paused actor holds its queued messages, including the message a
  due reminder enqueues, until `runtime.administration.resume()`. It increments
  a counter, arms a one-shot reminder, pauses the instance and repeats the
  pause (a no-op), sends two messages and runs the due reminder while paused,
  and checks that `reference.diagnostics()` reports `activation.paused: true`
  and the growing mailbox (2 messages, then 3 after the reminder is due). After
  resume, `drain()` processes the three held messages, the count reaches 4, the
  mailbox is empty, and `runtime.administrationEvents.all()` lists one
  `instance.pause` and one `instance.resume` event. Run the file with Node.js
  24.4 or newer to print the JSON summary; `proveInstancePauseAndResume()` can
  also be imported by a test. No runtime change and no new public API.
- Documentation only. New tested example:
  `examples/testing/recurring-reminder-missed-policies.ts` shows how to prove
  what the `latest`, `all`, and `skip` missed policies do when a recurring
  reminder runs late, using `runtime.testing.runDueReminders()` and
  `runtime.testing.drain()` with no sleeps. Four `Ticker` instances arm the same
  60-second reminder: after a pass 3.5 minutes late, the default and `latest`
  instances have run once, `all` has caught up with four occurrences, and `skip`
  has not run; a pass 4.5 minutes later lets `skip` run once; and a later pass
  shows `all` catching up again while `skip` drops the occurrence it missed by a
  whole interval. Run the file with Node.js 24.4 or newer to print the JSON
  summary; `proveRecurringReminderMissedPolicies()` can also be imported by a
  test. No runtime change and no new public API.
- Documentation only. New tested example:
  `examples/testing/application-write-guard.ts` shows the
  `guardApplicationDatabase()` boundary end to end on two SQLite files. Writes
  through the guarded facade work outside actor execution, and `SELECT` reads
  work inside operations, while direct writes, a write disguised as
  `get(... RETURNING ...)`, and a write after an awaited timer inside
  operations reject with `MessageFailed` carrying
  `ApplicationWriteForbidden`. Run the file with Node.js 24.4 or newer to print
  the JSON summary; `proveApplicationWriteGuard()` can also be imported by a
  test. No runtime change and no new public API.
- Documentation only. New tested example: `examples/testing/delayed-send.ts`
  shows how `send.with({ availableAt })` with a future time holds a message,
  later messages on the same actor, and a synchronous call behind it, which
  rejects with `SyncTimeout` naming the delayed message as its blocker. Run
  the file with Node.js 24.4 or newer to print the JSON summary;
  `proveDelayedSend()` can also be imported by a test. No runtime change and
  no new public API.
- Documentation only. New tested example:
  `examples/testing/activation-lifecycle.ts` shows when an actor keeps a
  process-local resource opened in `onActivate()` across turns and when
  `onDeactivate()` releases it, including that a failed turn rolls back
  durable state without dropping a reused private field. Run the file with
  Node.js 24.4 or newer to print the JSON summary;
  `proveActivationLifecycle()` can also be imported by a test. No runtime
  change and no new public API.
- Documentation only. New tested example:
  `examples/testing/pruned-idempotency-key.ts` shows what happens to an
  idempotency key after message retention prunes its finished message row.
  `reference.findBy({ idempotencyKey })` throws `MessagePruned` for the
  pruned key and returns `undefined` for a key never sent, and resending the
  pruned key creates a new message that executes again. Run the file with
  Node.js 24.4 or newer to print the JSON summary;
  `provePrunedIdempotencyKey()` can also be imported by a test. No runtime
  change and no new public API.
- Documentation only. New tested example:
  `examples/testing/reminder-cancellation.ts` shows reminder cancellation by
  operation name, by operation plus key, through the `ReminderHandle`
  returned by `schedule()`, and with `unscheduleAll(operation)`, plus how a
  rejected turn, a reschedule in the same turn, and an undeclared operation
  interact with cancellation, with no sleeps. Run the file with Node.js 24.4 or
  newer to print the JSON summary; `proveReminderCancellation()` can also be
  imported by a test. No runtime change and no new public API.
- Documentation only. New tested example: `examples/testing/snapshot-reads.ts`
  shows the `snapshot()` contract: an actor that has never received a message
  reads without creating rows, a snapshot returns the last committed state as a
  deeply frozen value while an async message is queued, and an ordered getter
  query runs the queued message first. Run the file with Node.js 24.4 or newer
  to print the JSON summary; `proveSnapshotReads()` can also be imported by a
  test. No runtime change and no new public API.
- Documentation only. New tested example:
  `examples/testing/destroy-and-reincarnation.ts` shows that
  `reference.destroy()` removes the current incarnation and its owned rows,
  that repeating it returns `false`, that a later message starts a new
  incarnation, and that a caller waiting on a message queued before the
  destroy receives `ActorDestroyed`. Run the file with Node.js 24.4 or newer to print the JSON
  summary; `proveDestroyAndReincarnation()` can also be imported by a test.
  No runtime change and no new public API.
- Documentation only. New tested example:
  `examples/testing/dead-effect-redrive.ts` shows how a bulk dead-effect
  redrive after a provider outage moves dead effects in bounded batches through
  `runtime.redrives.advance()` without starting duplicate tasks, and what a
  limited or cancelled redrive leaves behind. Run the file with Node.js 24.4 or
  newer to print the JSON summary; `proveDeadEffectRedrive()` can also be
  imported by a test. No runtime change and no new public API.
- Documentation only. New tested example:
  `examples/testing/actor-to-actor-messages.ts` shows the `sendTo` delivery
  rules: a message staged with `this.sendTo()` is delivered only after the
  source turn commits, a source turn that throws discards it, and a direct
  `await` call or `send` to another actor from actor code fails with
  `MessageFailed` carrying `ActorCallCycle`. Run the file with Node.js 24.4 or newer to print the JSON
  summary; `proveActorToActorMessages()` can also be imported by a test. No
  runtime change and no new public API.
- Documentation only. New tested example:
  `examples/testing/commit-action-transaction.ts` shows that a commit action
  writing an application table through `context.connection` commits and rolls
  back in the same SQLite transaction as the actor state. Run the file with
  Node.js 24.4 or newer to print the JSON summary;
  `proveCommitActionTransaction()` can also be imported by a test. No runtime
  change and no new public API.
- Documentation only. New tested example:
  `examples/testing/broadcast-subscription.ts` shows how to drive realtime
  broadcast delivery deterministically with `runtime.testing.drain()` and no
  sleeps, and how value and invalidation observables appear to a subscribed
  client. Run the file with Node.js 24.4 or newer to print the JSON summary;
  `proveBroadcastSubscription()` can also be imported by a test. No runtime
  change and no new public API.
- Documentation only. New tested example:
  `examples/testing/state-migration.ts` shows state migrations across
  `stateVersion` changes on SQLite. `snapshot()` returns stored version-1
  state migrated to version 3 without rewriting the row, the next successful
  commit persists the migrated state at `state_version` 3, and a missing
  migration raises `StateMigrationError` and leaves the stored row unchanged.
  Run the file with Node.js 24.4 or newer to print the JSON summary;
  `proveStateMigration()` can also be imported by a test. No runtime change
  and no new public API.
- Documentation only. New tested example:
  `examples/testing/rejection-retry-and-dead-letter.ts` shows three message
  outcomes on one actor: a domain rejection through `this.reject()` finishes
  `rejected` after one attempt and leaves no dead letter, a retryable error
  that exhausts `maxAttempts` ends `dead` and rolls back its state change,
  and `runtime.deadLetters.retry(id)` creates one replacement that runs once,
  using `runtime.testing.drain()` and no sleeps. Run the file with Node.js
  24.4 or newer to print the JSON summary;
  `proveRejectionRetryAndDeadLetter()` can also be imported by a test. No
  runtime change and no new public API.
- Documentation only. New tested example:
  `examples/testing/idempotent-send.ts` shows idempotent async sends with
  `send.with({ idempotencyKey })` and `runtime.testing.drain()`, with no
  sleeps. Two sends with the same key share one message, the same key with
  different arguments throws `IdempotencyConflict`, and
  `findBy({ idempotencyKey })` returns the keyed message. Run the file with
  Node.js 24.4 or newer to print the JSON summary; `proveIdempotentSend()`
  can also be imported by a test. No runtime change and no new public API.
- Documentation only. [Operations](docs/operations.md) now has a "Choose a
  database layout" table for one SQLite writer, several processes on one host,
  and processes on more than one host, with what to set for each and a link to
  the page that states each rule. The agent guide's "SQLite single-owner mode"
  paragraph links to the table. No runtime change and no new public API.
- Documentation only. Step 6 of the agent guide, `docs/agents.md`, now shows
  how one actor sends a message to another with
  `this.sendTo(Other.ref(id)).operation(...)` and embeds
  `examples/actor-messages.ts`. Its mistakes table and the step 10
  troubleshooting table name `ActorCallCycle`, which the runtime throws when
  actor code calls another actor directly or with `send`. No runtime change
  and no new public API.
- Documentation only. The step 10 troubleshooting table of the agent guide,
  `docs/agents.md`, now has rows for `UnknownActorType` and
  `IdempotencyConflict`, and step 10 links
  [Errors and recovery](docs/errors-and-recovery.md). No runtime change and no
  new public API.
- Documentation only. The agent guide, `docs/agents.md`, now links the
  service and background-job authorization policy from its authorize step and
  the [Hono example](docs/hono.md) from its guides step. The README "Read more"
  list now links [Errors and recovery](docs/errors-and-recovery.md). No runtime
  change and no new public API.

## 1.2.3 - 2026-12-08

- New recipe: [Prove fencing with two processes](docs/correctness.md#prove-fencing-with-two-processes).
  Two processes call `runtime.run(signal)` on one SQLite file. The recipe
  pauses the first process past its lease, lets the second take over, and
  resumes the first. The late turn emits `solid_objects.activation.lost`, and
  each message applies once. Run it with `pnpm run test:fencing`, or copy the
  `examples/fencing` directory for your own actor. The recipe lists each
  setting it changes, keeps `singleOwner: false`, and proves SQLite behavior
  only. No runtime change.
- Documentation only. `docs/authorization.md` now has a worked policy for a
  service or background-job caller. The `authorizeService` example gets a
  principal object through `.with({ authorizationContext: principal })`. It
  allows a call only when the actor type, the actor ID, and the operation match
  the grant of that principal, so it denies the actor of a different tenant.
  Each example in the README, `docs/`, and `examples/` that allows every call
  now says next to it that it is for a local demo only. It also says to replace
  the callbacks before the app accepts actor IDs from a caller. The agent guide
  and the offline-first guide now say that the browser policies
  `allowNoteDrafts` and `allowInspections` check only the actor type, which is
  acceptable only because the page and its local database belong to one
  browser user. The callbacks allow the same calls as before, and the default
  policies still deny every call. No runtime change.
- Documentation only. The README now starts from an empty directory:
  `mkdir ticket-demo && cd ticket-demo`, `npm init -y`,
  `npm pkg set type=module`, and `npm install solid-objects@1.2.2`. The first
  example is the `TicketSale` hold in `ticket-sale.mjs`, and the README gives
  the expected output of `node ticket-sale.mjs hold`: one buyer gets
  `{ held: true, available: 0 }` and the other gets
  `{ held: false, available: 0 }`. The README no longer points to
  `npx solid-objects quickstart`. The command still works as before. No
  runtime change.
- Documentation only. Step 4 of the agent guide, `docs/agents.md`, now gives
  the same empty-directory commands as the README, with the same version pin.
  It then points to the README walkthrough "An expiring ticket hold" and gives
  its first-run output: exactly one of `ada` and `grace` gets
  `{ held: true, available: 0 }`. The guide no longer gives
  `npx solid-objects quickstart --yes` as the install step. It names the
  command as an optional proof of concurrent calls, and the command still
  works as before. No runtime change.
- Documentation only. The README no longer lists a catalog of uses. The
  `Good uses` section now has three entries: concurrency, crash recovery, and
  fencing. Each entry links to a proof that CI runs: the race-conditions guide
  and its test, and `proveCrashRecovery` and `proveFencing` in
  `examples/failure-recovery/demo.ts`, which `pnpm run test:recovery` runs. No
  runtime change.

- Documentation only. The new page `docs/database-schema.md` lists every table
  that `runtime.install()` creates, with its columns, constraints, and indexes.
  It says which tables an actor owns through `ON DELETE CASCADE` to
  `instances`, and which tables it does not own: `schema_migrations`,
  `processes`, `administration_events`, and `redrives`. It describes
  `instances.completed_idempotency_keys`, `reminders.last_run_at_ms`, and the
  `latest`, `all`, and `skip` values of `missed_policy`. The README "Read more"
  list links to it. No runtime or schema change.
- Documentation only. The README and `docs/virtual-actors.md` now say that Solid
  Objects runs inside the app and SQL database you already run, with no new
  runtime to operate. `docs/comparisons.md` and `docs/virtual-actors.md` update
  the Cloudflare Durable Objects row for Cloudflare's experimental self-hosted
  `workerd` clustering. No runtime change.

## 1.2.2 - 2026-12-05

- Documentation only. The README, the agent guide, the category guide, the
  system comparisons, the race-conditions guide, and the Restate, DBOS,
  RivetKit, and Graphile Worker comparison pages no longer carry "when to use"
  or "choose" sections. The tested examples, guarantees, limits, and API
  reference are unchanged. No runtime change.

## 1.2.1 - 2026-12-05

- Message pruning is faster on large tables.
  `runtime.retention.prune({ target: "messages" })` and scheduled retention
  start each batch after the last message id of the previous batch, so they do
  not read again the protected messages that an earlier batch passed. A batch
  with fewer than `pruneBatchSize` messages ends the run without one more query.
  Pruning removes the same messages as before on SQLite, PostgreSQL, and MySQL,
  and `runtime.retention.preview({ target: "messages" })` reports the same
  count. No migration is necessary.

## 1.2.0 - 2026-11-30

- Add `runtime.reconciliation.outcomesFor()` and
  `runtime.reconciliation.instancesFor()`, SQL-only batch reads of up to 1,000
  ids that leave out ids without a row. `outcomesFor()` returns each message's
  status, error, rejection, attempts, idempotency key, effect id for an effect
  callback, and the dead-letter retry links in both directions, under the
  administration action `outcomesFor`. `instancesFor()` returns each actor's
  stored state version, revision, and paused status without activating or
  migrating it, under the administration action `instancesFor`. Document the
  effect callback keys `effect:<effectId>:success` and
  `effect:<effectId>:failure` as a stable contract, and that idempotency keys
  deduplicate only within message retention.

- Behavior change: a message that completes or is rejected after failed
  attempts no longer reports an earlier attempt's error, on both the SQL and
  Durable Objects adapters, matching Solid Objects Ruby.
  `messageReference.outcome()` and `runtime.reconciliation.outcomesFor()` report
  `error: undefined` for every completed or rejected message, including rows an
  older version stored with an error, without a migration. Dead messages keep
  their last error, messages waiting to retry keep theirs, and `attempts` still
  counts every try. Callers that read `error` on completed messages should
  decide from `status` instead.

- Update GitHub Actions and development dependencies. `actions/setup-node`
  moves from 6.5.0 to 7.1.0, and `softprops/action-gh-release` from 2.6.2 to
  3.0.4. The minor-and-patch group updates `@cloudflare/vitest-plugin` from
  1.1.4 to 1.8.5, `@cloudflare/workers-types` from 5.20260904.1 to
  5.20261120.1, `@playwright/test` from 1.62.1 to 1.65.1, `mysql2` from
  3.23.3 to 3.24.6, `pg` from 8.23.0 to 8.23.1, `@types/pg` from 8.21.0 to
  8.23.1, `prettier` from 3.9.6 to 3.10.1, `redis` from 6.2.1 to 6.3.1,
  `signal-polyfill` from 0.2.2 to 0.2.3, `vite` from 8.3.4 to 8.3.8,
  `wrangler` from 4.129.0 to 4.165.0, `ws` from 8.21.3 to 8.23.0, and
  `@types/ws` from 8.18.1 to 8.18.2.

## 1.1.0 - 2026-11-30

- The SQL schema moves to version 15. It adds a `last_run_at_ms` column to the
  reminders table and widens the `missed_policy` check constraint to accept
  `skip`. A SQL database that upgrades runs this migration on its next
  `install()`. The Durable Objects storage schema does not change.
- Accept `skip` as a `missed` policy beside `latest` and `all`. Actor-facing
  `ScheduledReminder` now includes `lastRunAtMilliseconds`, `occurrence`, and
  `errorName` on both the SQL and Durable Objects adapters.

- Separate isolated benchmark baselines from historical shared-workstation measurements.
  Publish the retained DigitalOcean 1.0.5 baseline with provenance and teardown evidence,
  and validate dataset version labels and summaries in CI before publication.
  Add controlled release comparisons with separate SQLite durability settings, retain the
  incomplete MySQL attempt and state-check failure, and derive only fully completed backend plans.
  Publish a separate complete five-round MySQL comparison of 1.0.5 and 1.0.6 from a fresh runner.

## 1.0.7 - 2026-11-09

- Add the `singleOwner` option for a process that is the only writer of its
  SQLite database. With the option, an idle runtime sends no query. Each role
  waits for an in-process wake-up or for the next due time that the database
  reports, instead of a fixed polling interval. Each role writes its process
  row at start, at shutdown, and when it claims work. The periodic dead-process
  cleanup is replaced by one cleanup at start, and the actor worker stops
  waking for leases when it holds no activation. A watch of the wall clock
  wakes every role after the computer sleeps. `run()` refuses to start with the
  new `SingleOwnerConflict` error when another process row is alive. The option
  refuses a database other than SQLite and a wake-up that crosses processes.
  The default is `false`, and the default behavior does not change. In an idle
  minute, a SQLite runtime with every role sent 2,466 statements by default and
  none with the option.
- Fix an abort-listener leak. A role that waited with the shared shutdown
  signal added a listener on every pass and removed it only at shutdown. The
  redrive scheduler added one each idle second, which grew memory and printed
  listener-limit warnings in a long-running process.

## 1.0.6 - 2026-11-08

- Refresh the benchmark evidence against the released v1.0.5 source, with
  repeated SQLite, PostgreSQL, and MySQL scenarios, a cart/outbox workload,
  state-size measurements, retained per-operation latency data, and source and
  artifact hashes. Read the loaded runtime version instead of reporting a
  hardcoded old version, verify committed counts, and type-check the harness.
  Current cart runs also verify line quantities, totals, and pending effect
  payloads outside the timed interval. Summaries report the configured sample
  count and reject duplicate or missing sample IDs for every state size.

- A SQLite file database now uses write-ahead logging (WAL) with
  `synchronous = NORMAL`, the settings that the Ruby gem gets from Active
  Record. Before, each commit made about four `fsync` calls, and
  `node:sqlite` blocked the event loop while it waited for the disk; on a slow
  disk this stopped timers, heartbeats, and lease renewals. A process crash
  loses no commit. A power loss or an operating system crash can now lose the
  last commits, and the database stays consistent. Pass `synchronous: "full"`
  to flush each commit before it returns. The adapter switches an existing file
  to WAL on its first access, with the same retries as a transaction. WAL keeps
  `-wal` and `-shm` files next to the database.
- Add `docs/compare/ai-agents.md`, durable execution for TypeScript AI agents
  on PostgreSQL. One table compares Restate, DBOS Transact, Temporal, and
  Solid Objects: where the state lives, what a crash repeats, how a delayed
  follow-up works, and what you run. The page embeds the tested agent session
  example. `docs/comparisons.md` lists it.
- The Restate page now answers how delayed messages and timers work. The DBOS
  page answers how durable sleep, `send`, and `recv` work. The Graphile Worker
  page answers whether jobs with the same `queue_name` run serially, and
  describes `job_key` and `run_at`. Each answer quotes the official
  documentation and gives the date that it was checked.
- Make the browser async-context limit prominent in the README, browser API,
  and agent guide. Real-browser regression coverage attempts application writes
  before and after yields, checks transaction-guard scope loss, and verifies
  actor-state rollback. Correct guidance to use effects or the fenced commit
  connection instead of direct application writes.

- The short answer in `docs/virtual-actors.md` no longer states that version
  1.0 makes no claim of measured scale. It links `docs/versioning.md`, the one
  page that states the limits of version 1.0. Version 1.0.5 missed this
  sentence.

- Specify `instanceId` equality as the snapshot incarnation fence and creation
  timestamps as metadata. Share the portable and SQL snapshot type comments,
  document the non-persisted sentinel and external compare-and-set boundary,
  and test recreation at a fixed database clock with identical state/revision.

## 1.0.5 - 2026-10-18

- `docs/versioning.md` is now the only page that states that version 1.0
  makes no claim of measured scale, that longer soak tests are open work, and
  that no production use by other people is known. The comparison pages,
  `docs/agents.md`, `docs/virtual-actors.md`, and the problem guides link it
  instead. The comparison pages no longer state the first public release
  date.

## 1.0.4 - 2026-10-18

- The README no longer states the first public release date, that no
  production use by other people is known, that longer soak tests are open
  work, or that version 1.0 makes no claim of measured scale.
  `docs/versioning.md` keeps the other three limits, and the README links it.
  The comparison pages keep the first public release date.

## 1.0.3 - 2026-10-18

- Add `docs/maintenance.md`. It tells you who maintains the package, how CI
  checks each change, how a release is published, what you keep if
  maintenance stops, and how to become a maintainer. The README and the
  comparison pages now link to this page. They and `docs/versioning.md` no
  longer state a count of maintainers. A new test fails when a page states
  one.

## 1.0.2 - 2026-10-15

- Add four comparison pages in `docs/compare/`: Restate virtual objects, DBOS
  Transact, RivetKit actors, and Graphile Worker named queues. Each page
  compares one real task, says when the other system is the better choice, and
  links the primary sources that were checked on October 15, 2026. The Solid
  Objects code on each page is in `examples/compare/` and runs in the test
  suite. `docs/comparisons.md` and the README link the pages. An evaluation on
  October 15, 2026 found that Claude Code, with web search, searched only for
  these names and never found Solid Objects.
- `pnpm run check:documentation` now checks the comparison pages. Each page
  must embed its current example files, link only to files and headings that
  exist, and use no em dash or en dash. `docs/comparisons.md` must link each
  page.

## 1.0.1 - 2026-10-14

- The agent guide now lists the import path, the call, and the driver of each
  SQL database adapter, and it shows how to cancel a reminder with
  `unschedule()`. Agents in the Track B evaluation invented the names
  `solid-objects/database/postgres` and `this.cancelReminder()`.

## 1.0.0 - 2026-10-13

- Version 1.0 freezes the public API under semantic versioning.
  [docs/versioning.md](docs/versioning.md) gives the promise and its limits.
  The Cloudflare backend stays experimental and is outside the promise.
  Version 1.0 is not a claim of measured scale: the benchmarks are
  development measurements, and longer soak tests are open work.
- **Breaking:** a turn that calls `schedule()` and then calls no operation on
  the result now fails with `ScheduleWithoutOperation`. The runtime does not
  retry that turn, and the message becomes a dead letter. Before this release,
  such a call stored no reminder and gave no error. Correct code, such as
  `this.schedule({ at }).expire()`, does not change. The turn can keep the
  result and call the operation later. A `schedule()` call with no operation
  in `observables()` fails the turn with `QueryMutatedState`. Ruby has the
  same behavior.
- The package description now starts with the problems that the package
  solves, and the keywords add `race-conditions`, `reservations`, and
  `transactional-outbox`. The README has a status statement and names the
  projects that Solid Objects is not.
- The README and the category guide no longer say "no daemon". They say that
  a process of your application calls `runtime.run(signal)` to run reminders,
  effects, and queued messages.

## 0.17.8 - 2026-10-12

- Back off repeated interrupted-message recovery using `retryDelayMilliseconds`.
  The first claimed attempt recovers immediately; after attempts 2, 3, 4,
  and onward, the delay callback receives 1, 2, 3, and onward (defaults:
  1, 2, 4 seconds, capped at 60 seconds). Total persisted claim attempts,
  including earlier handler failures, determine the delay. The ready timestamp
  survives worker replacement and preserves mailbox order while other actors
  can proceed. Lease loss alone still does not dead-letter a message; handler
  failure attempt limits, setting names, defaults, and schema stay unchanged.
- Yield to timers and input between busy passes in actor, effect, reminder,
  and broadcast workers and drain helpers, including repeated lease loss.
  Timer-driven aborts can stop the runtime between attempts; an instrumentation
  abort stops before another pass. Synchronous handlers remain non-preemptible.
- Report `activation.lost` when a handler failure or rejection cannot commit
  because its lease expired. These attempts recover with the same fencing and
  backoff as lost completions, and instrumentation can stop the worker.

- Give overlapping synchronous caller passes separate, reusable workers so
  cleanup cannot discard another turn's staged effects or other intents.
  Calls to different actors still execute concurrently; workers are reused
  once their pass and activation cleanup finish.
  A caller interrupted by test reset cannot return its stopped worker to
  the pool and stall subsequent calls.
- Re-establish actor, effect, reminder, and broadcast process registrations
  before each pass, including after stale-process cleanup and retention.
  Explicitly stopped workers stay stopped. No schema or setting changes.
- Cover caller concurrency and process retention on SQLite, PostgreSQL, and
  MySQL, with `maxAttempts: 1` and both default and single-message pass limits.
  Keep adapter and worker-role selection explicit in the regression fixtures.
- Drain recovered turns in the failure-recovery demo before checking committed
  state. Verify completion and allow additional fenced retries when a worker
  loses its lease on a delayed runner.
- Advance the database test clock after acquiring commit locks in PostgreSQL
  and MySQL fencing tests, so runner delays cannot expire the lease before
  the commit barrier is reached.

## 0.17.7 - 2026-10-12

- Renew retained activations between short turns and across worker passes,
  even when synchronous work prevents renewal timers from running.
- Keep an activation with an outstanding message claim discoverable after
  lease loss. The next worker pass recovers the message in mailbox order
  without a process restart, including with `maxAttempts: 1`. Reclaiming
  increments `attempt_count`; lease loss alone does not create a dead letter.
- Run activation lease regressions in PostgreSQL and MySQL CI, reusing and
  resetting their test tables so repeated runs leave no messages or extra tables.
  Control the server-database test clocks to avoid runner scheduling delays;
  SQLite keeps real synchronous waits with a 200 ms lease.
  Allow 15 seconds for the 34-turn test's database round trips in CI.
- Add `scripts/check-compatibility-fixtures.mjs` and a workflow with the name
  `Compatibility fixtures`. The script compares the `*.json` files in two
  directories by name and by bytes. It fails with one line for each file that
  is missing on one side or different. The workflow runs the script on this
  repository's `compatibility/` directory and on the `compatibility/` directory
  of solid-objects-ruby at `main`. It runs on each push to `main`, one time
  each day, and on demand. Before this change, no job compared the shared
  fixtures.
- Track Ruby `solid_objects` 0.17.4 in the parity ledger, including renewal
  between short turns and preservation of activation fences for claimed messages.

## 0.17.6 - 2026-10-09

- Add three problem guides in `docs/guides/`. Each one reproduces a failure,
  shows the simplest fix without an actor, and then shows a tested Solid
  Objects version with its limits:
  - `race-conditions.md`: a lost update across an `await`, why a mutex in one
    process does not help, the conditional `UPDATE` fix, and an `EventSeats`
    actor whose holds, payment confirmations, and expiry reminders race.
  - `persistent-rooms.md`: a turn-based room whose state and turn timer
    survive a restart, the SQL version-column fix, and reconnect that returns
    the current authorized room state.
  - `offline-first.md`: browser state in SQLite WASM shared across tabs, and
    writes queued with `solid-objects/transmit` that a server applies once, in
    order, after the network returns.
- The examples live in `examples/guides/`. Vitest and Chromium tests prove each
  claim, including two real processes that hold seats at the same time.
  `pnpm run check:documentation` requires each guide to embed its current
  example files and rejects an em dash in a guide.
- Tests resolve `solid-objects` to `src/` through the Vitest and TypeScript
  configuration, so an example that imports the package name runs under test
  before a build.

## 0.17.5 - 2026-10-09

- Correct `docs/agents.md` and `docs/fit.md`: Solid Objects Pro ships for
  Node.js as `@solidobjects/pro` from the private registry at
  <https://solidobjects.pro>, beside the Rails gem. The docs said that its
  Node build was in development.

## 0.17.4 - 2026-10-08

- Step 12 of `docs/agents.md` now says plainly that every authorization
  callback denies by default in the browser too. A worker with no
  `authorizeMessage` and no `authorizeQuery` answers no call. The install
  step points to the browser policy and to `runtime.run(signal)`, and the
  checks start with the policy. In an evaluation, two agent answers gave the
  browser install with no policy after they read that a browser policy is
  not a security boundary.
- A new Chromium test proves that a browser worker with no authorization
  callbacks rejects actor calls with `Unauthorized`.

## 0.17.3 - 2026-10-08

- `docs/agents.md` has a new step 12 for the browser runtime. It covers when
  the browser runtime fits, the install with `@sqlite.org/sqlite-wasm`, the
  entry points, a module worker example, authorization in the browser, the
  platform limits, transmit to a Node.js or Rails server, and the checks.
- `examples/browser/draft-worker.js` and `examples/browser/page.js` are the
  guide example. The Chromium suite runs them: state survives a reload, two
  tabs share one draft, and the second tab continues after the holder tab
  closes. `pnpm run check:documentation` fails when the guide does not embed
  the current files.
- The example keeps short lease settings. With the default settings, a call
  from the remaining tab timed out while it waited for the lease of the closed
  tab.
- The documentation link check skips fenced code blocks, so code such as
  `ref[operation](value)` is not read as a link.
- Correct the transmit docs: `registerTransmit` never reads the HTTP response,
  so a server 422 stops retries only when the `deliver` callback throws
  `NonRetryableError`. The agent guide shows that callback, `docs/api.md` says
  so, and a new test proves that `NonRetryableError` from `deliver`
  dead-letters the effect after one attempt, where a plain `Error` retries.
- The page example rejects every waiting and later call when the worker fails
  to load. Before, a call waited with no end.

## 0.17.2 - 2026-10-08

- The README names the agent guide at the start of Installation, and the agent
  guide says that a reminder changes state only when it runs under
  `runtime.run(signal)`, so a query must not compute expiry from the clock.
- Correct `docs/agents.md`: `reject` takes a code and an options object,
  `this.reject(code, { message })`, not `this.reject(code, message)`.
- `docs/agents.md` now says that a worker process runs only the actor classes
  that it knows. For an unregistered class, actor setup fails with
  `UnknownActorType`, the worker reports `solid_objects.activation.failed`,
  and the message returns to the queue without a counted attempt. Nothing
  prints without an `instrumentation` callback. Register each class before
  `runtime.run(signal)`.
  It also tells agents to install the current release, puts the
  deny-by-default reminder beside the install step, and lists the API
  mistakes found in agent-written code.
- Claim the Context7 library: `context7.json` now carries the library `url` and
  the maintainer `public_key`.
- Add the Context7 refresh workflow. A push to `main` that changes the README,
  `context7.json`, `docs/`, or `examples/` asks Context7 to refresh the index.
  It uses the `CONTEXT7_API_KEY` repository secret.

## 0.17.1 - 2026-10-08

- Check holds with `Object.hasOwn` in the README and guide ticket sale
  examples. The `in` operator also matched inherited names, so a buyer named
  `constructor` could not hold a free ticket, and `expire` could add a ticket
  that no hold had taken. `pnpm run test:package` now holds a ticket for that
  buyer.
- Override `sharp` with 0.35.5 and `source-map-js` with 1.2.2. Two high
  advisories reach the repository only through the development tooling:
  `sharp` through Miniflare and `source-map-js` through Vite and PostCSS. The
  published package does not depend on either.
- Name the category in the package metadata and the README: Solid Objects is
  a SQL-backed virtual actor library for TypeScript and Node.js. The package
  now declares `https://solidobjects.dev/js` as its homepage and adds the
  `virtual-actors` and `actor-model` keywords.
- Add `docs/virtual-actors.md`, a category guide with the definition, a small
  example, fit and poor-fit criteria, comparisons, an Orleans concept map, and
  separate compatibility statements for the Node runtime, the browser client,
  the browser runtime, and the Cloudflare backend.
- Add `docs/agents.md`, a consumer guide for coding agents with setup,
  authorization, effect idempotency, verification, and troubleshooting steps.
- Add Dapr actors, Temporal, and a comparison vocabulary to
  `docs/comparisons.md`.
- Add `examples/ticket-sale.ts`. `pnpm run test:package` runs it against the
  packed tarball, and the documentation check fails when the guide no longer
  embeds it.
- The documentation check now reads every `docs/*.md` file instead of a fixed
  list.
- Add `context7.json` so that Context7 indexes the consumer documentation and
  skips maintainer files.
- Record the clean-install artifact proof in `docs/parity.md`. Ruby now has a
  matching `rake quickstart` check.

## 0.17.0 - 2026-10-03

- **Breaking:** `solid_objects.activation.started` now fires before the actor's
  `activate()` hook. Before, it fired after a successful hook. The new
  `solid_objects.activation.completed` event takes that meaning, and
  `solid_objects.activation.failed` reports a failed hook. Ruby changes the same
  events. Move a subscriber that reads `activation.started` as a finished
  activation to `activation.completed`.
- Reference `observe()` and `on()` reject a missing `onEvent` callback with
  `TypeError` before authorization, as Ruby raises `ArgumentError` without a
  block. Tests pin the 1,000-observer limit and observer removal on `close()`.
  The roadmap no longer lists portable observability as future work.

- Add the shared telemetry contract `compatibility/telemetry-events.json`. Tests
  compare the attribute allowlist and the attribute keys of each core SQL event
  with Ruby. Activation events carry `ownerId`, commit action events carry
  `activationGeneration`, `reminder.enqueued` carries `messageId` and `attempt`,
  and a truncated `mailbox.depth` sample reports `depth: null`.
- Port Ruby's query and observable purity tests for each kind of staged work.
  Name `runtime.deadLetters.effects.retry(id)` for a dead transmit, document the
  `actor_diagnostics` authorization, and remove the unused `compatibility/ruby.yml`.

- Pin personalized payload isolation, staged-work rejection, and configured
  UTF-8 byte limits with regressions matching Ruby. Share timeout telemetry
  fixtures for wait reasons and activation ownership; document Ruby's fixes
  and its yielding SQLite wait handler in the parity ledger.

- Detect observable replacement of staged work even when the intent count is
  unchanged. Compare complete intent snapshots around projection evaluation.

- Preserve reserved JSON keys such as `__proto__` as own data properties without
  changing object prototypes. Include them in size limits, state, arguments, and
  retained results; share compatibility fixtures with Ruby.
- Record Ruby's matching query/projection purity guards, retained background
  results, and the intentional 191-character Ruby / 255-character JS reminder
  name limits in the parity ledger.

- Preserve transmit staging order within a source message through a persisted
  effect position, including retries. Schema migration 14 adds `effects.position`;
  run `runtime.install()` before starting upgraded workers. Legacy rows retain
  their existing ID tie-break because their original order cannot be recovered.
- **Breaking:** reject explicit null transmit arguments, matching Ruby; omission
  still defaults to an empty object. Expand the shared wire fixtures and adapter
  ordering tests.
- Refresh the parity ledger for authorized message reads and retained background
  results, bulk redrive/audit records, reminder cancellation, and automatic wake-up.

- Patch the Cloudflare development tooling's Undici dependency to 7.29.1 to resolve the high-severity WebSocket and TLS advisories reported by CI.

- Add portable observability envelopes, metric definitions, actor observers, and bounded authorization-aware diagnostics across SQL runtimes and the Durable Objects host. Isolate failing instrumentation and error loggers from actor work.

## 0.16.1 - 2026-10-03

- Find SQLite effect recovery candidates through the processing effects.
  `sqlite_stat1` records only the average row count for each effect status.
  When most effects are complete, SQLite estimated that `status = 'processing'`
  matched most of the effects table. It then read every recovery row in index
  order, on each effect poll. On SQLite the status test now carries
  `likelihood(..., 0.000001)`, so the plan starts from the `effects_poll`
  index. The PostgreSQL and MySQL queries do not change. Ruby 0.16.1 has the
  same fix.
- Ruby 0.16.1 also fixes the SQLite join order of its claimed-message scan. The
  JavaScript claim path has no such scan, and SQLite already starts
  `recoverExpiredClaims` from the claimed messages, so that fix needs no
  JavaScript change.

- Build before `npm publish` reads the manifest. npm validates `bin` against the
  working tree before `prepack` produces `dist`, so every release logged
  `No bin file found at dist/executable.js` twice. The published package was
  always correct, and `npx solid-objects` has always worked, but a warning that
  says the binary is missing is a poor thing to print while publishing one.
  The publish job builds first and publishes with `--ignore-scripts`, so the
  build runs once rather than twice.
- Check the `bin` entry the manifest declares rather than a hard-coded path.
  `check-package.mjs` asserted `dist/executable.js` directly, so renaming the
  build output would have shipped a `bin` that resolves to nothing while the
  check still passed.

## 0.16.0 - 2026-09-23

- Find a message whose reference a caller lost. `runtime.findBy({ requestId })`
  answers a request id, which is unique across the table, and
  `reference.findBy({ idempotencyKey })` answers a key, which is unique per
  actor, so the receiver supplies the scope the key needs. Naming neither key,
  naming both, or naming an idempotency key without a reference throws.
- Authorize every lookup with the hook the original call ran, against the stored
  operation and arguments, because a request id is not a capability. An absent
  row, an actor this process no longer registers, and a caller the policy
  refuses all return `undefined`, so a lookup cannot be used to ask whether a
  request id exists.
- Add `messageReference.outcome()`, which reports the status, the result, the
  persisted error, the rejection, and the attempt count, so a terminal failure
  answers as well as a success. Every value is frozen, so a caller cannot mutate
  a durable result it read. The error carries `name` and `message`; this runtime
  has never persisted a stack, which [parity](docs/parity.md) now records
  against Ruby's `backtrace`.
- Add schema version 12: a unique index on `messages.request_id`. The table had
  only `UNIQUE (actor_type, actor_id, request_id)`, which cannot serve a lookup
  that names the request id alone.
- Tell a pruned message from one that never existed. An actor remembers the
  idempotency keys of its own finished turns, the way an Orleans grain keeps its
  deduplication history in grain state, so the memory needs no second store and
  no second write. `reference.findBy({ idempotencyKey })` throws
  `MessagePruned` for a key the actor remembers and whose message retention
  removed, and still returns `undefined` for a key no caller ever sent. The
  An actor remembers the operation beside each key, so the pruned answer runs
  the same hook against the same operation a lookup of the surviving row would,
  and a caller the policy refuses reads `undefined` for both. Gating it on
  `snapshot` would have told a caller who may read state, but not the
  operation, that the operation had run. The Durable Objects lookup no longer
  demands a synthetic `__lookupMessage__` query in addition, which a policy
  that allows only declared queries refused. `retainedIdempotencyKeys` bounds the memory and defaults
  to 64 keys for each actor. A lookup by request id cannot make the
  distinction, because the runtime generates a request id and no actor
  remembers one. `retainedIdempotencyKeysBytes` bounds the serialized memory as
  well, because an idempotency key has no length limit and the memory outlives
  the message row. An actor drops its oldest keys until the list fits, so a key
  long enough to fill the limit by itself is never remembered.
- Add schema version 13: `instances.completed_idempotency_keys`. The doctor
  now reports the column as missing when it is not installed.
- Implement `findBy` and `messageOutcome` on the Durable Objects runtime, which
  `ActorRuntime` required and the backend did not supply, so `pnpm run check`
  and `pnpm run build` both failed. A Durable Object indexes only its own
  messages, so `runtime.findBy({ requestId })` without a reference raises
  `UnsupportedCapability`; every other form works. A lookup that the policy
  refuses answers `undefined` there too. The Durable Objects `lookup` gates on
  `authorizeQuery` before it reads, which would otherwise have thrown
  `Unauthorized` where the SQL runtime answers absent, and a lookup that threw
  where it was refused is a way to ask whether a key exists.
- Read the expected schema migration list from `SCHEMA_VERSIONS` in the doctor
  and in the tests that assert it, rather than from four hand-copied lists.

- Retry a dead effect or broadcast. `runtime.deadLetters` keeps its message
  meaning and answers `effects` and `broadcasts`, so the kind rides on the
  receiver. `retry` returns a dead row to pending with a zero attempt count and
  no claim, keeps its id so a deduplicating handler sees the same key, and acts
  only on a dead row, so a second press cannot double-enqueue.
- Redrive a whole scope. `redrive` opens a durable task, returns at once, and is
  idempotent over its scope and filters, which a dashboard button needs. A
  unique index on the active scope enforces that in the database.
  `runtime.run()` advances one bounded batch per pass, so a redrive never holds
  a transaction longer than one batch. `runtime.redrives` reads tasks back, and
  `task.cancel()` stops one and leaves the rows it already moved. A redrive
  moves what was dead when it started, so a still-broken handler cannot make it
  run forever.
- Record who pressed what. Every retry and every redrive transition writes one
  row to `solid_objects_administration_events`. The identity comes from the
  authorization context through a new `administrationIdentity` option.
- Add `redriveBatchSize`, which defaults to 100, and
  `redriveBatchPauseMilliseconds`, which defaults to 50.
- Add schema version 11: two tables, `solid_objects_administration_events` and
  `solid_objects_redrives`, and a `failed_at_ms` stamp on effects and
  broadcasts, which a redrive filters on. Existing dead rows take their
  availability stamp.

- Select a wake-up adapter automatically. `wakeUp` now takes a name or an
  adapter, as `config.cache_store` does in Rails, and defaults to
  `"automatic"`. Selection prefers `SOLID_OBJECTS_REDIS_URL`, then PostgreSQL
  notifications, then polling. `"in_process"` opts out, and an unknown name
  throws rather than polls quietly.
- PostgreSQL applications that configure nothing now use notifications. They
  gain cross-process wake-up, one dedicated listening client, and one `NOTIFY`
  per commit. Set `wakeUp: "in_process"` to keep polling.
- Prove the PostgreSQL notification path before selecting it, because `LISTEN`
  does not survive a transaction pooler such as PgBouncer. Selection listens on
  a probe channel, sends one `NOTIFY` from a second connection, and waits up to
  two seconds for it to arrive. A probe that does not deliver falls back to
  polling and warns once.
- Report the resolved choice. `runtime.wakeUpCapability()` names the adapter,
  whether it crosses processes, its measured floor, and why it was chosen. The
  doctor reports it as a `wakeUp` check, and the polling-only warning now fires
  on what was installed rather than on whether a setting was set.
- Keep the capability a configured adapter reports about itself. A configured
  `InProcessWakeUpAdapter` now reports `in_process` and warns, rather than
  claim that it crosses processes.
- Poll rather than pretend when a requested adapter cannot be built.
  `wakeUp: "postgresql"` on a database with no notification channel,
  `wakeUp: "redis"` without `SOLID_OBJECTS_REDIS_URL`, and a Redis URL without
  the `redis` package each log `solid_objects.wake_up.unavailable` once and
  report the reason in the capability, so the doctor warns rather than claim a
  cross-process wake-up that cannot happen.
- Select once per runtime. `runtime.wakeUpAdapter()` memoises the selection, so
  callers that race for the first use share one probe rather than run one each.

- Add reminder reading. `reminder()` returns one armed alarm as a
  `ScheduledReminder`, and `reminders()` lists every key of one operation. Both
  apply the intents staged so far in the turn, so a read agrees with what the
  commit will write. Reading works on the SQL backends and on Durable Objects.
- Leave a one-shot reminder that already fired out of `reminder()` and
  `reminders()`. Its row stays as `completed`, so a next-run lookup reported an
  old time rather than nothing, and an existence check refused to re-arm an
  alarm that could never fire again.
- Refuse an unknown operation in `unschedule()` and `unscheduleAll()`.
  `schedule()` already threw `UnknownOperation` for one, so a typo cancelled
  nothing quietly and left a recurring reminder running.
- Add reminder cancellation. `unschedule()` removes one alarm by operation, by
  operation and key, or by the handle `schedule()` now returns.
  `unscheduleAll()` removes every key of one operation. Both stage an intent
  beside the schedules, so they apply in the order the turn called them, commit
  with the state change that decided them, and cancel nothing when a turn
  throws. Cancellation works on the SQL backends and on Durable Objects. A
  cancellation that lands on an occurrence the scheduler claimed but has not yet
  enqueued pre-empts it, and the scheduler continues rather than failing.
- `schedule()` now returns a `ReminderHandle` (`{ name: string }`) instead of
  `void`. A handle is a plain object, so it survives in actor state and still
  cancels after a deactivation. Code that assigned the result to `void` needs
  updating, as `emit` required in 0.15.0.

## 0.15.2 - 2026-09-21

- Stop the deadlock between concurrent callers that create the same actor from
  a transaction of their own. MySQL turns a portable conflict clause into
  `INSERT IGNORE`, which keeps a shared lock on the identity index, and the
  mailbox then asked to upgrade that lock. It now reads the winning row in
  shared mode, selects only its id so the read stays inside the index, and
  locks the row by its primary key.
- Read the instance without a lock before the insert, on every database, and
  take the row lock by primary key rather than by actor type and actor id.

## 0.15.1 - 2026-09-16

- Index opt-in instance expiration by actor type and update time so pruning
  can find expired instances without scanning retained history. Install schema
  migration 10 before running this version. Retention policies, timestamps,
  pending-work protections, and deletion order are unchanged.

## 0.15.0 - 2026-09-15

- Report transient process-heartbeat errors and keep retrying while effects run,
  so one failed update cannot permanently disable owner freshness maintenance.
- Return a stable `EffectHandle` from every `emit`. Overrides/wrappers must
  return the handle; code expecting `void`/`undefined` needs migration.
- Add SQL effect recovery coordination with `onRecovery`, optional `onStatus`,
  staged `requestEffectRecovery`, and an extending `recoveryTimeoutMilliseconds`.
  Retirement and durable callbacks share the claim-locking transaction. Export
  typed outcome constants and callback envelopes. Install schema migration 9
  before running this version. Cloudflare returns emit handles and rejects the
  unsupported process-heartbeat recovery options before commit.

## 0.14.9 - 2026-09-14

- Export effect failure/success payload types and `SerializedError` from the
  root and core entry points. Check SQL and Cloudflare callback construction
  against the same contracts without changing the delivered messages.
- Infer operation names and arguments for schedule/transmit calls inside actor
  methods and check literal effect callback names. Export `ScheduledOperationsFor`
  and `EffectOptions`; retain explicit dynamic-name paths and runtime validation.
  Subclasses with explicit legacy `ScheduledOperations` return annotations on
  `schedule` or `transmit` must update their override signatures to match the
  generic Actor methods.

## 0.14.8 - 2026-09-09

- Hold the actor instance and message claim locks through every fenced commit
  on PostgreSQL and MySQL. Lease recovery and stale-process cleanup revalidate
  those rows after waiting, so they cannot requeue a message that completed in
  the meantime.

## 0.14.7 - 2026-09-05

- Read SQL message results and completion status in one statement so concurrent
  completion cannot return a stale `null` result.
- Add `solid-objects/core` and the Cloudflare Durable Objects runtime backend.
  Each actor identity owns SQLite state, a durable mailbox, retry state,
  reminders, and effect/message outboxes. Request IDs recover ambiguous RPC
  acceptance; incarnation and execution generations fence stale commits.
- Add hibernating session Durable Objects for existing browser subscriptions,
  including multi-actor connections, fresh authorization, personalized payloads,
  revision fencing, and durable subscription cleanup.
- Share actor turn evaluation across SQL and Cloudflare. Keep Workers types and
  imports separate from the Node target. Add Workers integration tests, a
  runnable example, bundle checks, and an explicit backend capability matrix.
  The Cloudflare backend is experimental pending deployed failover/soak testing.

## 0.14.6 - 2026-09-03

- Poll effects, reminders, and broadcasts through ordered indexes installed by
  schema migration 8. PostgreSQL and MySQL claim one row with
  `FOR UPDATE SKIP LOCKED`; candidate probes avoid joins and load actor identity
  by primary key after the claim. SQLite keeps its serialized transaction path.
  The broadcast revision guard has its own
  `(instance_id, state_revision, status)` index instead of rescanning the outbox
  for every candidate. Claim transactions use read committed isolation on
  PostgreSQL and MySQL so preceding recovery work cannot turn row skipping into
  InnoDB gap-lock contention.
- Replace bulk broadcast and reminder recovery updates with separate available
  and stale probes. Compare category heads without locking them, lock only the
  oldest candidate by primary key, and retry past work already locked by another
  claimant. This preserves global delivery order, concurrent progress,
  per-instance broadcast revision order, stale-process recovery, and
  at-least-once delivery.
- On 50,000 production-shaped rows, SQLite, PostgreSQL 18, and MySQL 8.4 all
  move from scans and explicit sorts to ordered index probes. The worst SQLite
  broadcast probe fell from 944 ms to 0.018 ms; PostgreSQL's probes finish in
  0.02-0.09 ms and MySQL's in 0.10-1.2 ms.

## 0.14.5 - 2026-08-29

- Record the Ruby state warning in the parity ledger. The row said the Ruby gem
  has no soft threshold. It carries the same `solid_objects.state.large` event
  and the same 5 MB hard default from `0.14.3`, as `warn_state_bytes`. Its
  threshold defaults to 64 KB rather than 128 KB, because the measured Ruby
  curve falls sooner: the gem keeps 55% of its empty-state throughput at 13 KB
  of state, where this package keeps 98% at 16 KB. Documentation only; no
  runtime change.

## 0.14.4 - 2026-08-29

- Cut the per-turn state traversals from eight to four. The runtime built the
  whole state image eight times for each committed operation, and nine times
  for a query, where two are necessary. The commit path now passes the image it
  already holds to the observables guard, and the query check reads the
  committed image instead of taking its own. The guard is unchanged: it still
  reads the state after `observables()` returns, because only that read sees a
  mutation.
- Compute the default state once for each registered actor class. Every `send`
  and every hydration constructed a throwaway actor and serialized its full
  default state. The constructor must not depend on external state, so one
  cached image per validated definition is correct. Each caller receives a
  detached copy.
- Stop building a string that `normalizeJson` discards. It called
  `JSON.stringify` on every value, then used the result only when a byte limit
  was given. `actorState`, `deepCopy`, and `stableJson` all pass no limit.
- Measured on an Apple M5 with SQLite: 1.2x throughput at 0 KB of state, 1.3x
  at 16 KB, 1.6x at 128 KB, and 2.1x at 1 MB. See
  [Large state](docs/benchmarks.md#large-state).
- Add `warnStateBytes`, a soft threshold that defaults to 128 KB. A commit
  above it reports one `solid_objects.state.large` instrumentation event with
  the actor type, the actor ID, the byte count, and the threshold. The runtime
  reports it only after the commit succeeds, so a turn that rolls back stays
  silent. The event holds no application state, and the runtime measures the
  size only when an `instrumentation` callback is configured. `maxStateBytes` keeps its 5 MB hard
  default, which fails the turn. Throughput at that size is about one operation
  per second, so the warning names the constraint before an application meets
  it.
- Add a `large-state` benchmark scenario, `pnpm run benchmark:large-state`,
  that reports operations per second at 0 KB, 16 KB, 128 KB, and 1 MB, and
  document the measured curve in `docs/state-and-lifecycle.md`.

- Align the use-case claims with the Ruby gem. The README table sold per-key
  rate limits, while the Ruby fit guide called a rate limiter an anti-pattern.
  Both projects now draw one line: a low-rate quota that a reminder refills
  fits, because each check is one durable ordered message, and a limiter that
  every request touches does not.
- Point the high-QPS reader at [Solid Objects Pro](https://solidobjects.pro/)
  from the rate-limit sentence in the README and `docs/fit.md`, and name what
  it adds for that shape: grouped commits and ephemeral operations. The README
  states that it ships for the Rails gem today and that the Node build is in
  development.
- Move the early-release caveat off the first screen. It is now a `Status`
  section at the end of the README, with a table-of-contents entry, which
  matches where the Ruby gem keeps the same statement. The first screen keeps
  the transaction caveat, because that one changes whether a reader should
  install anything.
- State the workflow limit next to the workflow row instead of only in
  `docs/fit.md`. A workflow fits when one entity owns the mutable state and its
  mailbox holds the step order. A durable execution engine that replays named
  steps from a step log is a different tool.

## 0.14.3 - 2026-08-25

- Rewrite the first screen around the objection a reader actually has. The
  README led with a shopping cart that appended to an array, which invites the
  reply that one SQL statement already does it. It now leads with the ticket
  sale from the homepage: 100 seats, a hold, a ten-minute expiry that frees the
  seat, and a published count. That is the smallest example needing three
  things from one number, and the three things are the argument.
- Answer "why not just use transactions?" in the first screen instead of
  burying the fit sections. The section concedes the transaction and the row
  lock first, including `navigator.locks` in the browser, then argues scope
  rather than discipline: any `expiresAt` or `scheduledAt` column is evidence
  the critical section already outlived the lock, and what follows it is a
  sweeper and a race.
- Add "Is it worth installing here?", which names who should not install this,
  and point readers with high-QPS reads or hot identities at
  [Solid Objects Pro](https://solidobjects.pro/).
- Correct two claims. The realtime section said a value is published once per
  change from the saving turn; the turn records the publication atomically,
  while delivery is a separate worker and is at least once. Design provenance
  said the API was redesigned around Web Components; there is no
  `customElements` or `HTMLElement` in the package.
- Cut the README from 590 to about 540 lines by removing what `docs/` already
  documented and what the page said three times, and add the table of contents
  the standard-readme specification asks for above 100 lines.

## 0.14.2 - 2026-08-24

- State that background pickup needs `runtime.run(signal)`
  ([#22](https://github.com/cardmagic/solid-objects-js/issues/22)). The
  README's programming-model example works without it because the caller's
  own path executes the call, and nothing on that page said that a process
  which installs and then waits claims nothing. An external prober built a
  two-process harness from the README and read the unclaimed messages as
  stranded. The README and `docs/operations.md` now state it, and
  `test/background-pickup.test.ts` pins it: a sent message reads `ready`
  after `install()`, and `completed` once `run(signal)` starts the roles.
- Build the same example with `configure()` and address the actor as
  `Cart.ref("cart-123")`, matching every other reference example in the
  documentation. `createRuntime()` deliberately leaves the process default
  unset, so the static form needs `configure()`.
- Add `examples/at-least-once` and `pnpm run test:at-least-once`
  ([#23](https://github.com/cardmagic/solid-objects-js/issues/23)): an
  executable proof that the at-least-once clause fires and that the
  documented remedy absorbs it. An effect worker crashes between the
  external sink write and the acknowledgement; after restart the sink
  reads 2 with deduplication off, and 1 when a guard on the stable
  effect id is in place. The state commit happens exactly once in both
  runs, and both deliveries carry the same effect id. CI runs the demo
  alongside the recovery demo.

## 0.14.1 - 2026-08-23

- Add `solid-objects/signals`, live signals on actor references
  ([#24](https://github.com/cardmagic/solid-objects-js/issues/24)). One
  side-effect import enables `reference.live`: read-only signals on the
  proposed standard JavaScript signals API (`signal-polyfill`, a new
  optional peer dependency) that subscribe through an in-process
  `runtime.realtime` session when first watched and unsubscribe after a
  linger when the last watcher leaves. Value-broadcast observables feed
  named signals; `live.snapshot` re-fetches the authorized snapshot on
  each accepted envelope; `live.payloads.<name>` carries personalized
  payload projections under their independent revision fences; stale
  revisions are fenced. Works in Node and
  in the browser runtime.

## 0.14.0 - 2026-08-23

- Add `solid-objects/database/shared-sqlite-wasm`, the transparent
  multi-tab database. Every tab runs an ordinary
  `configure -> install -> ref` flow against the same shared database; the
  adapter elects one holder per origin with the Web Locks API, sends every
  other tab's SQL over a `BroadcastChannel` session to the holder, and
  fails over onto the same OPFS state when the holder's tab dies. The
  runtime's leases and fencing arbitrate the tabs' workers exactly as they
  arbitrate Node processes. A Playwright test proves plain actor references
  incrementing one durable counter from two tabs with failover.
- Add `solid-objects/browser/tab-host`, the multi-tab host that completes
  milestone M3 of the in-browser runtime plan
  ([#17](https://github.com/cardmagic/solid-objects-js/issues/17)). Every
  tab starts a candidate host; the Web Locks API elects one leader per
  origin, and only the leader opens the database and runs the runtime.
  Tabs invoke actors through a `BroadcastChannel` client that retries with
  idempotent request ids. When the leader's tab dies, the lock releases,
  the next host promotes, and the runtime continues from the same OPFS
  state. A Playwright test proves shared state across two tabs and
  failover after the leader closes.
- Share the transmit wire contract with the Ruby gem. The golden fixture
  file `compatibility/transmit-envelopes.json` is committed to both
  repositories with a consuming test on each side; `receiveTransmitEnvelope`
  now defaults a missing `arguments` to an empty object, matching the Ruby
  ingest and the staging side.
- Add `solid-objects/transmit`, milestone M4 of the plan. An actor
  stages a transmit intent with `this.transmit().operation(arguments)` (or with
  `emit(TRANSMIT_EFFECT, ...)` for a different target) in the same
  transaction as its state change. `registerTransmit` drains the outbox
  with at-least-once delivery and per-actor order (an ordered drain up to
  the claimed effect's mailbox sequence), and `receiveTransmitEnvelope` gives
  the server an idempotent ingest keyed on the effect id. Vitest covers
  order under transmit failures, replay deduplication, and recovery after
  an offline period; a Playwright test drains a browser outbox into the
  Node server runtime.
- Change `TurnContextStore` to synchronous scoping. The store no longer
  stays set across `await` boundaries, so an open transaction scope cannot
  leak into interleaved tasks and trip the inside-transaction guards. In
  the browser those guards are best-effort; Node keeps full
  `AsyncLocalStorage` semantics.
- Retry OPFS SAH pool acquisition. The upstream module caches a failed
  initialization; the adapter now passes `forceReinitIfPreviouslyFailed`,
  so a new leader can claim the pool after the old tab dies.

- Add a platform seam for async context propagation
  (`src/platform/context-store.ts`). Shared modules no longer import
  `node:async_hooks` directly. Node entry points register an
  `AsyncLocalStorage` factory. A `TurnContextStore` gives a browser host a
  turn-scoped store for serialized actor turns. This is milestone M1 of the
  in-browser runtime plan
  ([#17](https://github.com/cardmagic/solid-objects-js/issues/17)).
- Route UUID generation through `src/platform/uuid.ts`, which uses the
  standard `crypto.randomUUID()`. Shared modules no longer import
  `node:crypto`.
- Add `check:browser-imports` to `pnpm run check`. The script walks the
  import graph of the browser-safe modules and fails when a `node:` module
  or a server-only driver reaches that graph.
- Add `solid-objects/browser/host`, the entry point for a runtime host
  inside a browser worker. An import registers the browser platform: a
  turn-scoped context store and a browser host identity. The module
  re-exports the core runtime API and the WASM adapter. A Playwright test
  runs the full runtime in a Chromium module worker and proves durable
  actor state across a page reload. This is the first stage of milestone M3
  ([#17](https://github.com/cardmagic/solid-objects-js/issues/17)).
- Replace the `Buffer.byteLength` payload size check with `TextEncoder`, so
  serialization works without the Node `Buffer` global.
- Route the process identity (hostname, process id, runtime version)
  through `src/platform/host-identity.ts`. The repository no longer imports
  `node:os` or reads `process.pid` directly.
- Add `solid-objects/database/sqlite-wasm`, a browser-safe `Database`
  adapter on `@sqlite.org/sqlite-wasm` (an optional peer dependency). The
  full runtime passes its round-trip test against this adapter in Node, and
  a Playwright test proves transactions, rollback, and OPFS persistence
  across a page reload in Chromium. This is milestone M2 of the in-browser
  runtime plan
  ([#17](https://github.com/cardmagic/solid-objects-js/issues/17)).

- Add `runtime.enqueueInternalMessage()` and
  `runtime.enqueueInternalMessageInTransaction(connection, options)`, public
  entry points for a host package to enqueue an `internal`-delivery-mode
  actor message without going through user authorization. The
  transaction-scoped variant accepts a caller-supplied `DatabaseConnection`
  so the enqueue can commit atomically alongside other writes in the same
  transaction; call the new `runtime.announceInternalMessage(message)` after
  that transaction commits to wake worker roles the same way a normal
  enqueue does.
- Add `runtime.snapshotWithIncarnation(reference)`, returning the same
  authorized fields as `snapshot()` alongside the read instance's
  `instanceId`, `revision`, and `createdAtMs`, computed from one shared read.
  `instanceId` is a random UUID, not a monotonically increasing value, so a
  caller that needs to detect actor recreation (a new incarnation
  superseding an old one, regardless of revision) should fence on
  `createdAtMs` rather than comparing `instanceId` values directly.
  `createdAtMs` orders incarnations at millisecond granularity; destroying
  and recreating the same actor identity within the same millisecond
  produces two incarnations a caller cannot order by `createdAtMs` alone.
  See `docs/correctness.md`.

## 0.13.3 - 2026-08-18

- Lower the supported Node.js floor from 24.15.0 to 24.4.0. Node.js 24.4.0 is
  the first release that accepts `readBigInts` on the `DatabaseSync`
  constructor, which the SQLite adapter needs to read 64-bit integers without
  losing precision. Node.js 24.0.0 through 24.3.x ignore the option, and the
  effect recovery and transaction retry tests fail there. A new CI job runs the
  default suite, the build, the packaged artifact smoke test, and the recovery
  demo on the floor.
- Record that `node:sqlite` stays experimental until Node.js 24.15.0 and prints
  a warning on stderr before it.
- Make the failure-recovery demo's serialization proof count messages rather
  than executions. A worker that loses its lease mid-operation leaves the
  replacement to execute the same message again, which is the at-least-once
  contract, so the proof failed on slower machines for behaviour it documents
  elsewhere. Each serialization event now carries its attempt and process, so a
  start pairs with its own finish instead of with whichever finish came next.
  The proof asserts that every start has its own finish, that exactly the two
  sent messages ran, and that the surviving attempt of each message never
  overlaps another message's surviving attempt; a superseded attempt may
  overlap anything, because it keeps running until it notices the lost lease and
  its write is fenced out. The committed state check is unchanged, and the demo
  reports the executions it saw. `assertSerializedExecution` moved into its own
  module with unit coverage for the clean, retried, superseded-overlap,
  still-running-replacement, unexplained-overlap, boundary, unfinished,
  unmatched-finish, double-start, restart-after-finish, and lost-message cases.

## 0.13.2 - 2026-08-17

- Accept a `key` on `schedule`, naming a reminder for the item it is waiting
  on rather than for its operation, so one actor can hold an alarm per queued
  item. Scheduling the same key again moves that item's alarm and leaves the
  others alone. Without a key the name is still the operation, so existing
  reminders keep their names and their coalescing behaviour. Adds a nullable
  `message_operation` column to the reminders table, left null on existing rows.
  The composed name is bounded by the 255 characters MySQL holds it in, checked
  on the name rather than the key alone.
- Add an authorized `runtime.administration.processes()` query for inspecting
  live and stale process rows through the runtime's database adapter.
- Document rolling-deployment overlap as a reason for the polling-only warning.

## 0.13.1 - 2026-08-16

- Back idle actor, effect, reminder, and broadcast polling off exponentially
  from the configured fast interval to a new one-second idle ceiling. Any
  processed work or wake-up resets the role immediately, and actor polling
  remains capped by the lease-renewal interval.
- Expose each role's current polling interval and emit
  `solid_objects.polling.interval_changed` instrumentation for every idle,
  work, and wake-up transition.
- Warn once when live processes share the database without a configured
  cross-process wake-up adapter.
- Preserve older custom wake-up adapters that return `void`; return `true` for
  notifications and `false` for timeouts from the built-in PostgreSQL, Redis,
  and in-process adapters so adaptive polling can distinguish them.
- Add a reproducible four-role SQLite idle benchmark.
- **Behavior change:** `pollingIntervalMilliseconds` is now the fast interval
  after activity, not a constant idle cadence. Existing explicit values back
  off to `idlePollingIntervalMilliseconds`, which defaults to `1_000`. Set
  both options to the same value to preserve a fixed cadence.

## 0.13.0 - 2026-08-16

- Replace the exhaustive README with an outcome-first introduction, explicit
  fit and correctness boundaries, sourced comparisons, and factual design
  provenance.
- Add a packaged SQLite quickstart, a clean-install tarball smoke test, and a
  deterministic multi-process crash and fencing demonstration.
- Add a reproducible benchmark harness, record locally observed SQLite,
  PostgreSQL 18, and MySQL 8.4 measurements, and label other configurations as
  unmeasured.
- Add support, contribution, and security policies plus stronger local
  Markdown link validation.
- **Breaking:** make unwrapped observables invalidation-only by default. They
  continue to detect changes and refresh dependent components without storing
  or sending their values. Wrap a projection in `broadcastValue()` to share
  its scalar value with every authorized actor subscriber.

- Add `broadcastInvalidation()` so actors can drive granular component refresh
  without persisting or sending the observable value.
- Add `broadcastValue()` for the explicit value-bearing observable contract.
- Extend durable and browser invalidation envelopes with invalidation-only
  observable names.
- Add the framework-neutral `solid-objects/web` operator dashboard with Fetch
  and Node/Connect mounting, runtime statistics, instance and mailbox detail,
  reminder/effect/broadcast/dead-letter/process views, filtering, paging,
  instance pause/resume, and idempotent dead-letter retry.
- Deny dashboard data by default through route-specific administration policy,
  require session-backed masked CSRF tokens for actions, escape stored values,
  and serve a strict content security policy.
- Add immutable dashboard extension routes, tabs, renderer overrides, and
  middleware, plus configurable Chart.js dashboards and live statistics.
- Preserve downstream request bodies when the Node/Connect dashboard adapter
  cascades a request outside its mount path.
- Add authorized and public read-only dashboard access modes that omit mutation
  controls, reject POST actions, and require no CSRF session for public demos.
- Refocus the README and package metadata on native Node.js concurrency,
  realtime state synchronization, and database-backed infrastructure.

## 0.12.1 - 2026-08-13

- Accept camelCase rejection codes and fail malformed codes immediately with
  non-retryable `InvalidRejectionCode` diagnostics.
- **Breaking:** include the originally staged `arguments` in effect success and
  failure callback payloads so actors can correlate concurrent effects.
- Add `runtime.testing.runDueReminders({ now })` for deterministic reminder
  tests without database writes or sleeps.
- Document adapter value mapping, readonly snapshot helpers, payload type-alias
  requirements, realtime observable exposure, message-reference authorization,
  durable `void` results, retry backoff in tests, and administration result
  fields.

## 0.12.0 - 2026-08-13

- Document the complete public API, runtime and adapter configuration,
  state-evolution lifecycle, and error-recovery contracts.
- Complete the Ruby 0.12.0 spiritual-parity pass with Node-native runtime,
  administration, realtime, browser, and multi-adapter equivalents.
- Return claimed messages to ready membership without consuming an attempt when
  actor hydration, state migration, or activation fails before execution begins.
- Keep guarded application databases read-only during commit actions so the
  supplied fenced transaction connection is the only atomic write path.
- Persist the start of graceful runtime-role shutdown and expose its timestamp
  so operators can distinguish actively draining processes from dead owners.
- Release actor, message, effect, reminder, and broadcast ownership atomically
  during graceful shutdown and recover stale draining processes as well.
- Persist hostname, host PID, Node version, and Solid Objects version for every
  runtime role and expose them through immutable process administration reads.
- Make typed snapshots return persisted fields and getter values from one
  committed state image, rejecting getters that mutate state or stage work.
- Probe configured authorization policies with a neutral context in the doctor
  and warn when sensitive access is open or a policy cannot evaluate safely.
- Align effect and commit-action context with their durable source message and
  activation fence, using immutable TypeScript contracts.
- Bound runtime shutdown with a configurable deadline and report components
  that do not cooperate with cancellation or stop before it expires.
- Separate generated request identity from caller-supplied idempotency keys and
  expose both with enqueue time through immutable actor message context.
- Preserve isolated runtime ownership across operation, lifecycle, observable,
  and payload callbacks while keeping lifecycle callbacks message-free.
- Retry transient SQLite writer acquisition with bounded capped backoff without
  replaying transaction callbacks or extending synchronous deadlines.
- Expose concise `configure()` and isolated `createRuntime()` entry points;
  isolated actor turns resolve references from their executing runtime.
- Raise structured `MessageFailed` errors for terminal operations and
  `ActorDestroyed` when an authorized incarnation disappears during a wait.
- Add deny-by-default dead-letter inspection and idempotent durable retry.
- Add sequential schema migrations and upgrade version-one SQLite databases.
- Add bounded, authorization-gated reconciliation reads for actor lifecycle
  repair.
- Add previewable bounded retention for messages, stopped processes, and
  opt-in actor instances.
- Add structured installation diagnostics and a targeted durable round trip.
- Add deterministic runtime draining and explicit database reset helpers for
  tests.
- Add isolated structured lifecycle instrumentation with metadata-only events.
- Add reminder replacement events and authorized inspection and resume APIs.
- Add deny-by-default transport-neutral realtime subscriptions with committed
  replay and revision fencing.
- Add injectable generation-based wake-up signals with a process-local default.
- Add supervised role replacement through original factories with capped
  restart backoff.
- Add authorized process inspection and atomic stale-owner cleanup.
- Add a JSON CLI for runtime startup, diagnostics, administration, and explicit
  retention pruning.
- Add bounded multi-turn activation passes with database-ordered hot-actor
  fairness.
- Add an opt-in application-database facade that rejects direct writes during
  actor execution while keeping registered commit actions writable.
- Add typed subscriber-specific realtime payloads with query authorization,
  committed-state projection, failure isolation, and independent revision
  fencing.
- Add PostgreSQL 14+ through the optional `pg` driver with pooled transactions,
  row-locked sequence allocation, portable schema and set queries, diagnostics,
  and real-server integration coverage.
- Add opt-in role-specific PostgreSQL wake-ups with one event-driven listener
  per runtime and polling as the correctness fallback.
- Add a typed browser component registry with keyed dependencies, replace/morph
  strategies, batch coalescing, cancellation, and per-target revision fencing.
- Add Chromium QA for native WebSocket subscription replay, realtime fences,
  personalized payloads, component batching, and request cancellation.
- Add optional Redis Pub/Sub wake-ups with role-specific channels, separate
  lazy connections, bounded failure handling, and real-server integration QA.
- Add MySQL 8.0+ through the optional `mysql2` driver with pooled transactions,
  an InnoDB schema, scoped enqueue deadlock recovery, diagnostics, and
  real-server coverage across MySQL 8.0 and 8.4.
- Add hydrated idle activation reuse with renewable fenced leases, protected
  async lifecycle hooks, state restoration after failed turns, and release on
  timeout, fairness yield, lease loss, and shutdown.
- Bound activation passes by configurable elapsed time as well as message
  count so slow hot actors yield workers fairly.
- Add independent supervised schedulers for expired message and process
  retention and stale process recovery, with disable switches and bounded
  failure backoff.
- Bound synchronous database pool, query, and lock waits across SQLite,
  PostgreSQL, and MySQL; distinguish an uncommitted enqueue timeout from a
  recoverable durable wait timeout; and report structured database, activation,
  and mailbox blockers.
- Reject committed calls and message waits inside an ambient Solid Objects
  database transaction before they can self-deadlock.
- Scan a bounded set of ready actor candidates so a lost lease race does not
  make a worker report idle while other actors are ready.

- Add ordinary TypeScript actor classes with inferred, typed references.
- Add committed calls, asynchronous sends, actor-to-actor delivery, reminders,
  effects, commit actions, snapshots, destruction, and explicit observables.
- Add a SQLite durable mailbox with ordered turns, idempotency, retries, leases,
  fencing, dead letters, process heartbeats, and stale-claim recovery.
- Add supervised workers for actor turns, effects, reminders, and broadcasts.
- Add a Node-free browser client for versioned observable invalidations.
- Deny public actor operations and destruction by default, and reauthorize
  durable message status, result, and wait reads.
- Use options objects for library APIs with more than two inputs and enforce the
  convention during type checking.
- Name invoked actor methods `operation` throughout the API and persistence,
  and name message submission semantics `delivery_mode`.
- Support SQLite, PostgreSQL, and MySQL database adapters in the initial
  release.
