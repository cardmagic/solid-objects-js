import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import {
  createDashboard,
  type DashboardRequestContext,
  type DashboardSession,
} from "../src/web/index.js"

class ReminderResumeActor extends Actor {
  static override readonly actorType = "ReminderResumeActor"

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

describe("dashboard reminder resume", () => {
  it("shows a Resume form only for paused reminders", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    await ReminderResumeActor.ref("completed-reminder").arm({
      at: new Date(Date.now() - 1_000).toISOString(),
    })
    expect(await runtime.reminderScheduler().runOnce()).toBe(1)
    const pausedId = await pauseReminder(runtime, "paused-reminder")
    await ReminderResumeActor.ref("scheduled-reminder").arm({
      at: new Date(Date.now() + 60_000).toISOString(),
    })
    const completed = await runtime.reminders.all({
      actorType: ReminderResumeActor.actorType,
      status: "completed",
      authorizationContext: "operator",
    })
    const completedId = completed.items.find((item) => item.actorId === "completed-reminder")?.id
    expect(completedId).toBeDefined()
    const scheduled = await runtime.reminders.all({
      actorType: ReminderResumeActor.actorType,
      status: "scheduled",
      authorizationContext: "operator",
    })
    const scheduledId = scheduled.items.find((item) => item.actorId === "scheduled-reminder")?.id
    expect(scheduledId).toBeDefined()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(request("/reminders"), context())
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain("<th>Actions</th>")
    expect(body).toContain(`action="/reminders/${pausedId}/resume"`)
    expect(body).toContain(">Resume</button>")
    expect(body).not.toContain(`/reminders/${completedId}/resume`)
    expect(body).not.toContain(`/reminders/${scheduledId}/resume`)
    expect(body.match(/\/reminders\/[^/"]+\/resume/g)).toHaveLength(1)
  })

  it("resumes a paused reminder with a valid CSRF token and redirects", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "resumable")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context()
    const page = await dashboard.fetch(request("/reminders"), requestContext)
    const token = (await page.text()).match(/name="authenticity_token" value="([^"]+)"/)?.[1]
    expect(token).toBeDefined()

    const response = await dashboard.fetch(
      request(`/reminders/${reminderId}/resume`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token ?? "" }),
      }),
      requestContext,
    )

    expect(response.status).toBe(303)
    expect(response.headers.get("location")).toBe("/reminders")
    const paused = await runtime.reminders.all({
      status: "paused",
      authorizationContext: "operator",
    })
    expect(paused.items.map((item) => item.id)).not.toContain(reminderId)
    const scheduled = await runtime.reminders.all({
      status: "scheduled",
      authorizationContext: "operator",
    })
    expect(scheduled.items.find((item) => item.id === reminderId)).toMatchObject({
      status: "scheduled",
    })
  })

  it("rejects resume with a missing or invalid CSRF token", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "csrf-protected")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context()
    const page = await dashboard.fetch(request("/reminders"), requestContext)
    const token = (await page.text()).match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""

    const missing = await dashboard.fetch(
      request(`/reminders/${reminderId}/resume`, { method: "POST" }),
      requestContext,
    )
    expect(missing.status).toBe(403)

    const invalid = await dashboard.fetch(
      request(`/reminders/${reminderId}/resume`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: "invalid" }),
      }),
      requestContext,
    )
    expect(invalid.status).toBe(403)

    const otherSession = await dashboard.fetch(
      request(`/reminders/${reminderId}/resume`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      context(),
    )
    expect(otherSession.status).toBe(403)

    const paused = await runtime.reminders.all({
      status: "paused",
      authorizationContext: "operator",
    })
    expect(paused.items.map((item) => item.id)).toContain(reminderId)
  })

  it.each(["authorized-read-only", "public-read-only"] as const)(
    "hides the Resume form and refuses POST in %s mode",
    async (access) => {
      runtime = configuredRuntime({ authorizeAdministration: () => true })
      await runtime.install()
      const reminderId = await pauseReminder(runtime, "read-only")
      const dashboard = createDashboard({ runtime, mountPath: "/", access })
      const requestContext: DashboardRequestContext =
        access === "public-read-only" ? {} : { authorizationContext: {} }

      const page = await dashboard.fetch(request("/reminders"), requestContext)
      const body = await page.text()

      expect(page.status).toBe(200)
      expect(body).toContain("Read only")
      expect(body).not.toContain("<th>Actions</th>")
      expect(body).not.toContain("authenticity_token")
      expect(body).not.toContain(">Resume</button>")
      expect(body).not.toContain(`/reminders/${reminderId}/resume`)

      const mutation = await dashboard.fetch(
        request(`/reminders/${reminderId}/resume`, { method: "POST" }),
        requestContext,
      )
      expect(mutation.status).toBe(405)
      const paused = await runtime.reminders.all({
        status: "paused",
        authorizationContext: "operator",
      })
      expect(paused.items.map((item) => item.id)).toContain(reminderId)
    },
  )

  it("denies resume when the authorization policy refuses action resume", async () => {
    const seen: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        seen.push(input)
        return input.action !== "resume"
      },
    })
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "policy-protected")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context()
    const page = await dashboard.fetch(request("/reminders"), requestContext)
    expect(page.status).toBe(200)
    const token = (await page.text()).match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""

    const response = await dashboard.fetch(
      request(`/reminders/${reminderId}/resume`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )

    expect(response.status).toBe(403)
    expect(seen).toContainEqual(
      expect.objectContaining({
        action: "resume",
        resource: "reminders",
        resourceId: reminderId,
        authorizationContext: { source: "test" },
      }),
    )
    const paused = await runtime.reminders.all({
      status: "paused",
      authorizationContext: "operator",
    })
    expect(paused.items.map((item) => item.id)).toContain(reminderId)
  })

  it("returns 403 when the runtime refuses authorization for the resume", async () => {
    let resumeChecks = 0
    const resumeInputs: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        if (input.action !== "resume") return true
        resumeChecks += 1
        resumeInputs.push(input)
        return resumeChecks === 1
      },
    })
    await runtime.install()
    const reminderId = await pauseReminder(runtime, "runtime-denied")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context()
    const page = await dashboard.fetch(request("/reminders"), requestContext)
    const token = (await page.text()).match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""

    const response = await dashboard.fetch(
      request(`/reminders/${reminderId}/resume`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )

    expect(response.status).toBe(403)
    expect(resumeChecks).toBe(2)
    expect(resumeInputs).toEqual([
      expect.objectContaining({
        action: "resume",
        resource: "reminders",
        resourceId: reminderId,
        authorizationContext: { source: "test" },
      }),
      expect.objectContaining({
        action: "resume",
        resource: "reminders",
        resourceId: reminderId,
        authorizationContext: { source: "test" },
      }),
    ])
    const paused = await runtime.reminders.all({
      status: "paused",
      authorizationContext: "operator",
    })
    expect(paused.items.map((item) => item.id)).toContain(reminderId)
  })

  it("re-renders the reminders list with status 422 when a resume is refused", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    await ReminderResumeActor.ref("completed-reminder").arm({
      at: new Date(Date.now() - 1_000).toISOString(),
    })
    expect(await runtime.reminderScheduler().runOnce()).toBe(1)
    const completed = await runtime.reminders.all({
      actorType: ReminderResumeActor.actorType,
      status: "completed",
      authorizationContext: "operator",
    })
    const reminderId = completed.items.find((item) => item.actorId === "completed-reminder")?.id
    expect(reminderId).toBeDefined()
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context()
    const instance = await runtime.repository.findInstanceByIdentity(
      ReminderResumeActor.actorType,
      "completed-reminder",
    )
    expect(instance).toBeDefined()
    const page = await dashboard.fetch(request(`/instances/${instance?.id}`), requestContext)
    const token = (await page.text()).match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""

    const completedResume = await dashboard.fetch(
      request(`/reminders/${reminderId}/resume`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )
    const completedBody = await completedResume.text()

    expect(completedResume.status).toBe(422)
    expect(completedBody).toContain("ReminderNotPaused")
    expect(completedBody).toContain("completed reminder")
    expect(completedBody).toContain("Reminders")

    const unknownResume = await dashboard.fetch(
      request("/reminders/does-not-exist/resume", {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )
    const unknownBody = await unknownResume.text()

    expect(unknownResume.status).toBe(422)
    expect(unknownBody).toContain("UnknownReminder")
    expect(unknownBody).toContain("Reminders")
  })

  it("keeps the current filter and page when a refused resume re-renders the list", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    await ReminderResumeActor.ref("completed-reminder").arm({
      at: new Date(Date.now() - 1_000).toISOString(),
    })
    expect(await runtime.reminderScheduler().runOnce()).toBe(1)
    const completed = await runtime.reminders.all({
      actorType: ReminderResumeActor.actorType,
      status: "completed",
      authorizationContext: "operator",
    })
    const completedId = completed.items.find((item) => item.actorId === "completed-reminder")?.id
    expect(completedId).toBeDefined()
    const pausedId = await pauseReminder(runtime, "first-paused")
    await pauseReminder(runtime, "second-paused")
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context()
    const filtered = await dashboard.fetch(
      request("/reminders?status=paused&per_page=1"),
      requestContext,
    )
    const filteredBody = await filtered.text()

    expect(filtered.status).toBe(200)
    expect(filteredBody).toContain("1–1 of 2")
    expect(filteredBody).toContain(
      `action="/reminders/${pausedId}/resume?status=paused&amp;per_page=1"`,
    )
    expect(filteredBody).toContain('href="/reminders?status=paused&amp;per_page=1&amp;page=2"')
    const token = filteredBody.match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""
    expect(token).not.toBe("")

    const refused = await dashboard.fetch(
      request(`/reminders/${completedId}/resume?status=paused&per_page=1`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )
    const body = await refused.text()

    expect(refused.status).toBe(422)
    expect(body).toContain("ReminderNotPaused")
    expect(body).toContain("1–1 of 2")
    expect(body).toContain('<option value="paused" selected>')
    expect(body).toContain('<form class="filters" method="get" action="/reminders">')
    expect(body).toContain('href="/reminders?status=paused&amp;per_page=1&amp;page=2"')
    expect(body.match(/\/reminders\/[^/"]+\/resume\?status=paused&amp;per_page=1/g)).toHaveLength(1)

    const resumed = await dashboard.fetch(
      request(`/reminders/${pausedId}/resume?status=paused&per_page=1`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )
    expect(resumed.status).toBe(303)
    expect(resumed.headers.get("location")).toBe("/reminders?status=paused&per_page=1")
  })

  it("keeps the mount path on the resume form, filter, pagination and redirect", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const pausedId = await pauseReminder(runtime, "first-paused")
    await pauseReminder(runtime, "second-paused")
    const dashboard = createDashboard({ runtime, mountPath: "/solid-objects/dashboard" })
    const requestContext = context()
    const filtered = await dashboard.fetch(
      request("/solid-objects/dashboard/reminders?status=paused&per_page=1"),
      requestContext,
    )
    const filteredBody = await filtered.text()

    expect(filtered.status).toBe(200)
    expect(filteredBody).toContain(
      `action="/solid-objects/dashboard/reminders/${pausedId}/resume?status=paused&amp;per_page=1"`,
    )
    expect(filteredBody).toContain(
      '<form class="filters" method="get" action="/solid-objects/dashboard/reminders">',
    )
    expect(filteredBody).toContain(
      'href="/solid-objects/dashboard/reminders?status=paused&amp;per_page=1&amp;page=2"',
    )
    const token = filteredBody.match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""

    const resumed = await dashboard.fetch(
      request(`/solid-objects/dashboard/reminders/${pausedId}/resume?status=paused&per_page=1`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )
    expect(resumed.status).toBe(303)
    expect(resumed.headers.get("location")).toBe(
      "/solid-objects/dashboard/reminders?status=paused&per_page=1",
    )
  })
})

async function pauseReminder(started: SolidObjectsRuntime, actorId: string): Promise<string> {
  await ReminderResumeActor.ref(actorId).arm({ at: new Date(Date.now() - 1_000).toISOString() })
  await started.settings.database.connection((connection) =>
    connection.run(`UPDATE ${started.repository.table("reminders")} SET message_operation = ?`, [
      "removedOperation",
    ]),
  )
  expect(await started.reminderScheduler().runOnce()).toBe(1)
  const paused = await started.reminders.all({
    actorType: ReminderResumeActor.actorType,
    status: "paused",
    authorizationContext: "operator",
  })
  const reminder = paused.items.find((item) => item.actorId === actorId)
  expect(reminder).toBeDefined()
  return reminder!.id
}

function configuredRuntime(
  overrides: {
    authorizeAdministration?: NonNullable<
      Parameters<typeof configure>[0]["authorizeAdministration"]
    >
  } = {},
): SolidObjectsRuntime {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: overrides.authorizeAdministration ?? (() => false),
  })
  runtime.register(ReminderResumeActor)
  return runtime
}

function context(): DashboardRequestContext {
  return { authorizationContext: { source: "test" }, session: new TestSession() }
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(new URL(path, "http://example.test"), init)
}
