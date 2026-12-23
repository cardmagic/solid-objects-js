import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import type { ReconciliationInstance } from "../src/reconciliation.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import {
  createDashboard,
  type DashboardRequestContext,
  type DashboardSession,
} from "../src/web/index.js"
import { escapeHtml } from "../src/web/render.js"

class ReconciledActor extends Actor {
  static override readonly actorType = "ReconciledActor"

  status = "new"

  setStatus({ status }: { status: string }): void {
    this.status = status
  }
}

class CompanionActor extends Actor {
  static override readonly actorType = "CompanionActor"

  ping(): void {}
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

describe("dashboard reconciliation", () => {
  it("lists the same active instances as the runtime API", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    await createInstances(runtime)
    const expected = await runtime.reconciliation.active({
      authorizationContext: { source: "test" },
    })
    expect(expected.items).toHaveLength(3)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/reconciliation"), context())
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).not.toContain('class="pagination"')
    expect(body).toContain(
      "<thead><tr><th>Instance</th><th>Actor type</th><th>Actor ID</th><th>State version</th><th>Revision</th><th>Status</th><th>Created</th><th>Updated</th></tr></thead>",
    )
    const rows = tableRows(body)
    expect(rows).toHaveLength(expected.items.length)
    expect(rows).toEqual(expected.items.map((instance) => expectedRow(instance)))
    expect(rows.map((cells) => cells[2])).toContain("lost")
    expect(rows.map((cells) => cells[5])).not.toContain("paused")
    expect(body).not.toContain('method="post"')
  })

  it("filters by actor type and keeps the submitted value", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    await createInstances(runtime)
    const expected = await runtime.reconciliation.active({
      actorType: CompanionActor.actorType,
      authorizationContext: { source: "test" },
    })
    expect(expected.items.map((instance) => instance.actorId)).toEqual(["companion"])
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request(`/reconciliation?actor_type=${CompanionActor.actorType}`),
      context(),
    )
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(tableRows(body)).toEqual(expected.items.map((instance) => expectedRow(instance)))
    expect(body).toContain(
      `<input name="actor_type" placeholder="Actor type" value="${CompanionActor.actorType}">`,
    )
  })

  it("serves quiet instances, defaulting quiet_for_ms to zero and passing the filter through", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    await createInstances(runtime)
    const defaultQuiet = await runtime.reconciliation.withoutPendingWork({
      quietForMilliseconds: 0,
      authorizationContext: { source: "test" },
    })
    expect(defaultQuiet.items.map((instance) => instance.actorId).sort()).toEqual([
      "companion",
      "lost",
      "recent",
    ])
    const settled = await runtime.reconciliation.withoutPendingWork({
      quietForMilliseconds: 6 * 60 * 60 * 1_000,
      authorizationContext: { source: "test" },
    })
    expect(settled.items.map((instance) => instance.actorId)).toEqual(["lost"])
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const quietResponse = await dashboard.fetch(request("/reconciliation?view=quiet"), context())
    const quietBody = await quietResponse.text()

    expect(quietResponse.status).toBe(200)
    expect(tableRows(quietBody)).toEqual(
      defaultQuiet.items.map((instance) => expectedRow(instance)),
    )
    expect(quietBody).toContain('<input name="view" placeholder="View" value="quiet">')
    expect(quietBody).toContain('<input name="quiet_for_ms" placeholder="Quiet for ms" value="">')

    const settledResponse = await dashboard.fetch(
      request("/reconciliation?view=quiet&quiet_for_ms=21600000"),
      context(),
    )
    const settledBody = await settledResponse.text()

    expect(settledResponse.status).toBe(200)
    expect(tableRows(settledBody)).toEqual(settled.items.map((instance) => expectedRow(instance)))
    expect(settledBody).toContain(
      '<input name="quiet_for_ms" placeholder="Quiet for ms" value="21600000">',
    )

    const activeResponse = await dashboard.fetch(
      request("/reconciliation?view=active&quiet_for_ms=not-a-number"),
      context(),
    )
    expect(activeResponse.status).toBe(200)
  })

  it("links to the next page with the current filters and cursor", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    for (const actorId of ["one", "two", "three"]) {
      await ReconciledActor.ref(actorId).setStatus({ status: "active" })
    }
    const first = await runtime.reconciliation.active({
      limit: 2,
      authorizationContext: { source: "test" },
    })
    expect(first.items).toHaveLength(2)
    expect(first.nextCursor).not.toBeNull()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request(`/reconciliation?view=active&actor_type=${ReconciledActor.actorType}&limit=2`),
      context(),
    )
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(tableRows(body)).toEqual(first.items.map((instance) => expectedRow(instance)))
    const nextHref = nextLink(body)
    expect(nextHref).not.toBeUndefined()
    const nextUrl = new URL(nextHref ?? "", "http://example.test")
    expect(nextUrl.pathname).toBe("/reconciliation")
    expect(nextUrl.search).toBe(
      `?view=active&actor_type=${ReconciledActor.actorType}&limit=2&cursor=${first.nextCursor}`,
    )

    const secondResponse = await dashboard.fetch(
      request(`${nextUrl.pathname}${nextUrl.search}`),
      context(),
    )
    const secondBody = await secondResponse.text()
    const second = await runtime.reconciliation.active({
      limit: 2,
      cursor: first.nextCursor ?? "",
      authorizationContext: { source: "test" },
    })

    expect(secondResponse.status).toBe(200)
    expect(second.items).toHaveLength(1)
    expect(second.nextCursor).toBeNull()
    expect(tableRows(secondBody)).toEqual(second.items.map((instance) => expectedRow(instance)))
    expect(nextLink(secondBody)).toBeUndefined()
    expect(secondBody).not.toContain('class="pagination"')
  })

  it("keeps quiet_for_ms in the next page link", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    await ReconciledActor.ref("lost-one").setStatus({ status: "active" })
    await ReconciledActor.ref("lost-two").setStatus({ status: "active" })
    await ReconciliationFixture.age(runtime, "lost-one")
    await ReconciliationFixture.age(runtime, "lost-two")
    const first = await runtime.reconciliation.withoutPendingWork({
      quietForMilliseconds: 0,
      limit: 1,
      authorizationContext: { source: "test" },
    })
    expect(first.items).toHaveLength(1)
    expect(first.nextCursor).not.toBeNull()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request("/reconciliation?view=quiet&quiet_for_ms=0&limit=1"),
      context(),
    )
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(tableRows(body)).toEqual(first.items.map((instance) => expectedRow(instance)))
    const nextHref = nextLink(body)
    expect(nextHref).not.toBeUndefined()
    expect(new URL(nextHref ?? "", "http://example.test").search).toBe(
      `?view=quiet&quiet_for_ms=0&limit=1&cursor=${first.nextCursor}`,
    )
  })

  it("renders status 422 with the view error text when the view is invalid", async () => {
    const seen: { action: string; resource: string }[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        seen.push({ action: input.action, resource: input.resource })
        return true
      },
    })
    await runtime.install()
    await createInstances(runtime)
    seen.length = 0
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    for (const view of ["orphaned", "bogus", "ACTIVE"]) {
      const response = await dashboard.fetch(request(`/reconciliation?view=${view}`), context())
      const body = await response.text()

      expect(response.status, view).toBe(422)
      expect(body, view).toContain(
        '<div class="flash-error" role="alert">TypeError: reconciliation view must be active or quiet</div>',
      )
      expect(body, view).toContain(`<input name="view" placeholder="View" value="${view}">`)
      expect(body, view).not.toContain("<tbody>")
      expect(body.indexOf('class="flash-error"'), view).toBeLessThan(
        body.indexOf('class="filters"'),
      )
    }
    expect(seen).toEqual([
      { action: "index", resource: "instances" },
      { action: "index", resource: "instances" },
      { action: "index", resource: "instances" },
    ])
  })

  it("renders status 422 with the runtime error text for an invalid limit or quiet time", async () => {
    const seen: { action: string; resource: string }[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        seen.push({ action: input.action, resource: input.resource })
        return true
      },
    })
    await runtime.install()
    await createInstances(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    for (const limit of ["0", "1001", "abc"]) {
      seen.length = 0
      const response = await dashboard.fetch(request(`/reconciliation?limit=${limit}`), context())
      const body = await response.text()

      expect(response.status, limit).toBe(422)
      expect(body, limit).toContain(
        '<div class="flash-error" role="alert">TypeError: reconciliation limit must be an integer between 1 and 1000</div>',
      )
      expect(body, limit).not.toContain("<tbody>")
      expect(seen, limit).toEqual([
        { action: "index", resource: "instances" },
        { action: "active", resource: "instances" },
      ])
    }

    for (const quietForMs of ["-1", "abc"]) {
      seen.length = 0
      const response = await dashboard.fetch(
        request(`/reconciliation?view=quiet&quiet_for_ms=${quietForMs}`),
        context(),
      )
      const body = await response.text()

      expect(response.status, quietForMs).toBe(422)
      expect(body, quietForMs).toContain(
        '<div class="flash-error" role="alert">TypeError: quietForMilliseconds must be a non-negative number</div>',
      )
      expect(body, quietForMs).not.toContain("<tbody>")
      expect(seen, quietForMs).toEqual([
        { action: "index", resource: "instances" },
        { action: "withoutPendingWork", resource: "instances" },
      ])
    }
  })

  it("renders the empty state when no instances exist", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    for (const path of ["/reconciliation", "/reconciliation?view=quiet"]) {
      const response = await dashboard.fetch(request(path), context())
      const body = await response.text()

      expect(response.status, path).toBe(200)
      expect(body, path).toContain('<p class="empty">No records</p>')
      expect(body, path).not.toContain("<tbody>")
      expect(body, path).not.toContain('class="pagination"')
    }
  })

  it("links to the page from the navigation and keeps the mount path", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const { id } = await ReconciliationFixture.instance(runtime, "lost")
    const dashboard = createDashboard({ runtime, mountPath: "/solid-objects/dashboard" })

    const reminders = await dashboard.fetch(
      request("/solid-objects/dashboard/reminders"),
      context(),
    )
    expect(reminders.status).toBe(200)
    expect(await reminders.text()).toContain(
      '<a href="/solid-objects/dashboard/reconciliation">Reconciliation</a>',
    )

    const reconciliation = await dashboard.fetch(
      request("/solid-objects/dashboard/reconciliation"),
      context(),
    )
    const reconciliationBody = await reconciliation.text()
    expect(reconciliation.status).toBe(200)
    expect(reconciliationBody).toContain(
      '<a href="/solid-objects/dashboard/reconciliation" aria-current="page">Reconciliation</a>',
    )
    expect(reconciliationBody).toContain(
      '<form class="filters" method="get" action="/solid-objects/dashboard/reconciliation">',
    )
    expect(reconciliationBody).toContain(
      `<a href="/solid-objects/dashboard/instances/${id}">ReconciledActor</a>`,
    )
  })

  it("escapes request-derived filter values and rendered instance values", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const { id } = await ReconciliationFixture.instance(runtime, "lost")
    await runtime.settings.database.connection((connection) =>
      connection.run(
        `UPDATE ${runtime?.repository.table("instances")} SET actor_id = ? WHERE id = ?`,
        ["<script>alert(1)</script>", id],
      ),
    )
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request("/reconciliation?view=%3Cscript%3Ealert(1)%3C%2Fscript%3E"),
      context(),
    )
    const body = await response.text()
    expect(response.status).toBe(422)
    expect(body).not.toContain("<script>alert(1)</script>")
    expect(body).toContain('value="&lt;script&gt;alert(1)&lt;/script&gt;"')
    expect(tableRows(body)).toEqual([])

    const actorFilter = await dashboard.fetch(
      request("/reconciliation?actor_type=%3Cscript%3Ealert(1)%3C%2Fscript%3E&limit=1"),
      context(),
    )
    const actorFilterBody = await actorFilter.text()
    expect(actorFilter.status).toBe(200)
    expect(actorFilterBody).not.toContain("<script>alert(1)</script>")
    expect(actorFilterBody).toContain(
      '<input name="actor_type" placeholder="Actor type" value="&lt;script&gt;alert(1)&lt;/script&gt;">',
    )

    const quiet = await dashboard.fetch(
      request("/reconciliation?view=quiet&quiet_for_ms=%22%3E%3Cimg%3E"),
      context(),
    )
    const quietBody = await quiet.text()
    expect(quiet.status).toBe(422)
    expect(quietBody).not.toContain("<img>")
    expect(quietBody).toContain(
      '<input name="quiet_for_ms" placeholder="Quiet for ms" value="&quot;&gt;&lt;img&gt;">',
    )

    const listed = await dashboard.fetch(request("/reconciliation"), context())
    const listedBody = await listed.text()
    expect(listed.status).toBe(200)
    expect(listedBody).not.toContain("<script>alert(1)</script>")
    expect(tableRows(listedBody)[0]?.[2]).toBe("&lt;script&gt;alert(1)&lt;/script&gt;")
  })

  it("serves the page in authorized read-only mode without mutation controls", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    await createInstances(runtime)
    const dashboard = createDashboard({
      runtime,
      mountPath: "/",
      access: "authorized-read-only",
    })

    const response = await dashboard.fetch(request("/reconciliation"), {
      authorizationContext: { source: "test" },
    })
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain("Operator dashboard · Read only")
    expect(tableRows(body)).toHaveLength(3)
    expect(body).not.toContain('method="post"')
  })

  it("skips the route policy in public read-only mode but applies the runtime check", async () => {
    const seen: { action: string; resource: string; authorizationContext: unknown }[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        seen.push({
          action: input.action,
          resource: input.resource,
          authorizationContext: input.authorizationContext,
        })
        return false
      },
    })
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/", access: "public-read-only" })

    for (const [path, action] of [
      ["/reconciliation", "active"],
      ["/reconciliation?view=quiet", "withoutPendingWork"],
    ] as const) {
      seen.length = 0
      const response = await dashboard.fetch(request(path), {})

      expect(response.status, path).toBe(403)
      expect(await response.text(), path).toBe("Forbidden")
      expect(seen, path).toEqual([
        { action, resource: "instances", authorizationContext: undefined },
      ])
    }
  })

  it("serves reconciliation in public read-only mode when the runtime check allows it", async () => {
    const seen: { action: string; resource: string }[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        seen.push({ action: input.action, resource: input.resource })
        return true
      },
    })
    await runtime.install()
    await createInstances(runtime)
    seen.length = 0
    const dashboard = createDashboard({ runtime, mountPath: "/", access: "public-read-only" })

    const active = await dashboard.fetch(request("/reconciliation"), {})
    expect(active.status).toBe(200)
    expect(await active.text()).toContain("Read only")
    const quiet = await dashboard.fetch(request("/reconciliation?view=quiet"), {})
    expect(quiet.status).toBe(200)
    expect(await quiet.text()).toContain("Read only")
    expect(seen).toEqual([
      { action: "active", resource: "instances" },
      { action: "withoutPendingWork", resource: "instances" },
    ])
  })

  it("denies the page by default before reading instances", async () => {
    const seen: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        seen.push(input)
        return false
      },
    })
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/reconciliation"), context())

    expect(response.status).toBe(403)
    expect(await response.text()).toBe("Forbidden")
    expect(seen).toEqual([
      expect.objectContaining({
        action: "index",
        resource: "instances",
        authorizationContext: { source: "test" },
      }),
    ])
  })

  it("denies the page when the runtime refuses the reconciliation read", async () => {
    const seen: { action: string; resource: string; authorizationContext: unknown }[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        seen.push({
          action: input.action,
          resource: input.resource,
          authorizationContext: input.authorizationContext,
        })
        return input.action === "index"
      },
    })
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    for (const [path, action] of [
      ["/reconciliation?actor_type=ReconciledActor", "active"],
      ["/reconciliation?view=quiet&quiet_for_ms=0", "withoutPendingWork"],
    ] as const) {
      seen.length = 0
      const response = await dashboard.fetch(request(path), context())

      expect(response.status, path).toBe(403)
      expect(await response.text(), path).toBe("Forbidden")
      expect(seen, path).toEqual([
        { action: "index", resource: "instances", authorizationContext: { source: "test" } },
        { action, resource: "instances", authorizationContext: { source: "test" } },
      ])
    }
  })
})

function tableRows(body: string): string[][] {
  const match = body.match(/<tbody>([\s\S]*)<\/tbody>/)
  if (!match?.[1]) return []
  return [...match[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((row) =>
    [...(row[1] ?? "").matchAll(/<td>([\s\S]*?)<\/td>/g)].map((cell) => cell[1] ?? ""),
  )
}

function nextLink(body: string): string | undefined {
  return body
    .match(
      /<div class="pagination"><span><a class="button button-secondary" href="([^"]+)">Next<\/a><\/span><\/div>/,
    )?.[1]
    ?.replaceAll("&amp;", "&")
}

function expectedRow(instance: ReconciliationInstance): string[] {
  const createdAt = instance.createdAt.toISOString()
  const updatedAt = instance.updatedAt.toISOString()
  return [
    escapeHtml(instance.id),
    `<a href="/instances/${escapeHtml(instance.id)}">${escapeHtml(instance.actorType)}</a>`,
    escapeHtml(instance.actorId),
    String(instance.stateVersion),
    escapeHtml(instance.revision),
    escapeHtml(instance.status),
    `<time datetime="${escapeHtml(createdAt)}">${escapeHtml(createdAt)}</time>`,
    `<time datetime="${escapeHtml(updatedAt)}">${escapeHtml(updatedAt)}</time>`,
  ]
}

const ReconciliationFixture = {
  async instance(current: SolidObjectsRuntime, actorId: string): Promise<ReconciliationInstance> {
    await ReconciledActor.ref(actorId).setStatus({ status: "active" })
    const page = await current.reconciliation.active({
      actorType: ReconciledActor.actorType,
      authorizationContext: { source: "test" },
    })
    const instance = page.items.find((item) => item.actorId === actorId)
    if (!instance) throw new Error(`expected instance ${actorId}`)
    return instance
  },

  async age(current: SolidObjectsRuntime, actorId: string): Promise<void> {
    await current.settings.database.connection((connection) =>
      connection.run(
        `UPDATE ${current.repository.table("instances")} SET updated_at_ms = ? WHERE actor_id = ?`,
        [Date.now() - 7 * 60 * 60 * 1_000, actorId],
      ),
    )
  },

  async pause(current: SolidObjectsRuntime, actorId: string): Promise<void> {
    await current.settings.database.connection((connection) =>
      connection.run(
        `UPDATE ${current.repository.table("instances")} SET paused = 1 WHERE actor_id = ?`,
        [actorId],
      ),
    )
  },
}

async function createInstances(current: SolidObjectsRuntime): Promise<void> {
  await ReconciledActor.ref("lost").setStatus({ status: "active" })
  await ReconciledActor.ref("recent").setStatus({ status: "active" })
  await ReconciledActor.ref("paused").setStatus({ status: "paused" })
  await CompanionActor.ref("companion").ping()
  await ReconciliationFixture.age(current, "lost")
  await ReconciliationFixture.pause(current, "paused")
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  const created = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    administrationIdentity: () => "operator-1",
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  })
  created.register(ReconciledActor)
  created.register(CompanionActor)
  runtime = created
  return created
}

function context(): DashboardRequestContext {
  return { authorizationContext: { source: "test" }, session: new TestSession() }
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(new URL(path, "http://example.test"), init)
}
