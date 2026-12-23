import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { UnknownDeadLetter } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import {
  createDashboard,
  type DashboardRequestContext,
  type DashboardSession,
} from "../src/web/index.js"

class DeadRowRetryActor extends Actor {
  static override readonly actorType = "DeadRowRetryActor"

  explode(): void {
    this.emit("explode", { arguments: { order: "one" } })
  }
}

class DeadRowRetryBroadcastActor extends Actor {
  static override readonly actorType = "DeadRowRetryBroadcastActor"

  count = 0

  touch(): void {
    this.count += 1
  }

  override observables(): { count: number } {
    return { count: this.count }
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

type DeadKind = "effects" | "broadcasts"

const RETRY_RESOURCE: Record<DeadKind, string> = {
  effects: "effect_dead_letters",
  broadcasts: "broadcast_dead_letters",
}

describe("dashboard dead row retry", () => {
  it("shows a Retry form only for dead effects", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const deadId = await createDeadRow(runtime, "effects")
    await DeadRowRetryActor.ref("pending-effect").send.explode()
    await runtime.worker().runUntilIdle()
    const pendingId = (await effectRowIds(runtime, "pending"))[0]
    expect(pendingId).toBeDefined()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/effects"), context())
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain('<form class="filters" method="get" action="/effects">')
    expect(body).toContain("<th>Actions</th>")
    expect(body).toContain(`action="/effects/${deadId}/retry"`)
    expect(body).toContain(">Retry</button>")
    expect(body).not.toContain(`/effects/${pendingId}/retry`)
    expect(body.match(/\/effects\/[^/"]+\/retry/g)).toHaveLength(1)
  })

  it("shows a Retry form only for dead broadcasts", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const deadId = await createDeadRow(runtime, "broadcasts")
    await DeadRowRetryBroadcastActor.ref("pending-broadcast").send.touch()
    await runtime.worker().runUntilIdle()
    const pendingId = (await broadcastRowIds(runtime, "pending"))[0]
    expect(pendingId).toBeDefined()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/broadcasts"), context())
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain('<form class="filters" method="get" action="/broadcasts">')
    expect(body).toContain("<th>Actions</th>")
    expect(body).toContain(`action="/broadcasts/${deadId}/retry"`)
    expect(body).toContain(">Retry</button>")
    expect(body).not.toContain(`/broadcasts/${pendingId}/retry`)
    expect(body.match(/\/broadcasts\/[^/"]+\/retry/g)).toHaveLength(1)
  })

  it.each(["effects", "broadcasts"] as const)(
    "retries a dead %s row with a valid CSRF token and keeps the filter query",
    async (kind) => {
      runtime = configuredRuntime({ authorizeAdministration: () => true })
      await runtime.install()
      const id = await createDeadRow(runtime, kind)
      const dashboard = createDashboard({ runtime, mountPath: "/" })
      const requestContext = context()
      const token = await csrfToken(dashboard, `/${kind}?status=dead`, requestContext)
      expect(token).not.toBe("")

      const post = () =>
        dashboard.fetch(
          request(`/${kind}/${id}/retry?status=dead`, {
            method: "POST",
            body: new URLSearchParams({ authenticity_token: token }),
          }),
          requestContext,
        )

      const first = await post()
      expect(first.status).toBe(303)
      expect(first.headers.get("location")).toBe(`/${kind}?status=dead`)
      expect(await rowRecord(runtime, kind, id)).toMatchObject({
        status: "pending",
        attempt_count: 0n,
      })
      expect(await deadRows(runtime, kind)).toEqual([])

      const repeated = await post()
      expect(repeated.status).toBe(303)
      expect(repeated.headers.get("location")).toBe(`/${kind}?status=dead`)
      expect(await rowRecord(runtime, kind, id)).toMatchObject({
        status: "pending",
        attempt_count: 0n,
      })
    },
  )

  it.each(["effects", "broadcasts"] as const)(
    "rejects a %s retry with a missing or invalid CSRF token",
    async (kind) => {
      runtime = configuredRuntime({ authorizeAdministration: () => true })
      await runtime.install()
      const id = await createDeadRow(runtime, kind)
      const dashboard = createDashboard({ runtime, mountPath: "/" })
      const requestContext = context()
      const token = await csrfToken(dashboard, `/${kind}`, requestContext)
      expect(token).not.toBe("")

      const missing = await dashboard.fetch(
        request(`/${kind}/${id}/retry`, { method: "POST" }),
        requestContext,
      )
      expect(missing.status).toBe(403)

      const invalid = await dashboard.fetch(
        request(`/${kind}/${id}/retry`, {
          method: "POST",
          body: new URLSearchParams({ authenticity_token: "invalid" }),
        }),
        requestContext,
      )
      expect(invalid.status).toBe(403)

      const otherSession = await dashboard.fetch(
        request(`/${kind}/${id}/retry`, {
          method: "POST",
          body: new URLSearchParams({ authenticity_token: token }),
        }),
        context(),
      )
      expect(otherSession.status).toBe(403)

      expect((await rowRecord(runtime, kind, id))?.status).toBe("dead")
    },
  )

  it.each(["authorized-read-only", "public-read-only"] as const)(
    "hides the Retry form and refuses POST in %s mode",
    async (access) => {
      runtime = configuredRuntime({ authorizeAdministration: () => true })
      await runtime.install()
      const rows: [DeadKind, string][] = [
        ["effects", await createDeadRow(runtime, "effects")],
        ["broadcasts", await createDeadRow(runtime, "broadcasts")],
      ]
      const dashboard = createDashboard({ runtime, mountPath: "/", access })
      const requestContext: DashboardRequestContext =
        access === "public-read-only" ? {} : { authorizationContext: {} }

      for (const [kind, id] of rows) {
        const page = await dashboard.fetch(request(`/${kind}`), requestContext)
        const body = await page.text()

        expect(page.status).toBe(200)
        expect(body).toContain("Read only")
        expect(body).not.toContain("<th>Actions</th>")
        expect(body).not.toContain("authenticity_token")
        expect(body).not.toContain(">Retry</button>")
        expect(body).not.toContain(`/${kind}/${id}/retry`)

        const mutation = await dashboard.fetch(
          request(`/${kind}/${id}/retry`, { method: "POST" }),
          requestContext,
        )
        expect(mutation.status).toBe(405)
        expect((await rowRecord(runtime, kind, id))?.status).toBe("dead")
      }
    },
  )

  it.each(["effects", "broadcasts"] as const)(
    "returns 403 when the authorization policy refuses action retry on %s",
    async (kind) => {
      const seen: unknown[] = []
      runtime = configuredRuntime({
        authorizeAdministration: (input) => {
          seen.push(input)
          return input.action !== "retry"
        },
      })
      await runtime.install()
      const id = await createDeadRow(runtime, kind)
      const dashboard = createDashboard({ runtime, mountPath: "/" })
      const requestContext = context()
      const token = await csrfToken(dashboard, `/${kind}`, requestContext)
      expect(token).not.toBe("")

      const response = await dashboard.fetch(
        request(`/${kind}/${id}/retry`, {
          method: "POST",
          body: new URLSearchParams({ authenticity_token: token }),
        }),
        requestContext,
      )

      expect(response.status).toBe(403)
      expect(await response.text()).toBe("Forbidden")
      expect(seen).toContainEqual(
        expect.objectContaining({
          action: "retry",
          resource: kind,
          resourceId: id,
          authorizationContext: { source: "test" },
        }),
      )
      expect((await rowRecord(runtime, kind, id))?.status).toBe("dead")
    },
  )

  it.each(["effects", "broadcasts"] as const)(
    "returns 403 when the runtime refuses authorization for the %s retry",
    async (kind) => {
      let retryChecks = 0
      const retryInputs: unknown[] = []
      runtime = configuredRuntime({
        authorizeAdministration: (input) => {
          if (input.action !== "retry") return true
          retryChecks += 1
          retryInputs.push(input)
          return retryChecks === 1
        },
      })
      await runtime.install()
      const id = await createDeadRow(runtime, kind)
      const dashboard = createDashboard({ runtime, mountPath: "/" })
      const requestContext = context()
      const token = await csrfToken(dashboard, `/${kind}`, requestContext)
      expect(token).not.toBe("")

      const response = await dashboard.fetch(
        request(`/${kind}/${id}/retry`, {
          method: "POST",
          body: new URLSearchParams({ authenticity_token: token }),
        }),
        requestContext,
      )

      expect(response.status).toBe(403)
      expect(await response.text()).toBe("Forbidden")
      expect(retryChecks).toBe(2)
      expect(retryInputs).toEqual([
        expect.objectContaining({
          action: "retry",
          resource: kind,
          resourceId: id,
          authorizationContext: { source: "test" },
        }),
        expect.objectContaining({
          action: "retry",
          resource: RETRY_RESOURCE[kind],
          resourceId: id,
          authorizationContext: { source: "test" },
        }),
      ])
      expect((await rowRecord(runtime, kind, id))?.status).toBe("dead")
    },
  )

  it.each(["effects", "broadcasts"] as const)(
    "returns 404 for an unknown %s dead row id",
    async (kind) => {
      runtime = configuredRuntime({ authorizeAdministration: () => true })
      await runtime.install()
      await createDeadRow(runtime, kind)
      const dashboard = createDashboard({ runtime, mountPath: "/" })
      const requestContext = context()
      const token = await csrfToken(dashboard, `/${kind}`, requestContext)
      expect(token).not.toBe("")

      const response = await dashboard.fetch(
        request(`/${kind}/missing-row/retry`, {
          method: "POST",
          body: new URLSearchParams({ authenticity_token: token }),
        }),
        requestContext,
      )

      expect(response.status).toBe(404)
      expect(await response.text()).toBe("Not Found")
    },
  )

  it.each(["effects", "broadcasts"] as const)(
    "re-renders the %s list with status 422 when the retry is refused",
    async (kind) => {
      runtime = configuredRuntime({
        authorizeAdministration: () => true,
        administrationIdentity: () => {
          throw new UnknownDeadLetter("identity unavailable")
        },
      })
      await runtime.install()
      const id = await createDeadRow(runtime, kind)
      const dashboard = createDashboard({ runtime, mountPath: "/" })
      const requestContext = context()
      const token = await csrfToken(dashboard, `/${kind}?status=dead`, requestContext)
      expect(token).not.toBe("")

      const response = await dashboard.fetch(
        request(`/${kind}/${id}/retry?status=dead`, {
          method: "POST",
          body: new URLSearchParams({ authenticity_token: token }),
        }),
        requestContext,
      )
      const body = await response.text()

      expect(response.status).toBe(422)
      expect(body).toContain("UnknownDeadLetter: identity unavailable")
      expect(body).toContain(`action="/${kind}/${id}/retry?status=dead"`)
      expect(body).toContain("<th>Actions</th>")
      expect((await rowRecord(runtime, kind, id))?.status).toBe("dead")
    },
  )

  it.each(["effects", "broadcasts"] as const)(
    "returns 500 when the runtime throws a non-domain error during the %s retry",
    async (kind) => {
      runtime = configuredRuntime({
        authorizeAdministration: () => true,
        administrationIdentity: () => {
          throw new Error("identity boom")
        },
      })
      await runtime.install()
      const id = await createDeadRow(runtime, kind)
      const dashboard = createDashboard({ runtime, mountPath: "/" })
      const requestContext = context()
      const token = await csrfToken(dashboard, `/${kind}`, requestContext)
      expect(token).not.toBe("")

      const response = await dashboard.fetch(
        request(`/${kind}/${id}/retry`, {
          method: "POST",
          body: new URLSearchParams({ authenticity_token: token }),
        }),
        requestContext,
      )

      expect(response.status).toBe(500)
      expect(await response.text()).toBe("Internal Server Error")
      expect((await rowRecord(runtime, kind, id))?.status).toBe("dead")
    },
  )

  it("keeps the dashboard mount path on the Retry form, filter, pagination, and redirect", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const firstId = await createDeadRow(runtime, "effects")
    await DeadRowRetryActor.ref("second-dead-effect").send.explode()
    await runtime.worker().runUntilIdle()
    await runtime.effectWorker().runUntilIdle()
    const deadEffectIds = await effectRowIds(runtime, "dead")
    expect(deadEffectIds).toHaveLength(2)
    expect(deadEffectIds).toContain(firstId)
    const broadcastId = await createDeadRow(runtime, "broadcasts")
    const dashboard = createDashboard({ runtime, mountPath: "/solid-objects/dashboard" })
    const requestContext = context()

    const page = await dashboard.fetch(
      request("/solid-objects/dashboard/effects?status=dead&per_page=1"),
      requestContext,
    )
    const body = await page.text()

    expect(page.status).toBe(200)
    expect(body).toContain(
      '<form class="filters" method="get" action="/solid-objects/dashboard/effects">',
    )
    const retryAction = body.match(
      /action="\/solid-objects\/dashboard\/effects\/([^/"]+)\/retry\?status=dead&amp;per_page=1"/,
    )
    expect(retryAction).not.toBeNull()
    const retryId = retryAction?.[1] ?? ""
    expect(deadEffectIds).toContain(retryId)
    expect(body).toContain(
      'href="/solid-objects/dashboard/effects?status=dead&amp;per_page=1&amp;page=2"',
    )
    const token = body.match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""
    expect(token).not.toBe("")

    const retried = await dashboard.fetch(
      request(`/solid-objects/dashboard/effects/${retryId}/retry?status=dead&per_page=1`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )
    expect(retried.status).toBe(303)
    expect(retried.headers.get("location")).toBe(
      "/solid-objects/dashboard/effects?status=dead&per_page=1",
    )
    expect((await rowRecord(runtime, "effects", retryId))?.status).toBe("pending")

    const broadcasts = await dashboard.fetch(
      request("/solid-objects/dashboard/broadcasts?status=dead"),
      requestContext,
    )
    const broadcastBody = await broadcasts.text()
    expect(broadcasts.status).toBe(200)
    expect(broadcastBody).toContain(
      `action="/solid-objects/dashboard/broadcasts/${broadcastId}/retry?status=dead"`,
    )
    const broadcastToken =
      broadcastBody.match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""
    expect(broadcastToken).not.toBe("")

    const retriedBroadcast = await dashboard.fetch(
      request(`/solid-objects/dashboard/broadcasts/${broadcastId}/retry?status=dead`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: broadcastToken }),
      }),
      requestContext,
    )
    expect(retriedBroadcast.status).toBe(303)
    expect(retriedBroadcast.headers.get("location")).toBe(
      "/solid-objects/dashboard/broadcasts?status=dead",
    )
    expect((await rowRecord(runtime, "broadcasts", broadcastId))?.status).toBe("pending")
  })
})

async function createDeadRow(started: SolidObjectsRuntime, kind: DeadKind): Promise<string> {
  if (kind === "effects") {
    await DeadRowRetryActor.ref("dead-effect").send.explode()
    await started.worker().runUntilIdle()
    await started.effectWorker().runUntilIdle()
    const rows = await deadRows(started, "effects")
    expect(rows).toHaveLength(1)
    return rows[0]!.id
  }
  await DeadRowRetryBroadcastActor.ref("dead-broadcast").send.touch()
  await started.worker().runUntilIdle()
  await started.broadcastWorker().runUntilIdle()
  const rows = await deadRows(started, "broadcasts")
  expect(rows).toHaveLength(1)
  return rows[0]!.id
}

async function csrfToken(
  dashboard: ReturnType<typeof createDashboard>,
  path: string,
  requestContext: DashboardRequestContext,
): Promise<string> {
  const page = await dashboard.fetch(request(path), requestContext)
  expect(page.status).toBe(200)
  return (await page.text()).match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""
}

function deadRows(
  started: SolidObjectsRuntime,
  kind: DeadKind,
): Promise<readonly { id: string }[]> {
  return kind === "effects"
    ? started.deadLetters.effects.all({ authorizationContext: "operator" })
    : started.deadLetters.broadcasts.all({ authorizationContext: "operator" })
}

async function rowRecord(
  started: SolidObjectsRuntime,
  kind: DeadKind,
  id: string,
): Promise<{ status: string; attempt_count: bigint } | undefined> {
  return await started.settings.database.connection((connection) =>
    connection.get<{ status: string; attempt_count: bigint }>(
      `SELECT status, attempt_count FROM ${started.repository.table(kind)} WHERE id = ?`,
      [id],
    ),
  )
}

async function effectRowIds(started: SolidObjectsRuntime, status: string): Promise<string[]> {
  const rows = await started.settings.database.connection((connection) =>
    connection.all<{ id: string }>(
      `SELECT id FROM ${started.repository.table("effects")} WHERE status = ? ORDER BY id`,
      [status],
    ),
  )
  return rows.map(({ id }) => id)
}

async function broadcastRowIds(started: SolidObjectsRuntime, status: string): Promise<string[]> {
  const rows = await started.settings.database.connection((connection) =>
    connection.all<{ id: string }>(
      `SELECT id FROM ${started.repository.table("broadcasts")} WHERE status = ? ORDER BY id`,
      [status],
    ),
  )
  return rows.map(({ id }) => id)
}

function configuredRuntime(
  overrides: {
    authorizeAdministration?: NonNullable<
      Parameters<typeof configure>[0]["authorizeAdministration"]
    >
    administrationIdentity?: NonNullable<Parameters<typeof configure>[0]["administrationIdentity"]>
  } = {},
): SolidObjectsRuntime {
  const started = configure({
    database: sqlite({ path: ":memory:" }),
    broadcast: async (event) => {
      if (event.actorId === "dead-broadcast") throw new Error("transport down")
    },
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: overrides.authorizeAdministration ?? (() => false),
    ...(overrides.administrationIdentity === undefined
      ? {}
      : { administrationIdentity: overrides.administrationIdentity }),
    maxAttempts: 1,
    retryDelayMilliseconds: () => 0,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  })
  started.register(DeadRowRetryActor)
  started.register(DeadRowRetryBroadcastActor)
  started.registerEffect("explode", () => {
    throw new Error("effect failed")
  })
  runtime = started
  return started
}

function context(): DashboardRequestContext {
  return { authorizationContext: { source: "test" }, session: new TestSession() }
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(new URL(path, "http://example.test"), init)
}
