---
name: solid-objects
description: SQL-backed virtual actor library for TypeScript and Node.js. Use when one identity (a cart, room, document, device, or order) needs durable state, ordered updates across requests or processes, delayed work that survives restarts, or an application row and an outside call that must not drift apart. Runs inside the application's SQLite, PostgreSQL, or MySQL database with no separate service to operate. Covers install, deny-by-default authorization, same-transaction commit actions, at-least-once effects, the background runtime process, and crash recovery.
---

# Solid Objects

Solid Objects stores actor state and staged work in the application's SQL database. Actors are classes, written in TypeScript or plain JavaScript; each identity runs its operations in order, and the runtime commits state, reminders, and effects in SQL transactions. The maintained documentation is the source of truth. Read [the agent guide](../../docs/agents.md) before copying API details from memory.

## When it fits

Solid Objects fits when:

- One identity owns the state, such as a cart, room, document, device, or order.
- Writes for that identity must happen one at a time across requests, jobs, or processes.
- Some work must happen later or continue after a restart.
- The state is a bounded JSON document.

A single SQL transaction, row lock, or constraint is enough when the invariant fits in one request, so no actor library is needed. Large documents, bulk pipelines, global counters, exactly-once external calls, and replay of named workflow steps are outside the intended workload. See [Correctness and delivery semantics](../../docs/correctness.md) and the [race conditions guide](../../docs/guides/race-conditions.md).

## Requirements

- Node.js 24.4 or newer; Node.js 24.15 or newer is where `node:sqlite` is no longer experimental.
- ESM only. TypeScript applications need TypeScript 5.9 or newer.
- SQLite through `node:sqlite`, PostgreSQL 14 or newer with the `pg` package, or MySQL 8.0 or newer with InnoDB and the `mysql2` package.
- Redis is optional. It only shortens wake-up latency and holds no durable state.
- The browser runtime is separate: SQLite WASM in a module worker, tested in Chromium only. See step 12 of [the agent guide](../../docs/agents.md#12-use-the-browser-runtime).

## Install

```bash
npm install solid-objects
```

Create the runtime and its tables at startup. Each SQL database has its own adapter:

```typescript
import { configure } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

const runtime = configure({ database: sqlite({ path: "app.sqlite3" }) })
await runtime.install()
```

PostgreSQL uses `import { postgresql } from "solid-objects/database/postgresql"` with `postgresql({ connectionString })`. MySQL uses `import { mysql } from "solid-objects/database/mysql"` with `mysql({ connectionString })`. The [README walkthrough](../../README.md#an-expiring-ticket-hold) is a complete first example.

## Authorize

Every authorization callback denies by default. A new runtime answers no actor call until you write a policy. Keep `authorizeDestroy`, `authorizeSubscription`, and `authorizeAdministration` denied in a demonstration.

A production policy binds the actor type and ID to the authenticated user or tenant; an actor ID is not a permission. Pass `authorizationContext` on each call with `.with({ authorizationContext })`. A background job or service is also a caller and needs a principal object. Read [Authorization](../../docs/authorization.md) for each entry point.

## Join the application's own transaction

Do not write application tables directly from an operation. The guard rejects direct writes through a wrapped handle with `ApplicationWriteForbidden`.

Stage a same-database write with `this.commitAction(name, args)` and register the handler with `runtime.registerCommitAction(name, handler)`. The commit action runs on the runtime connection and commits in the same SQL transaction as actor state, reminders, and staged effects. `CommitActionContext` supplies the active `DatabaseConnection` as `context.connection`; write only through it. If the transaction rolls back, the commit action runs again with the retried message, so key application rows on the actor ID. Commit actions need a SQL backend that shares the application database and are unsupported on the Cloudflare backend, where staging one throws a non-retryable `UnsupportedCapability`. The [transactional outbox guide](../../docs/guides/transactional-outbox.md) shows the full pattern.

## Stage outside calls

Do not call an external API inside an operation. Stage an effect with `this.emit(name, { arguments, onSuccess, onFailure })` and register the handler with `runtime.registerEffect(name, (argumentsValue, context) => ...)`. The staged arguments come first and the context second.

Use `context.id` as the provider's idempotency key. It is the stable effect ID and is the same on every run. Delivery is at least once, so an effect can run more than once after a crash; the provider must deduplicate on `context.id`. A `NonRetryableError` from a handler sends the effect to dead letters instead of retrying. See [the API reference](../../docs/api.md), [inbox redispatch](../../docs/guides/inbox-redispatch.md), and [dead letters, retry, and redrive](../../docs/operations.md#dead-letters-retry-and-redrive).

## Run the background process

Reminders from `this.schedule()`, effects from `this.emit()`, messages staged with `this.sendTo()`, and realtime broadcasts need a process that calls `runtime.run(signal)`. When no process runs, committed work waits in SQL and runs later.

```typescript
runtime.register(TicketSale)

const controller = new AbortController()
process.once("SIGTERM", () => controller.abort())
await runtime.run(controller.signal)
await runtime.close()
```

Register each actor class before `run()` in a worker process. A message for an unregistered class fails actor setup with `UnknownActorType` and returns to the queue. The packaged `solid-objects start` command runs a runtime exported by `solid-objects.config.js`. Read [step 7 of the agent guide](../../docs/agents.md#7-run-the-background-roles) and [Operations](../../docs/operations.md).

## Crash recovery and fencing

A turn commits actor state, application writes through commit actions, reminders, and staged effects in one SQL transaction. A rejected or failed turn leaves no application row and delivers no effect; a retryable failure rolls state and staged intents back. A stale activation may finish JavaScript but cannot commit: the commit fence rejects it. Fencing does not revoke or undo external calls that already ran.

The repository proves these cases. `pnpm run test:recovery` stops a worker and recovers its work; `pnpm run test:at-least-once` shows a repeated effect and its deduplication; and `pnpm run test:fencing` shows that a late commit fails. See [Prove fencing with two processes](../../docs/correctness.md#prove-fencing-with-two-processes).

## Verify

Before reporting the work complete:

1. `await runtime.doctor.run()` returns no failed check.
2. Concurrent calls to one identity with `Promise.all`, and from two processes when more than one runs, leave the expected final state.
3. Delayed work passes without sleeps: `runtime.testing.runDueReminders({ now })` enqueues due reminders, then `runtime.testing.drain()` runs the work. See [step 9 of the agent guide](../../docs/agents.md#9-verify-the-implementation).
4. A short reminder survives a stopped `runtime.run(signal)` process and runs after it restarts.
5. Each effect handler deduplicates with `context.id`.
6. Production policies do not grant every caller.

## Limits

- Delivery is at least once, not exactly once.
- Calls for one identity are ordered, and different identities run concurrently. One identity processes one write operation at a time, which is the hot-identity throughput limit.
- There are no transactions across actor identities.
- Fencing protects only the Solid Objects commit; it cannot revoke network calls, files, emails, or payments.
- Commit actions are unsupported on the Cloudflare backend. The Cloudflare backend is experimental and outside the version 1.0 promise.
- The browser runtime is tested in Chromium only. It has no `AsyncLocalStorage`; after the first `await` in actor code, the application-write and inside-transaction guards lose their context.
- Version 1.0 promises a stable public API. [Versioning](../../docs/versioning.md) states the limits of that promise.
