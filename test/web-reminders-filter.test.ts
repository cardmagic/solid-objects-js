import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import {
  createDashboard,
  type DashboardRequestContext,
  type DashboardSession,
} from "../src/web/index.js"

class ProbeActor extends Actor {
  static override readonly actorType = "ProbeActor"

  count = 0

  arm({ at }: { at: string }): void {
    this.schedule({ at: new Date(at) }).increment()
  }

  increment(): void {
    this.count += 1
  }
}

class OtherActor extends Actor {
  static override readonly actorType = "OtherActor"

  count = 0

  arm({ at }: { at: string }): void {
    this.schedule({ at: new Date(at) }).increment()
  }

  increment(): void {
    this.count += 1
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

describe("dashboard reminders actor filter", () => {
  it("shows Actor and Actor ID columns on the reminders list only", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ProbeActor.ref("a1").arm({ at: new Date(Date.now() + 60_000).toISOString() })
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/reminders"), context())
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain(
      "<tr><th>Operation</th><th>Actor</th><th>Actor ID</th><th>Status</th><th>Run at</th><th>Occurrence</th><th>Actions</th></tr>",
    )
    expect(body).toContain("<tr><td>increment</td><td>ProbeActor</td><td>a1</td>")

    const instance = await runtime.repository.findInstanceByIdentity(ProbeActor.actorType, "a1")
    expect(instance).toBeDefined()
    const detail = await dashboard.fetch(request(`/instances/${instance?.id}`), context())
    const detailBody = await detail.text()

    expect(detail.status).toBe(200)
    expect(detailBody).toContain(
      '<section class="panel"><h3>Reminders</h3><div class="table-wrap"><table><thead><tr><th>Operation</th><th>Status</th><th>Run at</th><th>Occurrence</th></tr></thead>',
    )
  })

  it("filters reminders by actor type and exact actor ID", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const seeded = await seedFilterableReminders(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const all = await dashboard.fetch(request("/reminders"), context())
    const allBody = await all.text()
    expect(all.status).toBe(200)
    expect(allBody).toContain("1–5 of 5")
    for (const row of seeded.rows) {
      expect(allBody).toContain(`<td>${row.actorType}</td><td>${row.actorId}</td>`)
    }

    const byType = await dashboard.fetch(request("/reminders?actor_type=ProbeActor"), context())
    const byTypeBody = await byType.text()
    expect(byType.status).toBe(200)
    expect(byTypeBody).toContain("1–4 of 4")
    for (const row of seeded.rows.filter((row) => row.actorType === "ProbeActor")) {
      expect(byTypeBody).toContain(`<td>${row.actorType}</td><td>${row.actorId}</td>`)
    }
    expect(byTypeBody).not.toContain("<td>OtherActor</td>")

    const byId = await dashboard.fetch(request("/reminders?actor_id=a1"), context())
    const byIdBody = await byId.text()
    expect(byId.status).toBe(200)
    expect(byIdBody).toContain("1–1 of 1")
    expect(byIdBody).toContain("<td>ProbeActor</td><td>a1</td>")
    expect(byIdBody).not.toContain("<td>ProbeActor</td><td>a10</td>")
    expect(byIdBody).not.toContain("<td>ProbeActor</td><td>a2</td>")
    expect(byIdBody).not.toContain("<td>ProbeActor</td><td>a3</td>")
    expect(byIdBody).not.toContain("<td>OtherActor</td>")

    const both = await dashboard.fetch(
      request("/reminders?actor_type=ProbeActor&actor_id=a2"),
      context(),
    )
    const bothBody = await both.text()
    expect(both.status).toBe(200)
    expect(bothBody).toContain("1–1 of 1")
    expect(bothBody).toContain("<td>ProbeActor</td><td>a2</td>")
    expect(bothBody).not.toContain("<td>ProbeActor</td><td>a1</td>")
    expect(bothBody).not.toContain("<td>ProbeActor</td><td>a10</td>")
    expect(bothBody).not.toContain("<td>OtherActor</td>")

    const mismatch = await dashboard.fetch(
      request("/reminders?actor_type=OtherActor&actor_id=a1"),
      context(),
    )
    const mismatchBody = await mismatch.text()
    expect(mismatch.status).toBe(200)
    expect(mismatchBody).toContain('<p class="empty">No records</p>')
    expect(mismatchBody).not.toContain("<td>ProbeActor</td>")
    expect(mismatchBody).not.toContain("<td>OtherActor</td>")
  })

  it("keeps actor filters through status, pagination, and the resume redirect", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const seeded = await seedFilterableReminders(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context()

    const filtered = await dashboard.fetch(
      request("/reminders?actor_type=ProbeActor&status=paused&per_page=1"),
      requestContext,
    )
    const filteredBody = await filtered.text()

    expect(filtered.status).toBe(200)
    expect(filteredBody).toContain("1–1 of 2")
    expect(filteredBody).toContain("<td>ProbeActor</td><td>a1</td>")
    expect(filteredBody).not.toContain("<td>ProbeActor</td><td>a10</td>")
    expect(filteredBody).not.toContain("<td>ProbeActor</td><td>a2</td>")
    expect(filteredBody).not.toContain("<td>ProbeActor</td><td>a3</td>")
    expect(filteredBody).not.toContain("<td>OtherActor</td>")
    expect(filteredBody).toContain(
      `action="/reminders/${seeded.a1Id}/resume?actor_type=ProbeActor&amp;status=paused&amp;per_page=1"`,
    )
    expect(filteredBody).toContain(
      'href="/reminders?status=paused&amp;actor_type=ProbeActor&amp;per_page=1&amp;page=2"',
    )
    const token = filteredBody.match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""
    expect(token).not.toBe("")

    const resumed = await dashboard.fetch(
      request(`/reminders/${seeded.a1Id}/resume?actor_type=ProbeActor&status=paused&per_page=1`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )

    expect(resumed.status).toBe(303)
    expect(resumed.headers.get("location")).toBe(
      "/reminders?actor_type=ProbeActor&status=paused&per_page=1",
    )

    const afterResume = await dashboard.fetch(
      request("/reminders?actor_type=ProbeActor&status=paused&per_page=1"),
      requestContext,
    )
    const afterBody = await afterResume.text()

    expect(afterResume.status).toBe(200)
    expect(afterBody).toContain("1–1 of 1")
    expect(afterBody).toContain("<td>ProbeActor</td><td>a3</td>")
    expect(afterBody).not.toContain("<td>ProbeActor</td><td>a1</td>")
    expect(afterBody).not.toContain("<td>ProbeActor</td><td>a2</td>")
    expect(afterBody).not.toContain("<td>ProbeActor</td><td>a10</td>")
    expect(afterBody).not.toContain("<td>OtherActor</td>")
    expect(afterBody).not.toContain("page=2")
    expect(afterBody).toContain('<option value="paused" selected>')
    expect(afterBody).toContain('name="actor_type" placeholder="Actor type" value="ProbeActor"')
    expect(afterBody).not.toContain('name="actor_id" placeholder="Actor ID" value="a1"')
  })

  it("prefills the actor filters in one GET form", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedFilterableReminders(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request("/reminders?actor_type=ProbeActor&actor_id=a1&status=paused"),
      context(),
    )
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain(
      '<form class="filters" method="get" action="/reminders"><select name="status"><option value="">All statuses</option><option value="scheduled">scheduled</option><option value="paused" selected>paused</option><option value="completed">completed</option></select><input name="actor_type" placeholder="Actor type" value="ProbeActor"><input name="actor_id" placeholder="Actor ID" value="a1"><button type="submit">Filter</button></form>',
    )
    expect(body).toContain("1–1 of 1")
    expect(body).toContain("<td>ProbeActor</td><td>a1</td>")

    const escaped = await dashboard.fetch(
      request("/reminders?actor_type=%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E"),
      context(),
    )
    const escapedBody = await escaped.text()
    expect(escaped.status).toBe(200)
    expect(escapedBody).toContain(
      'name="actor_type" placeholder="Actor type" value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"',
    )
    expect(escapedBody).not.toContain("<script>alert(1)</script>")
  })

  it("also exposes the actor filters on the Effects and Broadcasts lists", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const effects = await dashboard.fetch(
      request("/effects?actor_type=ProbeActor&actor_id=a1"),
      context(),
    )
    const effectsBody = await effects.text()
    expect(effects.status).toBe(200)
    expect(effectsBody).toContain(
      '<form class="filters" method="get" action="/effects"><select name="status"><option value="">All statuses</option><option value="pending">pending</option><option value="processing">processing</option><option value="completed">completed</option><option value="dead">dead</option></select><input name="actor_type" placeholder="Actor type" value="ProbeActor"><input name="actor_id" placeholder="Actor ID" value="a1"><button type="submit">Filter</button></form>',
    )

    const broadcasts = await dashboard.fetch(
      request("/broadcasts?actor_type=ProbeActor&actor_id=a1"),
      context(),
    )
    const broadcastsBody = await broadcasts.text()
    expect(broadcasts.status).toBe(200)
    expect(broadcastsBody).toContain(
      '<form class="filters" method="get" action="/broadcasts"><select name="status"><option value="">All statuses</option><option value="pending">pending</option><option value="processing">processing</option><option value="delivered">delivered</option><option value="dead">dead</option></select><input name="actor_type" placeholder="Actor type" value="ProbeActor"><input name="actor_id" placeholder="Actor ID" value="a1"><button type="submit">Filter</button></form>',
    )
  })

  it.each(["authorized-read-only", "public-read-only"] as const)(
    "shows the actor filters and columns in %s dashboards",
    async (access) => {
      runtime = configuredRuntime()
      await runtime.install()
      await seedFilterableReminders(runtime)
      const dashboard = createDashboard({ runtime, mountPath: "/", access })
      const requestContext: DashboardRequestContext = access === "public-read-only" ? {} : context()

      const response = await dashboard.fetch(
        request("/reminders?actor_type=ProbeActor&actor_id=a1"),
        requestContext,
      )
      const body = await response.text()

      expect(response.status).toBe(200)
      expect(body).toContain("Read only")
      expect(body).toContain(
        "<tr><th>Operation</th><th>Actor</th><th>Actor ID</th><th>Status</th><th>Run at</th><th>Occurrence</th></tr>",
      )
      expect(body).not.toContain("<th>Actions</th>")
      expect(body).toContain('name="actor_type" placeholder="Actor type" value="ProbeActor"')
      expect(body).toContain('name="actor_id" placeholder="Actor ID" value="a1"')
      expect(body).toContain("1–1 of 1")
      expect(body).toContain("<td>ProbeActor</td><td>a1</td>")
    },
  )
})

interface SeededReminderRow {
  readonly actorType: string
  readonly actorId: string
  readonly id: string
}

async function seedFilterableReminders(started: SolidObjectsRuntime): Promise<{
  a1Id: string
  a3Id: string
  rows: readonly SeededReminderRow[]
}> {
  await pauseReminder(started, ProbeActor, "a1")
  await ProbeActor.ref("a2").arm({ at: new Date(Date.now() + 600_000).toISOString() })
  await ProbeActor.ref("a10").arm({ at: new Date(Date.now() + 700_000).toISOString() })
  await pauseReminder(started, ProbeActor, "a3")
  await OtherActor.ref("b1").arm({ at: new Date(Date.now() + 800_000).toISOString() })
  const all = await started.reminders.all({ authorizationContext: "operator" })
  const rows = all.items.map((item) => ({
    actorType: item.actorType,
    actorId: item.actorId,
    id: item.id,
  }))
  expect(rows).toHaveLength(5)
  const a1Id = rows.find((row) => row.actorId === "a1")?.id
  const a3Id = rows.find((row) => row.actorId === "a3")?.id
  expect(a1Id).toBeDefined()
  expect(a3Id).toBeDefined()
  return { a1Id: a1Id!, a3Id: a3Id!, rows }
}

async function pauseReminder(
  started: SolidObjectsRuntime,
  actor: typeof ProbeActor | typeof OtherActor,
  actorId: string,
): Promise<string> {
  await actor.ref(actorId).arm({ at: new Date(Date.now() - 1_000).toISOString() })
  await started.settings.database.connection((connection) =>
    connection.run(
      `UPDATE ${started.repository.table("reminders")} SET message_operation = ?
       WHERE status = 'scheduled' AND run_at_ms <= ?`,
      ["removedOperation", Date.now()],
    ),
  )
  expect(await started.reminderScheduler().runOnce()).toBe(1)
  const paused = await started.reminders.all({
    actorType: actor.actorType,
    status: "paused",
    authorizationContext: "operator",
  })
  const reminder = paused.items.find((item) => item.actorId === actorId)
  expect(reminder).toBeDefined()
  return reminder!.id
}

function configuredRuntime(): SolidObjectsRuntime {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
  })
  runtime.register(ProbeActor)
  runtime.register(OtherActor)
  return runtime
}

function context(): DashboardRequestContext {
  return { authorizationContext: { source: "test" }, session: new TestSession() }
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(new URL(path, "http://example.test"), init)
}
