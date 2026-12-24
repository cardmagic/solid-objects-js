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

class BillingEffectActor extends Actor {
  static override readonly actorType = "BillingEffectActor"

  place({ order }: { order: string }): void {
    this.emit("charge", { arguments: { order } })
  }
}

class ShippingEffectActor extends Actor {
  static override readonly actorType = "ShippingEffectActor"

  place({ order }: { order: string }): void {
    this.emit("charge", { arguments: { order } })
  }
}

class BillingBroadcastActor extends Actor {
  static override readonly actorType = "BillingBroadcastActor"

  count = 0

  touch(): void {
    this.count += 1
  }

  override observables(): { count: number } {
    return { count: this.count }
  }
}

class ShippingBroadcastActor extends Actor {
  static override readonly actorType = "ShippingBroadcastActor"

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

const effectHeader =
  "<tr><th>Effect</th><th>Actor</th><th>Actor ID</th><th>Status</th><th>Attempts</th><th>Available</th><th>Actions</th></tr>"
const readOnlyEffectHeader =
  "<tr><th>Effect</th><th>Actor</th><th>Actor ID</th><th>Status</th><th>Attempts</th><th>Available</th></tr>"
const broadcastHeader =
  "<tr><th>Actor</th><th>Actor ID</th><th>Status</th><th>Revision</th><th>Actions</th></tr>"
const readOnlyBroadcastHeader =
  "<tr><th>Actor</th><th>Actor ID</th><th>Status</th><th>Revision</th></tr>"

let runtime: SolidObjectsRuntime | undefined
let deliverBroadcast: () => void = () => {}

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
  deliverBroadcast = () => {}
})

describe("dashboard effects and broadcasts actor filters", () => {
  it("filters dead effects by actor type and exact actor ID and shows the actor", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedDeadRows(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const all = await dashboard.fetch(request("/effects"), context())
    const allBody = await all.text()
    expect(all.status).toBe(200)
    expect(allBody).toContain(effectHeader)
    expect(allBody).toContain("1–3 of 3")
    expect(allBody).toContain("<tr><td>charge</td><td>BillingEffectActor</td><td>order-1</td>")
    expect(allBody).toContain("<tr><td>charge</td><td>BillingEffectActor</td><td>order-2</td>")
    expect(allBody).toContain("<tr><td>charge</td><td>ShippingEffectActor</td><td>order-2</td>")

    const byType = await dashboard.fetch(
      request("/effects?actor_type=BillingEffectActor"),
      context(),
    )
    const byTypeBody = await byType.text()
    expect(byType.status).toBe(200)
    expect(byTypeBody).toContain("1–2 of 2")
    expect(byTypeBody).toContain("<td>BillingEffectActor</td><td>order-1</td>")
    expect(byTypeBody).toContain("<td>BillingEffectActor</td><td>order-2</td>")
    expect(byTypeBody).not.toContain("<td>ShippingEffectActor</td>")

    const byId = await dashboard.fetch(request("/effects?actor_id=order-2"), context())
    const byIdBody = await byId.text()
    expect(byId.status).toBe(200)
    expect(byIdBody).toContain("1–2 of 2")
    expect(byIdBody).toContain("<td>BillingEffectActor</td><td>order-2</td>")
    expect(byIdBody).toContain("<td>ShippingEffectActor</td><td>order-2</td>")
    expect(byIdBody).not.toContain("<td>BillingEffectActor</td><td>order-1</td>")

    const partialId = await dashboard.fetch(request("/effects?actor_id=order"), context())
    expect(await partialId.text()).toContain('<p class="empty">No records</p>')
    const partialType = await dashboard.fetch(request("/effects?actor_type=Billing"), context())
    expect(await partialType.text()).toContain('<p class="empty">No records</p>')

    const both = await dashboard.fetch(
      request("/effects?actor_type=BillingEffectActor&actor_id=order-2"),
      context(),
    )
    const bothBody = await both.text()
    expect(both.status).toBe(200)
    expect(bothBody).toContain("1–1 of 1")
    expect(bothBody).toContain("<td>BillingEffectActor</td><td>order-2</td>")
    expect(bothBody).not.toContain("<td>BillingEffectActor</td><td>order-1</td>")
    expect(bothBody).not.toContain("<td>ShippingEffectActor</td>")

    const mismatch = await dashboard.fetch(
      request("/effects?actor_type=ShippingEffectActor&actor_id=order-1"),
      context(),
    )
    const mismatchBody = await mismatch.text()
    expect(mismatch.status).toBe(200)
    expect(mismatchBody).toContain('<p class="empty">No records</p>')
    expect(mismatchBody).not.toContain("<td>BillingEffectActor</td>")
    expect(mismatchBody).not.toContain("<td>ShippingEffectActor</td>")

    const deadOrder2 = await dashboard.fetch(
      request("/effects?status=dead&actor_id=order-2"),
      context(),
    )
    const deadOrder2Body = await deadOrder2.text()
    expect(deadOrder2.status).toBe(200)
    expect(deadOrder2Body).toContain("1–2 of 2")
    expect(deadOrder2Body).toContain("<td>BillingEffectActor</td><td>order-2</td>")
    expect(deadOrder2Body).toContain("<td>ShippingEffectActor</td><td>order-2</td>")
    expect(deadOrder2Body).not.toContain("<td>BillingEffectActor</td><td>order-1</td>")

    const completedOrder2 = await dashboard.fetch(
      request("/effects?status=completed&actor_id=order-2"),
      context(),
    )
    const completedOrder2Body = await completedOrder2.text()
    expect(completedOrder2.status).toBe(200)
    expect(completedOrder2Body).toContain('<p class="empty">No records</p>')

    const instance = await runtime.repository.findInstanceByIdentity(
      "BillingEffectActor",
      "order-1",
    )
    expect(instance).toBeDefined()
    const detail = await dashboard.fetch(request(`/instances/${instance?.id ?? ""}`), context())
    const detailBody = await detail.text()
    expect(detail.status).toBe(200)
    expect(detailBody).toContain(
      '<section class="panel"><h3>Effects</h3><div class="table-wrap"><table><thead><tr><th>Effect</th><th>Status</th><th>Attempts</th><th>Available</th></tr></thead>',
    )
  })

  it("filters dead broadcasts by actor type and exact actor ID", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedDeadRows(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const all = await dashboard.fetch(request("/broadcasts"), context())
    const allBody = await all.text()
    expect(all.status).toBe(200)
    expect(allBody).toContain(broadcastHeader)
    expect(allBody).toContain("1–3 of 3")
    expect(allBody).toContain("<tr><td>BillingBroadcastActor</td><td>one</td>")
    expect(allBody).toContain("<tr><td>BillingBroadcastActor</td><td>two</td>")
    expect(allBody).toContain("<tr><td>ShippingBroadcastActor</td><td>two</td>")

    const byType = await dashboard.fetch(
      request("/broadcasts?actor_type=BillingBroadcastActor"),
      context(),
    )
    const byTypeBody = await byType.text()
    expect(byType.status).toBe(200)
    expect(byTypeBody).toContain("1–2 of 2")
    expect(byTypeBody).toContain("<td>BillingBroadcastActor</td><td>one</td>")
    expect(byTypeBody).toContain("<td>BillingBroadcastActor</td><td>two</td>")
    expect(byTypeBody).not.toContain("<td>ShippingBroadcastActor</td>")

    const byId = await dashboard.fetch(request("/broadcasts?actor_id=two"), context())
    const byIdBody = await byId.text()
    expect(byId.status).toBe(200)
    expect(byIdBody).toContain("1–2 of 2")
    expect(byIdBody).toContain("<td>BillingBroadcastActor</td><td>two</td>")
    expect(byIdBody).toContain("<td>ShippingBroadcastActor</td><td>two</td>")
    expect(byIdBody).not.toContain("<td>BillingBroadcastActor</td><td>one</td>")

    const partialId = await dashboard.fetch(request("/broadcasts?actor_id=tw"), context())
    expect(await partialId.text()).toContain('<p class="empty">No records</p>')
    const partialType = await dashboard.fetch(request("/broadcasts?actor_type=Billing"), context())
    expect(await partialType.text()).toContain('<p class="empty">No records</p>')

    const both = await dashboard.fetch(
      request("/broadcasts?actor_type=BillingBroadcastActor&actor_id=two"),
      context(),
    )
    const bothBody = await both.text()
    expect(both.status).toBe(200)
    expect(bothBody).toContain("1–1 of 1")
    expect(bothBody).toContain("<td>BillingBroadcastActor</td><td>two</td>")
    expect(bothBody).not.toContain("<td>BillingBroadcastActor</td><td>one</td>")
    expect(bothBody).not.toContain("<td>ShippingBroadcastActor</td>")

    const mismatch = await dashboard.fetch(
      request("/broadcasts?actor_type=ShippingBroadcastActor&actor_id=one"),
      context(),
    )
    const mismatchBody = await mismatch.text()
    expect(mismatch.status).toBe(200)
    expect(mismatchBody).toContain('<p class="empty">No records</p>')
    expect(mismatchBody).not.toContain("<td>BillingBroadcastActor</td>")
    expect(mismatchBody).not.toContain("<td>ShippingBroadcastActor</td>")

    const deadTwo = await dashboard.fetch(
      request("/broadcasts?status=dead&actor_id=two"),
      context(),
    )
    const deadTwoBody = await deadTwo.text()
    expect(deadTwo.status).toBe(200)
    expect(deadTwoBody).toContain("1–2 of 2")
    expect(deadTwoBody).toContain("<td>BillingBroadcastActor</td><td>two</td>")
    expect(deadTwoBody).toContain("<td>ShippingBroadcastActor</td><td>two</td>")
    expect(deadTwoBody).not.toContain("<td>BillingBroadcastActor</td><td>one</td>")

    const deliveredTwo = await dashboard.fetch(
      request("/broadcasts?status=delivered&actor_id=two"),
      context(),
    )
    const deliveredTwoBody = await deliveredTwo.text()
    expect(deliveredTwo.status).toBe(200)
    expect(deliveredTwoBody).toContain('<p class="empty">No records</p>')
  })

  it("prefills the actor filters in one GET form and escapes values", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedDeadRows(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const effects = await dashboard.fetch(request("/effects"), context())
    const effectsBody = await effects.text()
    expect(effects.status).toBe(200)
    expect(effectsBody).toContain(
      '<form class="filters" method="get" action="/effects"><select name="status"><option value="">All statuses</option><option value="pending">pending</option><option value="processing">processing</option><option value="completed">completed</option><option value="dead">dead</option></select><input name="actor_type" placeholder="Actor type" value=""><input name="actor_id" placeholder="Actor ID" value=""><button type="submit">Filter</button></form>',
    )

    const filteredEffects = await dashboard.fetch(
      request("/effects?status=dead&actor_type=BillingEffectActor&actor_id=order-2"),
      context(),
    )
    const filteredEffectsBody = await filteredEffects.text()
    expect(filteredEffects.status).toBe(200)
    expect(filteredEffectsBody).toContain(
      '<form class="filters" method="get" action="/effects"><select name="status"><option value="">All statuses</option><option value="pending">pending</option><option value="processing">processing</option><option value="completed">completed</option><option value="dead" selected>dead</option></select><input name="actor_type" placeholder="Actor type" value="BillingEffectActor"><input name="actor_id" placeholder="Actor ID" value="order-2"><button type="submit">Filter</button></form>',
    )
    expect(filteredEffectsBody).toContain("1–1 of 1")

    const escapedEffects = await dashboard.fetch(
      request("/effects?actor_type=%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E"),
      context(),
    )
    const escapedEffectsBody = await escapedEffects.text()
    expect(escapedEffects.status).toBe(200)
    expect(escapedEffectsBody).toContain(
      'name="actor_type" placeholder="Actor type" value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"',
    )
    expect(escapedEffectsBody).not.toContain("<script>alert(1)</script>")

    const broadcasts = await dashboard.fetch(request("/broadcasts"), context())
    const broadcastsBody = await broadcasts.text()
    expect(broadcasts.status).toBe(200)
    expect(broadcastsBody).toContain(
      '<form class="filters" method="get" action="/broadcasts"><select name="status"><option value="">All statuses</option><option value="pending">pending</option><option value="processing">processing</option><option value="delivered">delivered</option><option value="dead">dead</option></select><input name="actor_type" placeholder="Actor type" value=""><input name="actor_id" placeholder="Actor ID" value=""><button type="submit">Filter</button></form>',
    )

    const filteredBroadcasts = await dashboard.fetch(
      request("/broadcasts?status=dead&actor_type=BillingBroadcastActor&actor_id=two"),
      context(),
    )
    const filteredBroadcastsBody = await filteredBroadcasts.text()
    expect(filteredBroadcasts.status).toBe(200)
    expect(filteredBroadcastsBody).toContain(
      '<form class="filters" method="get" action="/broadcasts"><select name="status"><option value="">All statuses</option><option value="pending">pending</option><option value="processing">processing</option><option value="delivered">delivered</option><option value="dead" selected>dead</option></select><input name="actor_type" placeholder="Actor type" value="BillingBroadcastActor"><input name="actor_id" placeholder="Actor ID" value="two"><button type="submit">Filter</button></form>',
    )
    expect(filteredBroadcastsBody).toContain("1–1 of 1")

    const escapedBroadcasts = await dashboard.fetch(
      request("/broadcasts?actor_id=%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E"),
      context(),
    )
    const escapedBroadcastsBody = await escapedBroadcasts.text()
    expect(escapedBroadcasts.status).toBe(200)
    expect(escapedBroadcastsBody).toContain(
      'name="actor_id" placeholder="Actor ID" value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"',
    )
    expect(escapedBroadcastsBody).not.toContain("<script>alert(1)</script>")
  })

  it("keeps actor filters through pagination and across status", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedDeadRows(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })
    const requestContext = context()

    const firstEffectsPage = await dashboard.fetch(
      request("/effects?actor_type=BillingEffectActor&per_page=1"),
      requestContext,
    )
    const firstEffectsBody = await firstEffectsPage.text()
    expect(firstEffectsPage.status).toBe(200)
    expect(firstEffectsBody).toContain("1–1 of 2")
    expect(firstEffectsBody).toContain(
      'href="/effects?actor_type=BillingEffectActor&amp;per_page=1&amp;page=2"',
    )
    expect(firstEffectsBody).not.toContain("<td>ShippingEffectActor</td>")
    expect(firstEffectsBody).toContain(
      'name="actor_type" placeholder="Actor type" value="BillingEffectActor"',
    )

    const secondEffectsPage = await dashboard.fetch(
      request("/effects?actor_type=BillingEffectActor&per_page=1&page=2"),
      requestContext,
    )
    const secondEffectsBody = await secondEffectsPage.text()
    expect(secondEffectsPage.status).toBe(200)
    expect(secondEffectsBody).toContain("2–2 of 2")
    expect(secondEffectsBody).toContain(
      'href="/effects?actor_type=BillingEffectActor&amp;per_page=1&amp;page=1"',
    )
    expect(secondEffectsBody).not.toContain("<td>ShippingEffectActor</td>")
    const effectFirstPageIds = ["order-1", "order-2"].filter((id) =>
      firstEffectsBody.includes(`<td>BillingEffectActor</td><td>${id}</td>`),
    )
    const effectSecondPageIds = ["order-1", "order-2"].filter((id) =>
      secondEffectsBody.includes(`<td>BillingEffectActor</td><td>${id}</td>`),
    )
    expect(effectFirstPageIds).toHaveLength(1)
    expect(effectSecondPageIds).toHaveLength(1)
    expect(effectFirstPageIds[0]).not.toBe(effectSecondPageIds[0])

    const statusPage = await dashboard.fetch(
      request("/effects?status=dead&actor_type=BillingEffectActor&per_page=1"),
      requestContext,
    )
    const statusPageBody = await statusPage.text()
    expect(statusPage.status).toBe(200)
    expect(statusPageBody).toContain("1–1 of 2")
    expect(statusPageBody).toContain(
      'href="/effects?status=dead&amp;actor_type=BillingEffectActor&amp;per_page=1&amp;page=2"',
    )

    const byIdPage = await dashboard.fetch(
      request("/effects?actor_id=order-2&per_page=1"),
      requestContext,
    )
    const byIdPageBody = await byIdPage.text()
    expect(byIdPage.status).toBe(200)
    expect(byIdPageBody).toContain("1–1 of 2")
    expect(byIdPageBody).toContain('href="/effects?actor_id=order-2&amp;per_page=1&amp;page=2"')

    const firstBroadcastsPage = await dashboard.fetch(
      request("/broadcasts?actor_type=BillingBroadcastActor&per_page=1"),
      requestContext,
    )
    const firstBroadcastsBody = await firstBroadcastsPage.text()
    expect(firstBroadcastsPage.status).toBe(200)
    expect(firstBroadcastsBody).toContain("1–1 of 2")
    expect(firstBroadcastsBody).toContain(
      'href="/broadcasts?actor_type=BillingBroadcastActor&amp;per_page=1&amp;page=2"',
    )
    expect(firstBroadcastsBody).not.toContain("<td>ShippingBroadcastActor</td>")

    const secondBroadcastsPage = await dashboard.fetch(
      request("/broadcasts?actor_type=BillingBroadcastActor&per_page=1&page=2"),
      requestContext,
    )
    const secondBroadcastsBody = await secondBroadcastsPage.text()
    expect(secondBroadcastsPage.status).toBe(200)
    expect(secondBroadcastsBody).toContain("2–2 of 2")
    expect(secondBroadcastsBody).toContain(
      'href="/broadcasts?actor_type=BillingBroadcastActor&amp;per_page=1&amp;page=1"',
    )
    expect(secondBroadcastsBody).not.toContain("<td>ShippingBroadcastActor</td>")
  })

  it("treats empty and blank filter values as no filter", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedDeadRows(runtime)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    for (const path of [
      "/effects?actor_type=&actor_id=",
      "/effects?actor_type=%20%20&actor_id=%20",
    ]) {
      const response = await dashboard.fetch(request(path), context())
      const body = await response.text()
      expect(response.status).toBe(200)
      expect(body).toContain("1–3 of 3")
      expect(body).toContain("<td>BillingEffectActor</td><td>order-1</td>")
      expect(body).toContain("<td>BillingEffectActor</td><td>order-2</td>")
      expect(body).toContain("<td>ShippingEffectActor</td><td>order-2</td>")
    }
    const emptyEffects = await dashboard.fetch(request("/effects?actor_type=&actor_id="), context())
    expect(await emptyEffects.text()).toContain(
      '<form class="filters" method="get" action="/effects"><select name="status"><option value="">All statuses</option><option value="pending">pending</option><option value="processing">processing</option><option value="completed">completed</option><option value="dead">dead</option></select><input name="actor_type" placeholder="Actor type" value=""><input name="actor_id" placeholder="Actor ID" value=""><button type="submit">Filter</button></form>',
    )

    for (const path of [
      "/broadcasts?actor_type=&actor_id=",
      "/broadcasts?actor_type=%20%20&actor_id=%20",
    ]) {
      const response = await dashboard.fetch(request(path), context())
      const body = await response.text()
      expect(response.status).toBe(200)
      expect(body).toContain("1–3 of 3")
      expect(body).toContain("<td>BillingBroadcastActor</td><td>one</td>")
      expect(body).toContain("<td>BillingBroadcastActor</td><td>two</td>")
      expect(body).toContain("<td>ShippingBroadcastActor</td><td>two</td>")
    }

    for (const path of [
      "/effects?actor_type=%20BillingEffectActor%20",
      "/effects?actor_id=%20order-2%20",
      "/broadcasts?actor_type=%20BillingBroadcastActor%20",
      "/broadcasts?actor_id=%20two%20",
    ]) {
      const response = await dashboard.fetch(request(path), context())
      const body = await response.text()
      expect(response.status).toBe(200)
      expect(body).toContain('<p class="empty">No records</p>')
    }
    const padded = await dashboard.fetch(request("/effects?actor_id=%20order-2%20"), context())
    expect(await padded.text()).toContain(
      'name="actor_id" placeholder="Actor ID" value=" order-2 "',
    )
  })

  it("keeps the single index/effects and index/broadcasts authorization checks", async () => {
    const checks: { action: string; resource: string }[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        checks.push({ action: input.action, resource: input.resource })
        return true
      },
    })
    await runtime.install()
    await seedDeadRows(runtime)
    checks.length = 0
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const effects = await dashboard.fetch(
      request("/effects?actor_type=BillingEffectActor&actor_id=order-2"),
      context(),
    )
    const broadcasts = await dashboard.fetch(
      request("/broadcasts?actor_type=BillingBroadcastActor&actor_id=two"),
      context(),
    )

    expect(effects.status).toBe(200)
    expect(broadcasts.status).toBe(200)
    expect(checks).toEqual([
      { action: "index", resource: "effects" },
      { action: "index", resource: "broadcasts" },
    ])
  })

  it.each(["authorized-read-only", "public-read-only"] as const)(
    "filters effects and broadcasts in %s dashboards",
    async (access) => {
      runtime = configuredRuntime()
      await runtime.install()
      await seedDeadRows(runtime)
      const dashboard = createDashboard({ runtime, mountPath: "/", access })
      const requestContext: DashboardRequestContext = access === "public-read-only" ? {} : context()

      const effects = await dashboard.fetch(
        request("/effects?actor_type=BillingEffectActor&actor_id=order-2"),
        requestContext,
      )
      const effectsBody = await effects.text()
      expect(effects.status).toBe(200)
      expect(effectsBody).toContain("Read only")
      expect(effectsBody).toContain(readOnlyEffectHeader)
      expect(effectsBody).toContain(
        'name="actor_type" placeholder="Actor type" value="BillingEffectActor"',
      )
      expect(effectsBody).toContain('name="actor_id" placeholder="Actor ID" value="order-2"')
      expect(effectsBody).toContain("1–1 of 1")
      expect(effectsBody).toContain("<td>BillingEffectActor</td><td>order-2</td>")
      expect(effectsBody).not.toContain("<th>Actions</th>")
      expect(effectsBody).not.toMatch(/\/effects\/[^/"]+\/retry/)

      const broadcasts = await dashboard.fetch(
        request("/broadcasts?actor_type=BillingBroadcastActor&actor_id=two"),
        requestContext,
      )
      const broadcastsBody = await broadcasts.text()
      expect(broadcasts.status).toBe(200)
      expect(broadcastsBody).toContain("Read only")
      expect(broadcastsBody).toContain(readOnlyBroadcastHeader)
      expect(broadcastsBody).toContain(
        'name="actor_type" placeholder="Actor type" value="BillingBroadcastActor"',
      )
      expect(broadcastsBody).toContain('name="actor_id" placeholder="Actor ID" value="two"')
      expect(broadcastsBody).toContain("1–1 of 1")
      expect(broadcastsBody).toContain("<td>BillingBroadcastActor</td><td>two</td>")
      expect(broadcastsBody).not.toContain("<th>Actions</th>")
      expect(broadcastsBody).not.toMatch(/\/broadcasts\/[^/"]+\/retry/)
    },
  )

  it.each(["effects", "broadcasts"] as const)(
    "keeps the %s actor filters after Retry",
    async (kind) => {
      runtime = configuredRuntime()
      await runtime.install()
      await seedDeadRows(runtime)
      const dashboard = createDashboard({ runtime, mountPath: "/" })
      const requestContext = context()
      const actorType = kind === "effects" ? "BillingEffectActor" : "BillingBroadcastActor"
      const actorId = kind === "effects" ? "order-2" : "two"
      const query = `status=dead&actor_type=${actorType}&actor_id=${actorId}&per_page=1`
      const page = await dashboard.fetch(request(`/${kind}?${query}`), requestContext)
      const body = await page.text()
      expect(page.status).toBe(200)
      expect(body).toContain("1–1 of 1")
      const token = body.match(/name="authenticity_token" value="([^"]+)"/)?.[1] ?? ""
      expect(token).not.toBe("")
      const rows = await deadRows(runtime, kind)
      const row = rows.find(
        (candidate) => candidate.actorType === actorType && candidate.actorId === actorId,
      )
      expect(row).toBeDefined()

      const retried = await dashboard.fetch(
        request(`/${kind}/${row?.id ?? ""}/retry?${query}`, {
          method: "POST",
          body: new URLSearchParams({ authenticity_token: token }),
        }),
        requestContext,
      )
      expect(retried.status).toBe(303)
      expect(retried.headers.get("location")).toBe(`/${kind}?${query}`)

      const filtered = await dashboard.fetch(request(`/${kind}?${query}`), requestContext)
      const filteredBody = await filtered.text()
      expect(filtered.status).toBe(200)
      expect(filteredBody).toContain('<p class="empty">No records</p>')
      expect(filteredBody).toContain(
        'name="actor_type" placeholder="Actor type" value="' + actorType + '"',
      )
      expect(filteredBody).toContain(
        'name="actor_id" placeholder="Actor ID" value="' + actorId + '"',
      )

      const withoutStatus = await dashboard.fetch(
        request(`/${kind}?actor_type=${actorType}&actor_id=${actorId}`),
        requestContext,
      )
      const withoutStatusBody = await withoutStatus.text()
      expect(withoutStatus.status).toBe(200)
      expect(withoutStatusBody).toContain("1–1 of 1")
      expect(withoutStatusBody).toContain(
        'name="actor_type" placeholder="Actor type" value="' + actorType + '"',
      )
      expect(withoutStatusBody).toContain(
        'name="actor_id" placeholder="Actor ID" value="' + actorId + '"',
      )
      if (kind === "effects") {
        expect(withoutStatusBody).toContain(
          '<td>BillingEffectActor</td><td>order-2</td><td><span class="status status-pending">pending</span></td>',
        )
        expect(withoutStatusBody).not.toContain("<td>ShippingEffectActor</td>")
      } else {
        expect(withoutStatusBody).toContain(
          '<td>BillingBroadcastActor</td><td>two</td><td><span class="status status-pending">pending</span></td>',
        )
        expect(withoutStatusBody).not.toContain("<td>ShippingBroadcastActor</td>")
      }
    },
  )

  it("lists unfiltered rows by available_at_ms descending", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seedDeadRows(runtime)
    await setAvailableAt(runtime, "effects", "BillingEffectActor", "order-1", 1_000)
    await setAvailableAt(runtime, "effects", "BillingEffectActor", "order-2", 3_000)
    await setAvailableAt(runtime, "effects", "ShippingEffectActor", "order-2", 2_000)
    await setAvailableAt(runtime, "broadcasts", "BillingBroadcastActor", "one", 1_000)
    await setAvailableAt(runtime, "broadcasts", "BillingBroadcastActor", "two", 3_000)
    await setAvailableAt(runtime, "broadcasts", "ShippingBroadcastActor", "two", 2_000)
    const dashboard = createDashboard({ runtime, mountPath: "/" })

    const effects = await (await dashboard.fetch(request("/effects"), context())).text()
    expectRowsInOrder(effects, [
      "<tr><td>charge</td><td>BillingEffectActor</td><td>order-2</td>",
      "<tr><td>charge</td><td>ShippingEffectActor</td><td>order-2</td>",
      "<tr><td>charge</td><td>BillingEffectActor</td><td>order-1</td>",
    ])

    const broadcasts = await (await dashboard.fetch(request("/broadcasts"), context())).text()
    expectRowsInOrder(broadcasts, [
      "<tr><td>BillingBroadcastActor</td><td>two</td>",
      "<tr><td>ShippingBroadcastActor</td><td>two</td>",
      "<tr><td>BillingBroadcastActor</td><td>one</td>",
    ])
  })
})

function expectRowsInOrder(body: string, rows: readonly string[]): void {
  let previous = -1
  for (const row of rows) {
    const index = body.indexOf(row)
    expect(index).toBeGreaterThan(previous)
    previous = index
  }
}

async function setAvailableAt(
  currentRuntime: SolidObjectsRuntime,
  kind: "effects" | "broadcasts",
  actorType: string,
  actorId: string,
  availableAtMs: number,
): Promise<void> {
  const rows = await deadRows(currentRuntime, kind)
  const row = rows.find(
    (candidate) => candidate.actorType === actorType && candidate.actorId === actorId,
  )
  if (!row) throw new Error(`expected a dead ${kind} row for ${actorType}/${actorId}`)
  await currentRuntime.settings.database.connection((connection) =>
    connection.run(
      `UPDATE ${currentRuntime.repository.table(kind)} SET available_at_ms = ? WHERE id = ?`,
      [availableAtMs, row.id],
    ),
  )
}

async function seedDeadRows(currentRuntime: SolidObjectsRuntime): Promise<void> {
  await currentRuntime.ref(BillingEffectActor, "order-1").send.place({ order: "order-1" })
  await currentRuntime.ref(BillingEffectActor, "order-2").send.place({ order: "order-2" })
  await currentRuntime.ref(ShippingEffectActor, "order-2").send.place({ order: "order-2" })
  await currentRuntime.worker().runUntilIdle()
  await currentRuntime.effectWorker().runUntilIdle()
  expect(
    await currentRuntime.deadLetters.effects.all({ authorizationContext: "operator" }),
  ).toHaveLength(3)

  deliverBroadcast = () => {
    throw new Error("transport down")
  }
  await currentRuntime.ref(BillingBroadcastActor, "one").send.touch()
  await currentRuntime.ref(BillingBroadcastActor, "two").send.touch()
  await currentRuntime.ref(ShippingBroadcastActor, "two").send.touch()
  await currentRuntime.worker().runUntilIdle()
  await currentRuntime.broadcastWorker().runUntilIdle()
  expect(
    await currentRuntime.deadLetters.broadcasts.all({ authorizationContext: "operator" }),
  ).toHaveLength(3)
}

async function deadRows(
  currentRuntime: SolidObjectsRuntime,
  kind: "effects" | "broadcasts",
): Promise<readonly { id: string; actorType: string; actorId: string }[]> {
  return kind === "effects"
    ? currentRuntime.deadLetters.effects.all({ authorizationContext: "operator" })
    : currentRuntime.deadLetters.broadcasts.all({ authorizationContext: "operator" })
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
    retryDelayMilliseconds: () => 0,
    broadcast: async () => deliverBroadcast(),
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  })
  runtime.register(BillingEffectActor)
  runtime.register(ShippingEffectActor)
  runtime.register(BillingBroadcastActor)
  runtime.register(ShippingBroadcastActor)
  runtime.registerEffect("charge", () => {
    throw new Error("declined")
  })
  return runtime
}

function context(): DashboardRequestContext {
  return { authorizationContext: { source: "test" }, session: new TestSession() }
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(new URL(path, "http://example.test"), init)
}
