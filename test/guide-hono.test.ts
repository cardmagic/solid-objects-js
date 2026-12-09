import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Unauthorized } from "../src/errors.js"
import { SolidObjectsRuntime } from "../src/runtime.js"
import {
  Account,
  startAccountService,
  type AccountService,
  type Principal,
} from "../examples/hono/account-app.js"

const page = readFileSync(new URL("../docs/hono.md", import.meta.url), "utf8")
const example = readFileSync(new URL("../examples/hono/account-app.ts", import.meta.url), "utf8")
const ada: Principal = { userId: "ada", accountId: "acme" }

type Statement = {
  balanceCents: number
  entries: { kind: "deposit" | "withdrawal"; amountCents: number }[]
}

let directory: string
let service: AccountService
let started: AccountService | undefined
let failingRuntime: SolidObjectsRuntime | undefined

beforeEach(async () => {
  started = undefined
  failingRuntime = undefined
  directory = await mkdtemp(join(tmpdir(), "guide-hono-"))
  service = await startAccountService({ path: join(directory, "accounts.sqlite3") })
  started = service
})

afterEach(async () => {
  vi.restoreAllMocks()
  const results = await Promise.allSettled([started?.stop(), failingRuntime?.close()])
  await rm(directory, { recursive: true, force: true })
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  )
  if (failure !== undefined) throw failure.reason
})

async function startFailingService(): Promise<AccountService> {
  const failing = await startAccountService({ path: join(directory, "failing.sqlite3") })
  failingRuntime = failing.runtime
  return failing
}

function post(path: string, options: { session?: string; amountCents?: unknown }) {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (options.session !== undefined) headers.cookie = `session=${options.session}`
  return service.app.request(path, {
    method: "POST",
    headers,
    body: JSON.stringify({ amountCents: options.amountCents }),
  })
}

async function statement(path: string, session: string): Promise<Statement> {
  const response = await service.app.request(path, { headers: { cookie: `session=${session}` } })
  expect(response.status).toBe(200)
  return (await response.json()) as Statement
}

function ledgerTotal(entries: Statement["entries"]): number {
  return entries.reduce(
    (total, entry) => total + (entry.kind === "deposit" ? entry.amountCents : -entry.amountCents),
    0,
  )
}

async function messageCount(actorId?: string): Promise<number> {
  const { runtime } = service
  const rows = await runtime.settings.database.connection((connection) =>
    connection.all<{ actor_id: string }>(
      `SELECT actor_id FROM ${runtime.repository.table("messages")}`,
    ),
  )
  return rows.filter((row) => actorId === undefined || row.actor_id === actorId).length
}

describe("the Hono page", () => {
  it("embeds the example source verbatim", () => {
    expect(page).toContain(`\`\`\`typescript\n${example}\`\`\``)
  })

  it("states the Node.js floor, the preferred release, and the supported backend", () => {
    expect(page).toMatch(/Node\.js 24\.4/)
    expect(page).toMatch(/24\.15/)
    expect(page).toContain("(support.md)")
    expect(page).toMatch(/SQLite adapter/)
    expect(page).toMatch(/does not run on the experimental Cloudflare backend/)
  })

  it("labels the session lookup as a stand-in for the application's authentication", () => {
    expect(example).toContain("STAND_IN_SESSIONS")
    expect(page).toMatch(/stand-in/)
    expect(page).toMatch(/replace[^.]*with your own authentication/i)
  })

  it("explains that onError skips the log for Unauthorized and the middleware returns 403", () => {
    expect(page).toContain("`onError` returns 500 and logs every error except `Unauthorized`.")
  })

  it("shows where runtime.run(signal) starts and stops with the server", () => {
    expect(page).toContain("runtime.run(signal)")
    expect(page).toContain('from "@hono/node-server"')
    expect(page).toMatch(/wait in SQL/)
  })

  it("says that stop() throws when run or close fails, without a claim about which error", () => {
    expect(page).toContain(
      "`stop()` aborts the signal, waits until `run` returns, and always closes the runtime. It throws when `run` or `close` fails.",
    )
    expect(page).not.toContain("then it throws the error from `run`")
  })

  it("handles a stop() failure in the serve snippet with a failing exit code", () => {
    expect(page).toContain("service.stop().catch((error: unknown) => {")
    expect(page).toContain("process.exitCode = 1")
  })

  it("is listed in the README Read more list", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
    const readMore = readme.slice(readme.indexOf("## Read more"))

    expect(readMore).toMatch(/^- \[[^\]]*Hono[^\]]*\]\(docs\/hono\.md\)$/m)
  })

  it("says that Solid Objects is not affiliated with Hono", () => {
    expect(page).toContain("Solid Objects is an independent project. It is not affiliated with")
    expect(page).toMatch(/not affiliated with Hono/)
  })
})

describe("the Hono example on SQLite", () => {
  it("applies two concurrent withdrawals for one account one at a time", async () => {
    expect(
      (await post("/accounts/acme/deposits", { session: "ada", amountCents: 10_000 })).status,
    ).toBe(200)

    const responses = await Promise.all([
      post("/accounts/acme/withdrawals", { session: "ada", amountCents: 3_000 }),
      post("/accounts/acme/withdrawals", { session: "ada", amountCents: 3_000 }),
    ])
    const results = (await Promise.all(responses.map((response) => response.json()))) as {
      withdrawn: boolean
      balanceCents: number
    }[]

    expect(responses.map((response) => response.status)).toEqual([200, 200])
    expect(results.every((result) => result.withdrawn)).toBe(true)
    expect(
      results.map((result) => result.balanceCents).sort((left, right) => left - right),
    ).toEqual([4_000, 7_000])
    const persisted = await statement("/accounts/acme", "ada")
    expect(persisted.balanceCents).toBe(4_000)
    expect(persisted.entries).toHaveLength(3)
    expect(ledgerTotal(persisted.entries)).toBe(persisted.balanceCents)
  })

  it("keeps the balance at or above zero when two withdrawals compete for the same money", async () => {
    await post("/accounts/acme/deposits", { session: "ada", amountCents: 10_000 })

    const responses = await Promise.all([
      post("/accounts/acme/withdrawals", { session: "ada", amountCents: 6_000 }),
      post("/accounts/acme/withdrawals", { session: "ada", amountCents: 6_000 }),
    ])
    const results = (await Promise.all(responses.map((response) => response.json()))) as {
      withdrawn: boolean
    }[]

    expect(results.map((result) => result.withdrawn).sort()).toEqual([false, true])
    const persisted = await statement("/accounts/acme", "ada")
    expect(persisted.balanceCents).toBe(4_000)
    expect(ledgerTotal(persisted.entries)).toBe(persisted.balanceCents)
  })

  it("refuses a deposit that would push the balance past the safe integer limit", async () => {
    await post("/accounts/acme/deposits", {
      session: "ada",
      amountCents: Number.MAX_SAFE_INTEGER,
    })

    const response = await post("/accounts/acme/deposits", { session: "ada", amountCents: 2 })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      deposited: false,
      balanceCents: Number.MAX_SAFE_INTEGER,
    })
    expect(await statement("/accounts/acme", "ada")).toEqual({
      balanceCents: Number.MAX_SAFE_INTEGER,
      entries: [{ kind: "deposit", amountCents: Number.MAX_SAFE_INTEGER }],
    })
  })

  it("refuses an amount that is not a positive whole number of cents in the actor itself", async () => {
    const account = service.runtime.ref(Account, "acme").with({ authorizationContext: ada })
    await account.deposit({ amountCents: 1_000 })

    for (const amountCents of [-500, 0, 1.5]) {
      await expect(account.deposit({ amountCents })).resolves.toEqual({
        deposited: false,
        balanceCents: 1_000,
      })
      await expect(account.withdraw({ amountCents })).resolves.toEqual({
        withdrawn: false,
        balanceCents: 1_000,
      })
    }
    expect(await account.statement).toEqual({
      balanceCents: 1_000,
      entries: [{ kind: "deposit", amountCents: 1_000 }],
    })
  })

  it("keeps separate state for two accounts", async () => {
    await Promise.all([
      post("/accounts/acme/deposits", { session: "ada", amountCents: 2_500 }),
      post("/accounts/globex/deposits", { session: "grace", amountCents: 900 }),
    ])

    expect(await statement("/accounts/acme", "ada")).toEqual({
      balanceCents: 2_500,
      entries: [{ kind: "deposit", amountCents: 2_500 }],
    })
    expect(await statement("/accounts/globex", "grace")).toEqual({
      balanceCents: 900,
      entries: [{ kind: "deposit", amountCents: 900 }],
    })
  })

  it("maps the Unauthorized error for another account to 403 and records no turn", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)
    await post("/accounts/globex/deposits", { session: "grace", amountCents: 900 })
    const before = await messageCount("globex")

    const response = await post("/accounts/globex/withdrawals", {
      session: "ada",
      amountCents: 900,
    })

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: "forbidden" })
    expect(await messageCount("globex")).toBe(before)
    expect(await statement("/accounts/globex", "grace")).toEqual({
      balanceCents: 900,
      entries: [{ kind: "deposit", amountCents: 900 }],
    })
    expect(
      (await service.app.request("/accounts/globex", { headers: { cookie: "session=ada" } }))
        .status,
    ).toBe(403)
    expect(consoleError).not.toHaveBeenCalled()
  })

  it("rejects the principal of one account on another account with the library's Unauthorized", async () => {
    await expect(
      service.runtime
        .ref(Account, "globex")
        .with({ authorizationContext: ada })
        .deposit({ amountCents: 900 }),
    ).rejects.toBeInstanceOf(Unauthorized)
    await expect(
      service.runtime
        .ref(Account, "acme")
        .with({ authorizationContext: ada })
        .deposit({ amountCents: 900 }),
    ).resolves.toEqual({ deposited: true, balanceCents: 900 })
  })

  it("answers 401 before any actor call when the request has no known session", async () => {
    const missing = await post("/accounts/acme/deposits", { amountCents: 500 })
    const unknown = await post("/accounts/acme/deposits", { session: "eve", amountCents: 500 })

    expect(missing.status).toBe(401)
    expect(unknown.status).toBe(401)
    expect(await missing.json()).toEqual({ error: "unauthenticated" })
    expect(await messageCount()).toBe(0)
  })

  it("answers 400 for an amount that is not a positive whole number of cents", async () => {
    for (const amountCents of [0, -500, 1.5, "500", undefined]) {
      expect((await post("/accounts/acme/deposits", { session: "ada", amountCents })).status).toBe(
        400,
      )
    }
    expect(await messageCount()).toBe(0)
  })

  it("closes the runtime when runtime.run rejects during stop", async () => {
    const failure = new Error("a component failed during shutdown")
    vi.spyOn(SolidObjectsRuntime.prototype, "run").mockImplementation(
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(failure), { once: true })
        }),
    )
    const close = vi.spyOn(SolidObjectsRuntime.prototype, "close")
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const failing = await startFailingService()

    await expect(failing.stop()).rejects.toBe(failure)
    expect(close.mock.contexts).toEqual([failing.runtime])
    expect(consoleError).not.toHaveBeenCalled()
  })

  it("logs a runtime.run failure while the service runs and throws it again from stop", async () => {
    const failure = new Error("a component failed while the service ran")
    vi.spyOn(SolidObjectsRuntime.prototype, "run").mockRejectedValue(failure)
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const failing = await startFailingService()
    await new Promise((resolve) => setImmediate(resolve))

    expect(consoleError).toHaveBeenCalledWith(failure)
    await expect(failing.stop()).rejects.toBe(failure)
  })

  it("runs queued work while the service runs", async () => {
    const message = await service.runtime
      .ref(Account, "acme")
      .send.with({ authorizationContext: ada })
      .deposit({ amountCents: 700 })

    await expect(
      message.wait({ timeoutMilliseconds: 5_000, authorizationContext: ada }),
    ).resolves.toEqual({ deposited: true, balanceCents: 700 })
  })
})
