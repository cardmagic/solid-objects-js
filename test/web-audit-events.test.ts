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

class AuditActor extends Actor {
  static override readonly actorType = "AuditActor"

  place(): void {
    this.emit("explode", { arguments: { order: "one" } })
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

describe("dashboard audit events", () => {
  it("lists the same events, newest first, as the runtime API", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    await recordRedrives(runtime)
    const expected = await runtime.administrationEvents.all({
      authorizationContext: { source: "test" },
    })
    expect(expected.map((event) => event.action)).toEqual([
      "redrive.start",
      "redrive.cancel",
      "redrive.start",
      "redrive.finish",
      "redrive.start",
    ])
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/audit-events"), context())
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).not.toContain('class="pagination"')
    expect(body).toContain(
      "<thead><tr><th>Time</th><th>Action</th><th>Kind</th><th>Subject</th><th>Actor</th><th>Filters</th></tr></thead>",
    )
    const rows = tableRows(body)
    expect(rows).toHaveLength(expected.length)
    expect(rows.map((cells) => cells[0])).toEqual(
      expected.map(
        (event) =>
          `<time datetime="${event.occurredAt.toISOString()}">${event.occurredAt.toISOString()}</time>`,
      ),
    )
    expect(rows.map((cells) => cells[1])).toEqual(expected.map((event) => event.action))
    expect(rows.map((cells) => cells[2])).toEqual(expected.map((event) => event.kind))
    expect(rows.map((cells) => cells[3])).toEqual(expected.map((event) => event.subjectId ?? ""))
    expect(rows.map((cells) => cells[4])).toEqual(expected.map((event) => event.actor ?? ""))
    expect(rows[0]?.[4]).toBe("operator-1")
    expect(rows[0]?.[5]).toContain('<pre class="payload">')
    expect(rows[0]?.[5]).toContain("&quot;actorType&quot;: null")
  })

  it("filters by action, kind, subject id, and limit, keeping the submitted values", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const { completedId, cancelledId } = await recordRedrives(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const cancelledResponse = await dashboard.fetch(
      request("/audit-events?action=redrive.cancel"),
      context(),
    )
    const cancelledBody = await cancelledResponse.text()
    expect(cancelledResponse.status).toBe(200)
    expect(tableRows(cancelledBody).map((cells) => cells[1])).toEqual(["redrive.cancel"])
    expect(cancelledBody).toContain(
      '<input name="action" placeholder="Action" value="redrive.cancel">',
    )

    const kindResponse = await dashboard.fetch(request("/audit-events?kind=effect"), context())
    const kindBody = await kindResponse.text()
    expect(kindResponse.status).toBe(200)
    expect(tableRows(kindBody)).toHaveLength(5)
    expect(tableRows(kindBody).every((cells) => cells[2] === "effect")).toBe(true)

    const missingKindResponse = await dashboard.fetch(
      request("/audit-events?kind=reminder"),
      context(),
    )
    const missingKindBody = await missingKindResponse.text()
    expect(missingKindResponse.status).toBe(200)
    expect(tableRows(missingKindBody)).toEqual([])
    expect(missingKindBody).toContain('<p class="empty">No records</p>')

    const subjectResponse = await dashboard.fetch(
      request(`/audit-events?subject_id=${encodeURIComponent(completedId)}`),
      context(),
    )
    const subjectBody = await subjectResponse.text()
    expect(subjectResponse.status).toBe(200)
    expect(tableRows(subjectBody).map((cells) => cells[1])).toEqual([
      "redrive.finish",
      "redrive.start",
    ])
    expect(tableRows(subjectBody).every((cells) => cells[3] === completedId)).toBe(true)

    const limitResponse = await dashboard.fetch(request("/audit-events?limit=1"), context())
    const limitBody = await limitResponse.text()
    expect(limitResponse.status).toBe(200)
    expect(tableRows(limitBody)).toHaveLength(1)
    expect(tableRows(limitBody)[0]?.[1]).toBe("redrive.start")

    const combinedResponse = await dashboard.fetch(
      request(
        `/audit-events?action=redrive.start&kind=effect&subject_id=${encodeURIComponent(cancelledId)}&limit=1`,
      ),
      context(),
    )
    const combinedBody = await combinedResponse.text()
    expect(combinedResponse.status).toBe(200)
    expect(tableRows(combinedBody)).toHaveLength(1)
    expect(tableRows(combinedBody)[0]?.[3]).toBe(cancelledId)
    expect(combinedBody).toContain(
      '<input name="action" placeholder="Action" value="redrive.start">',
    )
    expect(combinedBody).toContain('<input name="kind" placeholder="Kind" value="effect">')
    expect(combinedBody).toContain(
      `<input name="subject_id" placeholder="Subject ID" value="${cancelledId}">`,
    )
    expect(combinedBody).toContain('<input name="limit" placeholder="Limit" value="1">')
  })

  it("renders the empty state when no events exist", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/audit-events"), context())
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain('<p class="empty">No records</p>')
    expect(body).not.toContain("<tbody>")
  })

  it("links to the page from the navigation and keeps the mount path", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/solid-objects/dashboard" })

    const reminders = await dashboard.fetch(
      request("/solid-objects/dashboard/reminders"),
      context(),
    )
    expect(reminders.status).toBe(200)
    expect(await reminders.text()).toContain(
      '<a href="/solid-objects/dashboard/audit-events">Audit events</a>',
    )

    const audit = await dashboard.fetch(request("/solid-objects/dashboard/audit-events"), context())
    const auditBody = await audit.text()
    expect(audit.status).toBe(200)
    expect(auditBody).toContain(
      '<a href="/solid-objects/dashboard/audit-events" aria-current="page">Audit events</a>',
    )
    expect(auditBody).toContain(
      '<form class="filters" method="get" action="/solid-objects/dashboard/audit-events">',
    )
  })

  it("renders status 422 with the RangeError text when the limit is invalid", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    await recordRedrives(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    for (const limit of ["0", "1.5", "1001", "abc"]) {
      const response = await dashboard.fetch(request(`/audit-events?limit=${limit}`), context())
      const body = await response.text()

      expect(response.status, limit).toBe(422)
      expect(body).toContain(
        '<div class="flash-error" role="alert">RangeError: administration event limit must be an integer between 1 and 1000</div>',
      )
      expect(body).toContain(`<input name="limit" placeholder="Limit" value="${limit}">`)
      expect(body).not.toContain("<tbody>")
      expect(body.indexOf('class="flash-error"')).toBeLessThan(body.indexOf('class="filters"'))
    }
  })

  it("escapes request-derived filter values in the form", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request("/audit-events?action=%3Cscript%3Ealert(1)%3C%2Fscript%3E&kind=%22%3E%3Cimg%3E"),
      context(),
    )
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).not.toContain("<script>alert(1)</script>")
    expect(body).toContain('value="&lt;script&gt;alert(1)&lt;/script&gt;"')
    expect(body).not.toContain("<img>")
    expect(body).toContain('value="&quot;&gt;&lt;img&gt;"')
    expect(tableRows(body)).toEqual([])
  })

  it("serves the page in authorized read-only mode without mutation controls", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    await recordRedrives(runtime)
    const dashboard = createDashboard({
      runtime,
      mountPath: "/",
      access: "authorized-read-only",
    })

    const response = await dashboard.fetch(request("/audit-events"), {
      authorizationContext: { source: "test" },
    })
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain("Operator dashboard · Read only")
    expect(tableRows(body)).toHaveLength(5)
    expect(body).not.toContain('method="post"')
    expect(body).not.toContain("authenticity_token")
  })

  it("skips the route policy in public read-only mode but applies the runtime list check", async () => {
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

    const response = await dashboard.fetch(request("/audit-events"), {})

    expect(response.status).toBe(403)
    expect(await response.text()).toBe("Forbidden")
    expect(seen).toEqual([
      { action: "inspect", resource: "administration_events", authorizationContext: undefined },
    ])
  })

  it("serves audit events in public read-only mode when the runtime list check allows it", async () => {
    const seen: { action: string; resource: string }[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        seen.push({ action: input.action, resource: input.resource })
        return true
      },
    })
    await runtime.install()
    await recordRedrives(runtime)
    seen.length = 0
    const dashboard = createDashboard({ runtime, mountPath: "/", access: "public-read-only" })

    const response = await dashboard.fetch(request("/audit-events"), {})
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain("Read only")
    expect(tableRows(body)).toHaveLength(5)
    expect(body).not.toContain('method="post"')
    expect(seen).toEqual([{ action: "inspect", resource: "administration_events" }])
  })

  it("denies the page by default before reading events", async () => {
    const seen: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        seen.push(input)
        return false
      },
    })
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/audit-events"), context())

    expect(response.status).toBe(403)
    expect(await response.text()).toBe("Forbidden")
    expect(seen).toEqual([
      expect.objectContaining({
        action: "index",
        resource: "administration_events",
        authorizationContext: { source: "test" },
      }),
    ])
  })

  it("denies the page when the runtime refuses the administration event list", async () => {
    const seen: { action: string; resource: string; authorizationContext: unknown }[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        seen.push({
          action: input.action,
          resource: input.resource,
          authorizationContext: input.authorizationContext,
        })
        return input.action !== "inspect"
      },
    })
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/audit-events?action=redrive.start"), context())

    expect(response.status).toBe(403)
    expect(await response.text()).toBe("Forbidden")
    expect(seen).toEqual([
      {
        action: "index",
        resource: "administration_events",
        authorizationContext: { source: "test" },
      },
      {
        action: "inspect",
        resource: "administration_events",
        authorizationContext: { source: "test" },
      },
    ])
  })
})

function tableRows(body: string): string[][] {
  const match = body.match(/<tbody>([\s\S]*)<\/tbody>/)
  if (!match?.[1]) return []
  return [...match[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((row) =>
    [...(row[1] ?? "").matchAll(/<td>([\s\S]*?)<\/td>/g)].map((cell) => cell[1] ?? ""),
  )
}

async function recordRedrives(current: SolidObjectsRuntime): Promise<{
  completedId: string
  cancelledId: string
}> {
  await createDeadEffects(current, 5)
  const completed = await current.deadLetters.effects.redrive({ limit: 2 })
  await drainRedrives(current)
  const cancelled = await current.deadLetters.effects.redrive()
  await cancelled.cancel()
  await current.deadLetters.effects.redrive()
  return { completedId: completed.id, cancelledId: cancelled.id }
}

async function drainRedrives(current: SolidObjectsRuntime): Promise<void> {
  while (await current.redrives.advance()) continue
}

async function createDeadEffects(current: SolidObjectsRuntime, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await current.ref(AuditActor, `order-${index}`).send.place()
  }
  await current.worker().runUntilIdle()
  await current.settings.database.transaction(async (connection) => {
    const now = await connection.nowMilliseconds()
    await connection.run(
      `UPDATE ${current.repository.table("effects")} SET status = 'dead', failed_at_ms = ?
       WHERE status <> 'dead'`,
      [now],
    )
  })
  expect(await current.deadLetters.effects.all()).toHaveLength(count)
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
    maxAttempts: 1,
    retryDelayMilliseconds: () => 0,
    redriveBatchSize: 10,
    redriveBatchPauseMilliseconds: 0,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  })
  created.register(AuditActor)
  created.registerEffect("explode", () => {
    throw new Error("declined")
  })
  runtime = created
  return created
}

function context(): DashboardRequestContext {
  return { authorizationContext: { source: "test" }, session: new TestSession() }
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(new URL(path, "http://example.test"), init)
}
