import { afterEach, describe, expect, it, vi } from "vitest"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import type { DoctorReport } from "../src/doctor.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import { escapeHtml } from "../src/web/render.js"
import {
  createDashboard,
  type DashboardRequestContext,
  type DashboardSession,
} from "../src/web/index.js"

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

describe("dashboard doctor", () => {
  it("lists every doctor check with its name, status, message, and details", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const expected = await runtime.doctor.run({ roundTrip: "skip" })
    expect(expected.healthy).toBe(true)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/doctor"), context())
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain('<p class="doctor-summary">Overall: Healthy</p>')
    expect(body).toContain(
      "<thead><tr><th>Check</th><th>Status</th><th>Message</th><th>Details</th></tr></thead>",
    )
    const rows = tableRows(body)
    expect(rows).toHaveLength(expected.checks.length)
    expect(rows.map((cells) => cells[0])).toEqual(
      expected.checks.map((check) => escapeHtml(check.name)),
    )
    expect(rows.map((cells) => cells[1])).toEqual(
      expected.checks.map((check) => escapeHtml(check.status)),
    )
    expect(rows.map((cells) => cells[2])).toEqual(
      expected.checks.map((check) => escapeHtml(check.message)),
    )
    expect(rows.map((cells) => cells[3])).toEqual(
      expected.checks.map((check) =>
        check.details === undefined
          ? "<p>—</p>"
          : `<pre class="payload">${escapeHtml(JSON.stringify(check.details, null, 2))}</pre>`,
      ),
    )
    expect(body).not.toContain("<form")
    expect(body).not.toContain('method="post"')
  })

  it("renders the skipped round trip without writing probe rows", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const before = await rowCounts(runtime)
    expect(before).toEqual({ instances: 0, processes: 0 })
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/doctor"), context())
    const body = await response.text()

    expect(response.status).toBe(200)
    const roundTrip = tableRows(body).find((cells) => cells[0] === "roundTrip")
    expect(roundTrip?.[1]).toBe("skip")
    expect(roundTrip?.[2]).toBe("round trip was not requested")
    expect(await rowCounts(runtime)).toEqual(before)
  })

  it("renders the doctor report when the database schema is missing", async () => {
    runtime = configuredRuntime()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/doctor"), context())
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain('<p class="doctor-summary">Overall: Unhealthy</p>')
    const rows = tableRows(body)
    expect(rows.find((cells) => cells[0] === "schema")?.[1]).toBe("fail")
    expect(rows.find((cells) => cells[0] === "schema")?.[2]).toContain("missing tables:")
    expect(rows.find((cells) => cells[0] === "runtime")?.[1]).toBe("skip")
    expect(rows.find((cells) => cells[0] === "backlog")?.[1]).toBe("skip")
    expect(rows.find((cells) => cells[0] === "roundTrip")?.[1]).toBe("skip")
    expect(await tableCount(runtime)).toBe(0)
  })

  it("links to the Doctor tab and keeps the mount path", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/solid-objects/dashboard" })

    const reminders = await dashboard.fetch(
      request("/solid-objects/dashboard/reminders"),
      context(),
    )
    expect(reminders.status).toBe(200)
    expect(await reminders.text()).toContain('<a href="/solid-objects/dashboard/doctor">Doctor</a>')

    const doctor = await dashboard.fetch(request("/solid-objects/dashboard/doctor"), context())
    const doctorBody = await doctor.text()
    expect(doctor.status).toBe(200)
    expect(doctorBody).toContain(
      '<a href="/solid-objects/dashboard/doctor" aria-current="page">Doctor</a>',
    )
  })

  it("denies the page when the administration policy refuses", async () => {
    const seen: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        seen.push(input)
        return false
      },
    })
    await runtime.install()
    const run = vi.spyOn(runtime.doctor, "run")
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/doctor"), context())

    expect(response.status).toBe(403)
    expect(await response.text()).toBe("Forbidden")
    expect(run).not.toHaveBeenCalled()
    expect(seen).toEqual([
      expect.objectContaining({
        action: "doctor",
        resource: "runtime",
        authorizationContext: { source: "test" },
      }),
    ])
  })

  it("serves the page in authorized read-only mode without mutation controls", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const dashboard = createDashboard({
      runtime,
      mountPath: "/",
      access: "authorized-read-only",
    })

    const response = await dashboard.fetch(request("/doctor"), context())
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain("Operator dashboard · Read only")
    expect(body).toContain('<p class="doctor-summary">Overall: Healthy</p>')
    expect(tableRows(body)).toHaveLength(
      (await runtime.doctor.run({ roundTrip: "skip" })).checks.length,
    )
    expect(body).not.toContain("<form")
    expect(body).not.toContain('method="post"')
    expect(body).not.toContain("authenticity_token")
  })

  it("serves the page in public read-only mode without applying the route policy", async () => {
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

    const response = await dashboard.fetch(request("/doctor"), {})
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain("Operator dashboard · Read only")
    expect(body).toContain('<p class="doctor-summary">Overall: Healthy</p>')
    expect(body).not.toContain("<form")
    expect(body).not.toContain('method="post"')
    expect(seen).toEqual([
      { action: "doctor", resource: "runtime", authorizationContext: undefined },
    ])
    expect(tableRows(body)).toHaveLength(
      (await runtime.doctor.run({ roundTrip: "skip" })).checks.length,
    )
  })

  it("escapes HTML in check names, messages, and details", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const report: DoctorReport = {
      healthy: false,
      checks: [
        {
          name: "<em>custom</em>",
          status: "fail",
          message: '<script>alert("x")</script> & more',
          details: { html: "<b>bold</b>" },
        },
      ],
    }
    const run = vi.spyOn(runtime.doctor, "run").mockResolvedValue(report)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/doctor"), context())
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain('<p class="doctor-summary">Overall: Unhealthy</p>')
    expect(body).not.toContain("<em>custom</em>")
    expect(body).not.toContain('<script>alert("x")</script>')
    expect(body).not.toContain("<b>bold</b>")
    const rows = tableRows(body)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.[0]).toBe("&lt;em&gt;custom&lt;/em&gt;")
    expect(rows[0]?.[1]).toBe("fail")
    expect(rows[0]?.[2]).toBe("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; more")
    expect(rows[0]?.[3]).toBe(
      `<pre class="payload">${escapeHtml(JSON.stringify(report.checks[0]?.details, null, 2))}</pre>`,
    )
    expect(run).toHaveBeenCalledWith({ roundTrip: "skip" })
  })
})

function tableRows(body: string): string[][] {
  const match = body.match(/<tbody>([\s\S]*)<\/tbody>/)
  if (!match?.[1]) return []
  return [...match[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((row) =>
    [...(row[1] ?? "").matchAll(/<td>([\s\S]*?)<\/td>/g)].map((cell) => cell[1] ?? ""),
  )
}

async function tableCount(current: SolidObjectsRuntime): Promise<number> {
  return current.settings.database.connection(async (connection) => {
    const row = await connection.get<{ count: number | bigint }>(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'",
    )
    return Number(row?.count ?? 0)
  })
}

async function rowCounts(
  current: SolidObjectsRuntime,
): Promise<{ instances: number; processes: number }> {
  return current.settings.database.connection(async (connection) => {
    const instances = await connection.get<{ count: number | bigint }>(
      `SELECT COUNT(*) AS count FROM ${current.repository.table("instances")}`,
    )
    const processes = await connection.get<{ count: number | bigint }>(
      `SELECT COUNT(*) AS count FROM ${current.repository.table("processes")}`,
    )
    return {
      instances: Number(instances?.count ?? 0),
      processes: Number(processes?.count ?? 0),
    }
  })
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  const created = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => false,
    authorizeAdministration: (input) => input.authorizationContext !== undefined,
    authorizeSubscription: () => false,
    administrationIdentity: () => "operator-1",
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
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
