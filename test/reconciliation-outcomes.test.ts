import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type {
  AdministrationAuthorizationInput,
  AuthorizationInput,
  SolidObjectsConfiguration,
} from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { IdempotencyConflict, StateMigrationError, Unauthorized } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"
import {
  registerReconciliationReads,
  verifyReconciliationReads,
} from "./support/reconciliation-reads.js"
import { registerSettledErrors, verifySettledErrors } from "./support/settled-errors.js"

class OutcomeActor extends Actor {
  static override readonly actorType = "OutcomeActor"
  static override readonly stateVersion = 2
  static override readonly migrations = [{ from: 1, to: 2, migrate: () => ({ count: 0 }) }]
  static flakyFailures = 0
  static poisoned = true

  count = 0
  successEffectId: string | null = null
  failureEffectId: string | null = null

  increment(): number {
    this.count += 1
    return this.count
  }

  add({ amount }: { amount: number; note?: string }): number {
    this.count += amount
    return this.count
  }

  flaky(): number {
    if (OutcomeActor.flakyFailures > 0) {
      OutcomeActor.flakyFailures -= 1
      throw new Error("transient failure")
    }
    return this.increment()
  }

  poison(): void {
    if (OutcomeActor.poisoned) throw new Error("poison message")
  }

  refuse(): void {
    this.reject("refused", { message: "not allowed", details: { reason: "test" } })
  }

  emitBoth(): void {
    this.successEffectId = this.emit("echo", {
      arguments: { value: "ok" },
      onSuccess: "effectDone",
    }).id
    this.failureEffectId = this.emit("explode", {
      arguments: { value: "bad" },
      onFailure: "effectFailed",
    }).id
  }

  effectDone(): void {}

  effectFailed(): void {}
}

let runtime: SolidObjectsRuntime | undefined
const temporaryDirectories: string[] = []

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
  OutcomeActor.flakyFailures = 0
  OutcomeActor.poisoned = true
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe("reconciliation outcomesFor", () => {
  it("reads every message status in one batch, omitting missing ids", async () => {
    runtime = configuredRuntime()
    runtime.register(OutcomeActor)
    await runtime.install()
    const ready = await OutcomeActor.ref("ready")
      .send.with({ availableAt: new Date(Date.now() + 86_400_000) })
      .increment()
    const claimedMessage = await OutcomeActor.ref("claimed").send.increment()
    await runtime.repository.registerProcess("claim-holder", "worker")
    const claimed = await runtime.repository.claim("claim-holder")
    expect(claimed?.message.id).toBe(claimedMessage.id)
    const completed = await OutcomeActor.ref("completed").send.increment()
    OutcomeActor.flakyFailures = 1
    const retried = await OutcomeActor.ref("flaky").send.flaky()
    const rejected = await OutcomeActor.ref("rejected").send.refuse()
    const dead = await OutcomeActor.ref("dead").send.poison()
    await runtime.testing.drain({ roles: ["actors"] })

    const outcomes = await runtime.reconciliation.outcomesFor({
      messageIds: [
        ready.id,
        claimedMessage.id,
        completed.id,
        retried.id,
        rejected.id,
        dead.id,
        "missing",
        completed.id,
      ],
    })

    expect(Object.keys(outcomes).sort()).toEqual(
      [ready.id, claimedMessage.id, completed.id, retried.id, rejected.id, dead.id].sort(),
    )
    expect(outcomes[ready.id]).toMatchObject({ status: "ready", attempts: 0 })
    expect(outcomes[claimedMessage.id]?.status).toBe("claimed")
    expect(outcomes[completed.id]).toEqual({
      status: "completed",
      error: undefined,
      rejection: undefined,
      attempts: 1,
      retriedMessageId: null,
      deadLetterId: null,
      idempotencyKey: null,
      effectId: null,
    })
    expect(outcomes[retried.id]).toMatchObject({
      status: "completed",
      error: undefined,
      attempts: 2,
    })
    expect(outcomes[rejected.id]).toMatchObject({
      status: "rejected",
      rejection: { code: "refused", message: "not allowed", details: { reason: "test" } },
    })
    expect(outcomes[dead.id]).toMatchObject({
      status: "dead",
      error: { name: "Error", message: "poison message" },
      attempts: 2,
      retriedMessageId: null,
    })
    expect(Object.isFrozen(outcomes)).toBe(true)
    expect(Object.isFrozen(outcomes[completed.id])).toBe(true)
    for (const reference of [ready, completed, retried, rejected, dead]) {
      const outcome = await reference.outcome()
      const summary = outcomes[reference.id]
      expect(summary).toMatchObject({
        status: outcome.status,
        error: outcome.error,
        rejection: outcome.rejection,
        attempts: outcome.attempts,
      })
    }
  })

  it("links a redriven dead letter in both directions", async () => {
    runtime = configuredRuntime()
    runtime.register(OutcomeActor)
    await runtime.install()
    const dead = await OutcomeActor.ref("redriven").send.poison()
    await runtime.testing.drain({ roles: ["actors"] })
    const [deadLetter] = await runtime.deadLetters.all()
    if (!deadLetter) throw new Error("expected a dead letter")
    OutcomeActor.poisoned = false
    const redriven = await runtime.deadLetters.retry(deadLetter.id)
    await runtime.testing.drain({ roles: ["actors"] })

    const outcomes = await runtime.reconciliation.outcomesFor({
      messageIds: [dead.id, redriven.id],
    })

    expect(outcomes[dead.id]).toMatchObject({
      status: "dead",
      retriedMessageId: redriven.id,
      deadLetterId: null,
    })
    expect(outcomes[redriven.id]).toMatchObject({
      status: "completed",
      retriedMessageId: null,
      deadLetterId: deadLetter.id,
      idempotencyKey: `dead-letter:${deadLetter.id}`,
      effectId: null,
    })
  })

  it("names effect callbacks only for internal callback keys", async () => {
    runtime = configuredRuntime()
    runtime.register(OutcomeActor)
    runtime.registerEffect("echo", async ({ value }) => value)
    runtime.registerEffect("explode", async () => {
      throw new Error("effect failed")
    })
    await runtime.install()
    const actor = OutcomeActor.ref("effects")
    await actor.emitBoth()
    await runtime.testing.drain()
    const { successEffectId, failureEffectId } = await actor.snapshot()
    const success = await actor.findBy({ idempotencyKey: `effect:${successEffectId}:success` })
    const failure = await actor.findBy({ idempotencyKey: `effect:${failureEffectId}:failure` })
    if (!success || !failure) throw new Error("expected both effect callbacks")
    await expect(
      actor.findBy({ idempotencyKey: `effect:${successEffectId}:failure` }),
    ).resolves.toBeUndefined()
    await expect(
      actor.findBy({ idempotencyKey: `effect:${failureEffectId}:success` }),
    ).resolves.toBeUndefined()
    const spoofedEffect = await actor.send.with({ idempotencyKey: "effect:x:success" }).increment()
    const spoofedDeadLetter = await actor.send.with({ idempotencyKey: "dead-letter:x" }).increment()
    await runtime.testing.drain()

    const outcomes = await runtime.reconciliation.outcomesFor({
      messageIds: [success.id, failure.id, spoofedEffect.id, spoofedDeadLetter.id],
    })

    expect(outcomes[success.id]).toMatchObject({
      status: "completed",
      idempotencyKey: `effect:${successEffectId}:success`,
      effectId: successEffectId,
    })
    expect(outcomes[failure.id]).toMatchObject({
      status: "completed",
      idempotencyKey: `effect:${failureEffectId}:failure`,
      effectId: failureEffectId,
    })
    expect(outcomes[spoofedEffect.id]).toMatchObject({
      idempotencyKey: "effect:x:success",
      effectId: null,
      deadLetterId: null,
    })
    expect(outcomes[spoofedDeadLetter.id]).toMatchObject({
      idempotencyKey: "dead-letter:x",
      effectId: null,
      deadLetterId: null,
    })
  })

  it("hides a callback from findBy when the message policy refuses its operation", async () => {
    runtime = configuredRuntime({
      authorizeMessage: (input) => input.operation !== "effectDone",
    })
    runtime.register(OutcomeActor)
    runtime.registerEffect("echo", async ({ value }) => value)
    runtime.registerEffect("explode", async () => {
      throw new Error("effect failed")
    })
    await runtime.install()
    const actor = OutcomeActor.ref("refused-callback")
    await actor.emitBoth()
    await runtime.testing.drain()
    const { successEffectId } = await actor.snapshot()
    const key = `effect:${successEffectId}:success`

    await expect(actor.findBy({ idempotencyKey: key })).resolves.toBeUndefined()
    const rows = await runtime.settings.database.connection((connection) =>
      connection.all<{ id: string }>(
        `SELECT id FROM ${runtime?.repository.table("messages")} WHERE idempotency_key = ?`,
        [key],
      ),
    )
    expect(rows).toHaveLength(1)
    await expect(
      runtime.reconciliation.outcomesFor({ messageIds: rows.map(({ id }) => id) }),
    ).resolves.toHaveProperty(
      rows[0]?.id ?? "",
      expect.objectContaining({ effectId: successEffectId }),
    )
  })

  it("keeps every colon of an effect id inside a callback key", async () => {
    runtime = configuredRuntime()
    runtime.register(OutcomeActor)
    runtime.registerEffect("echo", async ({ value }) => value)
    runtime.registerEffect("explode", async () => {
      throw new Error("effect failed")
    })
    await runtime.install()
    const actor = OutcomeActor.ref("colons")
    await actor.emitBoth()
    await runtime.testing.drain()
    const { successEffectId } = await actor.snapshot()
    const success = await actor.findBy({ idempotencyKey: `effect:${successEffectId}:success` })
    if (!success) throw new Error("expected an effect callback")
    await runtime.settings.database.connection(async (connection) => {
      await connection.run(
        `UPDATE ${runtime?.repository.table("messages")} SET idempotency_key = ? WHERE id = ?`,
        ["effect:tenant:42:run:7:success", success.id],
      )
      await connection.run(
        `UPDATE ${runtime?.repository.table("effects")} SET id = ? WHERE id = ?`,
        ["tenant:42:run:7", successEffectId],
      )
    })

    const outcomes = await runtime.reconciliation.outcomesFor({ messageIds: [success.id] })

    expect(outcomes[success.id]?.effectId).toBe("tenant:42:run:7")
  })

  it("authorizes only as administration and bounds the batch", async () => {
    const administration: AdministrationAuthorizationInput[] = []
    const messageChecks: AuthorizationInput[] = []
    runtime = configuredRuntime({
      authorizeMessage: (input) => {
        messageChecks.push(input)
        return true
      },
      authorizeQuery: (input) => {
        messageChecks.push(input)
        return true
      },
      authorizeAdministration: (input) => {
        administration.push(input)
        return input.authorizationContext === "operator"
      },
    })
    runtime.register(OutcomeActor)
    await runtime.install()
    const message = await OutcomeActor.ref("authorized").send.increment()
    messageChecks.length = 0

    await expect(
      runtime.reconciliation.outcomesFor({ messageIds: [message.id] }),
    ).rejects.toBeInstanceOf(Unauthorized)
    await expect(
      runtime.reconciliation.outcomesFor({
        messageIds: [message.id],
        authorizationContext: "operator",
      }),
    ).resolves.toHaveProperty(message.id)
    await expect(
      runtime.reconciliation.outcomesFor({
        messageIds: Array.from({ length: 1_001 }, (_value, index) => `message-${index}`),
        authorizationContext: "operator",
      }),
    ).rejects.toThrow("outcomesFor accepts at most 1000 message IDs per batch")
    await expect(
      runtime.reconciliation.outcomesFor({
        messageIds: Array.from({ length: 1_001 }, () => message.id),
        authorizationContext: "operator",
      }),
    ).resolves.toHaveProperty(message.id)

    expect(messageChecks).toEqual([])
    expect(administration).toContainEqual({
      action: "outcomesFor",
      resource: "messages",
      authorizationContext: "operator",
    })
  })
})

describe("reconciliation instancesFor", () => {
  it("reads stored versions without migrating newer state", async () => {
    runtime = configuredRuntime()
    runtime.register(OutcomeActor)
    await runtime.install()
    await OutcomeActor.ref("current").increment()
    await OutcomeActor.ref("newer").increment()
    await OutcomeActor.ref("paused").increment()
    await runtime.settings.database.connection(async (connection) => {
      await connection.run(
        `UPDATE ${runtime?.repository.table("instances")} SET state_version = 9 WHERE actor_id = ?`,
        ["newer"],
      )
      await connection.run(
        `UPDATE ${runtime?.repository.table("instances")} SET paused = 1 WHERE actor_id = ?`,
        ["paused"],
      )
    })

    const instances = await runtime.reconciliation.instancesFor({
      actorType: OutcomeActor.actorType,
      actorIds: ["current", "newer", "paused", "missing", "current"],
    })

    expect(Object.keys(instances).sort()).toEqual(["current", "newer", "paused"])
    expect(instances.current).toEqual({
      stateVersion: 2,
      revision: expect.any(String),
      status: "active",
    })
    expect(instances.newer).toMatchObject({ stateVersion: 9, status: "active" })
    expect(instances.paused).toMatchObject({ stateVersion: 2, status: "paused" })
    expect(Object.isFrozen(instances)).toBe(true)
    expect(Object.isFrozen(instances.current)).toBe(true)
    await expect(
      runtime.reconciliation.statesFor({
        actorType: OutcomeActor.actorType,
        actorIds: ["newer"],
      }),
    ).rejects.toBeInstanceOf(StateMigrationError)
  })

  it("reads an actor type this runtime has not registered", async () => {
    const directory = mkdtempSync(join(tmpdir(), "solid-objects-instances-"))
    temporaryDirectories.push(directory)
    const path = join(directory, "database.sqlite3")
    runtime = configuredRuntime({ database: sqlite({ path }) })
    runtime.register(OutcomeActor)
    await runtime.install()
    await OutcomeActor.ref("stored").increment()
    await runtime.close()

    runtime = configuredRuntime({ database: sqlite({ path }) })
    await runtime.install()

    await expect(
      runtime.reconciliation.instancesFor({
        actorType: OutcomeActor.actorType,
        actorIds: ["stored"],
      }),
    ).resolves.toEqual({
      stored: { stateVersion: 2, revision: expect.any(String), status: "active" },
    })
  })

  it("authorizes its own action and bounds the batch", async () => {
    const authorizations: AdministrationAuthorizationInput[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        authorizations.push(input)
        return input.authorizationContext === "operator"
      },
    })
    await runtime.install()

    await expect(
      runtime.reconciliation.instancesFor({ actorType: OutcomeActor.actorType, actorIds: ["one"] }),
    ).rejects.toBeInstanceOf(Unauthorized)
    await expect(
      runtime.reconciliation.instancesFor({
        actorType: OutcomeActor.actorType,
        actorIds: Array.from({ length: 1_001 }, (_value, index) => index),
        authorizationContext: "operator",
      }),
    ).rejects.toThrow("instancesFor accepts at most 1000 actor IDs per batch")
    await expect(
      runtime.reconciliation.instancesFor({
        actorType: OutcomeActor.actorType,
        actorIds: [],
        authorizationContext: "operator",
      }),
    ).resolves.toEqual({})
    expect(authorizations).toEqual([
      { action: "instancesFor", resource: "instances", authorizationContext: undefined },
      { action: "instancesFor", resource: "instances", authorizationContext: "operator" },
      { action: "instancesFor", resource: "instances", authorizationContext: "operator" },
    ])
  })
})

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
    maxAttempts: 2,
    retryDelayMilliseconds: () => 0,
    ...overrides,
  })
}

describe("documented idempotency key limits", () => {
  it("compares arguments as exact JSON and treats delivery mode as part of a key", async () => {
    runtime = configuredRuntime()
    runtime.register(OutcomeActor)
    await runtime.install()
    const actor = OutcomeActor.ref("idempotency")
    const first = await actor.send.with({ idempotencyKey: "run:1:1" }).add({ amount: 1, note: "a" })

    await expect(
      actor.send.with({ idempotencyKey: "run:1:1" }).add({ amount: 1, note: "a" }),
    ).resolves.toHaveProperty("id", first.id)
    await expect(
      actor.send.with({ idempotencyKey: "run:1:1" }).add({ note: "a", amount: 1 }),
    ).rejects.toBeInstanceOf(IdempotencyConflict)
    await expect(
      actor.with({ idempotencyKey: "run:1:1" }).add({ amount: 1, note: "a" }),
    ).rejects.toBeInstanceOf(IdempotencyConflict)
  })

  it("executes a resent key again after retention prunes its message", async () => {
    runtime = configuredRuntime({ messageRetentionMilliseconds: 1 })
    runtime.register(OutcomeActor)
    await runtime.install()
    const actor = OutcomeActor.ref("pruned-key")
    const first = await actor.send.with({ idempotencyKey: "run:2:1" }).increment()
    await runtime.testing.drain({ roles: ["actors"] })
    await runtime.settings.database.connection((connection) =>
      connection.run(
        `UPDATE ${runtime?.repository.table("messages")} SET completed_at_ms = 0 WHERE id = ?`,
        [first.id],
      ),
    )
    await runtime.retention.prune({ target: "messages" })
    await expect(runtime.reconciliation.outcomesFor({ messageIds: [first.id] })).resolves.toEqual(
      {},
    )

    const second = await actor.send.with({ idempotencyKey: "run:2:1" }).increment()
    await runtime.testing.drain({ roles: ["actors"] })

    expect(second.id).not.toBe(first.id)
    await expect(actor.snapshot()).resolves.toMatchObject({ count: 2 })
  })
})

describe("reconciliation reads contract", () => {
  it("passes the shared SQL contract on SQLite", async () => {
    runtime = configuredRuntime({ maxAttempts: 1 })
    registerReconciliationReads(runtime)
    await runtime.install()

    await verifyReconciliationReads(runtime)
  })

  it("reports no error on completed and rejected messages on SQLite", async () => {
    runtime = configuredRuntime()
    registerSettledErrors(runtime)
    await runtime.install()

    await verifySettledErrors(runtime)
  })
})
