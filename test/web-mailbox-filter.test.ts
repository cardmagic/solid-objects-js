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

class AlphaActor extends Actor {
  static override readonly actorType = "AlphaActor"

  work({ tag }: { tag: string }): number {
    return tag.length
  }
}

class BetaActor extends Actor {
  static override readonly actorType = "BetaActor"

  work({ tag }: { tag: string }): number {
    return tag.length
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

const mailboxHeader =
  "<tr><th>Operation</th><th>Actor</th><th>Actor ID</th><th>Delivery</th><th>Sequence</th><th>Attempts</th></tr>"

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("dashboard mailbox actor filter", () => {
  it("shows Actor and Actor ID columns on the mailbox list only", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedReadyMessages()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const list = await dashboard.fetch(request("/mailbox"), context())
    const listBody = await list.text()
    expect(list.status).toBe(200)
    expect(listBody).toContain(mailboxHeader)

    const instance = await runtime.repository.findInstanceByIdentity(AlphaActor.actorType, "a1")
    expect(instance).toBeDefined()
    const detail = await dashboard.fetch(request(`/instances/${instance?.id}`), context())
    const detailBody = await detail.text()

    expect(detail.status).toBe(200)
    expect(detailBody).toContain(
      '<section class="panel"><h3>Ready mailbox</h3><div class="table-wrap"><table><thead><tr><th>Operation</th><th>Actor ID</th><th>Delivery</th><th>Sequence</th><th>Attempts</th></tr></thead>',
    )
    expect(detailBody).not.toContain(
      "<tr><th>Operation</th><th>Actor</th><th>Actor ID</th><th>Delivery</th>",
    )
  })

  it("filters the Ready mailbox by actor type and exact actor ID", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedReadyMessages()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const all = await dashboard.fetch(request("/mailbox"), context())
    const allBody = await all.text()
    expect(all.status).toBe(200)
    expect(allBody).toContain(mailboxHeader)
    expect(allBody).toContain("1–5 of 5")
    expect(allBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(allBody).toContain("<td>AlphaActor</td><td>a2</td>")
    expect(allBody).toContain("<td>BetaActor</td><td>a1</td>")
    expect(allBody).toContain("<td>BetaActor</td><td>b1</td>")

    const byType = await dashboard.fetch(request("/mailbox?actor_type=AlphaActor"), context())
    const byTypeBody = await byType.text()
    expect(byType.status).toBe(200)
    expect(byTypeBody).toContain(mailboxHeader)
    expect(byTypeBody).toContain("1–3 of 3")
    expect(byTypeBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(byTypeBody).toContain("<td>AlphaActor</td><td>a2</td>")
    expect(byTypeBody).not.toContain("<td>BetaActor</td>")

    const byId = await dashboard.fetch(request("/mailbox?actor_id=a1"), context())
    const byIdBody = await byId.text()
    expect(byId.status).toBe(200)
    expect(byIdBody).toContain("1–3 of 3")
    expect(byIdBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(byIdBody).toContain("<td>BetaActor</td><td>a1</td>")
    expect(byIdBody).not.toContain("<td>AlphaActor</td><td>a2</td>")
    expect(byIdBody).not.toContain("<td>BetaActor</td><td>b1</td>")

    const both = await dashboard.fetch(
      request("/mailbox?actor_type=AlphaActor&actor_id=a1"),
      context(),
    )
    const bothBody = await both.text()
    expect(both.status).toBe(200)
    expect(bothBody).toContain("1–2 of 2")
    expect(bothBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(bothBody).not.toContain("<td>AlphaActor</td><td>a2</td>")
    expect(bothBody).not.toContain("<td>BetaActor</td>")

    const mismatch = await dashboard.fetch(
      request("/mailbox?actor_type=BetaActor&actor_id=a2"),
      context(),
    )
    const mismatchBody = await mismatch.text()
    expect(mismatch.status).toBe(200)
    expect(mismatchBody).toContain('<p class="empty">No records</p>')
    expect(mismatchBody).not.toContain("<td>AlphaActor</td>")
    expect(mismatchBody).not.toContain("<td>BetaActor</td>")
  })

  it("matches the exact actor type and actor ID, not prefixes or substrings", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedReadyMessages()
    expect((await AlphaActor.ref("a10").send.work({ tag: "a10" })).id).toBeDefined()
    expect((await BetaActor.ref("x-a1").send.work({ tag: "x-a1" })).id).toBeDefined()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const byLength = await dashboard.fetch(request("/mailbox?actor_id=a"), context())
    const byLengthBody = await byLength.text()
    expect(byLength.status).toBe(200)
    expect(byLengthBody).toContain('<p class="empty">No records</p>')
    expect(byLengthBody).not.toContain("<td>AlphaActor</td>")
    expect(byLengthBody).not.toContain("<td>BetaActor</td>")

    const byTypePrefix = await dashboard.fetch(request("/mailbox?actor_type=Alpha"), context())
    const byTypePrefixBody = await byTypePrefix.text()
    expect(byTypePrefix.status).toBe(200)
    expect(byTypePrefixBody).toContain('<p class="empty">No records</p>')
    expect(byTypePrefixBody).not.toContain("<td>AlphaActor</td>")
    expect(byTypePrefixBody).not.toContain("<td>BetaActor</td>")

    const byId = await dashboard.fetch(request("/mailbox?actor_id=a1"), context())
    const byIdBody = await byId.text()
    expect(byId.status).toBe(200)
    expect(byIdBody).toContain("1–3 of 3")
    expect(byIdBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(byIdBody).toContain("<td>BetaActor</td><td>a1</td>")
    expect(byIdBody).not.toContain("<td>AlphaActor</td><td>a10</td>")
    expect(byIdBody).not.toContain("<td>BetaActor</td><td>x-a1</td>")

    const both = await dashboard.fetch(
      request("/mailbox?actor_type=AlphaActor&actor_id=a1"),
      context(),
    )
    const bothBody = await both.text()
    expect(both.status).toBe(200)
    expect(bothBody).toContain("1–2 of 2")
    expect(bothBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(bothBody).not.toContain("<td>AlphaActor</td><td>a10</td>")
    expect(bothBody).not.toContain("<td>BetaActor</td>")
  })

  it("filters the Claimed mailbox and keeps the Ready/Claimed membership", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const seeded = await seedReadyMessages()
    await claimMessages(runtime, seeded.claimedIds)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const ready = await dashboard.fetch(request("/mailbox"), context())
    const readyBody = await ready.text()
    expect(ready.status).toBe(200)
    expect(readyBody).toContain("1–3 of 3")
    expect(readyBody).toContain('<option value="ready" selected>Ready</option>')
    expect(readyBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(readyBody).toContain("<td>AlphaActor</td><td>a2</td>")
    expect(readyBody).toContain("<td>BetaActor</td><td>a1</td>")
    expect(readyBody).not.toContain("<td>BetaActor</td><td>b1</td>")

    const readyByType = await dashboard.fetch(
      request("/mailbox?membership=ready&actor_type=AlphaActor"),
      context(),
    )
    const readyByTypeBody = await readyByType.text()
    expect(readyByType.status).toBe(200)
    expect(readyByTypeBody).toContain("1–2 of 2")
    expect(readyByTypeBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(readyByTypeBody).toContain("<td>AlphaActor</td><td>a2</td>")
    expect(readyByTypeBody).not.toContain("<td>BetaActor</td>")

    const claimed = await dashboard.fetch(request("/mailbox?membership=claimed"), context())
    const claimedBody = await claimed.text()
    expect(claimed.status).toBe(200)
    expect(claimedBody).toContain("1–2 of 2")
    expect(claimedBody).toContain('<option value="claimed" selected>Claimed</option>')
    expect(claimedBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(claimedBody).toContain("<td>BetaActor</td><td>b1</td>")
    expect(claimedBody).not.toContain("<td>AlphaActor</td><td>a2</td>")
    expect(claimedBody).not.toContain("<td>BetaActor</td><td>a1</td>")

    const claimedByType = await dashboard.fetch(
      request("/mailbox?membership=claimed&actor_type=BetaActor"),
      context(),
    )
    const claimedByTypeBody = await claimedByType.text()
    expect(claimedByType.status).toBe(200)
    expect(claimedByTypeBody).toContain("1–1 of 1")
    expect(claimedByTypeBody).toContain("<td>BetaActor</td><td>b1</td>")
    expect(claimedByTypeBody).not.toContain("<td>AlphaActor</td>")

    const claimedById = await dashboard.fetch(
      request("/mailbox?membership=claimed&actor_id=a1"),
      context(),
    )
    const claimedByIdBody = await claimedById.text()
    expect(claimedById.status).toBe(200)
    expect(claimedByIdBody).toContain("1–1 of 1")
    expect(claimedByIdBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(claimedByIdBody).not.toContain("<td>BetaActor</td>")

    const unknown = await dashboard.fetch(
      request("/mailbox?membership=bogus&actor_type=AlphaActor"),
      context(),
    )
    const unknownBody = await unknown.text()
    expect(unknown.status).toBe(200)
    expect(unknownBody).toContain("1–2 of 2")
    expect(unknownBody).toContain('<option value="ready" selected>Ready</option>')
    expect(unknownBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(unknownBody).toContain("<td>AlphaActor</td><td>a2</td>")
  })

  it("prefills the actor filters in the membership form and escapes values", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedReadyMessages()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const unfiltered = await dashboard.fetch(request("/mailbox"), context())
    const unfilteredBody = await unfiltered.text()
    expect(unfiltered.status).toBe(200)
    expect(unfilteredBody).toContain(
      '<form class="filters" method="get"><select name="membership"><option value="ready" selected>Ready</option><option value="claimed">Claimed</option></select><input name="actor_type" placeholder="Actor type" value=""><input name="actor_id" placeholder="Actor ID" value=""><button type="submit">Filter</button></form>',
    )

    const response = await dashboard.fetch(
      request("/mailbox?membership=ready&actor_type=AlphaActor&actor_id=a1"),
      context(),
    )
    const body = await response.text()
    expect(response.status).toBe(200)
    expect(body).toContain(
      '<form class="filters" method="get"><select name="membership"><option value="ready" selected>Ready</option><option value="claimed">Claimed</option></select><input name="actor_type" placeholder="Actor type" value="AlphaActor"><input name="actor_id" placeholder="Actor ID" value="a1"><button type="submit">Filter</button></form>',
    )
    expect(body).toContain("1–2 of 2")
    expect(body).toContain("<td>AlphaActor</td><td>a1</td>")

    const escaped = await dashboard.fetch(
      request("/mailbox?actor_type=%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E"),
      context(),
    )
    const escapedBody = await escaped.text()
    expect(escaped.status).toBe(200)
    expect(escapedBody).toContain(
      'name="actor_type" placeholder="Actor type" value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"',
    )
    expect(escapedBody).not.toContain("<script>alert(1)</script>")
  })

  it("keeps membership and actor filters through pagination", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedReadyMessages()
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context()

    const firstPage = await dashboard.fetch(
      request("/mailbox?membership=ready&actor_type=AlphaActor&per_page=1"),
      requestContext,
    )
    const firstPageBody = await firstPage.text()
    expect(firstPage.status).toBe(200)
    expect(firstPageBody).toContain("1–1 of 3")
    expect(firstPageBody).not.toContain("<td>BetaActor</td>")
    expect(firstPageBody).toContain(
      'href="?membership=ready&amp;actor_type=AlphaActor&amp;per_page=1&amp;page=2"',
    )
    expect(firstPageBody).toContain('name="actor_type" placeholder="Actor type" value="AlphaActor"')

    const secondPage = await dashboard.fetch(
      request("/mailbox?membership=ready&actor_type=AlphaActor&per_page=1&page=2"),
      requestContext,
    )
    const secondPageBody = await secondPage.text()
    expect(secondPage.status).toBe(200)
    expect(secondPageBody).toContain("2–2 of 3")
    expect(secondPageBody).not.toContain("<td>BetaActor</td>")
    expect(secondPageBody).toContain(
      'href="?membership=ready&amp;actor_type=AlphaActor&amp;per_page=1&amp;page=1"',
    )
    expect(secondPageBody).toContain(
      'href="?membership=ready&amp;actor_type=AlphaActor&amp;per_page=1&amp;page=3"',
    )

    const thirdPage = await dashboard.fetch(
      request("/mailbox?membership=ready&actor_type=AlphaActor&per_page=1&page=3"),
      requestContext,
    )
    const thirdPageBody = await thirdPage.text()
    expect(thirdPage.status).toBe(200)
    expect(thirdPageBody).toContain("3–3 of 3")
    expect(thirdPageBody).not.toContain("<td>BetaActor</td>")

    const messageIds = (body: string) =>
      [...body.matchAll(/href="\/messages\/([^"]+)"/g)].map((match) => match[1])
    const pagedIds = [
      ...messageIds(firstPageBody),
      ...messageIds(secondPageBody),
      ...messageIds(thirdPageBody),
    ]
    expect(pagedIds).toHaveLength(3)
    expect(new Set(pagedIds).size).toBe(3)

    const byIdPage = await dashboard.fetch(
      request("/mailbox?actor_id=a1&per_page=1"),
      requestContext,
    )
    const byIdPageBody = await byIdPage.text()
    expect(byIdPage.status).toBe(200)
    expect(byIdPageBody).toContain("1–1 of 3")
    expect(byIdPageBody).toContain(
      'href="?membership=ready&amp;actor_id=a1&amp;per_page=1&amp;page=2"',
    )
    expect(byIdPageBody).not.toContain("<td>AlphaActor</td><td>a2</td>")
    expect(byIdPageBody).not.toContain("<td>BetaActor</td><td>b1</td>")

    const claimedPage = await dashboard.fetch(
      request("/mailbox?membership=claimed&actor_type=AlphaActor&per_page=1"),
      requestContext,
    )
    const claimedPageBody = await claimedPage.text()
    expect(claimedPage.status).toBe(200)
    expect(claimedPageBody).toContain('<p class="empty">No records</p>')
  })

  it("treats empty and blank filter values as no filter", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedReadyMessages()
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const empty = await dashboard.fetch(request("/mailbox?actor_type=&actor_id="), context())
    const emptyBody = await empty.text()
    expect(empty.status).toBe(200)
    expect(emptyBody).toContain("1–5 of 5")
    expect(emptyBody).toContain("<td>AlphaActor</td><td>a1</td>")
    expect(emptyBody).toContain("<td>BetaActor</td><td>b1</td>")
    expect(emptyBody).toContain('<input name="actor_type" placeholder="Actor type" value="">')
    expect(emptyBody).toContain('<input name="actor_id" placeholder="Actor ID" value="">')

    const blank = await dashboard.fetch(
      request("/mailbox?actor_type=%20%20&actor_id=%20&per_page=2"),
      context(),
    )
    const blankBody = await blank.text()
    expect(blank.status).toBe(200)
    expect(blankBody).toContain("1–2 of 5")
    expect(blankBody).toContain('href="?membership=ready&amp;per_page=2&amp;page=2"')
    expect(blankBody).not.toContain("actor_type=%20")
  })

  it("keeps the single index/messages authorization check", async () => {
    const checks: { action: string; resource: string }[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        checks.push({ action: input.action, resource: input.resource })
        return true
      },
    })
    await runtime.install()
    await seedReadyMessages()
    checks.length = 0
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const response = await dashboard.fetch(
      request("/mailbox?actor_type=AlphaActor&actor_id=a1"),
      context(),
    )

    expect(response.status).toBe(200)
    expect(checks.map(({ action, resource }) => ({ action, resource }))).toEqual([
      { action: "index", resource: "messages" },
    ])
  })

  it.each(["authorized-read-only", "public-read-only"] as const)(
    "filters the mailbox and shows the Actor column in %s dashboards",
    async (access) => {
      runtime = configuredRuntime()
      await runtime.install()
      await seedReadyMessages()
      const dashboard = createDashboard({ runtime, mountPath: "/", access })
      const requestContext: DashboardRequestContext = access === "public-read-only" ? {} : context()

      const response = await dashboard.fetch(
        request("/mailbox?actor_type=AlphaActor&actor_id=a1"),
        requestContext,
      )
      const body = await response.text()

      expect(response.status).toBe(200)
      expect(body).toContain("Read only")
      expect(body).toContain(mailboxHeader)
      expect(body).toContain('name="actor_type" placeholder="Actor type" value="AlphaActor"')
      expect(body).toContain('name="actor_id" placeholder="Actor ID" value="a1"')
      expect(body).toContain("1–2 of 2")
      expect(body).toContain("<td>AlphaActor</td><td>a1</td>")
      expect(body).not.toContain("<td>AlphaActor</td><td>a2</td>")
      expect(body).not.toContain("<td>BetaActor</td>")
    },
  )
})

async function seedReadyMessages(): Promise<{
  readonly claimedIds: readonly string[]
}> {
  const claimed = [
    await AlphaActor.ref("a1").send.work({ tag: "a1-first" }),
    await BetaActor.ref("b1").send.work({ tag: "b1" }),
  ]
  const remaining = [
    await AlphaActor.ref("a1").send.work({ tag: "a1-second" }),
    await AlphaActor.ref("a2").send.work({ tag: "a2" }),
    await BetaActor.ref("a1").send.work({ tag: "a1" }),
  ]
  for (const message of [...claimed, ...remaining]) {
    expect(await message.status()).toBe("ready")
  }
  return { claimedIds: claimed.map((message) => message.id) }
}

async function claimMessages(
  started: SolidObjectsRuntime,
  messageIds: readonly string[],
): Promise<void> {
  const now = Date.now()
  await started.settings.database.transaction(async (connection) => {
    await connection.run(
      `INSERT INTO ${started.repository.table("processes")}
         (id, kind, hostname, host_process_id, metadata, started_at_ms, heartbeat_at_ms, shutdown_state)
       VALUES ('holding-worker', 'worker', 'test-host', 1, '{}', ?, ?, 'running')`,
      [now, now],
    )
    for (const messageId of messageIds) {
      const row = await connection.get<{
        instance_id: string
        sequence: number | bigint
      }>(
        `SELECT instance_id, sequence
         FROM ${started.repository.table("ready_messages")} WHERE message_id = ?`,
        [messageId],
      )
      if (!row) throw new Error(`missing ready message ${messageId}`)
      await connection.run(
        `DELETE FROM ${started.repository.table("ready_messages")} WHERE message_id = ?`,
        [messageId],
      )
      await connection.run(
        `INSERT INTO ${started.repository.table("claimed_messages")}
           (message_id, instance_id, sequence, process_id, activation_token, activation_generation, claimed_at_ms)
         VALUES (?, ?, ?, 'holding-worker', 'token', 1, ?)`,
        [messageId, row.instance_id, row.sequence, now],
      )
    }
  })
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
    maxAttempts: 1,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  })
  runtime.register(AlphaActor)
  runtime.register(BetaActor)
  return runtime
}

function context(): DashboardRequestContext {
  return { authorizationContext: { source: "test" }, session: new TestSession() }
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(new URL(path, "http://example.test"), init)
}
