# One actor per account in a Hono app

This page shows a Hono app on Node.js that gives each request a reference to one actor for the account of the caller. Requests for one account apply one at a time, in order. Requests for different accounts keep separate state. The example uses only the public API of Solid Objects, and the package adds no Hono middleware or export.

Solid Objects is an independent project. It is not affiliated with Hono.

## Requirements

- **Node.js 24.4 or newer.** The SQLite adapter needs `readBigInts` on `DatabaseSync`, and Node.js 24.4.0 is the first release that accepts it. Prefer Node.js 24.15 or newer, where `node:sqlite` is no longer experimental. Read [Supported versions](support.md). Hono itself supports older Node.js releases, so this floor comes from Solid Objects, not from Hono.
- **Hono in your application.** Install `hono` in your own app. Solid Objects does not depend on Hono.
- **The SQLite adapter.** The example runs on the SQLite adapter, `solid-objects/database/sqlite`. It does not run on the experimental Cloudflare backend. Nobody has tried it on a Hono runtime other than Node.js.

## The example

Each account has one `Account` actor, and its actor ID is the account ID. The actor keeps a balance and a list of entries. Its invariant is that the balance never goes below zero and always equals the deposits minus the withdrawals in `entries`. The actor itself refuses an amount that is not a positive whole number of cents, so the invariant holds for every caller, not only for the routes. A deposit that would make the balance larger than `Number.MAX_SAFE_INTEGER` returns `deposited: false`, so the balance never loses a cent to rounding. Save this module as `account-app.ts`:

```typescript
import { Hono, type Context } from "hono"
import { getCookie } from "hono/cookie"
import { createMiddleware } from "hono/factory"
import {
  Actor,
  createRuntime,
  Unauthorized,
  type ActorReference,
  type AuthorizationInput,
  type SolidObjectsRuntime,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

type Entry = { kind: "deposit" | "withdrawal"; amountCents: number }

function isPositiveCents(amountCents: unknown): amountCents is number {
  return typeof amountCents === "number" && Number.isSafeInteger(amountCents) && amountCents > 0
}

export class Account extends Actor {
  static override readonly actorType = "Account"

  balanceCents = 0
  entries: Entry[] = []

  get statement(): { balanceCents: number; entries: Entry[] } {
    return { balanceCents: this.balanceCents, entries: this.entries }
  }

  deposit({ amountCents }: { amountCents: number }): {
    deposited: boolean
    balanceCents: number
  } {
    if (!isPositiveCents(amountCents) || !Number.isSafeInteger(this.balanceCents + amountCents)) {
      return { deposited: false, balanceCents: this.balanceCents }
    }
    this.entries = [...this.entries, { kind: "deposit", amountCents }]
    this.balanceCents += amountCents
    return { deposited: true, balanceCents: this.balanceCents }
  }

  withdraw({ amountCents }: { amountCents: number }): {
    withdrawn: boolean
    balanceCents: number
  } {
    if (!isPositiveCents(amountCents) || amountCents > this.balanceCents) {
      return { withdrawn: false, balanceCents: this.balanceCents }
    }
    this.entries = [...this.entries, { kind: "withdrawal", amountCents }]
    this.balanceCents -= amountCents
    return { withdrawn: true, balanceCents: this.balanceCents }
  }
}

export type Principal = { readonly userId: string; readonly accountId: string }

const STAND_IN_SESSIONS: ReadonlyMap<string, Principal> = new Map([
  ["ada", { userId: "ada", accountId: "acme" }],
  ["grace", { userId: "grace", accountId: "globex" }],
])

function accountPolicy(operations: ReadonlySet<string>) {
  return ({ actorType, actorId, operation, authorizationContext }: AuthorizationInput) => {
    if (!isPrincipal(authorizationContext)) return false
    if (actorType !== Account.actorType) return false
    if (!operations.has(operation)) return false
    return actorId === authorizationContext.accountId
  }
}

function isPrincipal(value: unknown): value is Principal {
  if (typeof value !== "object" || value === null) return false
  if (!("userId" in value) || typeof value.userId !== "string") return false
  return "accountId" in value && typeof value.accountId === "string"
}

type AccountRoutes = { Variables: { account: ReturnType<ActorReference<Account>["with"]> } }

function accountSession(runtime: SolidObjectsRuntime) {
  return createMiddleware<AccountRoutes>(async (c, next): Promise<Response | void> => {
    const principal = STAND_IN_SESSIONS.get(getCookie(c, "session") ?? "")
    if (principal === undefined) return c.json({ error: "unauthenticated" }, 401)
    const accountId = c.req.param("accountId") ?? ""
    c.set("account", runtime.ref(Account, accountId).with({ authorizationContext: principal }))
    await next()
    if (c.error instanceof Unauthorized) c.res = c.json({ error: "forbidden" }, 403)
  })
}

async function requestedCents(c: Context): Promise<number | undefined> {
  const body: unknown = await c.req.json().catch(() => undefined)
  if (typeof body !== "object" || body === null || !("amountCents" in body)) return undefined
  const { amountCents } = body
  return isPositiveCents(amountCents) ? amountCents : undefined
}

export function accountApp({ runtime }: { runtime: SolidObjectsRuntime }): Hono<AccountRoutes> {
  const session = accountSession(runtime)
  const app = new Hono<AccountRoutes>()

  app.onError((error, c) => {
    if (!(error instanceof Unauthorized)) console.error(error)
    return c.json({ error: "internal_error" }, 500)
  })

  app.get("/accounts/:accountId", session, async (c) => c.json(await c.var.account.statement))

  app.post("/accounts/:accountId/deposits", session, async (c) => {
    const amountCents = await requestedCents(c)
    if (amountCents === undefined) return c.json({ error: "invalid_amount" }, 400)
    return c.json(await c.var.account.deposit({ amountCents }))
  })

  app.post("/accounts/:accountId/withdrawals", session, async (c) => {
    const amountCents = await requestedCents(c)
    if (amountCents === undefined) return c.json({ error: "invalid_amount" }, 400)
    return c.json(await c.var.account.withdraw({ amountCents }))
  })

  return app
}

export interface AccountService {
  readonly app: Hono<AccountRoutes>
  readonly runtime: SolidObjectsRuntime
  stop(): Promise<void>
}

export async function startAccountService({ path }: { path: string }): Promise<AccountService> {
  const runtime = createRuntime({
    database: sqlite({ path }),
    authorizeMessage: accountPolicy(new Set(["deposit", "withdraw"])),
    authorizeQuery: accountPolicy(new Set(["statement"])),
  })
  runtime.register(Account)
  try {
    await runtime.install()
  } catch (error) {
    await runtime.close()
    throw error
  }
  const shutdown = new AbortController()
  const running = runtime.run(shutdown.signal)
  running.catch((error: unknown) => {
    if (!shutdown.signal.aborted) console.error(error)
  })
  return {
    app: accountApp({ runtime }),
    runtime,
    async stop() {
      shutdown.abort()
      try {
        await running
      } finally {
        await runtime.close()
      }
    },
  }
}
```

## How a request reaches the actor

1. The `accountSession` middleware reads the `session` cookie and looks up the session record on the server.
2. If no record exists, the middleware returns 401. It returns before any actor call.
3. The middleware reads the account ID from the URL. It builds `runtime.ref(Account, accountId).with({ authorizationContext: principal })` and stores it with `c.set("account", ...)`.
4. The route handler reads the reference as `c.var.account` and calls an actor method on it.

The route handlers use direct calls. A direct call runs in the web process and returns the result of the actor method to the handler. Read the Hono pages on [middleware](https://hono.dev/docs/guides/middleware) and [the context](https://hono.dev/docs/api/context) for `createMiddleware`, `c.set`, and `c.var`.

## The session lookup is a stand-in

`STAND_IN_SESSIONS` is a stand-in for the session store of your application. Replace it with your own authentication. The principal must come from a record that the server keeps. Do not build it from an account ID that the client sends, or from a header value alone.

## The policy binds the principal to the account

Message, query, destruction, subscription, and administration policies deny by default. `accountPolicy` allows a call only when all of these conditions are true:

- The authorization context is a principal object.
- The actor type is `Account`.
- The operation is in the granted set: `deposit` and `withdraw` for messages, `statement` for queries.
- The actor ID is the account ID of the principal.

The URL names the account, and the session names the account that the caller owns. When they differ, the runtime throws `Unauthorized` before it writes a message. The actor state does not change, and the runtime records no turn.

Hono passes an error from a route handler to `onError` first. `onError` returns 500 and logs every error except `Unauthorized`. Then the middleware continues after `await next()` with the error in `c.error`. When `c.error` is `Unauthorized`, the middleware replaces the 500 response with 403.

Read [Authorization](authorization.md) for the other entry points.

## Why one actor and not a read-modify-write handler

A handler that reads the balance, waits for an `await`, and writes a new balance can lose an update. Two withdrawals read the same balance, and each writes its own result. The [race-conditions guide](guides/race-conditions.md) shows this failure in plain code.

The actor applies the calls for one account one at a time. In the test, two concurrent withdrawals of 3,000 cents from 10,000 cents both apply. One returns 7,000 and the other returns 4,000. The stored balance is 4,000 cents, with three entries. When two concurrent withdrawals of 6,000 cents compete, one applies and the other returns `withdrawn: false`.

## Start and stop the runtime with the server

`startAccountService` installs the schema and then starts `runtime.run(signal)` in the same process. Direct calls do not need it. Reminders, queued messages from `send`, and effects need it. `stop()` aborts the signal, waits until `run` returns, and always closes the runtime. It throws when `run` or `close` fails. If `run` fails while the server runs, the service logs the error at once, and `stop()` throws it again later. Direct calls do not depend on `run`, but no reminder or queued work runs in this process after that failure.

If no process runs `runtime.run(signal)`, reminders and queued work wait in SQL. They run when a process starts `runtime.run(signal)` again.

This snippet starts the app with `serve` from `@hono/node-server` and stops the runtime after the server closes. The test does not run this snippet, and this repository does not install `@hono/node-server`:

```typescript
import { serve } from "@hono/node-server"
import { startAccountService } from "./account-app.js"

const service = await startAccountService({ path: "accounts.sqlite3" })
const server = serve({ fetch: service.app.fetch, port: 3000 })

process.once("SIGTERM", () => {
  server.close(() => {
    service.stop().catch((error: unknown) => {
      console.error(error)
      process.exitCode = 1
    })
  })
})
```

When `stop()` throws, the snippet logs the error and sets a failing exit code.

## Run the test

`test/guide-hono.test.ts` sends requests with `app.request()`, as the Hono [testing guide](https://hono.dev/docs/guides/testing) shows. It opens no port. It uses a new SQLite file in a temporary directory, and it removes the directory after each test. From a clone of this repository:

```bash
pnpm install
pnpm exec vitest run test/guide-hono.test.ts
```

The test checks these results:

- Two concurrent withdrawals for one account both apply, one at a time, and the ledger stays equal to the balance.
- Two accounts keep separate state.
- A deposit that would push the balance past `Number.MAX_SAFE_INTEGER` returns `deposited: false`, and the state does not change.
- A session for one account that names another account in the URL gets 403. The state does not change, and the runtime records no message for that account.
- A request without a known session gets 401, and the runtime records no message.
