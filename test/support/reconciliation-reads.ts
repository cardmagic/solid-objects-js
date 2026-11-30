import { expect } from "vitest"
import { Actor } from "../../src/actor.js"
import type { SolidObjectsRuntime } from "../../src/runtime.js"

export class ReconciliationReadsActor extends Actor {
  static override readonly actorType = "ReconciliationReadsActor"
  static poisoned = true

  count = 0
  effectId: string | null = null

  increment(): number {
    this.count += 1
    return this.count
  }

  poison(): void {
    if (ReconciliationReadsActor.poisoned) throw new Error("poison message")
  }

  emitEcho(): void {
    this.effectId = this.emit("reconciliationEcho", {
      arguments: { value: "ok" },
      onSuccess: "echoed",
    }).id
  }

  echoed(): void {}

  forwardCallbackLookalike({ actorId, effectId }: { actorId: string; effectId: string }): void {
    this.sendTo(ReconciliationReadsActor.ref(actorId), {
      idempotencyKey: `effect:${effectId}:success`,
    }).increment()
  }
}

export function registerReconciliationReads(runtime: SolidObjectsRuntime): void {
  runtime.register(ReconciliationReadsActor)
  runtime.registerEffect("reconciliationEcho", async ({ value }) => value)
}

// Requires maxAttempts: 1 and authorizeAdministration that allows the call.
export async function verifyReconciliationReads(runtime: SolidObjectsRuntime): Promise<void> {
  ReconciliationReadsActor.poisoned = true
  const actor = runtime.ref(ReconciliationReadsActor, "reconciliation-reads")
  const keyed = await actor.send.with({ idempotencyKey: "effect:spoofed:success" }).increment()
  const keyless = await actor.send.increment()
  const dead = await actor.send.poison()
  await actor.emitEcho()
  await runtime.testing.drain()
  const deadLetter = (await runtime.deadLetters.all()).find(
    ({ messageId }) => messageId === dead.id,
  )
  if (!deadLetter) throw new Error("expected a dead letter")
  ReconciliationReadsActor.poisoned = false
  const redriven = await runtime.deadLetters.retry(deadLetter.id)
  await runtime.testing.drain()
  const { effectId } = await actor.snapshot()
  const callback = await actor.findBy({ idempotencyKey: `effect:${effectId}:success` })
  if (!effectId || !callback) throw new Error("expected an effect callback")

  const peer = runtime.ref(ReconciliationReadsActor, "reconciliation-reads-peer")
  await peer.forwardCallbackLookalike({
    actorId: "reconciliation-reads-peer",
    effectId: "missing-effect",
  })
  await peer.forwardCallbackLookalike({
    actorId: "reconciliation-reads-peer",
    effectId,
  })
  await runtime.testing.drain()
  const craftedMissing = await peer.findBy({
    idempotencyKey: "effect:missing-effect:success",
  })
  const craftedForeign = await peer.findBy({
    idempotencyKey: `effect:${effectId}:success`,
  })
  if (!craftedMissing || !craftedForeign) {
    throw new Error("expected crafted callback-like messages")
  }

  const outcomes = await runtime.reconciliation.outcomesFor({
    messageIds: [
      keyed.id,
      keyless.id,
      dead.id,
      redriven.id,
      callback.id,
      craftedMissing.id,
      craftedForeign.id,
      "missing",
      keyed.id,
    ],
  })

  expect(Object.keys(outcomes).sort()).toEqual(
    [
      keyed.id,
      keyless.id,
      dead.id,
      redriven.id,
      callback.id,
      craftedMissing.id,
      craftedForeign.id,
    ].sort(),
  )
  expect(outcomes[keyed.id]).toEqual({
    status: "completed",
    error: undefined,
    rejection: undefined,
    attempts: 1,
    retriedMessageId: null,
    deadLetterId: null,
    idempotencyKey: "effect:spoofed:success",
    effectId: null,
  })
  expect(outcomes[keyless.id]).toMatchObject({ status: "completed", idempotencyKey: null })
  expect(outcomes[dead.id]).toMatchObject({
    status: "dead",
    error: { name: "Error", message: "poison message" },
    attempts: 1,
    retriedMessageId: redriven.id,
    deadLetterId: null,
  })
  expect(outcomes[redriven.id]).toMatchObject({
    status: "completed",
    deadLetterId: deadLetter.id,
    idempotencyKey: `dead-letter:${deadLetter.id}`,
    effectId: null,
  })
  expect(outcomes[callback.id]).toMatchObject({ status: "completed", effectId })
  expect(outcomes[craftedMissing.id]).toMatchObject({
    status: "completed",
    idempotencyKey: "effect:missing-effect:success",
    effectId: null,
  })
  expect(outcomes[craftedForeign.id]).toMatchObject({
    status: "completed",
    idempotencyKey: `effect:${effectId}:success`,
    effectId: null,
  })

  await expect(
    runtime.reconciliation.instancesFor({
      actorType: ReconciliationReadsActor.actorType,
      actorIds: ["reconciliation-reads", "missing"],
    }),
  ).resolves.toEqual({
    "reconciliation-reads": { stateVersion: 1, revision: expect.any(String), status: "active" },
  })
}
