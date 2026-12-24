import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import {
  createDashboard,
  type DashboardRequestContext,
  type DashboardSession,
} from "../src/web/index.js"

class AlphaActor extends Actor {
  static override readonly actorType = "AlphaActor"

  fail({ tag }: { tag: string }): number {
    throw new Error(`alpha failed ${tag}`)
  }
}

class BetaActor extends Actor {
  static override readonly actorType = "BetaActor"

  fail({ tag }: { tag: string }): number {
    throw new Error(`beta failed ${tag}`)
  }
}

class TestSession implements DashboardSession {
  readonly values = new Map<string, string>()

  read(key: string): string | undefined {
    return this.values.get(key)
  }

  write(key: string, value: string): void {
    this.values.set(key, value)
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("dashboard dead letters actor filter", () => {
  it("filters dead letters by actor type and exact actor ID", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedFilterableDeadLetters(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const all = await dashboard.fetch(request("/dead-letters"), context())
    const allBody = await all.text()
    expect(all.status).toBe(200)
    expect(allBody).toContain(
      "<tr><th>Operation</th><th>Actor</th><th>Actor ID</th><th>Attempts</th><th>Failed</th></tr>",
    )
    expect(allBody).toContain("1–5 of 5")
    for (const row of seededRows) {
      expect(allBody).toContain(`<td>${row.actorType}</td><td>${row.actorId}</td>`)
    }

    const byType = await dashboard.fetch(request("/dead-letters?actor_type=AlphaActor"), context())
    const byTypeBody = await byType.text()
    expect(byType.status).toBe(200)
    expect(byTypeBody).toContain("1–3 of 3")
    expect(byTypeBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(byTypeBody).toContain("<td>AlphaActor</td><td>a2</td>")
    expect(byTypeBody).toContain("<td>AlphaActor</td><td>a10</td>")
    expect(byTypeBody).not.toContain("<td>BetaActor</td>")

    const byId = await dashboard.fetch(request("/dead-letters?actor_id=a1"), context())
    const byIdBody = await byId.text()
    expect(byId.status).toBe(200)
    expect(byIdBody).toContain("1–2 of 2")
    expect(byIdBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(byIdBody).toContain("<td>BetaActor</td><td>a1</td>")
    expect(byIdBody).not.toContain("<td>AlphaActor</td><td>a2</td>")
    expect(byIdBody).not.toContain("<td>AlphaActor</td><td>a10</td>")
    expect(byIdBody).not.toContain("<td>BetaActor</td><td>b1</td>")

    const both = await dashboard.fetch(
      request("/dead-letters?actor_type=AlphaActor&actor_id=a2"),
      context(),
    )
    const bothBody = await both.text()
    expect(both.status).toBe(200)
    expect(bothBody).toContain("1–1 of 1")
    expect(bothBody).toContain("<td>AlphaActor</td><td>a2</td>")
    expect(bothBody).not.toContain("<td>AlphaActor</td><td>a1</td>")
    expect(bothBody).not.toContain("<td>AlphaActor</td><td>a10</td>")
    expect(bothBody).not.toContain("<td>BetaActor</td>")

    const mismatch = await dashboard.fetch(
      request("/dead-letters?actor_type=BetaActor&actor_id=a2"),
      context(),
    )
    const mismatchBody = await mismatch.text()
    expect(mismatch.status).toBe(200)
    expect(mismatchBody).toContain('<p class="empty">No records</p>')
    expect(mismatchBody).not.toContain("<td>AlphaActor</td>")
    expect(mismatchBody).not.toContain("<td>BetaActor</td>")
  })

  it("prefills the actor filters in one GET form and escapes values", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedFilterableDeadLetters(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const unfiltered = await dashboard.fetch(request("/dead-letters"), context())
    const unfilteredBody = await unfiltered.text()
    expect(unfiltered.status).toBe(200)
    expect(unfilteredBody).toContain(
      '<form class="filters" method="get" action="/dead-letters"><input name="actor_type" placeholder="Actor type" value=""><input name="actor_id" placeholder="Actor ID" value=""><button type="submit">Filter</button></form>',
    )

    const response = await dashboard.fetch(
      request("/dead-letters?actor_type=AlphaActor&actor_id=a1"),
      context(),
    )
    const body = await response.text()
    expect(response.status).toBe(200)
    expect(body).toContain(
      '<form class="filters" method="get" action="/dead-letters"><input name="actor_type" placeholder="Actor type" value="AlphaActor"><input name="actor_id" placeholder="Actor ID" value="a1"><button type="submit">Filter</button></form>',
    )
    expect(body).toContain("1–1 of 1")
    expect(body).toContain("<td>AlphaActor</td><td>a1</td>")

    const escaped = await dashboard.fetch(
      request("/dead-letters?actor_type=%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E"),
      context(),
    )
    const escapedBody = await escaped.text()
    expect(escaped.status).toBe(200)
    expect(escapedBody).toContain(
      'name="actor_type" placeholder="Actor type" value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"',
    )
    expect(escapedBody).not.toContain("<script>alert(1)</script>")
  })

  it("keeps actor filters through pagination", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedFilterableDeadLetters(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context()

    const firstPage = await dashboard.fetch(
      request("/dead-letters?actor_type=AlphaActor&per_page=1"),
      requestContext,
    )
    const firstPageBody = await firstPage.text()
    expect(firstPage.status).toBe(200)
    expect(firstPageBody).toContain("1–1 of 3")
    expect(firstPageBody).not.toContain("<td>BetaActor</td>")
    expect(firstPageBody).toContain(
      'href="/dead-letters?actor_type=AlphaActor&amp;per_page=1&amp;page=2"',
    )
    expect(firstPageBody).toContain('name="actor_type" placeholder="Actor type" value="AlphaActor"')

    const secondPage = await dashboard.fetch(
      request("/dead-letters?actor_type=AlphaActor&per_page=1&page=2"),
      requestContext,
    )
    const secondPageBody = await secondPage.text()
    expect(secondPage.status).toBe(200)
    expect(secondPageBody).toContain("2–2 of 3")
    expect(secondPageBody).not.toContain("<td>BetaActor</td>")
    expect(secondPageBody).toContain(
      'href="/dead-letters?actor_type=AlphaActor&amp;per_page=1&amp;page=1"',
    )
    expect(secondPageBody).toContain(
      'href="/dead-letters?actor_type=AlphaActor&amp;per_page=1&amp;page=3"',
    )

    const alphaIds = ["a1", "a2", "a10"]
    const firstPageIds = alphaIds.filter((id) =>
      firstPageBody.includes(`<td>AlphaActor</td><td>${id}</td>`),
    )
    const secondPageIds = alphaIds.filter((id) =>
      secondPageBody.includes(`<td>AlphaActor</td><td>${id}</td>`),
    )
    expect(firstPageIds).toHaveLength(1)
    expect(secondPageIds).toHaveLength(1)
    expect(firstPageIds[0]).not.toBe(secondPageIds[0])

    const byIdPage = await dashboard.fetch(
      request("/dead-letters?actor_id=a1&per_page=1"),
      requestContext,
    )
    const byIdPageBody = await byIdPage.text()
    expect(byIdPage.status).toBe(200)
    expect(byIdPageBody).toContain("1–1 of 2")
    expect(byIdPageBody).toContain('href="/dead-letters?actor_id=a1&amp;per_page=1&amp;page=2"')
    expect(byIdPageBody).not.toContain("<td>AlphaActor</td><td>a10</td>")
    expect(byIdPageBody).not.toContain("<td>AlphaActor</td><td>a2</td>")
    expect(byIdPageBody).not.toContain("<td>BetaActor</td><td>b1</td>")

    const byIdSecondPage = await dashboard.fetch(
      request("/dead-letters?actor_id=a1&per_page=1&page=2"),
      requestContext,
    )
    const byIdSecondPageBody = await byIdSecondPage.text()
    expect(byIdSecondPage.status).toBe(200)
    expect(byIdSecondPageBody).toContain("2–2 of 2")
    expect(byIdSecondPageBody).toContain(
      'href="/dead-letters?actor_id=a1&amp;per_page=1&amp;page=1"',
    )
  })

  it("treats empty filter values as no filter", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedFilterableDeadLetters(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request("/dead-letters?actor_type=&actor_id="),
      context(),
    )
    const body = await response.text()
    expect(response.status).toBe(200)
    expect(body).toContain("1–5 of 5")
    for (const row of seededRows) {
      expect(body).toContain(`<td>${row.actorType}</td><td>${row.actorId}</td>`)
    }
    expect(body).toContain(
      '<form class="filters" method="get" action="/dead-letters"><input name="actor_type" placeholder="Actor type" value=""><input name="actor_id" placeholder="Actor ID" value=""><button type="submit">Filter</button></form>',
    )
  })

  it("keeps the single index/dead_letters authorization check", async () => {
    const checks: { action: string; resource: string }[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        checks.push({ action: input.action, resource: input.resource })
        return true
      },
    })
    await runtime.install()
    await seedFilterableDeadLetters(runtime)
    checks.length = 0
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request("/dead-letters?actor_type=AlphaActor&actor_id=a1"),
      context(),
    )

    expect(response.status).toBe(200)
    expect(checks.map(({ action, resource }) => ({ action, resource }))).toEqual([
      { action: "index", resource: "dead_letters" },
    ])
  })

  it.each(["authorized-read-only", "public-read-only"] as const)(
    "filters dead letters in %s dashboards",
    async (access) => {
      runtime = configuredRuntime()
      await runtime.install()
      await seedFilterableDeadLetters(runtime)
      const dashboard = createDashboard({ runtime, mountPath: "/", access })
      const requestContext: DashboardRequestContext = access === "public-read-only" ? {} : context()

      const response = await dashboard.fetch(
        request("/dead-letters?actor_type=AlphaActor&actor_id=a1"),
        requestContext,
      )
      const body = await response.text()

      expect(response.status).toBe(200)
      expect(body).toContain("Read only")
      expect(body).toContain(
        "<tr><th>Operation</th><th>Actor</th><th>Actor ID</th><th>Attempts</th><th>Failed</th></tr>",
      )
      expect(body).toContain('name="actor_type" placeholder="Actor type" value="AlphaActor"')
      expect(body).toContain('name="actor_id" placeholder="Actor ID" value="a1"')
      expect(body).toContain("1–1 of 1")
      expect(body).toContain("<td>AlphaActor</td><td>a1</td>")
      expect(body).not.toContain("<td>AlphaActor</td><td>a2</td>")
      expect(body).not.toContain("<td>BetaActor</td>")
    },
  )
})

const seededRows = [
  { actorType: "AlphaActor", actorId: "a1" },
  { actorType: "AlphaActor", actorId: "a2" },
  { actorType: "AlphaActor", actorId: "a10" },
  { actorType: "BetaActor", actorId: "a1" },
  { actorType: "BetaActor", actorId: "b1" },
] as const

async function seedFilterableDeadLetters(started: SolidObjectsRuntime): Promise<void> {
  const messages = [
    await AlphaActor.ref("a1").send.fail({ tag: "a1" }),
    await AlphaActor.ref("a2").send.fail({ tag: "a2" }),
    await AlphaActor.ref("a10").send.fail({ tag: "a10" }),
    await BetaActor.ref("a1").send.fail({ tag: "a1" }),
    await BetaActor.ref("b1").send.fail({ tag: "b1" }),
  ]
  await started.worker().runUntilIdle()
  for (const message of messages) {
    expect(await message.status()).toBe("dead")
  }
  expect(await started.deadLetters.all({ authorizationContext: "operator" })).toHaveLength(5)
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    maxAttempts: 1,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  })
  runtime.register(AlphaActor)
  runtime.register(BetaActor)
  return runtime
}

function context(): DashboardRequestContext {
  return { authorizationContext: { source: "test" }, session: new TestSession() }
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(new URL(path, "http://example.test"), init)
}
