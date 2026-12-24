import { afterEach, describe, expect, it, vi } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import type { InstanceRow } from "../src/records.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import {
  createDashboard,
  type DashboardRequestContext,
  type DashboardSession,
} from "../src/web/index.js"

class DashboardPauseActor extends Actor {
  static override readonly actorType = "DashboardPauseActor"

  count = 0

  ping(): void {
    this.count += 1
  }
}

interface AuditRow {
  action: string
  kind: string
  subject_id: string | null
  filters: string | null
  actor: string | null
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

describe("dashboard instance pause and resume", () => {
  it("writes one instance.pause and one instance.resume row with the dashboard identity", async () => {
    runtime = configuredRuntime({
      authorizeAdministration: () => true,
      administrationIdentity: (authorizationContext) =>
        `dashboard:${(authorizationContext as { operator: string }).operator}`,
    })
    await runtime.install()
    const instance = await createInstance(runtime, "audited")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context({ operator: "alice" })
    const token = await authenticityToken(dashboard, instance.id, requestContext)

    const paused = await postAction(dashboard, instance.id, "pause", token, requestContext)

    expect(paused.status).toBe(303)
    expect(paused.headers.get("location")).toBe(`/instances/${instance.id}`)
    expect(Number((await instanceFor(runtime, "audited"))?.paused)).toBe(1)
    expect(await auditRows(runtime)).toEqual([
      {
        action: "instance.pause",
        kind: "instance",
        subject_id: instance.id,
        filters: null,
        actor: "dashboard:alice",
      },
    ])

    const resumed = await postAction(dashboard, instance.id, "resume", token, requestContext)

    expect(resumed.status).toBe(303)
    expect(resumed.headers.get("location")).toBe(`/instances/${instance.id}`)
    expect(Number((await instanceFor(runtime, "audited"))?.paused)).toBe(0)
    expect(await auditRows(runtime)).toEqual([
      {
        action: "instance.pause",
        kind: "instance",
        subject_id: instance.id,
        filters: null,
        actor: "dashboard:alice",
      },
      {
        action: "instance.resume",
        kind: "instance",
        subject_id: instance.id,
        filters: null,
        actor: "dashboard:alice",
      },
    ])
  })

  it("treats repeated pause and resume clicks as no-ops without writing audit rows", async () => {
    runtime = configuredRuntime({
      authorizeAdministration: () => true,
      administrationIdentity: () => "dashboard:alice",
    })
    await runtime.install()
    const instance = await createInstance(runtime, "repeated")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context({ operator: "alice" })
    const token = await authenticityToken(dashboard, instance.id, requestContext)

    const paused = await postAction(dashboard, instance.id, "pause", token, requestContext)
    expect(paused.status).toBe(303)
    const pausedAt = Number((await instanceFor(runtime, "repeated"))?.updated_at_ms)
    const repeatedPause = await postAction(dashboard, instance.id, "pause", token, requestContext)

    expect(repeatedPause.status).toBe(303)
    expect(Number((await instanceFor(runtime, "repeated"))?.updated_at_ms)).toBe(pausedAt)
    expect((await auditRows(runtime)).map(({ action }) => action)).toEqual(["instance.pause"])

    const resumed = await postAction(dashboard, instance.id, "resume", token, requestContext)
    expect(resumed.status).toBe(303)
    const resumedAt = Number((await instanceFor(runtime, "repeated"))?.updated_at_ms)
    const repeatedResume = await postAction(dashboard, instance.id, "resume", token, requestContext)

    expect(repeatedResume.status).toBe(303)
    expect(Number((await instanceFor(runtime, "repeated"))?.updated_at_ms)).toBe(resumedAt)
    expect((await auditRows(runtime)).map(({ action }) => action)).toEqual([
      "instance.pause",
      "instance.resume",
    ])
  })

  it("resumes queued actor work after a dashboard resume", async () => {
    runtime = configuredRuntime({
      authorizeAdministration: () => true,
      administrationIdentity: () => "dashboard:alice",
    })
    await runtime.install()
    const instance = await createInstance(runtime, "queued")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context({ operator: "alice" })
    const token = await authenticityToken(dashboard, instance.id, requestContext)

    expect((await postAction(dashboard, instance.id, "pause", token, requestContext)).status).toBe(
      303,
    )
    const queued = await DashboardPauseActor.ref("queued").send.ping()
    expect(await runtime.testing.drain({ roles: ["actors"] })).toBe(0)
    const wakeUp = vi.spyOn(runtime as unknown as { wakeUp(role: string): void }, "wakeUp")

    expect((await postAction(dashboard, instance.id, "resume", token, requestContext)).status).toBe(
      303,
    )

    expect(wakeUp.mock.calls).toEqual([["actors"]])
    expect(await runtime.testing.drain({ roles: ["actors"] })).toBe(1)
    expect(await queued.status()).toBe("completed")
    expect(await DashboardPauseActor.ref("queued").count).toBe(2)
  })

  it("returns 404 without an audit row for an unknown instance", async () => {
    runtime = configuredRuntime({
      authorizeAdministration: () => true,
      administrationIdentity: () => "dashboard:alice",
    })
    await runtime.install()
    const instance = await createInstance(runtime, "present")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context({ operator: "alice" })
    const token = await authenticityToken(dashboard, instance.id, requestContext)

    const paused = await dashboard.fetch(
      request("/instances/missing/pause", {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )
    expect(paused.status).toBe(404)
    const resumed = await dashboard.fetch(
      request("/instances/missing/resume", {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )
    expect(resumed.status).toBe(404)

    expect(await auditRows(runtime)).toEqual([])
    expect(Number((await instanceFor(runtime, "present"))?.paused)).toBe(0)
  })

  it("keeps the pause and resume policy checks on the instances resource", async () => {
    const calls: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        calls.push(input)
        return true
      },
      administrationIdentity: () => "dashboard:alice",
    })
    await runtime.install()
    const instance = await createInstance(runtime, "policy")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const authorizationContext = { operator: "alice" }
    const requestContext = context(authorizationContext)
    const token = await authenticityToken(dashboard, instance.id, requestContext)
    calls.length = 0

    expect((await postAction(dashboard, instance.id, "pause", token, requestContext)).status).toBe(
      303,
    )
    expect((await postAction(dashboard, instance.id, "resume", token, requestContext)).status).toBe(
      303,
    )

    expect(calls).toEqual([
      {
        action: "pause",
        resource: "instances",
        resourceId: instance.id,
        authorizationContext,
      },
      {
        action: "pause",
        resource: "instances",
        resourceId: JSON.stringify([DashboardPauseActor.actorType, "policy"]),
        authorizationContext,
      },
      {
        action: "resume",
        resource: "instances",
        resourceId: instance.id,
        authorizationContext,
      },
      {
        action: "resume",
        resource: "instances",
        resourceId: JSON.stringify([DashboardPauseActor.actorType, "policy"]),
        authorizationContext,
      },
    ])
  })

  it("returns 403 without an audit row when the instance policy refuses pause or resume", async () => {
    let refusedId: string | undefined
    runtime = configuredRuntime({
      authorizeAdministration: (input) =>
        refusedId === undefined ||
        input.resourceId !== refusedId ||
        (input.action !== "pause" && input.action !== "resume"),
      administrationIdentity: () => "dashboard:alice",
    })
    await runtime.install()
    const instance = await createInstance(runtime, "refused")
    refusedId = instance.id
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context({ operator: "alice" })
    const token = await authenticityToken(dashboard, instance.id, requestContext)

    const paused = await postAction(dashboard, instance.id, "pause", token, requestContext)
    const resumed = await postAction(dashboard, instance.id, "resume", token, requestContext)

    expect(paused.status).toBe(403)
    expect(resumed.status).toBe(403)
    expect(Number((await instanceFor(runtime, "refused"))?.paused)).toBe(0)
    expect(await auditRows(runtime)).toEqual([])
  })

  it("returns 403 without an audit row when the runtime refuses the pause or resume", async () => {
    runtime = configuredRuntime({
      authorizeAdministration: (input) =>
        input.resourceId !== JSON.stringify([DashboardPauseActor.actorType, "refused-by-runtime"]),
      administrationIdentity: () => "dashboard:alice",
    })
    await runtime.install()
    const instance = await createInstance(runtime, "refused-by-runtime")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context({ operator: "alice" })
    const token = await authenticityToken(dashboard, instance.id, requestContext)

    const paused = await postAction(dashboard, instance.id, "pause", token, requestContext)
    const resumed = await postAction(dashboard, instance.id, "resume", token, requestContext)

    expect(paused.status).toBe(403)
    expect(resumed.status).toBe(403)
    expect(Number((await instanceFor(runtime, "refused-by-runtime"))?.paused)).toBe(0)
    expect(await auditRows(runtime)).toEqual([])
  })
})

async function createInstance(
  installed: SolidObjectsRuntime,
  actorId: string,
): Promise<InstanceRow> {
  await DashboardPauseActor.ref(actorId).ping()
  const instance = await instanceFor(installed, actorId)
  expect(instance).toBeDefined()
  return instance!
}

async function instanceFor(
  installed: SolidObjectsRuntime,
  actorId: string,
): Promise<InstanceRow | undefined> {
  return await installed.repository.findInstanceByIdentity(DashboardPauseActor.actorType, actorId)
}

async function authenticityToken(
  dashboard: ReturnType<typeof createDashboard>,
  instanceId: string,
  requestContext: DashboardRequestContext,
): Promise<string> {
  const page = await dashboard.fetch(request(`/instances/${instanceId}`), requestContext)
  const token = (await page.text()).match(/name="authenticity_token" value="([^"]+)"/)?.[1]
  expect(token).toBeDefined()
  return token ?? ""
}

function postAction(
  dashboard: ReturnType<typeof createDashboard>,
  instanceId: string,
  action: "pause" | "resume",
  token: string,
  requestContext: DashboardRequestContext,
): Promise<Response> {
  return dashboard.fetch(
    request(`/instances/${instanceId}/${action}`, {
      method: "POST",
      body: new URLSearchParams({ authenticity_token: token }),
    }),
    requestContext,
  )
}

async function auditRows(installed: SolidObjectsRuntime): Promise<AuditRow[]> {
  return await installed.settings.database.connection((connection) =>
    connection.all<AuditRow>(
      `SELECT action, kind, subject_id, filters, actor FROM
       ${installed.repository.table("administration_events")} ORDER BY id`,
    ),
  )
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  return configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    ...overrides,
  })
}

function context(authorizationContext: unknown): DashboardRequestContext {
  return { authorizationContext, session: new TestSession() }
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(new URL(path, "http://example.test"), init)
}
