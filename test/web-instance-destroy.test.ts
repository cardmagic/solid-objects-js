import { afterEach, describe, expect, it } from "vitest"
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

class DashboardDestroyActor extends Actor {
  static override readonly actorType = "DashboardDestroyActor"

  count = 0

  ping(): void {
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

describe("dashboard instance destroy", () => {
  it("shows the destroy form and removes the instance after a confirmed submit", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const instance = await createInstance(runtime, "gone")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context({ operator: "alice" })

    const page = await dashboard.fetch(request(`/instances/${instance.id}`), requestContext)
    const body = await page.text()
    expect(page.status).toBe(200)
    expect(body).toContain("Destroy instance")
    expect(body).toMatch(/<input type="checkbox" name="confirm" value="destroy" required>/)
    expect(body).toContain("Pause instance")
    const destroyForm = formHtml(body, `/instances/${instance.id}/destroy`)
    const token = destroyForm.match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""
    expect(token).not.toBe("")

    const destroyed = await postDestroy(dashboard, instance.id, token, "destroy", requestContext)

    expect(destroyed.status).toBe(303)
    expect(destroyed.headers.get("location")).toBe("/instances")
    expect(await instanceFor(runtime, "gone")).toBeUndefined()
    const after = await dashboard.fetch(request(`/instances/${instance.id}`), requestContext)
    expect(after.status).toBe(404)
  })

  it("leaves the instance in place and renders the detail page when the confirmation is missing", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const instance = await createInstance(runtime, "unconfirmed")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context({ operator: "alice" })
    const token = await authenticityToken(dashboard, instance.id, requestContext)

    const missing = await dashboard.fetch(
      request(`/instances/${instance.id}/destroy`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )
    expect(missing.status).toBe(422)
    const missingBody = await missing.text()
    expect(missingBody).toContain("Confirm the destruction to destroy this instance")
    expect(missingBody).toContain("Destroy instance")
    expect(formHtml(missingBody, `/instances/${instance.id}/destroy`)).toContain(
      'name="authenticity_token"',
    )
    expect(await instanceFor(runtime, "unconfirmed")).toBeDefined()

    const wrong = await postDestroy(dashboard, instance.id, token, "yes", requestContext)
    expect(wrong.status).toBe(422)
    expect(await instanceFor(runtime, "unconfirmed")).toBeDefined()
  })

  it("hides the destroy form and rejects destroy posts on read-only dashboards", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const instance = await createInstance(runtime, "read-only")
    const requestContext = context({ operator: "alice" })

    const authorizedReadOnly = createDashboard({
      runtime,
      mountPath: "/",
      access: "authorized-read-only",
    })
    const page = await authorizedReadOnly.fetch(
      request(`/instances/${instance.id}`),
      requestContext,
    )
    const body = await page.text()
    expect(page.status).toBe(200)
    expect(body).toContain("Read only")
    expect(body).not.toContain("Destroy instance")
    expect(body).not.toContain(`/instances/${instance.id}/destroy`)
    const rejected = await authorizedReadOnly.fetch(
      request(`/instances/${instance.id}/destroy`, {
        method: "POST",
        body: new URLSearchParams({ confirm: "destroy" }),
      }),
      requestContext,
    )
    expect(rejected.status).toBe(405)
    expect(await instanceFor(runtime, "read-only")).toBeDefined()

    const publicReadOnly = createDashboard({
      runtime,
      mountPath: "/",
      access: "public-read-only",
    })
    const publicPage = await publicReadOnly.fetch(request(`/instances/${instance.id}`), {})
    const publicBody = await publicPage.text()
    expect(publicPage.status).toBe(200)
    expect(publicBody).not.toContain("Destroy instance")
    expect(publicBody).not.toContain(`/instances/${instance.id}/destroy`)
    const publicRejected = await publicReadOnly.fetch(
      request(`/instances/${instance.id}/destroy`, {
        method: "POST",
        body: new URLSearchParams({ confirm: "destroy" }),
      }),
      {},
    )
    expect(publicRejected.status).toBe(405)
    expect(await instanceFor(runtime, "read-only")).toBeDefined()
  })

  it("returns 403 without destroying when the CSRF token is missing or invalid", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const instance = await createInstance(runtime, "csrf")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context({ operator: "alice" })
    await authenticityToken(dashboard, instance.id, requestContext)

    const missing = await dashboard.fetch(
      request(`/instances/${instance.id}/destroy`, {
        method: "POST",
        body: new URLSearchParams({ confirm: "destroy" }),
      }),
      requestContext,
    )
    expect(missing.status).toBe(403)

    const invalid = await dashboard.fetch(
      request(`/instances/${instance.id}/destroy`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: "invalid", confirm: "destroy" }),
      }),
      requestContext,
    )
    expect(invalid.status).toBe(403)

    const otherToken = await authenticityToken(dashboard, instance.id, context({ operator: "bob" }))
    const mismatched = await dashboard.fetch(
      request(`/instances/${instance.id}/destroy`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: otherToken, confirm: "destroy" }),
      }),
      requestContext,
    )
    expect(mismatched.status).toBe(403)
    expect(await instanceFor(runtime, "csrf")).toBeDefined()
  })

  it("authorizes destroy on the instances resource with the operator context", async () => {
    const calls: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        calls.push(input)
        return true
      },
    })
    await runtime.install()
    const instance = await createInstance(runtime, "policy")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context({ operator: "alice" })
    const token = await authenticityToken(dashboard, instance.id, requestContext)
    calls.length = 0

    const destroyed = await postDestroy(dashboard, instance.id, token, "destroy", requestContext)

    expect(destroyed.status).toBe(303)
    expect(calls).toContainEqual({
      action: "destroy",
      resource: "instances",
      resourceId: instance.id,
      authorizationContext: { operator: "alice" },
    })
  })

  it("returns 403 without destroying when the dashboard policy refuses destroy", async () => {
    runtime = configuredRuntime({
      authorizeAdministration: (input) => input.action !== "destroy",
    })
    await runtime.install()
    const instance = await createInstance(runtime, "policy-refused")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context({ operator: "alice" })
    const token = await authenticityToken(dashboard, instance.id, requestContext)

    const refused = await postDestroy(dashboard, instance.id, token, "destroy", requestContext)

    expect(refused.status).toBe(403)
    expect(await instanceFor(runtime, "policy-refused")).toBeDefined()
  })

  it("returns 403 without destroying when authorizeDestroy refuses", async () => {
    const destroyCalls: unknown[] = []
    runtime = configuredRuntime({
      authorizeDestroy: (input) => {
        destroyCalls.push(input)
        return false
      },
    })
    await runtime.install()
    const instance = await createInstance(runtime, "refused")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context({ operator: "alice" })
    const token = await authenticityToken(dashboard, instance.id, requestContext)

    const refused = await postDestroy(dashboard, instance.id, token, "destroy", requestContext)

    expect(refused.status).toBe(403)
    expect(await instanceFor(runtime, "refused")).toBeDefined()
    expect(destroyCalls).toContainEqual({
      actorType: DashboardDestroyActor.actorType,
      actorId: "refused",
      authorizationContext: { operator: "alice" },
    })
  })

  it("keeps the mount path on the destroy form and redirect", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const instance = await createInstance(runtime, "mounted")
    const mountPath = "/solid-objects/dashboard"
    const dashboard = createDashboard({ runtime, mountPath })
    const requestContext = context({ operator: "alice" })

    const page = await dashboard.fetch(
      request(`${mountPath}/instances/${instance.id}`),
      requestContext,
    )
    const body = await page.text()
    expect(page.status).toBe(200)
    const destroyForm = formHtml(body, `${mountPath}/instances/${instance.id}/destroy`)
    const token = destroyForm.match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""

    const destroyed = await dashboard.fetch(
      request(`${mountPath}/instances/${instance.id}/destroy`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token, confirm: "destroy" }),
      }),
      requestContext,
    )
    expect(destroyed.status).toBe(303)
    expect(destroyed.headers.get("location")).toBe(`${mountPath}/instances`)
    expect(await instanceFor(runtime, "mounted")).toBeUndefined()
  })

  it("returns 404 for an unknown instance id", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const instance = await createInstance(runtime, "present")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context({ operator: "alice" })
    const token = await authenticityToken(dashboard, instance.id, requestContext)

    const missing = await dashboard.fetch(
      request("/instances/missing/destroy", {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token, confirm: "destroy" }),
      }),
      requestContext,
    )

    expect(missing.status).toBe(404)
    expect(await instanceFor(runtime, "present")).toBeDefined()
  })
})

async function createInstance(
  installed: SolidObjectsRuntime,
  actorId: string,
): Promise<InstanceRow> {
  await DashboardDestroyActor.ref(actorId).ping()
  const instance = await instanceFor(installed, actorId)
  expect(instance).toBeDefined()
  return instance!
}

async function instanceFor(
  installed: SolidObjectsRuntime,
  actorId: string,
): Promise<InstanceRow | undefined> {
  return await installed.repository.findInstanceByIdentity(DashboardDestroyActor.actorType, actorId)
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

function formHtml(body: string, action: string): string {
  const start = body.indexOf(`<form class="inline" method="post" action="${action}"`)
  expect(start).toBeGreaterThanOrEqual(0)
  const end = body.indexOf("</form>", start)
  expect(end).toBeGreaterThan(start)
  return body.slice(start, end + "</form>".length)
}

function postDestroy(
  dashboard: ReturnType<typeof createDashboard>,
  instanceId: string,
  token: string,
  confirm: string,
  requestContext: DashboardRequestContext,
): Promise<Response> {
  return dashboard.fetch(
    request(`/instances/${instanceId}/destroy`, {
      method: "POST",
      body: new URLSearchParams({ authenticity_token: token, confirm }),
    }),
    requestContext,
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
