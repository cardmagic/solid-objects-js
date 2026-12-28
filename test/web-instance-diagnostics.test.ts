import { afterEach, describe, expect, it } from "vitest"
import { Actor, broadcastValue } from "../src/actor.js"
import type {
  AdministrationAuthorizationInput,
  SolidObjectsConfiguration,
} from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import type { DiagnosticSummary } from "../src/diagnostics.js"
import type { InstanceRow } from "../src/records.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import {
  createDashboard,
  type DashboardRequestContext,
  type DashboardSession,
} from "../src/web/index.js"
import { DashboardView } from "../src/web/render.js"

class DashboardDiagnosticsActor extends Actor {
  static override readonly actorType = "DashboardDiagnosticsActor"

  count = 0

  increment(): void {
    this.count += 1
  }

  settle(): void {
    this.emit("settle")
  }

  later(): void {
    this.schedule({ at: new Date(Date.now() + 60_000) }).tick()
  }

  tick(): void {
    this.count += 1
  }

  override observables(): Record<string, unknown> {
    return { count: broadcastValue(this.count) }
  }
}

interface DiagnosticRow {
  readonly count: string
  readonly age: string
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

describe("dashboard instance diagnostics", () => {
  it("renders the Diagnostics panel with values that match runtime.diagnostics()", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reference = DashboardDiagnosticsActor.ref("alpha")

    await reference.increment()
    await markProcessing(runtime, "broadcasts")
    await reference.increment()
    await reference.settle()
    await markProcessing(runtime, "effects")
    await reference.settle()
    await reference.later()
    await reference.send.increment()
    await reference.send.increment()
    const now = await databaseNow(runtime)
    await registerProcess(runtime, "holding-worker", now)
    await claimOldestMessage(runtime, now - 5_000)
    await runtime.administration.pause({
      actorType: DashboardDiagnosticsActor.actorType,
      actorId: "alpha",
      authorizationContext: "operator",
    })
    const instance = await instanceFor(runtime, "alpha")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context("operator")

    const before = await reference.diagnostics({ authorizationContext: "operator" })
    const response = await dashboard.fetch(request(`/instances/${instance.id}`), requestContext)
    const after = await reference.diagnostics({ authorizationContext: "operator" })
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(before.activation).toEqual({
      paused: true,
      active: false,
      generation: "5",
      lastCompletedAt: expect.any(String),
    })
    expect(before.claimed).toMatchObject({ sampled: 1, truncated: false })
    expect(before.mailbox).toMatchObject({ sampled: 2, truncated: false })
    expect(before.outbox).toMatchObject({ sampled: 4, truncated: false })
    expect(before.outboxBreakdown).toEqual({
      effects: {
        pending: { sampled: 1, truncated: false, oldestAgeMilliseconds: expect.any(Number) },
        processing: { sampled: 1, truncated: false, oldestAgeMilliseconds: expect.any(Number) },
      },
      broadcasts: {
        pending: { sampled: 1, truncated: false, oldestAgeMilliseconds: expect.any(Number) },
        processing: { sampled: 1, truncated: false, oldestAgeMilliseconds: expect.any(Number) },
      },
    })
    expect(before.reminders).toMatchObject({ sampled: 1, truncated: false })
    expect(before.retries).toEqual({ sampled: 0, truncated: false, oldestAgeMilliseconds: null })
    expect(before.recoveryFailures).toEqual({
      sampled: 0,
      truncated: false,
      oldestAgeMilliseconds: null,
    })

    const section = diagnosticsSection(html)
    const fields = diagnosticsFields(section)
    expect(fields.get("Activation paused")).toBe("true")
    expect(fields.get("Activation active")).toBe("false")
    expect(fields.get("Activation generation")).toBe("5")
    expect(fields.get("Activation last completed")).toBe(before.activation?.lastCompletedAt)

    const rows = diagnosticsRows(html)
    expectSummaryRow(rows, "Mailbox", before.mailbox, after.mailbox)
    expectSummaryRow(rows, "Claimed", before.claimed, after.claimed)
    expectSummaryRow(rows, "Outbox", before.outbox, after.outbox)
    expectSummaryRow(
      rows,
      "Effects pending",
      before.outboxBreakdown?.effects.pending,
      after.outboxBreakdown?.effects.pending,
    )
    expectSummaryRow(
      rows,
      "Effects processing",
      before.outboxBreakdown?.effects.processing,
      after.outboxBreakdown?.effects.processing,
    )
    expectSummaryRow(
      rows,
      "Broadcasts pending",
      before.outboxBreakdown?.broadcasts.pending,
      after.outboxBreakdown?.broadcasts.pending,
    )
    expectSummaryRow(
      rows,
      "Broadcasts processing",
      before.outboxBreakdown?.broadcasts.processing,
      after.outboxBreakdown?.broadcasts.processing,
    )
    expectSummaryRow(rows, "Reminders", before.reminders, after.reminders)
    expectSummaryRow(rows, "Retries", before.retries, after.retries)
    expectSummaryRow(rows, "Recovery failures", before.recoveryFailures, after.recoveryFailures)
    expect(row(rows, "Mailbox").count).toBe("2")
    expect(row(rows, "Claimed").count).toBe("1")
    expect(row(rows, "Outbox").count).toBe("4")
    expect(row(rows, "Reminders")).toEqual({ count: "1", age: "0.000 s" })
    expect(row(rows, "Retries")).toEqual({ count: "0", age: "none" })
    expect(row(rows, "Recovery failures")).toEqual({ count: "0", age: "none" })
  })

  it("renders none for a null lastCompletedAt on an instance that never ran", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await DashboardDiagnosticsActor.ref("queued").send.increment()
    const instance = await instanceFor(runtime, "queued")
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request(`/instances/${instance.id}`),
      context("operator"),
    )
    const html = await response.text()

    expect(response.status).toBe(200)
    const fields = diagnosticsFields(diagnosticsSection(html))
    expect(fields.get("Activation last completed")).toBe("none")
    expect(fields.get("Activation generation")).toBe("0")
    expect(row(diagnosticsRows(html), "Mailbox").count).toBe("1")
  })

  it("renders 200 with Diagnostics are not authorized when inspect is refused", async () => {
    const calls: AdministrationAuthorizationInput[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        calls.push(input)
        return input.action === "show" && input.resource === "instances"
      },
    })
    await runtime.install()
    const instance = await createInstance("refused")
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request(`/instances/${instance.id}`),
      context("operator"),
    )
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(html).toContain("Diagnostics are not authorized")
    expect(html).not.toContain("Activation paused")
    expect(html).toContain("Ready mailbox")
    expect(
      calls.map(({ action, resource, resourceId, authorizationContext }) => ({
        action,
        resource,
        resourceId,
        authorizationContext,
      })),
    ).toEqual([
      {
        action: "show",
        resource: "instances",
        resourceId: instance.id,
        authorizationContext: "operator",
      },
      {
        action: "inspect",
        resource: "actor_diagnostics",
        resourceId: JSON.stringify([DashboardDiagnosticsActor.actorType, "refused"]),
        authorizationContext: "operator",
      },
    ])
  })

  it("returns 404 for an unknown instance id without reading diagnostics", async () => {
    const calls: AdministrationAuthorizationInput[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        calls.push(input)
        return true
      },
    })
    await runtime.install()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request("/instances/missing-instance"),
      context("operator"),
    )

    expect(response.status).toBe(404)
    expect(await response.text()).toBe("Not Found")
    expect(calls.map(({ action, resource }) => ({ action, resource }))).toEqual([
      { action: "show", resource: "instances" },
    ])
  })

  it("shows the Diagnostics panel in authorized-read-only access without a form", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const instance = await createInstance("readonly")
    const dashboard = createDashboard({ runtime, mountPath: "/", access: "authorized-read-only" })

    const response = await dashboard.fetch(
      request(`/instances/${instance.id}`),
      context("operator"),
    )
    const html = await response.text()

    expect(response.status).toBe(200)
    const section = diagnosticsSection(html)
    const fields = diagnosticsFields(section)
    expect(fields.get("Activation paused")).toBe("false")
    expect(fields.get("Activation active")).toBe("false")
    expect(fields.get("Activation generation")).toBe("1")
    expect(row(diagnosticsRows(html), "Mailbox")).toEqual({ count: "0", age: "none" })
    expect(section).not.toMatch(/<form|<button|method="post"|authenticity_token/)
    expect(html).not.toContain("<form")
  })

  it("shows the not-authorized panel in public-read-only access without calling authorizeAdministration", async () => {
    let authorizationCalls = 0
    runtime = configuredRuntime({
      authorizeAdministration: () => {
        authorizationCalls += 1
        return false
      },
    })
    await runtime.install()
    const instance = await createInstance("public")
    const dashboard = createDashboard({ runtime, mountPath: "/", access: "public-read-only" })

    const response = await dashboard.fetch(
      request(`/instances/${instance.id}`),
      context("operator"),
    )
    const html = await response.text()

    expect(response.status).toBe(200)
    const section = diagnosticsSection(html)
    expect(section).toContain("Diagnostics are not authorized")
    expect(section).not.toMatch(/<form|<button|method="post"|authenticity_token/)
    expect(html).toContain("Ready mailbox")
    expect(authorizationCalls).toBe(0)
  })

  it("keeps the mount path for the instance diagnostics page", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const instance = await createInstance("mounted")
    const dashboard = createDashboard({ runtime, mountPath: "/ops/dashboard" })

    const unmounted = await dashboard.fetch(
      request(`/instances/${instance.id}`),
      context("operator"),
    )
    expect(unmounted.status).toBe(404)

    const response = await dashboard.fetch(
      request(`/ops/dashboard/instances/${instance.id}`),
      context("operator"),
    )
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(diagnosticsFields(diagnosticsSection(html)).get("Activation generation")).toBe("1")
    expect(html).toContain(`action="/ops/dashboard/instances/${instance.id}/pause"`)
  })

  it("adds no form or POST action to the Diagnostics panel", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const instance = await createInstance("formless")
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request(`/instances/${instance.id}`),
      context("operator"),
    )
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(diagnosticsSection(html)).not.toMatch(/<form|<button|method="post"|authenticity_token/)
  })

  it("marks a truncated summary with a plus suffix", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reference = DashboardDiagnosticsActor.ref("overflow")
    for (let index = 0; index < 101; index += 1) await reference.send.increment()
    const instance = await instanceFor(runtime, "overflow")
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request(`/instances/${instance.id}`),
      context("operator"),
    )
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(row(diagnosticsRows(html), "Mailbox").count).toBe("100+")
  })
})

describe("diagnostics oldest age rendering", () => {
  const cases: [number | null, string][] = [
    [0, "0.000 s"],
    [59_999.6, "1 min 0 s"],
    [119_499, "1 min 59 s"],
    [119_700, "2 min 0 s"],
    [null, "none"],
  ]

  it.each(cases)("renders %s milliseconds as %s", (oldestAgeMilliseconds, expected) => {
    const summary = (age: number | null): DiagnosticSummary => ({
      sampled: age === null ? 0 : 1,
      truncated: false,
      oldestAgeMilliseconds: age,
    })
    const view = new DashboardView({
      mountPath: "/",
      currentPath: "/instances/instance-1",
      nonce: "nonce",
      csrfToken: "token",
      readOnly: false,
      tabs: [],
      renderers: {},
      chartLibrary: { url: null },
      statistics: {
        instances: {},
        mailbox: {},
        effects: {},
        broadcasts: {},
        reminders: {},
        deadLetters: {},
        processes: {},
        serverTime: "2026-01-01T00:00:00.000Z",
      },
    })
    const html = view.instance(
      {
        instance: {
          id: "instance-1",
          actor_type: "DashboardDiagnosticsActor",
          actor_id: "alpha",
          state: "{}",
          paused: 0,
          state_version: 1,
          state_revision: 1,
          created_at_ms: 0,
          updated_at_ms: 0,
        },
        readyMessages: [],
        claimedMessages: [],
        recentMessages: [],
        reminders: [],
        effects: [],
        broadcasts: [],
        deadLetters: [],
      },
      {
        diagnostics: {
          actorType: "DashboardDiagnosticsActor",
          actorId: "alpha",
          incarnation: null,
          revision: null,
          adapter: "sql",
          occurredAt: "2026-01-01T00:00:00.000Z",
          limit: 100,
          mailbox: summary(0),
          claimed: summary(oldestAgeMilliseconds),
          outbox: summary(0),
          reminders: summary(0),
          retries: summary(0),
          recoveryFailures: summary(0),
        },
      },
    )
    expect(row(diagnosticsRows(html), "Claimed").age).toBe(expected)
  })
})

function diagnosticsSection(html: string): string {
  const start = html.indexOf("<h3>Diagnostics</h3>")
  expect(start).toBeGreaterThanOrEqual(0)
  const end = html.indexOf("</section>", start)
  expect(end).toBeGreaterThan(start)
  return html.slice(start, end)
}

function diagnosticsFields(section: string): Map<string, string> {
  const fields = new Map<string, string>()
  for (const match of section.matchAll(/<dt>([^<]+)<\/dt><dd>([^<]*)<\/dd>/g)) {
    const [, name = "", value = ""] = match
    fields.set(name, value)
  }
  return fields
}

function diagnosticsRows(html: string): Map<string, DiagnosticRow> {
  const rows = new Map<string, DiagnosticRow>()
  for (const match of diagnosticsSection(html).matchAll(
    /<tr><td>([^<]+)<\/td><td>([^<]+)<\/td><td>([^<]+)<\/td><\/tr>/g,
  )) {
    const [, label = "", count = "", age = ""] = match
    rows.set(label, { count, age })
  }
  return rows
}

function row(rows: Map<string, DiagnosticRow>, label: string): DiagnosticRow {
  const value = rows.get(label)
  if (value === undefined) throw new Error(`missing diagnostics row ${label}`)
  return value
}

function expectSummaryRow(
  rows: Map<string, DiagnosticRow>,
  label: string,
  before: DiagnosticSummary | undefined,
  after: DiagnosticSummary | undefined,
): void {
  if (before === undefined || after === undefined) {
    throw new Error(`missing diagnostics summary ${label}`)
  }
  const rendered = row(rows, label)
  expect(rendered.count).toBe(before.truncated ? `${before.sampled}+` : String(before.sampled))
  expectAge(rendered.age, before.oldestAgeMilliseconds, after.oldestAgeMilliseconds)
}

function expectAge(rendered: string, before: number | null, after: number | null): void {
  if (before === null || after === null) {
    expect(rendered).toBe("none")
    return
  }
  const tolerance = before < 60_000 && after < 60_000 ? 1 : 1_000
  const milliseconds = ageMilliseconds(rendered)
  expect(milliseconds).toBeGreaterThanOrEqual(before - tolerance)
  expect(milliseconds).toBeLessThanOrEqual(after + tolerance)
}

function ageMilliseconds(value: string): number {
  const seconds = /^(\d+)\.(\d{3}) s$/.exec(value)
  if (seconds) return Number(seconds[1]) * 1_000 + Number(seconds[2])
  const minutes = /^(\d+) min (\d+) s$/.exec(value)
  if (minutes) return Number(minutes[1]) * 60_000 + Number(minutes[2]) * 1_000
  throw new Error(`unexpected oldest age text: ${value}`)
}

async function createInstance(actorId: string): Promise<InstanceRow> {
  await DashboardDiagnosticsActor.ref(actorId).increment()
  return await instanceFor(runtime!, actorId)
}

async function instanceFor(installed: SolidObjectsRuntime, actorId: string): Promise<InstanceRow> {
  const instance = await installed.repository.findInstanceByIdentity(
    DashboardDiagnosticsActor.actorType,
    actorId,
  )
  if (!instance) throw new Error(`expected an instance row for ${actorId}`)
  return instance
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
    broadcast: async () => {},
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    ...overrides,
  })
  return runtime
}

function context(authorizationContext: unknown): DashboardRequestContext {
  return { authorizationContext, session: new TestSession() }
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(new URL(path, "http://example.test"), init)
}

function databaseNow(started: SolidObjectsRuntime): Promise<number> {
  return started.settings.database.connection((connection) => connection.nowMilliseconds())
}

async function markProcessing(
  started: SolidObjectsRuntime,
  table: "effects" | "broadcasts",
): Promise<void> {
  await started.settings.database.transaction((connection) =>
    connection.run(`UPDATE ${started.repository.table(table)} SET status = 'processing'`),
  )
}

async function registerProcess(
  started: SolidObjectsRuntime,
  processId: string,
  now: number,
): Promise<void> {
  await started.settings.database.transaction((connection) =>
    connection.run(
      `INSERT INTO ${started.repository.table("processes")}
         (id, kind, hostname, host_process_id, metadata, started_at_ms, heartbeat_at_ms, shutdown_state)
       VALUES (?, 'worker', 'test-host', 1, '{}', ?, ?, 'running')`,
      [processId, now, now],
    ),
  )
}

async function claimOldestMessage(
  started: SolidObjectsRuntime,
  claimedAtMilliseconds: number,
): Promise<void> {
  await started.settings.database.transaction(async (connection) => {
    const row = await connection.get<{
      message_id: string
      instance_id: string
      sequence: number | bigint
    }>(
      `SELECT message_id, instance_id, sequence
       FROM ${started.repository.table("ready_messages")} ORDER BY sequence LIMIT 1`,
    )
    if (!row) throw new Error("no ready message to claim")
    await connection.run(
      `DELETE FROM ${started.repository.table("ready_messages")} WHERE message_id = ?`,
      [row.message_id],
    )
    await connection.run(
      `INSERT INTO ${started.repository.table("claimed_messages")}
         (message_id, instance_id, sequence, process_id, activation_token, activation_generation, claimed_at_ms)
         VALUES (?, ?, ?, 'holding-worker', 'token', 1, ?)`,
      [row.message_id, row.instance_id, row.sequence, claimedAtMilliseconds],
    )
  })
}
