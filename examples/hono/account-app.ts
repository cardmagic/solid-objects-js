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
