import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { escapeHtml } from "../src/web/render.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import {
  createDashboard,
  type DashboardRequestContext,
  type DashboardSession,
} from "../src/web/index.js"

class RedriveActor extends Actor {
  static override readonly actorType = "RedriveActor"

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

describe("dashboard redrives", () => {
  it("lists the same tasks, newest first, as the runtime API", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const { completedId, cancelledId, runningId } = await recordRedrives(runtime)
    const expected = await runtime.redrives.all({ authorizationContext: { source: "test" } })
    expect(expected).toHaveLength(3)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/redrives"), context())
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).not.toContain('class="pagination"')
    expect(body).toContain(
      "<thead><tr><th>ID</th><th>Kind</th><th>Status</th><th>Moved</th><th>Remaining</th><th>Filters</th><th>Started</th><th>Finished</th></tr></thead>",
    )
    const rows = tableRows(body)
    expect(rows).toHaveLength(expected.length)
    expect(rows.map((cells) => cells[0])).toEqual(expected.map((task) => task.id))
    expect(rows.map((cells) => cells[1])).toEqual(expected.map((task) => task.kind))
    expect(rows.map((cells) => cells[2])).toEqual(expected.map((task) => task.status))
    expect(rows.map((cells) => cells[3])).toEqual(expected.map((task) => String(task.moved)))
    expect(rows.map((cells) => cells[4])).toEqual(expected.map((task) => String(task.remaining)))
    expect(rows.map((cells) => cells[5])).toEqual(
      expected.map(
        (task) =>
          `<pre class="payload">${escapeHtml(JSON.stringify(task.filters, null, 2))}</pre>`,
      ),
    )
    expect(rows.map((cells) => cells[6])).toEqual(
      expected.map((task) => {
        const startedAt = task.startedAt.toISOString()
        return `<time datetime="${startedAt}">${startedAt}</time>`
      }),
    )
    expect(rows.map((cells) => cells[7])).toEqual(
      expected.map((task) => {
        if (task.finishedAt === null) return "—"
        const finishedAt = task.finishedAt.toISOString()
        return `<time datetime="${finishedAt}">${finishedAt}</time>`
      }),
    )
    const byId = new Map(rows.map((cells) => [cells[0], cells]))
    expect(byId.get(completedId)?.[2]).toBe("completed")
    expect(byId.get(completedId)?.[3]).toBe("2")
    expect(byId.get(completedId)?.[5]).toContain("&quot;limit&quot;: 2")
    expect(byId.get(cancelledId)?.[2]).toBe("cancelled")
    expect(byId.get(runningId)?.[2]).toBe("running")
    expect(byId.get(runningId)?.[4]).toBe("3")
    expect(byId.get(runningId)?.[5]).toContain("&quot;actorType&quot;: &quot;RedriveActor&quot;")
    expect(byId.get(runningId)?.[7]).toBe("—")
    expect(body).not.toContain('method="post"')
    expect(body).not.toContain("Cancel")
  })

  it("filters by status and keeps the submitted value", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const { completedId, cancelledId, runningId } = await recordRedrives(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const cases = [
      ["running", runningId],
      ["completed", completedId],
      ["cancelled", cancelledId],
    ] as const

    for (const [status, id] of cases) {
      const response = await dashboard.fetch(request(`/redrives?status=${status}`), context())
      const body = await response.text()

      expect(response.status, status).toBe(200)
      expect(tableRows(body).map((cells) => cells[0]), status).toEqual([id])
      expect(tableRows(body)[0]?.[2], status).toBe(status)
      expect(body, status).toContain(
        `<input name="status" placeholder="Status" value="${status}">`,
      )
    }

    const expected = await runtime.redrives.all({
      status: "running",
      authorizationContext: { source: "test" },
    })
    expect(expected.map((task) => task.id)).toEqual([runningId])
  })

  it("renders status 422 with the status error text when the status is invalid", async () => {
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
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    for (const status of ["bogus", "RUNNING", "effect"]) {
      const response = await dashboard.fetch(request(`/redrives?status=${status}`), context())
      const body = await response.text()

      expect(response.status, status).toBe(422)
      expect(body, status).toContain(
        '<div class="flash-error" role="alert">TypeError: redrive status must be running, completed, or cancelled</div>',
      )
      expect(body, status).toContain(`<input name="status" placeholder="Status" value="${status}">`)
      expect(body, status).not.toContain("<tbody>")
      expect(body.indexOf('class="flash-error"'), status).toBeLessThan(
        body.indexOf('class="filters"'),
      )
    }
    expect(seen).toEqual([
      { action: "index", resource: "redrives" },
      { action: "index", resource: "redrives" },
      { action: "index", resource: "redrives" },
    ])
  })

  it("renders the empty state when no redrives exist", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/redrives"), context())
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
      '<a href="/solid-objects/dashboard/redrives">Redrives</a>',
    )

    const redrives = await dashboard.fetch(request("/solid-objects/dashboard/redrives"), context())
    const redrivesBody = await redrives.text()
    expect(redrives.status).toBe(200)
    expect(redrivesBody).toContain(
      '<a href="/solid-objects/dashboard/redrives" aria-current="page">Redrives</a>',
    )
    expect(redrivesBody).toContain(
      '<form class="filters" method="get" action="/solid-objects/dashboard/redrives">',
    )
  })

  it("escapes request-derived filter values in the form", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request("/redrives?status=%3Cscript%3Ealert(1)%3C%2Fscript%3E"),
      context(),
    )
    const body = await response.text()
    expect(response.status).toBe(422)
    expect(body).not.toContain("<script>alert(1)</script>")
    expect(body).toContain('value="&lt;script&gt;alert(1)&lt;/script&gt;"')
    expect(tableRows(body)).toEqual([])

    const quoted = await dashboard.fetch(request("/redrives?status=%22%3E%3Cimg%3E"), context())
    const quotedBody = await quoted.text()
    expect(quoted.status).toBe(422)
    expect(quotedBody).not.toContain("<img>")
    expect(quotedBody).toContain('value="&quot;&gt;&lt;img&gt;"')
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

    const response = await dashboard.fetch(request("/redrives"), {
      authorizationContext: { source: "test" },
    })
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain("Operator dashboard · Read only")
    expect(tableRows(body)).toHaveLength(3)
    expect(body).not.toContain('method="post"')
    expect(body).not.toContain("authenticity_token")
    expect(body).not.toContain("Cancel")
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

    const response = await dashboard.fetch(request("/redrives"), {})

    expect(response.status).toBe(403)
    expect(await response.text()).toBe("Forbidden")
    expect(seen).toEqual([
      { action: "inspect", resource: "redrives", authorizationContext: undefined },
    ])
  })

  it("serves redrives in public read-only mode when the runtime list check allows it", async () => {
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

    const response = await dashboard.fetch(request("/redrives"), {})
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain("Read only")
    expect(tableRows(body)).toHaveLength(3)
    expect(body).not.toContain('method="post"')
    expect(seen).toEqual([{ action: "inspect", resource: "redrives" }])
  })

  it("denies the page by default before reading redrives", async () => {
    const seen: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        seen.push(input)
        return false
      },
    })
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/redrives"), context())

    expect(response.status).toBe(403)
    expect(await response.text()).toBe("Forbidden")
    expect(seen).toEqual([
      expect.objectContaining({
        action: "index",
        resource: "redrives",
        authorizationContext: { source: "test" },
      }),
    ])
  })

  it("denies the page when the runtime refuses the redrive list", async () => {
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

    const response = await dashboard.fetch(request("/redrives?status=running"), context())

    expect(response.status).toBe(403)
    expect(await response.text()).toBe("Forbidden")
    expect(seen).toEqual([
      {
        action: "index",
        resource: "redrives",
        authorizationContext: { source: "test" },
      },
      {
        action: "inspect",
        resource: "redrives",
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
  runningId: string
}> {
  await createDeadEffects(current, 5)
  const completed = await current.deadLetters.effects.redrive({ limit: 2 })
  await drainRedrives(current)
  const cancelled = await current.deadLetters.effects.redrive()
  await cancelled.cancel()
  const running = await current.deadLetters.effects.redrive({ actorType: "RedriveActor" })
  return { completedId: completed.id, cancelledId: cancelled.id, runningId: running.id }
}

async function drainRedrives(current: SolidObjectsRuntime): Promise<void> {
  while (await current.redrives.advance()) continue
}

async function createDeadEffects(current: SolidObjectsRuntime, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await current.ref(RedriveActor, `order-${index}`).send.place()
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
  created.register(RedriveActor)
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
