import { afterEach, describe, expect, it } from "vitest"
import { Actor, broadcastValue } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class ProbePayment extends Actor {
  static override readonly actorType = "ProbePayment"

  settled = false

  settle(): void {
    this.settled = true
    this.emit("settle")
  }
}

class ProbeBroadcast extends Actor {
  static override readonly actorType = "ProbeBroadcast"

  count = 0

  increment(): void {
    this.count += 1
  }

  override observables(): Record<string, unknown> {
    return { count: broadcastValue(this.count) }
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("actor diagnostics outbox breakdown", () => {
  it("reports a pending effect only in the effects pending summary", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ProbePayment.ref("order-1").send.settle()
    expect(await runtime.worker().runUntilIdle()).toBe(1)

    const summary = await ProbePayment.ref("order-1").diagnostics({
      authorizationContext: "operator",
    })

    expect(summary.outbox.sampled).toBe(1)
    expect(summary.outboxBreakdown).toEqual({
      effects: {
        pending: {
          sampled: 1,
          truncated: false,
          oldestAgeMilliseconds: expect.any(Number),
        },
        processing: emptySummary(),
      },
      broadcasts: {
        pending: emptySummary(),
        processing: emptySummary(),
      },
    })
  })

  it("moves an effect from pending to processing without changing the combined outbox", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ProbePayment.ref("order-1").send.settle()
    expect(await runtime.worker().runUntilIdle()).toBe(1)
    await runtime.settings.database.transaction((connection) =>
      connection.run(`UPDATE ${runtime!.repository.table("effects")} SET status = 'processing'`),
    )

    const summary = await ProbePayment.ref("order-1").diagnostics({
      authorizationContext: "operator",
    })

    expect(summary.outbox.sampled).toBe(1)
    expect(summary.outboxBreakdown?.effects.pending).toEqual(emptySummary())
    expect(summary.outboxBreakdown?.effects.processing).toMatchObject({
      sampled: 1,
      truncated: false,
      oldestAgeMilliseconds: expect.any(Number),
    })
    expect(summary.outboxBreakdown?.broadcasts).toEqual({
      pending: emptySummary(),
      processing: emptySummary(),
    })
  })

  it("reports a pending broadcast only in the broadcasts pending summary", async () => {
    runtime = configuredRuntime({ broadcast: async () => {} })
    await runtime.install()
    await ProbeBroadcast.ref("live-1").increment()

    const summary = await ProbeBroadcast.ref("live-1").diagnostics({
      authorizationContext: "operator",
    })

    expect(summary.outbox.sampled).toBe(1)
    expect(summary.outboxBreakdown).toEqual({
      effects: { pending: emptySummary(), processing: emptySummary() },
      broadcasts: {
        pending: {
          sampled: 1,
          truncated: false,
          oldestAgeMilliseconds: expect.any(Number),
        },
        processing: emptySummary(),
      },
    })
  })

  it("moves a broadcast from pending to processing without changing the combined outbox", async () => {
    runtime = configuredRuntime({ broadcast: async () => {} })
    await runtime.install()
    await ProbeBroadcast.ref("live-1").increment()
    await runtime.settings.database.transaction((connection) =>
      connection.run(`UPDATE ${runtime!.repository.table("broadcasts")} SET status = 'processing'`),
    )

    const summary = await ProbeBroadcast.ref("live-1").diagnostics({
      authorizationContext: "operator",
    })

    expect(summary.outbox.sampled).toBe(1)
    expect(summary.outboxBreakdown).toEqual({
      effects: { pending: emptySummary(), processing: emptySummary() },
      broadcasts: {
        pending: emptySummary(),
        processing: {
          sampled: 1,
          truncated: false,
          oldestAgeMilliseconds: expect.any(Number),
        },
      },
    })
  })

  it("does not count delivered or dead broadcasts", async () => {
    runtime = configuredRuntime({ broadcast: async () => {} })
    await runtime.install()
    await ProbeBroadcast.ref("live-1").increment()
    await ProbeBroadcast.ref("live-1").increment()
    const broadcastIds = await rowIds(runtime, "broadcasts")
    expect(broadcastIds).toHaveLength(2)
    await runtime.settings.database.transaction(async (connection) => {
      await connection.run(
        `UPDATE ${runtime!.repository.table("broadcasts")} SET status = 'delivered' WHERE id = ?`,
        [broadcastIds[0]],
      )
      await connection.run(
        `UPDATE ${runtime!.repository.table("broadcasts")} SET status = 'dead' WHERE id = ?`,
        [broadcastIds[1]],
      )
    })

    const summary = await ProbeBroadcast.ref("live-1").diagnostics({
      authorizationContext: "operator",
    })

    expect(summary.outbox.sampled).toBe(0)
    expect(summary.outboxBreakdown).toEqual({
      effects: { pending: emptySummary(), processing: emptySummary() },
      broadcasts: { pending: emptySummary(), processing: emptySummary() },
    })
  })

  it("does not count completed or dead effects", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ProbePayment.ref("order-1").send.settle()
    await ProbePayment.ref("order-1").send.settle()
    expect(await runtime.worker().runUntilIdle()).toBe(2)
    const effectIds = await rowIds(runtime, "effects")
    expect(effectIds).toHaveLength(2)
    await runtime.settings.database.transaction(async (connection) => {
      await connection.run(
        `UPDATE ${runtime!.repository.table("effects")} SET status = 'completed' WHERE id = ?`,
        [effectIds[0]],
      )
      await connection.run(
        `UPDATE ${runtime!.repository.table("effects")} SET status = 'dead' WHERE id = ?`,
        [effectIds[1]],
      )
    })

    const summary = await ProbePayment.ref("order-1").diagnostics({
      authorizationContext: "operator",
    })

    expect(summary.outbox.sampled).toBe(0)
    expect(summary.outboxBreakdown).toEqual({
      effects: { pending: emptySummary(), processing: emptySummary() },
      broadcasts: { pending: emptySummary(), processing: emptySummary() },
    })
  })

  it("bounds each outbox breakdown summary by the diagnostic limit", async () => {
    runtime = configuredRuntime({ broadcast: async () => {} })
    await runtime.install()
    for (let index = 0; index < 4; index += 1) {
      await ProbePayment.ref("order-1").send.settle()
    }
    expect(await runtime.worker().runUntilIdle()).toBe(4)
    for (let index = 0; index < 4; index += 1) {
      await ProbeBroadcast.ref("live-1").increment()
    }
    const effectIds = await rowIds(runtime, "effects")
    const broadcastIds = await rowIds(runtime, "broadcasts")
    expect(effectIds).toHaveLength(4)
    expect(broadcastIds).toHaveLength(4)
    await runtime.settings.database.transaction(async (connection) => {
      for (const id of effectIds.slice(0, 2)) {
        await connection.run(
          `UPDATE ${runtime!.repository.table("effects")} SET status = 'processing' WHERE id = ?`,
          [id],
        )
      }
      for (const id of broadcastIds.slice(0, 2)) {
        await connection.run(
          `UPDATE ${runtime!.repository.table("broadcasts")} SET status = 'processing' WHERE id = ?`,
          [id],
        )
      }
    })

    const payment = await ProbePayment.ref("order-1").diagnostics({
      authorizationContext: "operator",
      limit: 1,
    })
    expect(payment.outbox).toMatchObject({ sampled: 1, truncated: true })
    expect(payment.outboxBreakdown).toMatchObject({
      effects: {
        pending: { sampled: 1, truncated: true },
        processing: { sampled: 1, truncated: true },
      },
      broadcasts: { pending: emptySummary(), processing: emptySummary() },
    })

    const broadcast = await ProbeBroadcast.ref("live-1").diagnostics({
      authorizationContext: "operator",
      limit: 1,
    })
    expect(broadcast.outbox).toMatchObject({ sampled: 1, truncated: true })
    expect(broadcast.outboxBreakdown).toMatchObject({
      effects: { pending: emptySummary(), processing: emptySummary() },
      broadcasts: {
        pending: { sampled: 1, truncated: true },
        processing: { sampled: 1, truncated: true },
      },
    })
  })

  it("returns four empty breakdown summaries for an actor that was never persisted", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    const summary = await ProbePayment.ref("missing").diagnostics({
      authorizationContext: "operator",
    })

    expect(summary.incarnation).toBeNull()
    expect(summary.outboxBreakdown).toEqual({
      effects: { pending: emptySummary(), processing: emptySummary() },
      broadcasts: { pending: emptySummary(), processing: emptySummary() },
    })
  })

  it("requires administration authorization before reading the outbox breakdown", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => false })
    await runtime.install()

    await expect(ProbePayment.ref("order-1").diagnostics()).rejects.toMatchObject({
      name: "Unauthorized",
    })
    await expect(
      ProbePayment.ref("order-1").diagnostics({ authorizationContext: "other" }),
    ).rejects.toMatchObject({ name: "Unauthorized" })
  })
})

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: ({ authorizationContext }) => authorizationContext === "operator",
    ...overrides,
  })
  return runtime
}

function emptySummary(): {
  sampled: number
  truncated: boolean
  oldestAgeMilliseconds: null
} {
  return { sampled: 0, truncated: false, oldestAgeMilliseconds: null }
}

async function rowIds(
  runtime: SolidObjectsRuntime,
  table: "effects" | "broadcasts",
): Promise<string[]> {
  return runtime.settings.database.connection(async (connection) => {
    const rows = await connection.all<{ id: string }>(
      `SELECT id FROM ${runtime.repository.table(table)} ORDER BY id`,
    )
    return rows.map((row) => row.id)
  })
}
