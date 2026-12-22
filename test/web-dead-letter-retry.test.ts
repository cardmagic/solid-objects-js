import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import {
  createDashboard,
  type DashboardRequestContext,
  type DashboardSession,
} from "../src/web/index.js"

class DeadLetterRetryActor extends Actor {
  static override readonly actorType = "DeadLetterRetryActor"

  fail(): never {
    throw new Error("retry boom")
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

describe("dashboard dead-letter retry", () => {
  it("returns 403 when the runtime refuses authorization for the retry", async () => {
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
    const deadLetterId = await createDeadLetter(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context()
    const page = await dashboard.fetch(request(`/dead-letters/${deadLetterId}`), requestContext)
    expect(page.status).toBe(200)
    const token = (await page.text()).match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""
    expect(token).not.toBe("")

    const response = await dashboard.fetch(
      request(`/dead-letters/${deadLetterId}/retry`, {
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
        resource: "dead_letters",
        resourceId: deadLetterId,
        authorizationContext: { source: "test" },
      }),
      expect.objectContaining({
        action: "retry",
        resource: "dead_letters",
        resourceId: deadLetterId,
        authorizationContext: { source: "test" },
      }),
    ])
    const deadLetters = await runtime.deadLetters.all({ authorizationContext: "operator" })
    expect(deadLetters).toHaveLength(1)
    expect(deadLetters[0]?.retriedMessageId).toBeNull()
  })

  it("re-renders the dead letter with status 422 when the runtime refuses the retry", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const deadLetterId = await createDeadLetter(runtime)
    await runtime.settings.database.connection((connection) =>
      connection.run(`UPDATE ${runtime!.repository.table("messages")} SET operation = ?`, [
        "removedOperation",
      ]),
    )
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context()
    const page = await dashboard.fetch(request(`/dead-letters/${deadLetterId}`), requestContext)
    const token = (await page.text()).match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""
    expect(token).not.toBe("")

    const response = await dashboard.fetch(
      request(`/dead-letters/${deadLetterId}/retry`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )
    const body = await response.text()

    expect(response.status).toBe(422)
    expect(body).toContain("UnknownOperation")
    expect(body).toContain("unknown dead-letter operation &quot;removedOperation&quot;")
    expect(body).toContain(`action="/dead-letters/${deadLetterId}/retry"`)
    expect(body).toContain("Retry dead letter")
    const deadLetters = await runtime.deadLetters.all({ authorizationContext: "operator" })
    expect(deadLetters).toHaveLength(1)
    expect(deadLetters[0]?.retriedMessageId).toBeNull()
  })

  it("returns 500 when the runtime throws a non-domain error during the retry", async () => {
    runtime = configuredRuntime({
      authorizeAdministration: () => true,
      administrationIdentity: () => {
        throw new Error("identity boom")
      },
    })
    await runtime.install()
    const deadLetterId = await createDeadLetter(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context()
    const page = await dashboard.fetch(request(`/dead-letters/${deadLetterId}`), requestContext)
    const token = (await page.text()).match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""
    expect(token).not.toBe("")

    const response = await dashboard.fetch(
      request(`/dead-letters/${deadLetterId}/retry`, {
        method: "POST",
        body: new URLSearchParams({ authenticity_token: token }),
      }),
      requestContext,
    )

    expect(response.status).toBe(500)
    expect(await response.text()).toBe("Internal Server Error")
    const deadLetters = await runtime.deadLetters.all({ authorizationContext: "operator" })
    expect(deadLetters).toHaveLength(1)
    expect(deadLetters[0]?.retriedMessageId).toBeNull()
  })
})

async function createDeadLetter(started: SolidObjectsRuntime): Promise<string> {
  const message = await DeadLetterRetryActor.ref("poison").send.fail()
  await started.worker().runUntilIdle()
  expect(await message.status()).toBe("dead")
  const deadLetters = await started.deadLetters.all({ authorizationContext: "operator" })
  expect(deadLetters).toHaveLength(1)
  return deadLetters[0]!.id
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
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: overrides.authorizeAdministration ?? (() => false),
    ...(overrides.administrationIdentity === undefined
      ? {}
      : { administrationIdentity: overrides.administrationIdentity }),
    maxAttempts: 1,
  })
  started.register(DeadLetterRetryActor)
  runtime = started
  return started
}

function context(): DashboardRequestContext {
  return { authorizationContext: { source: "test" }, session: new TestSession() }
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(new URL(path, "http://example.test"), init)
}
