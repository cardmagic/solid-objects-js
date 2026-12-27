import { afterEach, describe, expect, it, vi } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class ActivationCounter extends Actor {
  static override readonly actorType = "ActivationCounter"

  count = 0

  increment(): void {
    this.count += 1
  }

  rejectMessage(): never {
    this.reject("not_allowed", { message: "refused" })
  }

  later(): void {
    this.schedule({ at: new Date(Date.now() + 60_000) }).tick()
  }

  tick(): void {
    this.count += 1
  }
}

class ActivationPoison extends Actor {
  static override readonly actorType = "ActivationPoison"

  fail(): void {
    throw new Error("poison")
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("actor diagnostics activation", () => {
  it("reports inactive defaults for an actor with no persisted row", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    const summary = await ActivationCounter.ref("missing").diagnostics({
      authorizationContext: "operator",
    })

    expect(summary.incarnation).toBeNull()
    expect(summary.activation).toEqual({
      paused: false,
      active: false,
      generation: "0",
      lastCompletedAt: null,
    })
  })

  it("reports generation zero and no completion for a queued unrun actor", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ActivationCounter.ref("queued").send.increment()

    const summary = await ActivationCounter.ref("queued").diagnostics({
      authorizationContext: "operator",
    })

    expect(summary.activation).toEqual({
      paused: false,
      active: false,
      generation: "0",
      lastCompletedAt: null,
    })
  })

  it("reports each activation and the latest completion time", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const first = await ActivationCounter.ref("counted").send.increment()
    expect(await runtime.worker().runUntilIdle()).toBe(1)
    const firstCompletedAt = await completedAtMilliseconds(runtime, first.id)

    const afterFirst = await ActivationCounter.ref("counted").diagnostics({
      authorizationContext: "operator",
    })
    expect(afterFirst.activation).toEqual({
      paused: false,
      active: false,
      generation: "1",
      lastCompletedAt: new Date(firstCompletedAt).toISOString(),
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    const second = await ActivationCounter.ref("counted").send.increment()
    expect(await runtime.worker().runUntilIdle()).toBe(1)
    const secondCompletedAt = await completedAtMilliseconds(runtime, second.id)
    expect(secondCompletedAt).toBeGreaterThan(firstCompletedAt)

    const afterSecond = await ActivationCounter.ref("counted").diagnostics({
      authorizationContext: "operator",
    })
    expect(afterSecond.activation).toEqual({
      paused: false,
      active: false,
      generation: "2",
      lastCompletedAt: new Date(secondCompletedAt).toISOString(),
    })
  })

  it("reports the latest completed time when newer messages are still queued", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reference = ActivationCounter.ref("queued-tail")
    const first = await reference.send.increment()
    expect(await runtime.worker().runUntilIdle()).toBe(1)
    const completedAt = await completedAtMilliseconds(runtime, first.id)
    await reference.send.increment()
    await reference.send.increment()

    const summary = await reference.diagnostics({ authorizationContext: "operator" })

    expect(summary.activation).toEqual({
      paused: false,
      active: false,
      generation: "1",
      lastCompletedAt: new Date(completedAt).toISOString(),
    })
  })

  it("counts a synchronous operation in the activation generation", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const reference = ActivationCounter.ref("sync")
    await reference.later()

    const summary = await reference.diagnostics({ authorizationContext: "operator" })

    expect(summary.activation).toMatchObject({
      paused: false,
      active: false,
      generation: "1",
      lastCompletedAt: expect.any(String),
    })
  })

  it("reports lastCompletedAt for a message that fails and becomes dead", async () => {
    runtime = configuredRuntime({ maxAttempts: 1 })
    await runtime.install()
    const failed = await ActivationPoison.ref("dead").send.fail()
    expect(await runtime.worker().runUntilIdle()).toBe(1)
    expect(await failed.status()).toBe("dead")
    const completedAt = await completedAtMilliseconds(runtime, failed.id)

    const summary = await ActivationPoison.ref("dead").diagnostics({
      authorizationContext: "operator",
    })

    expect(summary.activation).toEqual({
      paused: false,
      active: false,
      generation: "1",
      lastCompletedAt: new Date(completedAt).toISOString(),
    })
  })

  it("reports lastCompletedAt for a rejected message", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const rejected = await ActivationCounter.ref("rejected").send.rejectMessage()
    expect(await runtime.worker().runUntilIdle()).toBe(1)
    expect(await rejected.status()).toBe("rejected")
    const completedAt = await completedAtMilliseconds(runtime, rejected.id)

    const summary = await ActivationCounter.ref("rejected").diagnostics({
      authorizationContext: "operator",
    })

    expect(summary.activation).toEqual({
      paused: false,
      active: false,
      generation: "1",
      lastCompletedAt: new Date(completedAt).toISOString(),
    })
  })

  it("reports lastCompletedAt as null once message retention prunes the completion", async () => {
    runtime = configuredRuntime({ messageRetentionMilliseconds: 1 })
    await runtime.install()
    const reference = ActivationCounter.ref("pruned")
    const message = await reference.send.increment()
    expect(await runtime.worker().runUntilIdle()).toBe(1)
    const completedAt = await completedAtMilliseconds(runtime, message.id)
    const retained = await reference.diagnostics({ authorizationContext: "operator" })
    expect(retained.activation?.lastCompletedAt).toBe(new Date(completedAt).toISOString())

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(
      await runtime.retention.prune({ target: "messages", authorizationContext: "operator" }),
    ).toEqual({ target: "messages", count: 1 })
    expect(await runtime.repository.findMessage(message.id)).toBeUndefined()

    const pruned = await reference.diagnostics({ authorizationContext: "operator" })
    expect(pruned.activation).toEqual({
      paused: false,
      active: false,
      generation: "1",
      lastCompletedAt: null,
    })
  })

  it("reports an actor paused through runtime administration", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ActivationCounter.ref("paused").send.increment()
    expect(await runtime.worker().runUntilIdle()).toBe(1)

    expect(
      await runtime.administration.pause({
        actorType: ActivationCounter.actorType,
        actorId: "paused",
        authorizationContext: "operator",
      }),
    ).toEqual({
      actorType: ActivationCounter.actorType,
      actorId: "paused",
      paused: true,
      changed: true,
    })
    const paused = await ActivationCounter.ref("paused").diagnostics({
      authorizationContext: "operator",
    })
    expect(paused.activation).toMatchObject({ paused: true, active: false, generation: "1" })

    expect(
      await runtime.administration.resume({
        actorType: ActivationCounter.actorType,
        actorId: "paused",
        authorizationContext: "operator",
      }),
    ).toEqual({
      actorType: ActivationCounter.actorType,
      actorId: "paused",
      paused: false,
      changed: true,
    })
    const resumed = await ActivationCounter.ref("paused").diagnostics({
      authorizationContext: "operator",
    })
    expect(resumed.activation).toMatchObject({ paused: false })
  })

  it("reports a live lease as active and an expired or incomplete lease as inactive", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ActivationCounter.ref("lease").send.increment()
    expect(await runtime.worker().runUntilIdle()).toBe(1)
    const instance = await runtime.repository.findInstanceByIdentity(
      ActivationCounter.actorType,
      "lease",
    )
    if (!instance) throw new Error("expected an instance row")
    const now = await databaseNow(runtime)
    await registerProcess(runtime, "worker-1", now)

    await setLease(runtime, instance.id, "worker-1", now + 60_000)
    const live = await ActivationCounter.ref("lease").diagnostics({
      authorizationContext: "operator",
    })
    expect(live.activation).toMatchObject({ active: true, generation: "1" })

    await setLease(runtime, instance.id, "worker-1", now - 1_000)
    const expired = await ActivationCounter.ref("lease").diagnostics({
      authorizationContext: "operator",
    })
    expect(expired.activation).toMatchObject({ active: false })

    await setLease(runtime, instance.id, "worker-1", null)
    const noExpiry = await ActivationCounter.ref("lease").diagnostics({
      authorizationContext: "operator",
    })
    expect(noExpiry.activation).toMatchObject({ active: false })

    await setLease(runtime, instance.id, null, now + 60_000)
    const noOwner = await ActivationCounter.ref("lease").diagnostics({
      authorizationContext: "operator",
    })
    expect(noOwner.activation).toMatchObject({ active: false })
  })

  it("returns a frozen activation object", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ActivationCounter.ref("frozen").send.increment()
    expect(await runtime.worker().runUntilIdle()).toBe(1)

    const summary = await ActivationCounter.ref("frozen").diagnostics({
      authorizationContext: "operator",
    })

    expect(Object.isFrozen(summary)).toBe(true)
    expect(summary.activation).toBeDefined()
    expect(Object.isFrozen(summary.activation)).toBe(true)
  })

  it("throws before reading the instance row when authorization is denied", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => false })
    await runtime.install()
    const findInstance = vi.spyOn(runtime.repository, "findInstanceByIdentity")

    await expect(
      ActivationCounter.ref("denied").diagnostics({ authorizationContext: "operator" }),
    ).rejects.toMatchObject({ name: "Unauthorized" })
    expect(findInstance).not.toHaveBeenCalled()
  })

  it("includes activation in solid-objects inspect output", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => true })
    await runtime.install()
    const message = await ActivationCounter.ref("cli").send.increment()
    expect(await runtime.worker().runUntilIdle()).toBe(1)
    const completedAt = await completedAtMilliseconds(runtime, message.id)
    const output: string[] = []

    const exitCode = await runCli(["inspect", ActivationCounter.actorType, "cli"], {
      loadRuntime: async () => runtime!,
      write: (value) => output.push(value),
      closeRuntime: false,
    })

    expect(exitCode).toBe(0)
    expect(JSON.parse(output.join(""))).toMatchObject({
      actorType: ActivationCounter.actorType,
      actorId: "cli",
      activation: {
        paused: false,
        active: false,
        generation: "1",
        lastCompletedAt: new Date(completedAt).toISOString(),
      },
    })
  })

  it("does not change the instance row when reading diagnostics", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await ActivationCounter.ref("unchanged").send.increment()
    expect(await runtime.worker().runUntilIdle()).toBe(1)
    const before = await instanceRow(runtime, ActivationCounter.actorType, "unchanged")

    await ActivationCounter.ref("unchanged").diagnostics({ authorizationContext: "operator" })

    expect(await instanceRow(runtime, ActivationCounter.actorType, "unchanged")).toEqual(before)
  })
})

function configuredRuntime(
  overrides: Partial<Parameters<typeof configure>[0]> = {},
): SolidObjectsRuntime {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: ({ authorizationContext }) => authorizationContext === "operator",
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    ...overrides,
  })
  return runtime
}

function databaseNow(started: SolidObjectsRuntime): Promise<number> {
  return started.settings.database.connection((connection) => connection.nowMilliseconds())
}

async function completedAtMilliseconds(
  started: SolidObjectsRuntime,
  messageId: string,
): Promise<number> {
  const message = await started.repository.findMessage(messageId)
  const completedAt = message?.completed_at_ms
  if (completedAt === null || completedAt === undefined) {
    throw new Error("expected the message to have a completion time")
  }
  return Number(completedAt)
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

async function setLease(
  started: SolidObjectsRuntime,
  instanceId: string,
  ownerId: string | null,
  expiresAtMilliseconds: number | null,
): Promise<void> {
  await started.settings.database.transaction((connection) =>
    connection.run(
      `UPDATE ${started.repository.table("instances")}
       SET activation_owner_id = ?, activation_expires_at_ms = ?
       WHERE id = ?`,
      [ownerId, expiresAtMilliseconds, instanceId],
    ),
  )
}

function instanceRow(
  started: SolidObjectsRuntime,
  actorType: string,
  actorId: string,
): Promise<Record<string, unknown> | undefined> {
  return started.settings.database.connection((connection) =>
    connection.get<Record<string, unknown>>(
      `SELECT * FROM ${started.repository.table("instances")}
       WHERE actor_type = ? AND actor_id = ?`,
      [actorType, actorId],
    ),
  )
}
