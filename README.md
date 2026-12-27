# Solid Objects for Node and Your Browser

[![CI](https://github.com/cardmagic/solid-objects-js/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/cardmagic/solid-objects-js/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/solid-objects)](https://www.npmjs.com/package/solid-objects)
[![npm downloads](https://img.shields.io/npm/dm/solid-objects)](https://www.npmjs.com/package/solid-objects)
[![License: MIT](https://img.shields.io/github/license/cardmagic/solid-objects-js)](https://github.com/cardmagic/solid-objects-js/blob/main/MIT-LICENSE)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/cardmagic/solid-objects-js/badge)](https://scorecard.dev/viewer/?uri=github.com/cardmagic/solid-objects-js)

**Open Source Durable Objects in your Node app.**

In a shopping cart, paying twice at the same time is a big problem. The payment provider might time out, and your Node site could be restarting before recovery finishes.

To deal with this safely, you often need logic scattered between 7-10 files like database row locks, Redis locks, delayed jobs, retries, and cleanup code to keep that process straight. They are not all large, but they must agree about the same payment state and failure rules. That coordination is the difficult part.

With Solid Objects, one actor in one file owns each shopping cart's full state and recovery work. Method calls on that object run one at a time, state lives in your existing SQL database, and scheduled recovery resume after restarts.

Solid Objects is a SQL-backed virtual actor library for TypeScript and Node.js,
with durable state, ordered operations, and automatic activation. Each actor
has a stable identity, and its state lives in the SQL database that your app
already uses. [Virtual actors in TypeScript and Node.js](docs/virtual-actors.md)
explains the model.

**Correctness evidence.** Delivery is at least once, not exactly once. See the
[race-condition example](docs/guides/race-conditions.md) and the CI-run
[worker crash-recovery and fencing demo](examples/failure-recovery/demo.ts)
for how ordered actor state survives competing calls and stale workers.
External effects still require idempotency.

**Status.** Version 1.0: the public API follows semantic versioning and does
not break before 2.0. [Versioning](docs/versioning.md) gives the limits of the
promise.

**Production use.** One first-party application with more than 100,000 users
runs it in production. That is a count of users, not a measure of load. The
[benchmark guide](https://github.com/cardmagic/solid-objects-js/blob/main/docs/benchmarks.md)
lists the measured releases, environments and durability settings. Reports are
published independently of package versions.

**It is not** Solid Queue, SolidJS, or the `service_actor` gem, and it is not
affiliated with Rails or Cloudflare.

Deploying on Cloudflare? The [Durable Objects backend](docs/cloudflare.md) runs
the same actor API on Workers, with durable mailboxes, alarms, and browser
subscriptions. Start with the [Cloudflare example](examples/cloudflare/README.md).

## Contents

- [Installation](#installation)
- [An expiring ticket hold](#an-expiring-ticket-hold)
- [Why this exists](#why-this-exists)
- [Good uses](#good-uses)
- [Solid Objects in the browser](#solid-objects-in-the-browser)
- [Guarantees and boundaries](#guarantees-and-boundaries)
- [Guides](#guides)
- [Read more](#read-more)
- [Status and license](#status-and-license)

## Installation

Solid Objects is ESM-only and requires Node.js 24.4 or newer. TypeScript users
need TypeScript 5.9 or newer. Coding agents should follow the
[agent guide](docs/agents.md), which gives each step in order.

From an empty directory:

```bash
mkdir ticket-demo && cd ticket-demo
npm init -y
npm pkg set type=module
npm install solid-objects@1.3.0
```

The walkthrough below uses Node's built-in SQLite driver. No extra database
package is required.

## An expiring ticket hold

Save this as `ticket-sale.mjs`:

```javascript
import { Actor, configure } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

const HOLD_MILLISECONDS = 10 * 60 * 1000

class TicketSale extends Actor {
  static actorType = "TicketSale"
  available = 1
  holds = {}

  hold({ buyer }) {
    if (this.available === 0 || Object.hasOwn(this.holds, buyer)) {
      return { held: false, available: this.available }
    }

    this.available -= 1
    this.holds = { ...this.holds, [buyer]: Date.now() }
    this.schedule({
      at: new Date(Date.now() + HOLD_MILLISECONDS),
      key: buyer,
    }).expire({ buyer })
    return { held: true, available: this.available }
  }

  expire({ buyer }) {
    if (!Object.hasOwn(this.holds, buyer)) return this.available

    const remainingHolds = { ...this.holds }
    delete remainingHolds[buyer]
    this.holds = remainingHolds
    this.available += 1
    return this.available
  }
}

const runtime = configure({
  database: sqlite({ path: "tickets.sqlite3" }),
  // Local demo only: these callbacks allow every call, so replace them before the app
  // accepts actor IDs from a caller.
  authorizeMessage: () => true,
  authorizeQuery: () => true,
})

await runtime.install()

try {
  const sale = TicketSale.ref("event-42")

  if ((process.argv[2] ?? "hold") === "work") {
    const controller = new AbortController()
    process.once("SIGINT", () => controller.abort())
    process.once("SIGTERM", () => controller.abort())
    await runtime.run(controller.signal)
  } else {
    console.log(await Promise.all(["ada", "grace"].map((buyer) => sale.hold({ buyer }))))
  }
} finally {
  await runtime.close()
}
```

Run the background worker in one terminal and place two concurrent holds in
another:

```bash
node ticket-sale.mjs work
node ticket-sale.mjs hold
```

On the first run, with a new or empty `tickets.sqlite3`, the hold command
prints two results, one for `ada` and one for `grace`. Exactly one of them is
`{ held: true, available: 0 }`; the other is `{ held: false, available: 0 }`.
Either buyer may get the hold. A second run of hold on the same database,
before the reminder runs, prints `{ held: false, available: 0 }` for both
buyers. To start over, stop the worker, delete `tickets.sqlite3`, and start
the worker again.

The hold runs in the caller when no worker runs, so the hold does not need the
worker. Only the reminder needs the worker. A running worker can also run the
hold, and the caller still prints the result. The successful hold stores the
seat and its ten-minute expiry together. Stop the worker process before the
deadline and restart it afterwards; the reminder is still in `tickets.sqlite3`
and runs when the process returns. After the reminder runs, available is `1`
again.

The authorization callbacks above are for this local example only. Production
policies must bind actor IDs and operations to the authenticated user or tenant.

## Why this exists

The handwritten version usually starts with a row lock. Then it gains an
`expiresAt` column, a sweeper, retries, per-room ordering, and a broadcast path
that must agree with the write. The original transaction now depends on four other subsystems.

Solid Objects makes the application-defined identity the coordination boundary.
Its state, mailbox, retries, reminders, and staged consequences live in SQLite,
PostgreSQL, or MySQL, inside the app and database you already run. No separate
actor service, broker, or new datastore is required, and there is no new runtime
to operate: a process of your application calls
`runtime.run(signal)` to run reminders, effects, and queued messages. Redis is
optional wake-up plumbing, not durable state.

## Good uses

- **Concurrency.** Two processes hold seats for one event at the same time. Commands on one actor run one at a time, so the holds never take more seats than exist. Proof: the [race-conditions guide](docs/guides/race-conditions.md) and its test, `test/guide-race-conditions.test.ts`, which the default CI test job runs.
- **Crash recovery.** A `SIGKILL` stops a worker in the middle of an operation. The work stays in SQL, and the next worker finishes it and changes the actor state once. Proof: `proveCrashRecovery` in [examples/failure-recovery/demo.ts](examples/failure-recovery/demo.ts), which CI runs with `pnpm run test:recovery`.
- **Fencing.** A paused worker resumes after a second worker finished the same message. The paused worker lost its activation lease, so the runtime rejects its late commit and the actor state changes once. Proof: `proveFencing` in [examples/failure-recovery/demo.ts](examples/failure-recovery/demo.ts), which `pnpm run test:recovery` also runs. The demo uses `runtime.worker()`, not `runtime.run(signal)`.

## Solid Objects in the browser

**Browser async-context limit:** after the first `await` in actor code,
application-write and inside-transaction guards lose their context. Keep actor
operations free of direct application database writes; use staged effects or
commit actions with their supplied fenced connection. Durable actor commits
remain fenced. Read the [browser context contract](docs/api.md#browser-async-context)
before porting asynchronous Node actors.

The full runtime runs inside a browser module worker. Actors look exactly
like they do in Node; the database is SQLite WASM, and persistent storage
lives in the origin's private file system (OPFS), so actor state survives
page reloads.

```javascript
import { Actor, configure, sharedSqliteWasm } from "solid-objects/browser/host"

class Counter extends Actor {
  static actorType = "Counter"

  count = 0

  increment({ amount = 1 } = {}) {
    this.count += amount
    return this.count
  }
}

const runtime = configure({
  database: sharedSqliteWasm({ path: "app.db" }),
  authorizeMessage: () => true,
  authorizeQuery: () => true,
})
await runtime.install()

await Counter.ref("page-hits").increment()
```

The authorization callbacks above are for a local demo only: they allow every
call, so replace them before the app accepts actor IDs from a caller.

That code runs identically in every tab. `sharedSqliteWasm` elects one database
holder per origin through the Web Locks API, carries the other tabs' SQL to it
over a `BroadcastChannel`, and fails over onto the same durable state when the
holder's tab dies. Use `sqliteWasm` for a single dedicated worker.

Two more modules support local-first applications.
`solid-objects/browser/tab-host` runs one runtime for all tabs when the
application prefers request-level routing. `solid-objects/transmit` drains the
transactional effects outbox to a server with at-least-once delivery, per-actor
order, and an idempotent server ingest, so offline writes reconcile when the
network returns.

### The backend can be Rails, not only Node

The browser runtime does not require a Node server behind it. The transmit wire
contract is shared with the Ruby gem
([solid-objects-ruby](https://github.com/cardmagic/solid-objects-ruby)):
`SolidObjects::Transmission.receive` accepts the same envelopes as the Node
ingest `receiveTransmitEnvelope`, dedups on the same `transmit:<effectId>` key,
and both repositories pin the contract with one shared fixture file. A browser
front end therefore replays its offline writes directly onto Ruby server
actors, with no Node service in between:

```ruby
class TransmitController < ApplicationController
  def create
    head :forbidden and return unless authenticated_device?

    SolidObjects::Transmission.receive(JSON.parse(request.body.read))
    head :ok
  end
end
```

The Ruby side of the family shipped in `solid_objects` 0.14.0, released the
same day as this package's 0.14.0
([solid-objects-ruby#49](https://github.com/cardmagic/solid-objects-ruby/pull/49)).

The wire shapes are documented in the
[browser protocol](docs/browser-protocol.md), the API in the
[public API reference](docs/api.md), and the platform boundaries in
[supported versions](docs/support.md).

## Guarantees and boundaries

- Calls are durably ordered per identity. Different identities may run concurrently.
- Delivery is **at least once**, not exactly once. A handler can begin again after a crash.
- One successful turn commits state and staged reminders, messages, effects, and realtime publications together.
- Fencing prevents a stale worker from committing, though its JavaScript may keep running. It cannot undo an HTTP request, email, payment, or file write.
- External effects can repeat and must use the stable effect ID or another durable idempotency key.
- One hot identity is intentionally sequential. There are no transactions across identities.
- Background work needs `runtime.run(signal)`. If no process is running, committed work waits in SQL rather than disappearing.
- Your application still owns authorization, database backups, failover, WebSocket transport, and capacity planning.

There is no exactly-once delivery. Read the
[correctness contract](docs/correctness.md) before using important data.

## Guides

Each guide reproduces a failure, shows the simplest fix without an actor, and
then shows a tested Solid Objects version with its limits:

- [Prevent race conditions in Node.js](docs/guides/race-conditions.md)
- [Keep turn-based room state through restarts](docs/guides/persistent-rooms.md)
- [Offline-first state in the browser with SQLite WASM](docs/guides/offline-first.md)
- [Re-dispatch stored inbox rows to actors after a crash](docs/guides/inbox-redispatch.md)
- [Save an order and call an outside service together](docs/guides/transactional-outbox.md)

## Read more

- [Five-minute Node guide](https://solidobjects.dev/5min/node)
- [Virtual actors in TypeScript and Node.js](docs/virtual-actors.md)
- [Guide for coding agents](docs/agents.md)
- [One actor per account in a Hono app](docs/hono.md)
- [Comparisons with Restate, DBOS, RivetKit, and Graphile Worker](docs/comparisons.md)
- [Public API](docs/api.md)
- [Authorization](docs/authorization.md)
- [Errors and recovery](docs/errors-and-recovery.md)
- [Database schema](docs/database-schema.md)
- [Versioned benchmark results](https://github.com/cardmagic/solid-objects-js/blob/main/docs/benchmarks.md)
- [Versioning](docs/versioning.md)
- [Operations and recovery](docs/operations.md)
- [Observability and diagnostics](docs/observability.md)
- [Detailed architecture](docs/architecture.md)
- [Maintenance and continuity](docs/maintenance.md)
- [Detailed documentation](docs/)

The benchmarks, parity ledger, dashboard, browser setup, and exhaustive API
notes remain in `docs/`, where long documentation can be long on purpose.

## Status and license

Version 1.0 promises a stable public API. The correctness core has automated
coverage across the supported databases, browser runtime, recovery paths, and
packaged artifact. [Versioning](docs/versioning.md) says what a release can
change. The Cloudflare backend is experimental and is outside that promise.

Solid Objects is released under the [MIT License](MIT-LICENSE). It is an
independent project and is not affiliated with or endorsed by Cloudflare.
