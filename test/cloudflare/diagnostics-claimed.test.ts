import { env, runInDurableObject } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import { createRuntime, durableObjects } from "../../src/cloudflare/index.js"
import type { Message } from "../../src/cloudflare/records.js"
import { Counter } from "./worker.js"

const authorizationContext = "allowed"
const runtime = () => createRuntime({ backend: durableObjects({ namespace: env.ACTORS }) })
const stub = (actorId: string) => env.ACTORS.getByName(JSON.stringify(["Counter", actorId]))
const future = () => new Date(Date.now() + 60_000)

describe("Cloudflare actor diagnostics claimed summary", () => {
  it("reports ready messages in mailbox and an empty claimed summary", async () => {
    const reference = runtime().ref(Counter, "claimed-empty")
    await reference.send.with({ authorizationContext, availableAt: future() }).increment()
    await reference.send.with({ authorizationContext, availableAt: future() }).increment()

    const summary = await reference.diagnostics({ authorizationContext })

    expect(summary.claimed).toEqual({
      sampled: 0,
      truncated: false,
      oldestAgeMilliseconds: null,
    })
    expect(summary.mailbox).toMatchObject({ sampled: 2, truncated: false })
  })

  it("reports claimed messages separately from the combined mailbox summary", async () => {
    const reference = runtime().ref(Counter, "claimed-one")
    await reference.send.with({ authorizationContext, availableAt: future() }).increment()
    await reference.send.with({ authorizationContext, availableAt: future() }).increment()
    await claimMessage("claimed-one", 5_000)

    const summary = await reference.diagnostics({ authorizationContext })

    expect(summary.claimed).toMatchObject({ sampled: 1, truncated: false })
    expect(summary.claimed?.oldestAgeMilliseconds).toBeGreaterThanOrEqual(5_000)
    expect(summary.mailbox.sampled).toBe(2)
    expect(summary.mailbox.truncated).toBe(false)
  })

  it("bounds the claimed summary by the diagnostic limit", async () => {
    const reference = runtime().ref(Counter, "claimed-limited")
    await reference.send.with({ authorizationContext, availableAt: future() }).increment()
    await reference.send.with({ authorizationContext, availableAt: future() }).increment()
    await claimMessage("claimed-limited", 5_000)
    await claimMessage("claimed-limited", 2_000)

    const summary = await reference.diagnostics({ authorizationContext, limit: 1 })

    expect(summary.claimed).toMatchObject({ sampled: 1, truncated: true })
    expect(summary.mailbox).toMatchObject({ sampled: 1, truncated: true })
  })

  it("returns an empty claimed summary for an actor that was never persisted", async () => {
    const summary = await runtime()
      .ref(Counter, "claimed-missing")
      .diagnostics({ authorizationContext })

    expect(summary.incarnation).toBeNull()
    expect(summary.claimed).toEqual({
      sampled: 0,
      truncated: false,
      oldestAgeMilliseconds: null,
    })
  })
})

async function claimMessage(actorId: string, ageMilliseconds: number): Promise<void> {
  await runInDurableObject(stub(actorId), async (_object, state) => {
    const row = state.storage.sql
      .exec<{ record: string }>(
        "SELECT record FROM messages WHERE status = 'ready' ORDER BY sequence LIMIT 1",
      )
      .one()
    const message = JSON.parse(row.record) as Message
    message.status = "claimed"
    message.attempt = 1
    message.claimedAt = Date.now() - ageMilliseconds
    message.availableAt = Date.now() + 30_000
    state.storage.sql.exec(
      "UPDATE messages SET status = 'claimed', available_at = ?, record = ? WHERE id = ?",
      message.availableAt,
      JSON.stringify(message),
      message.id,
    )
  })
}
