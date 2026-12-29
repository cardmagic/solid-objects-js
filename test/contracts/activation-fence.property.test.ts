import { afterEach, beforeEach, describe, expect, it } from "vitest"
import fc from "fast-check"
import type { ActorIntents } from "../../src/actor.js"
import {
  activationClaimSchema,
  activationFenceSchema,
  activationInvariantsSchema,
  activationReleasePostconditionSchema,
  commitPostconditionSchema,
  commitWritePostconditionSchema,
  freshClaimPostconditionSchema,
  freshClaimPreconditionSchema,
  fencedExitSnapshotSchema,
  leaseReleasePreconditionSchema,
  leaseRenewalPreconditionSchema,
  renewalPostconditionSchema,
  staleExitPostconditionSchema,
  turnExitPreconditionSchema,
  type ActivationClaim,
  type ActivationFence,
  type ActivationLease,
  type CommitOutcome,
  type FencedExitSnapshot,
} from "../../src/contracts/activation-fence.js"
import { sqlite } from "../../src/database/sqlite.js"
import { LostActivation } from "../../src/errors.js"
import type { ClaimedTurn, MessageRow } from "../../src/records.js"
import { createRuntime, type SolidObjectsRuntime } from "../../src/runtime.js"
import type { JsonValue } from "../../src/types.js"
import { controlledDatabaseClock } from "../support/fenced-commit.js"

const ACTOR_TYPE = "ContractActor"
const LEASE_DURATION_MILLISECONDS = 1_000
const LEASE_RENEWAL_INTERVAL_MILLISECONDS = 100
const PROCESS_ALIVE_THRESHOLD_MILLISECONDS = 5_000
const MAX_ATTEMPTS = 4

const SEEDS = {
  mutualExclusion: 0x11_5eed,
  staleExit: 0x22_5eed,
  generationMonotonicity: 0x33_5eed,
  crashPoints: 0x44_5eed,
  sequenceOrder: 0x55_5eed,
  lostTurnRecovery: 0x66_5eed,
  independence: 0x77_5eed,
} as const

const STALE_EXITS = ["complete", "reject", "fail", "renew", "release"] as const
type StaleExit = (typeof STALE_EXITS)[number]

let simulatedNow = 0
let runtime: SolidObjectsRuntime

beforeEach(async () => {
  simulatedNow = Date.now()
  const database = controlledDatabaseClock(sqlite({ path: ":memory:" }), () => simulatedNow)
  runtime = createRuntime({
    database: database.database,
    tableNamePrefix: "activation_contract_",
    leaseDurationMilliseconds: LEASE_DURATION_MILLISECONDS,
    leaseRenewalIntervalMilliseconds: LEASE_RENEWAL_INTERVAL_MILLISECONDS,
    processAliveThresholdMilliseconds: PROCESS_ALIVE_THRESHOLD_MILLISECONDS,
    retryDelayMilliseconds: () => 0,
    maxAttempts: MAX_ATTEMPTS,
    claimScanLimit: 100,
  })
  await runtime.install()
})

afterEach(async () => {
  await runtime.close()
})

function advance(milliseconds: number): void {
  simulatedNow += milliseconds
}

function emptyIntents(): ActorIntents {
  return { effects: [], commitActions: [], reminders: [], outboundMessages: [] }
}

function sideEffectIntents(nowMilliseconds: number): ActorIntents {
  return {
    effects: [{ name: "contract-effect", arguments: { stale: true } }],
    commitActions: [{ name: "contract-commit", arguments: { stale: true } }],
    reminders: [
      {
        name: "contract-reminder",
        operation: "contract-reminder",
        atMilliseconds: nowMilliseconds + 60_000,
        arguments: { stale: true },
        missedPolicy: "latest",
      },
    ],
    outboundMessages: [],
  }
}

function staleIntents(nowMilliseconds: number): ActorIntents {
  return {
    effects: [{ name: "stale-effect", arguments: { stale: true } }],
    commitActions: [{ name: "stale-commit", arguments: { stale: true } }],
    reminders: [
      {
        name: "stale-reminder",
        operation: "stale-reminder",
        atMilliseconds: nowMilliseconds + 60_000,
        arguments: { stale: true },
        missedPolicy: "latest",
      },
    ],
    outboundMessages: [
      {
        actorType: ACTOR_TYPE,
        actorId: "stale-outbound",
        operation: "step",
        arguments: { stale: true },
      },
    ],
  }
}

function assertSchema<T>(
  schema: {
    safeParse(
      value: unknown,
    ): { success: true; data: T } | { success: false; error: { issues: unknown } }
  },
  value: unknown,
  label: string,
): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new Error(`${label} contract violated: ${JSON.stringify(parsed.error.issues)}`)
  }
  return parsed.data
}

async function checkWithSeed(seed: number, run: () => Promise<void>): Promise<void> {
  try {
    await run()
  } catch (error) {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    throw new Error(`fixed fast-check seed ${seed}\n${detail}`, { cause: error })
  }
}

async function registerWorker(processId: string): Promise<void> {
  await runtime.repository.registerProcess(processId, "worker")
}

async function enqueueMessages(actorId: string, count: number): Promise<MessageRow[]> {
  const messages: MessageRow[] = []
  for (let index = 0; index < count; index += 1) {
    messages.push(
      await runtime.repository.enqueue({
        actorType: ACTOR_TYPE,
        actorId,
        operation: "step",
        deliveryMode: "async",
        arguments: { index },
      }),
    )
  }
  return messages
}

async function commitTurn(
  turn: ClaimedTurn,
  stateVersion: number,
  options: {
    state?: Record<string, JsonValue>
    intents?: ActorIntents
    broadcastProjection?: {
      observables: Record<string, JsonValue>
      invalidations: readonly string[]
    }
  } = {},
): Promise<void> {
  const sequence = Number(turn.message.sequence)
  const intents = options.intents ?? emptyIntents()
  const state = options.state ?? { completedSequence: sequence, completedBy: turn.processId }
  const result = { sequence }
  const before = await readFencedExitSnapshot(runtime, turn.instance.id)
  const outboundBefore = await readOutboundRows(intents)
  const claim = before.claims.find((candidate) => candidate.messageId === turn.message.id)
  if (!claim) throw new Error(`claim for message ${turn.message.id} is missing before commit`)
  await assertTurnExitPrecondition(turn)
  await runtime.repository.complete(turn, {
    state,
    stateVersion,
    result,
    ...(options.broadcastProjection === undefined
      ? {}
      : { broadcastProjection: options.broadcastProjection }),
    intents,
    executeCommitAction: async () => {},
  })
  const after = await readFencedExitSnapshot(runtime, turn.instance.id)
  const completion = after.messageCompletions.find(
    (candidate) => candidate.messageId === turn.message.id,
  )
  const outboundBeforeIds = new Set(outboundBefore.map((row) => String(row.id)))
  const outboundMessages = (await readOutboundRows(intents)).filter(
    (row) => !outboundBeforeIds.has(String(row.id)),
  )
  assertSchema(
    commitWritePostconditionSchema,
    {
      claim,
      expectedState: JSON.stringify(state),
      expectedStateVersion: stateVersion,
      expectedResult: JSON.stringify(result),
      stateBefore: before.state,
      stateAfter: after.state,
      stateVersionBefore: before.stateVersion,
      stateVersionAfter: after.stateVersion,
      stateRevisionBefore: before.stateRevision,
      stateRevisionAfter: after.stateRevision,
      completion,
      claimRemoved: !after.claims.some((candidate) => candidate.messageId === turn.message.id),
      effects: rowsAdded(before.effectRows, after.effectRows),
      reminders: rowsAdded(before.reminderRows, after.reminderRows),
      broadcasts: rowsAdded(before.broadcastRows, after.broadcastRows),
      outboundMessages,
      expectedCounts: {
        effects: intents.effects.length,
        reminders: intents.reminders.length,
        broadcasts: options.broadcastProjection === undefined ? 0 : 1,
        outboundMessages: intents.outboundMessages.length,
      },
    },
    "commit writes",
  )
}

async function releaseLease(lease: ActivationLease, requireCleared = true): Promise<void> {
  const before = await readActivationFence(runtime, lease.instanceId)
  assertSchema(
    leaseReleasePreconditionSchema,
    { lease, fence: before, hasClaim: false },
    "lease release precondition",
  )
  await runtime.repository.releaseActivation(lease)
  const after = await readActivationFence(runtime, lease.instanceId)
  assertSchema(activationReleasePostconditionSchema, { lease, before, after }, "activation release")
  if (requireCleared) {
    expect(after.activationOwnerId).toBeNull()
    expect(after.activationToken).toBeNull()
    expect(after.activationExpiresAtMilliseconds).toBeNull()
  }
}

async function finishTurn(turn: ClaimedTurn): Promise<void> {
  await commitTurn(turn, Number(turn.instance.state_version) + 1)
  await releaseLease(leaseOfTurn(turn))
  await readActivationInvariants(runtime)
}

function assertCommitPostcondition(
  claim: { messageId: string; sequence: number },
  outcome: CommitOutcome,
  before: FencedExitSnapshot,
  after: FencedExitSnapshot,
): void {
  assertSchema(
    commitPostconditionSchema,
    {
      claim: before.claims.find((candidate) => candidate.messageId === claim.messageId),
      outcome,
      stateBefore: before.state,
      stateAfter: after.state,
      stateVersionBefore: before.stateVersion,
      stateVersionAfter: after.stateVersion,
      stateRevisionBefore: before.stateRevision,
      stateRevisionAfter: after.stateRevision,
      claimRemoved: !after.claims.some((candidate) => candidate.messageId === claim.messageId),
      backInReady: after.readyMessages.some((candidate) => candidate.messageId === claim.messageId),
      terminal: after.messageCompletions.some(
        (candidate) =>
          candidate.messageId === claim.messageId && candidate.completedAtMilliseconds !== null,
      ),
    },
    `commit ${outcome}`,
  )
}

function fenceMatchesLease(fence: ActivationFence, lease: ActivationLease): boolean {
  return (
    fence.instanceId === lease.instanceId &&
    fence.activationOwnerId === lease.processId &&
    fence.activationToken === lease.activationToken &&
    fence.activationGeneration === lease.activationGeneration
  )
}

async function readClaimForMessage(
  instanceId: string,
  messageId: string,
): Promise<ActivationClaim> {
  const row = await runtime.settings.database.connection(async (connection) =>
    connection.get<ClaimRow>(
      `SELECT message_id, instance_id, sequence, process_id, activation_token,
        activation_generation, claimed_at_ms
       FROM ${runtime.repository.table("claimed_messages")}
       WHERE instance_id = ? AND message_id = ?`,
      [instanceId, messageId],
    ),
  )
  if (!row) throw new Error(`claim for message ${messageId} does not exist`)
  return toClaim(row)
}

async function assertTurnExitPrecondition(
  turn: ClaimedTurn,
  tolerateExpiredLease = false,
): Promise<void> {
  const fence = await readActivationFence(runtime, turn.instance.id)
  const claim = await readClaimForMessage(turn.instance.id, turn.message.id)
  assertSchema(
    turnExitPreconditionSchema,
    {
      lease: leaseOfTurn(turn),
      messageId: turn.message.id,
      claim,
      fence,
      nowMilliseconds: simulatedNow,
      tolerateExpiredLease,
    },
    "turn exit precondition",
  )
}

async function assertLeaseRenewalPrecondition(lease: ActivationLease): Promise<void> {
  const fence = await readActivationFence(runtime, lease.instanceId)
  assertSchema(
    leaseRenewalPreconditionSchema,
    { lease, fence, nowMilliseconds: simulatedNow },
    "lease renewal precondition",
  )
}

describe("activation lease fencing contract", () => {
  it("never runs two handlers for one instance at once and finishes in sequence order", async () => {
    await checkWithSeed(SEEDS.mutualExclusion, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 2, max: 4 }),
          fc.integer({ min: 2, max: 6 }),
          fc.array(
            fc.record({
              worker: fc.integer({ min: 0, max: 3 }),
              action: fc.constantFrom("claim", "finish"),
            }),
            { maxLength: 32 },
          ),
          async (workerCount, messageCount, steps) => {
            await runtime.repository.resetForTesting()
            const messages = await enqueueMessages("mutual-exclusion", messageCount)
            const instanceId = messages[0]!.instance_id
            const workerIds = Array.from({ length: workerCount }, (_, index) => `worker-${index}`)
            for (const workerId of workerIds) await registerWorker(workerId)
            const pending = new Map<number, { turn: ClaimedTurn; lease: ActivationLease }>()
            let activeHandlers = 0
            let maxActiveHandlers = 0
            let nextStateVersion = 1
            const startedSequences: number[] = []
            const finishedSequences: number[] = []

            const finish = async (
              workerIndex: number,
              inFlight: { turn: ClaimedTurn; lease: ActivationLease },
            ): Promise<void> => {
              await commitTurn(inFlight.turn, nextStateVersion)
              nextStateVersion += 1
              finishedSequences.push(Number(inFlight.turn.message.sequence))
              activeHandlers -= 1
              pending.delete(workerIndex)
              await releaseLease(inFlight.lease)
              await readActivationInvariants(runtime)
            }

            const start = (workerIndex: number, turn: ClaimedTurn): void => {
              if (activeHandlers !== 0 || pending.size !== 0) {
                throw new Error(
                  `handler for message ${turn.message.sequence} started while another handler was active`,
                )
              }
              activeHandlers += 1
              maxActiveHandlers = Math.max(maxActiveHandlers, activeHandlers)
              startedSequences.push(Number(turn.message.sequence))
              pending.set(workerIndex, { turn, lease: leaseOfTurn(turn) })
            }

            await readActivationInvariants(runtime)
            for (const step of steps) {
              const workerIndex = step.worker % workerCount
              if (step.action === "claim") {
                if (pending.has(workerIndex)) continue
                const turn = await runtime.repository.claim(workerIds[workerIndex]!, { instanceId })
                if (turn) start(workerIndex, turn)
                await readActivationInvariants(runtime)
              } else {
                const inFlight = pending.get(workerIndex)
                if (!inFlight) continue
                await finish(workerIndex, inFlight)
              }
            }

            for (const [workerIndex, inFlight] of [...pending.entries()].sort(
              ([left], [right]) => left - right,
            )) {
              await finish(workerIndex, inFlight)
            }

            for (;;) {
              const invariants = await readActivationInvariants(runtime)
              if (invariants.messages.every((message) => message.completedAtMilliseconds !== null))
                break
              const drainWorker = `worker-${finishedSequences.length % workerCount}`
              const turn = await runtime.repository.claim(drainWorker, { instanceId })
              expect(turn).toBeDefined()
              start(workerIds.indexOf(drainWorker), turn!)
              await finish(
                workerIds.indexOf(drainWorker),
                pending.get(workerIds.indexOf(drainWorker))!,
              )
            }

            expect(maxActiveHandlers).toBe(1)
            const expectedOrder = Array.from({ length: messageCount }, (_, index) => index + 1)
            expect(startedSequences).toEqual(expectedOrder)
            expect(finishedSequences).toEqual(expectedOrder)
          },
        ),
        { seed: SEEDS.mutualExclusion },
      )
    })
  }, 30_000)

  it("rejects every stale exit and leaves state, completion, effects, reminders and broadcasts unchanged", async () => {
    await checkWithSeed(SEEDS.staleExit, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.shuffledSubarray([...STALE_EXITS], {
            minLength: STALE_EXITS.length,
            maxLength: STALE_EXITS.length,
          }),
          fc.boolean(),
          fc.integer({ min: 0, max: 100 }),
          async (exitOrder, takeoverCommits, extraMilliseconds) => {
            await runtime.repository.resetForTesting()
            await registerWorker("worker-a")
            await registerWorker("worker-b")
            const [firstMessage] = await enqueueMessages("stale-exit", 2)
            const instanceId = firstMessage!.instance_id
            const staleTurn = await runtime.repository.claim("worker-a")
            expect(staleTurn).toBeDefined()
            const staleLease = leaseOfTurn(staleTurn!)
            await readActivationInvariants(runtime)

            advance(LEASE_DURATION_MILLISECONDS + extraMilliseconds)
            const takeoverTurn = await runtime.repository.claim("worker-b")
            expect(takeoverTurn).toBeDefined()
            expect(takeoverTurn!.message.id).toBe(staleTurn!.message.id)
            const takeoverLease = leaseOfTurn(takeoverTurn!)
            expect(takeoverLease.activationGeneration).toBe(staleLease.activationGeneration + 1n)
            await readActivationInvariants(runtime)

            if (takeoverCommits) {
              await commitTurn(takeoverTurn!, Number(takeoverTurn!.instance.state_version) + 1)
              await readActivationInvariants(runtime)
            }
            const before = await readFencedExitSnapshot(runtime, instanceId)
            const invariantsBefore = await readActivationInvariants(runtime)

            for (const exit of exitOrder) {
              await expectStaleExit(exit, staleTurn!, before)
              const invariantsAfter = await readActivationInvariants(runtime)
              expect(invariantsAfter).toEqual(invariantsBefore)
            }
            const after = await readFencedExitSnapshot(runtime, instanceId)
            assertSchema(staleExitPostconditionSchema, { before, after }, "stale exits")

            const fence = await readActivationFence(runtime, instanceId)
            expect(fence.activationOwnerId).toBe("worker-b")
            expect(fence.activationToken).toBe(takeoverLease.activationToken)
            expect(fence.activationGeneration).toBe(takeoverLease.activationGeneration)
          },
        ),
        { seed: SEEDS.staleExit },
      )
    })
  }, 30_000)

  it("never reuses or mixes tokens as generations increase across acquire, expire, takeover, release, stop and cleanup", async () => {
    await checkWithSeed(SEEDS.generationMonotonicity, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.record({
              kind: fc.constantFrom(
                "claim",
                "complete",
                "renew",
                "expire",
                "takeover",
                "release",
                "stop",
                "cleanup",
              ),
              worker: fc.integer({ min: 0, max: 1 }),
            }),
            { minLength: 8, maxLength: 24 },
          ),
          fc.integer({ min: 2, max: 5 }),
          async (operations, messageCount) => {
            await runtime.repository.resetForTesting()
            await registerWorker("worker-a")
            await registerWorker("worker-b")
            const messages = await enqueueMessages("generation-monotonicity", messageCount)
            const instanceId = messages[0]!.instance_id
            const tokenByGeneration = new Map<bigint, string>()
            let acquisitions = 0
            let nextStateVersion = 1

            const fenceBeforeInitial = await readActivationFence(runtime, instanceId)
            const initialTurn = await runtime.repository.claim("worker-a", { instanceId })
            expect(initialTurn).toBeDefined()
            acquisitions += 1
            const initialLease = leaseOfTurn(initialTurn!)
            const issuedTokens = new Set<string>([initialLease.activationToken])
            tokenByGeneration.set(initialLease.activationGeneration, initialLease.activationToken)
            assertSchema(
              freshClaimPreconditionSchema,
              {
                fence: fenceBeforeInitial,
                nowMilliseconds: initialTurn!.nowMilliseconds,
              },
              "initial claim precondition",
            )
            assertSchema(
              freshClaimPostconditionSchema,
              {
                before: fenceBeforeInitial,
                after: await readActivationFence(runtime, instanceId),
                lease: initialLease,
                leaseDurationMilliseconds: LEASE_DURATION_MILLISECONDS,
                claimedAtMilliseconds: initialTurn!.nowMilliseconds,
              },
              "initial claim",
            )
            await readActivationInvariants(runtime)

            let held: { turn: ClaimedTurn; lease: ActivationLease } | undefined = {
              turn: initialTurn!,
              lease: initialLease,
            }
            let lastLease: ActivationLease = initialLease

            const assertTokenMapping = async (): Promise<void> => {
              const fence = await readActivationFence(runtime, instanceId)
              if (fence.activationOwnerId !== null) {
                expect(tokenByGeneration.get(fence.activationGeneration)).toBe(
                  fence.activationToken,
                )
              }
              expect(fence.activationGeneration).toBeGreaterThanOrEqual(0n)
            }

            const runClaim = async (processId: string): Promise<void> => {
              const before = await readActivationFence(runtime, instanceId)
              const turn = await runtime.repository.claim(processId, { instanceId })
              const after = await readActivationFence(runtime, instanceId)
              if (turn) {
                acquisitions += 1
                const lease = leaseOfTurn(turn)
                assertSchema(
                  freshClaimPreconditionSchema,
                  { fence: before, nowMilliseconds: turn.nowMilliseconds },
                  "fresh claim precondition",
                )
                assertSchema(
                  freshClaimPostconditionSchema,
                  {
                    before,
                    after,
                    lease,
                    leaseDurationMilliseconds: LEASE_DURATION_MILLISECONDS,
                    claimedAtMilliseconds: turn.nowMilliseconds,
                  },
                  "fresh claim",
                )
                expect(tokenByGeneration.has(lease.activationGeneration)).toBe(false)
                expect(issuedTokens.has(lease.activationToken)).toBe(false)
                issuedTokens.add(lease.activationToken)
                tokenByGeneration.set(lease.activationGeneration, lease.activationToken)
                held = { turn, lease }
                lastLease = lease
              } else {
                expect(after).toEqual(before)
                expect(after.activationGeneration).toBe(before.activationGeneration)
              }
              await assertTokenMapping()
              await readActivationInvariants(runtime)
            }

            for (const [operationIndex, operation] of operations.entries()) {
              const workerId = operation.worker === 0 ? "worker-a" : "worker-b"
              switch (operation.kind) {
                case "claim":
                case "takeover":
                  await runClaim(workerId)
                  break
                case "complete": {
                  if (!held) break
                  const inFlight = held
                  const beforeSnapshot = await readFencedExitSnapshot(runtime, instanceId)
                  const beforeFence = beforeSnapshot.fence
                  const matchingClaim = beforeSnapshot.claims.find(
                    (candidate) =>
                      candidate.messageId === inFlight.turn.message.id &&
                      candidate.processId === inFlight.lease.processId &&
                      candidate.activationToken === inFlight.lease.activationToken &&
                      candidate.activationGeneration === inFlight.lease.activationGeneration,
                  )
                  const live =
                    fenceMatchesLease(beforeFence, inFlight.lease) &&
                    beforeFence.activationExpiresAtMilliseconds !== null &&
                    beforeFence.activationExpiresAtMilliseconds > simulatedNow &&
                    matchingClaim !== undefined
                  if (live) {
                    await commitTurn(inFlight.turn, nextStateVersion)
                    nextStateVersion += 1
                    const afterSnapshot = await readFencedExitSnapshot(runtime, instanceId)
                    assertCommitPostcondition(
                      matchingClaim!,
                      "complete",
                      beforeSnapshot,
                      afterSnapshot,
                    )
                    const lease = inFlight.lease
                    held = undefined
                    await releaseLease(lease)
                  } else {
                    const staleLease = inFlight.lease
                    let staleCommitActionCalls = 0
                    await expect(
                      runtime.repository.complete(inFlight.turn, {
                        state: { stale: true },
                        stateVersion: nextStateVersion,
                        result: { stale: true },
                        broadcastProjection: {
                          observables: { stale: true },
                          invalidations: ["contract"],
                        },
                        intents: staleIntents(simulatedNow),
                        executeCommitAction: async () => {
                          staleCommitActionCalls += 1
                        },
                      }),
                    ).rejects.toBeInstanceOf(LostActivation)
                    expect(staleCommitActionCalls).toBe(0)
                    const afterSnapshot = await readFencedExitSnapshot(runtime, instanceId)
                    assertSchema(
                      staleExitPostconditionSchema,
                      { before: beforeSnapshot, after: afterSnapshot },
                      "stale completion",
                    )
                    lastLease = staleLease
                  }
                  await assertTokenMapping()
                  await readActivationInvariants(runtime)
                  break
                }
                case "renew": {
                  if (!held) break
                  const lease = held.lease
                  const before = await readActivationFence(runtime, instanceId)
                  const live =
                    fenceMatchesLease(before, lease) &&
                    before.activationExpiresAtMilliseconds !== null &&
                    before.activationExpiresAtMilliseconds > simulatedNow
                  if (live) {
                    await assertLeaseRenewalPrecondition(lease)
                    if (operationIndex % 2 === 0) {
                      await runtime.repository.renewActivation(lease)
                    } else {
                      await assertTurnExitPrecondition(held.turn)
                      await runtime.repository.renewTurn(held.turn)
                    }
                    const after = await readActivationFence(runtime, instanceId)
                    assertSchema(
                      renewalPostconditionSchema,
                      {
                        lease,
                        before,
                        after,
                        renewedAtMilliseconds: simulatedNow,
                        leaseDurationMilliseconds: LEASE_DURATION_MILLISECONDS,
                      },
                      "renewal",
                    )
                    expect(after).toEqual(before)
                  } else {
                    await expect(runtime.repository.renewTurn(held.turn)).rejects.toBeInstanceOf(
                      LostActivation,
                    )
                    expect(await readActivationFence(runtime, instanceId)).toEqual(before)
                  }
                  await assertTokenMapping()
                  await readActivationInvariants(runtime)
                  break
                }
                case "expire":
                  advance(LEASE_DURATION_MILLISECONDS + 1 + operation.worker * 37)
                  await assertTokenMapping()
                  await readActivationInvariants(runtime)
                  break
                case "release": {
                  const lease = held?.lease ?? lastLease
                  const before = await readActivationFence(runtime, instanceId)
                  await runtime.repository.releaseActivation(lease)
                  const after = await readActivationFence(runtime, instanceId)
                  assertSchema(
                    activationReleasePostconditionSchema,
                    { lease, before, after },
                    "activation release",
                  )
                  if (after.activationOwnerId === null) held = undefined
                  await assertTokenMapping()
                  await readActivationInvariants(runtime)
                  break
                }
                case "stop": {
                  const before = await readActivationFence(runtime, instanceId)
                  await runtime.repository.stopProcess(workerId)
                  const after = await readActivationFence(runtime, instanceId)
                  expect(after.activationGeneration).toBe(before.activationGeneration)
                  if (held && after.activationOwnerId === null) held = undefined
                  await assertTokenMapping()
                  await readActivationInvariants(runtime)
                  break
                }
                case "cleanup": {
                  const cleanupWorker = `cleanup-${operationIndex}`
                  await runtime.repository.registerProcess(cleanupWorker, "worker")
                  const before = await readActivationFence(runtime, instanceId)
                  advance(PROCESS_ALIVE_THRESHOLD_MILLISECONDS + 1)
                  await runtime.repository.heartbeatProcess("worker-a")
                  await runtime.repository.heartbeatProcess("worker-b")
                  await runtime.repository.cleanupStaleProcesses()
                  const after = await readActivationFence(runtime, instanceId)
                  expect(after).toEqual(before)
                  await assertTokenMapping()
                  await readActivationInvariants(runtime)
                  break
                }
                default:
                  throw new Error(`unknown generation operation ${String(operation.kind)}`)
              }
            }

            const finalFence = await readActivationFence(runtime, instanceId)
            expect(finalFence.activationGeneration).toBe(BigInt(acquisitions))
            await readActivationInvariants(runtime)
          },
        ),
        { seed: SEEDS.generationMonotonicity },
      )
    })
  }, 30_000)

  it("completes every message exactly once after a crash at each of the four points", async () => {
    await checkWithSeed(SEEDS.crashPoints, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom("after-claim", "during-handler", "after-commit", "before-release"),
          fc.integer({ min: 1, max: 5 }),
          fc.integer({ min: 0, max: 100 }),
          async (crashPoint, messageCount, extraMilliseconds) => {
            await runtime.repository.resetForTesting()
            await registerWorker("worker-a")
            await registerWorker("worker-b")
            await registerWorker("worker-drain")
            const messages = await enqueueMessages("crash-points", messageCount)
            const instanceId = messages[0]!.instance_id
            await readActivationInvariants(runtime)

            if (crashPoint === "after-claim" || crashPoint === "during-handler") {
              const crashedTurn = await runtime.repository.claim("worker-a", { instanceId })
              expect(crashedTurn).toBeDefined()
              const crashedLease = leaseOfTurn(crashedTurn!)
              await readActivationInvariants(runtime)
              if (crashPoint === "during-handler") {
                advance(LEASE_DURATION_MILLISECONDS / 4)
                const beforeRenew = await readActivationFence(runtime, instanceId)
                await assertTurnExitPrecondition(crashedTurn!)
                await assertLeaseRenewalPrecondition(crashedLease)
                await runtime.repository.renewTurn(crashedTurn!)
                const afterRenew = await readActivationFence(runtime, instanceId)
                assertSchema(
                  renewalPostconditionSchema,
                  {
                    lease: crashedLease,
                    before: beforeRenew,
                    after: afterRenew,
                    renewedAtMilliseconds: simulatedNow,
                    leaseDurationMilliseconds: LEASE_DURATION_MILLISECONDS,
                  },
                  "renewal before crash",
                )
                await readActivationInvariants(runtime)
              }
              advance(LEASE_DURATION_MILLISECONDS + extraMilliseconds)
              const beforeTakeover = await readActivationFence(runtime, instanceId)
              const takeoverTurn = await runtime.repository.claim("worker-b", { instanceId })
              expect(takeoverTurn).toBeDefined()
              expect(takeoverTurn!.message.id).toBe(crashedTurn!.message.id)
              const takeoverLease = leaseOfTurn(takeoverTurn!)
              expect(takeoverLease.activationGeneration).toBe(
                crashedLease.activationGeneration + 1n,
              )
              assertSchema(
                freshClaimPreconditionSchema,
                { fence: beforeTakeover, nowMilliseconds: takeoverTurn!.nowMilliseconds },
                "takeover claim precondition",
              )
              assertSchema(
                freshClaimPostconditionSchema,
                {
                  before: beforeTakeover,
                  after: await readActivationFence(runtime, instanceId),
                  lease: takeoverLease,
                  leaseDurationMilliseconds: LEASE_DURATION_MILLISECONDS,
                  claimedAtMilliseconds: takeoverTurn!.nowMilliseconds,
                },
                "takeover claim",
              )
              await readActivationInvariants(runtime)
              let staleCommitActionCalls = 0
              const staleOperation =
                crashPoint === "after-claim"
                  ? runtime.repository.renewTurn(crashedTurn!)
                  : runtime.repository.complete(crashedTurn!, {
                      state: { stale: true },
                      stateVersion: 999,
                      result: { stale: true },
                      intents: emptyIntents(),
                      executeCommitAction: async () => {
                        staleCommitActionCalls += 1
                      },
                    })
              await expect(staleOperation).rejects.toBeInstanceOf(LostActivation)
              expect(staleCommitActionCalls).toBe(0)
              await readActivationInvariants(runtime)
              await finishTurn(takeoverTurn!)
            } else if (crashPoint === "after-commit") {
              const crashedTurn = await runtime.repository.claim("worker-a", { instanceId })
              expect(crashedTurn).toBeDefined()
              const before = await readFencedExitSnapshot(runtime, instanceId)
              await commitTurn(crashedTurn!, Number(crashedTurn!.instance.state_version) + 1, {
                intents: sideEffectIntents(simulatedNow),
                broadcastProjection: {
                  observables: { stale: true },
                  invalidations: ["contract"],
                },
              })
              const after = await readFencedExitSnapshot(runtime, instanceId)
              const claim = before.claims.find(
                (candidate) => candidate.messageId === crashedTurn!.message.id,
              )
              expect(claim).toBeDefined()
              assertCommitPostcondition(claim!, "complete", before, after)
              await readActivationInvariants(runtime)
              advance(LEASE_DURATION_MILLISECONDS + extraMilliseconds)
              const nextTurn = await runtime.repository.claim("worker-b", { instanceId })
              if (messageCount === 1) {
                expect(nextTurn).toBeUndefined()
                await releaseLease(leaseOfTurn(crashedTurn!))
              } else {
                expect(nextTurn).toBeDefined()
                expect(nextTurn!.message.id).not.toBe(crashedTurn!.message.id)
                await finishTurn(nextTurn!)
              }
            } else {
              const firstTurn = await runtime.repository.claim("worker-a", { instanceId })
              expect(firstTurn).toBeDefined()
              const activationLease = leaseOfTurn(firstTurn!)
              await commitTurn(firstTurn!, Number(firstTurn!.instance.state_version) + 1)
              await readActivationInvariants(runtime)
              if (messageCount >= 2) {
                const secondTurn = await runtime.repository.claim("worker-a", {
                  instanceId,
                  activation: activationLease,
                })
                expect(secondTurn).toBeDefined()
                expect(Number(secondTurn!.message.sequence)).toBe(2)
                expect(secondTurn!.activationGeneration).toBe(firstTurn!.activationGeneration)
                expect(secondTurn!.activationToken).toBe(firstTurn!.activationToken)
                await commitTurn(secondTurn!, Number(secondTurn!.instance.state_version) + 1)
                await readActivationInvariants(runtime)
              }
              const heldFence = await readActivationFence(runtime, instanceId)
              expect(heldFence.activationOwnerId).toBe("worker-a")
              advance(LEASE_DURATION_MILLISECONDS + extraMilliseconds)
              const nextTurn = await runtime.repository.claim("worker-b", { instanceId })
              if (nextTurn) {
                expect(Number(nextTurn.message.sequence)).toBeGreaterThanOrEqual(
                  messageCount >= 2 ? 3 : 2,
                )
                await finishTurn(nextTurn)
              } else {
                await releaseLease(activationLease)
              }
            }

            for (;;) {
              const invariants = await readActivationInvariants(runtime)
              if (
                invariants.messages.every((message) => message.completedAtMilliseconds !== null)
              ) {
                break
              }
              const turn = await runtime.repository.claim("worker-drain", { instanceId })
              expect(turn).toBeDefined()
              await finishTurn(turn!)
            }

            const finalInvariants = await readActivationInvariants(runtime)
            expect(finalInvariants.claims).toEqual([])
            expect(finalInvariants.readyMessages).toEqual([])
            expect(finalInvariants.messages).toHaveLength(messageCount)
            for (const message of finalInvariants.messages) {
              expect(message.completedAtMilliseconds).not.toBeNull()
              expect(message.deadLettered).toBe(false)
            }
            const finalSnapshot = await readFencedExitSnapshot(runtime, instanceId)
            expect(finalSnapshot.fence.activationOwnerId).toBeNull()
            expect(finalSnapshot.stateRevision).toBe(messageCount)
            for (const completion of finalSnapshot.messageCompletions) {
              expect(completion.completedAtMilliseconds).not.toBeNull()
              expect(completion.rejection).toBeNull()
              expect(completion.error).toBeNull()
              expect(JSON.parse(completion.result ?? "null")).toEqual({
                sequence: completion.sequence,
              })
            }
          },
        ),
        { seed: SEEDS.crashPoints },
      )
    })
  }, 30_000)

  it("finishes handlers in ascending sequence order per instance across completes, rejections, dead letters and retries", async () => {
    const OUTCOMES = ["complete", "reject", "dead", "retry-complete", "retry-reject"] as const
    await checkWithSeed(SEEDS.sequenceOrder, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.constantFrom(...OUTCOMES), { minLength: 1, maxLength: 4 }),
          fc.array(fc.constantFrom(...OUTCOMES), { minLength: 1, maxLength: 4 }),
          fc.array(fc.integer({ min: 0, max: 1 }), { minLength: 40, maxLength: 40 }),
          async (planA, planB, choices) => {
            await runtime.repository.resetForTesting()
            await registerWorker("sequence-worker-0")
            await registerWorker("sequence-worker-1")
            const messagesA = await enqueueMessages("sequence-a", planA.length)
            const messagesB = await enqueueMessages("sequence-b", planB.length)
            const instances = [
              { actorId: "sequence-a", instanceId: messagesA[0]!.instance_id, plan: planA },
              { actorId: "sequence-b", instanceId: messagesB[0]!.instance_id, plan: planB },
            ] as const
            const progress = instances.map(() => ({ index: 0, attempts: 0 }))
            const terminalSequences: number[][] = [[], []]
            const finishedSequences: number[][] = [[], []]
            const claimedSequences: number[][] = [[], []]

            const allTerminal = (): boolean =>
              instances.every((instance, index) => progress[index]!.index >= instance.plan.length)

            for (let step = 0; step < choices.length && !allTerminal(); step += 1) {
              let chosen = choices[step]!
              if (progress[chosen]!.index >= instances[chosen]!.plan.length) chosen = 1 - chosen
              if (progress[chosen]!.index >= instances[chosen]!.plan.length) break
              const instance = instances[chosen]!
              const state = progress[chosen]!
              const expectedSequence = state.index + 1
              const expectedMessage = (chosen === 0 ? messagesA : messagesB)[state.index]!
              const turn = await runtime.repository.claim(`sequence-worker-${chosen}`, {
                instanceId: instance.instanceId,
              })
              expect(turn).toBeDefined()
              expect(Number(turn!.message.sequence)).toBe(expectedSequence)
              expect(turn!.message.id).toBe(expectedMessage.id)
              claimedSequences[chosen]!.push(Number(turn!.message.sequence))
              const lease = leaseOfTurn(turn!)
              await assertTurnExitPrecondition(turn!)
              const outcome = instance.plan[state.index]!
              const attempt = state.attempts + 1
              const retries = outcome === "retry-complete" || outcome === "retry-reject"
              if (retries && attempt === 1) {
                const before = await readFencedExitSnapshot(runtime, instance.instanceId)
                const claim = before.claims.find(
                  (candidate) => candidate.messageId === turn!.message.id,
                )
                expect(claim).toBeDefined()
                expect(
                  await runtime.repository.fail(turn!, {
                    error: new Error("retrying"),
                    retryable: true,
                  }),
                ).toBe("retrying")
                const after = await readFencedExitSnapshot(runtime, instance.instanceId)
                assertCommitPostcondition(claim!, "retry", before, after)
                state.attempts = 1
                finishedSequences[chosen]!.push(Number(turn!.message.sequence))
                await releaseLease(lease)
                await readActivationInvariants(runtime)
                continue
              }
              if (outcome === "complete" || outcome === "retry-complete") {
                const before = await readFencedExitSnapshot(runtime, instance.instanceId)
                await commitTurn(turn!, Number(turn!.instance.state_version) + 1)
                const after = await readFencedExitSnapshot(runtime, instance.instanceId)
                const claim = before.claims.find(
                  (candidate) => candidate.messageId === turn!.message.id,
                )
                expect(claim).toBeDefined()
                assertCommitPostcondition(claim!, "complete", before, after)
              } else if (outcome === "reject" || outcome === "retry-reject") {
                const before = await readFencedExitSnapshot(runtime, instance.instanceId)
                await runtime.repository.reject(turn!, {
                  code: "rejected",
                  message: "rejected by contract test",
                  details: { sequence: expectedSequence },
                })
                const after = await readFencedExitSnapshot(runtime, instance.instanceId)
                const claim = before.claims.find(
                  (candidate) => candidate.messageId === turn!.message.id,
                )
                expect(claim).toBeDefined()
                assertCommitPostcondition(claim!, "reject", before, after)
              } else {
                const before = await readFencedExitSnapshot(runtime, instance.instanceId)
                expect(
                  await runtime.repository.fail(turn!, {
                    error: new Error("dead"),
                    retryable: false,
                  }),
                ).toBe("dead")
                const after = await readFencedExitSnapshot(runtime, instance.instanceId)
                const claim = before.claims.find(
                  (candidate) => candidate.messageId === turn!.message.id,
                )
                expect(claim).toBeDefined()
                assertCommitPostcondition(claim!, "dead", before, after)
                const deadLetters = await runtime.repository.listDeadLetters()
                expect(deadLetters.map((row) => row.message_id)).toContain(turn!.message.id)
              }
              terminalSequences[chosen]!.push(Number(turn!.message.sequence))
              finishedSequences[chosen]!.push(Number(turn!.message.sequence))
              state.index += 1
              state.attempts = 0
              await releaseLease(lease)
              await readActivationInvariants(runtime)
            }

            expect(allTerminal()).toBe(true)
            for (const index of [0, 1] as const) {
              const expected = Array.from(
                { length: instances[index]!.plan.length },
                (_, sequenceIndex) => sequenceIndex + 1,
              )
              expect(terminalSequences[index]).toEqual(expected)
              expect(claimedSequences[index]).toEqual(
                [...claimedSequences[index]!].sort((a, b) => a - b),
              )
              expect(finishedSequences[index]).toEqual(
                [...finishedSequences[index]!].sort((a, b) => a - b),
              )
              expect(new Set(finishedSequences[index]).size).toBe(instances[index]!.plan.length)
            }
            const finalSnapshotA = await readFencedExitSnapshot(runtime, instances[0].instanceId)
            expect(finalSnapshotA.readyMessages).toEqual([])
            expect(finalSnapshotA.claims).toEqual([])
            const finalSnapshotB = await readFencedExitSnapshot(runtime, instances[1].instanceId)
            expect(finalSnapshotB.readyMessages).toEqual([])
            expect(finalSnapshotB.claims).toEqual([])
            expect(finalSnapshotB.fence.activationGeneration).toBeGreaterThan(0n)
          },
        ),
        { seed: SEEDS.sequenceOrder },
      )
    })
  }, 30_000)

  it("keeps different instances independent while one holds a live activation", async () => {
    await checkWithSeed(SEEDS.independence, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: 4 }),
          fc.integer({ min: 0, max: 900 }),
          async (bMessageCount, extraMilliseconds) => {
            await runtime.repository.resetForTesting()
            await registerWorker("worker-a")
            await registerWorker("worker-b")
            const aMessages = await enqueueMessages("independent-a", 1)
            const bMessages = await enqueueMessages("independent-b", bMessageCount)
            const aInstanceId = aMessages[0]!.instance_id
            const bInstanceId = bMessages[0]!.instance_id

            const aTurn = await runtime.repository.claim("worker-a", { instanceId: aInstanceId })
            expect(aTurn).toBeDefined()
            const aLease = leaseOfTurn(aTurn!)
            const aSnapshot = await readFencedExitSnapshot(runtime, aInstanceId)
            expect(fenceMatchesLease(aSnapshot.fence, aLease)).toBe(true)
            await assertTurnExitPrecondition(aTurn!)

            let bStateVersion = 1
            for (;;) {
              const bTurn = await runtime.repository.claim("worker-b", {
                instanceId: bInstanceId,
              })
              if (!bTurn) break
              await assertTurnExitPrecondition(bTurn)
              await commitTurn(bTurn, bStateVersion)
              bStateVersion += 1
              await releaseLease(leaseOfTurn(bTurn))
              expect(await readFencedExitSnapshot(runtime, aInstanceId)).toEqual(aSnapshot)
              await readActivationInvariants(runtime)
            }

            const bSnapshot = await readFencedExitSnapshot(runtime, bInstanceId)
            expect(bSnapshot.claims).toEqual([])
            expect(bSnapshot.readyMessages).toEqual([])
            expect(bSnapshot.messageCompletions).toHaveLength(bMessageCount)
            expect(
              bSnapshot.messageCompletions.every((row) => row.completedAtMilliseconds !== null),
            ).toBe(true)

            advance(extraMilliseconds)
            expect(await readFencedExitSnapshot(runtime, aInstanceId)).toEqual(aSnapshot)
            expect(
              freshClaimPreconditionSchema.safeParse({
                fence: aSnapshot.fence,
                nowMilliseconds: simulatedNow,
              }).success,
            ).toBe(false)

            await finishTurn(aTurn!)
            expect(await readFencedExitSnapshot(runtime, bInstanceId)).toEqual(bSnapshot)
            await readActivationInvariants(runtime)
          },
        ),
        { seed: SEEDS.independence },
      )
    })
  }, 30_000)

  it("recovers an expired turn's message back to ready exactly once and completes it after the takeover", async () => {
    await checkWithSeed(SEEDS.lostTurnRecovery, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: 4 }),
          fc.integer({ min: 1, max: 3 }),
          fc.boolean(),
          fc.integer({ min: 0, max: 100 }),
          async (firstCount, secondCount, renewBeforeCrash, extraMilliseconds) => {
            await runtime.repository.resetForTesting()
            await registerWorker("worker-a")
            await registerWorker("worker-b")
            await registerWorker("worker-c")
            await registerWorker("worker-drain")
            const firstMessages = await enqueueMessages("recovery-first", firstCount)
            const secondMessages = await enqueueMessages("recovery-second", secondCount)
            const firstInstanceId = firstMessages[0]!.instance_id
            const secondInstanceId = secondMessages[0]!.instance_id
            await readActivationInvariants(runtime)

            const crashedTurn = await runtime.repository.claim("worker-a", {
              instanceId: firstInstanceId,
            })
            expect(crashedTurn).toBeDefined()
            const crashedLease = leaseOfTurn(crashedTurn!)
            if (renewBeforeCrash) {
              advance(LEASE_DURATION_MILLISECONDS / 5)
              await assertTurnExitPrecondition(crashedTurn!)
              await assertLeaseRenewalPrecondition(crashedLease)
              await runtime.repository.renewTurn(crashedTurn!)
            }
            await readActivationInvariants(runtime)
            advance(LEASE_DURATION_MILLISECONDS + extraMilliseconds)

            const beforeRecovery = await readFencedExitSnapshot(runtime, firstInstanceId)
            expect(beforeRecovery.claims.map((claim) => claim.messageId)).toEqual([
              crashedTurn!.message.id,
            ])
            expect(beforeRecovery.readyMessages).toEqual(
              firstMessages.slice(1).map((message) => ({
                messageId: message.id,
                sequence: Number(message.sequence),
              })),
            )

            // Claiming on the second instance runs expired-claim recovery for
            // every instance before it takes the second instance's first message.
            const secondTurn = await runtime.repository.claim("worker-b", {
              instanceId: secondInstanceId,
            })
            expect(secondTurn).toBeDefined()
            await readActivationInvariants(runtime)

            const afterRecovery = await readFencedExitSnapshot(runtime, firstInstanceId)
            expect(afterRecovery.claims).toEqual([])
            const expectedReadyAfterRecovery = firstMessages.map((message) => ({
              messageId: message.id,
              sequence: Number(message.sequence),
            }))
            expect(afterRecovery.readyMessages).toEqual(expectedReadyAfterRecovery)
            expect(
              afterRecovery.readyMessages.filter(
                (ready) => ready.messageId === crashedTurn!.message.id,
              ),
            ).toHaveLength(1)
            expect(afterRecovery.fence.activationOwnerId).toBeNull()
            expect(afterRecovery.fence.activationGeneration).toBe(crashedLease.activationGeneration)
            expect(afterRecovery.messageCompletions[0]!.completedAtMilliseconds).toBeNull()

            await expect(runtime.repository.renewTurn(crashedTurn!)).rejects.toBeInstanceOf(
              LostActivation,
            )
            await readActivationInvariants(runtime)

            const takeoverTurn = await runtime.repository.claim("worker-c", {
              instanceId: firstInstanceId,
            })
            expect(takeoverTurn).toBeDefined()
            expect(takeoverTurn!.message.id).toBe(crashedTurn!.message.id)
            expect(Number(takeoverTurn!.message.attempt_count)).toBe(2)
            const takeoverLease = leaseOfTurn(takeoverTurn!)
            expect(takeoverLease.activationGeneration).toBe(crashedLease.activationGeneration + 1n)
            const afterTakeover = await readActivationFence(runtime, firstInstanceId)
            assertSchema(
              freshClaimPreconditionSchema,
              { fence: afterRecovery.fence, nowMilliseconds: takeoverTurn!.nowMilliseconds },
              "recovery takeover claim precondition",
            )
            assertSchema(
              freshClaimPostconditionSchema,
              {
                before: afterRecovery.fence,
                after: afterTakeover,
                lease: takeoverLease,
                leaseDurationMilliseconds: LEASE_DURATION_MILLISECONDS,
                claimedAtMilliseconds: takeoverTurn!.nowMilliseconds,
              },
              "recovery takeover claim",
            )
            await readActivationInvariants(runtime)

            await finishTurn(secondTurn!)
            await finishTurn(takeoverTurn!)

            for (;;) {
              const invariants = await readActivationInvariants(runtime)
              if (
                invariants.messages.every((message) => message.completedAtMilliseconds !== null)
              ) {
                break
              }
              const turn = await runtime.repository.claim("worker-drain")
              expect(turn).toBeDefined()
              await finishTurn(turn!)
            }

            const finalInvariants = await readActivationInvariants(runtime)
            expect(finalInvariants.readyMessages).toEqual([])
            expect(finalInvariants.claims).toEqual([])
            expect(finalInvariants.messages).toHaveLength(firstCount + secondCount)
            for (const message of finalInvariants.messages) {
              expect(message.completedAtMilliseconds).not.toBeNull()
              expect(message.deadLettered).toBe(false)
            }
            const finalFirst = await readFencedExitSnapshot(runtime, firstInstanceId)
            expect(finalFirst.stateRevision).toBe(firstCount)
            expect(finalFirst.fence.activationOwnerId).toBeNull()
            const finalSecond = await readFencedExitSnapshot(runtime, secondInstanceId)
            expect(finalSecond.stateRevision).toBe(secondCount)
            expect(finalSecond.fence.activationOwnerId).toBeNull()
          },
        ),
        { seed: SEEDS.lostTurnRecovery },
      )
    })
  }, 30_000)

  it("restores a failed turn setup's message to ready and clears its lease", async () => {
    for (const expireLease of [false, true]) {
      await runtime.repository.resetForTesting()
      await registerWorker("worker-a")
      await registerWorker("worker-b")
      const messages = await enqueueMessages(
        expireLease ? "failed-setup-expired" : "failed-setup-live",
        1,
      )
      const instanceId = messages[0]!.instance_id
      const turn = await runtime.repository.claim("worker-a", { instanceId })
      expect(turn).toBeDefined()
      const lease = leaseOfTurn(turn!)
      if (expireLease) advance(LEASE_DURATION_MILLISECONDS + 1)

      await assertTurnExitPrecondition(turn!, expireLease)
      await runtime.repository.releaseFailedTurnSetup(turn!)

      const after = await readFencedExitSnapshot(runtime, instanceId)
      expect(after.claims).toEqual([])
      expect(after.readyMessages.map((row) => row.messageId)).toEqual([turn!.message.id])
      expect(after.fence.activationOwnerId).toBeNull()
      expect(after.fence.activationToken).toBeNull()
      expect(after.fence.activationGeneration).toBe(lease.activationGeneration)
      await readActivationInvariants(runtime)

      const recovered = await runtime.repository.claim("worker-b", { instanceId })
      expect(recovered).toBeDefined()
      expect(recovered!.message.id).toBe(turn!.message.id)
      await finishTurn(recovered!)
      const finalSnapshot = await readFencedExitSnapshot(runtime, instanceId)
      expect(finalSnapshot.readyMessages).toEqual([])
      expect(finalSnapshot.claims).toEqual([])
      expect(finalSnapshot.messageCompletions).toHaveLength(1)
      await readActivationInvariants(runtime)
    }
  })

  it("persists broadcasts and outbound messages in a completion transaction", async () => {
    await runtime.repository.resetForTesting()
    await registerWorker("worker-a")
    await registerWorker("worker-b")
    const messages = await enqueueMessages("outbound-source", 1)
    const turn = await runtime.repository.claim("worker-a", {
      instanceId: messages[0]!.instance_id,
    })
    expect(turn).toBeDefined()
    const intents: ActorIntents = {
      ...emptyIntents(),
      effects: [{ name: "contract-effect", arguments: { source: true } }],
      reminders: [
        {
          name: "contract-reminder",
          operation: "contract-reminder",
          atMilliseconds: simulatedNow + 60_000,
          arguments: { source: true },
          missedPolicy: "latest",
        },
      ],
      outboundMessages: [
        {
          actorType: ACTOR_TYPE,
          actorId: "contract-outbound-target",
          operation: "step",
          arguments: { source: true },
        },
      ],
    }
    await commitTurn(turn!, 2, {
      intents,
      broadcastProjection: {
        observables: { completedSequence: Number(turn!.message.sequence) },
        invalidations: ["contract-outbound"],
      },
    })
    const outbound = await readOutboundRows(intents)
    expect(outbound).toHaveLength(1)
    expect(outbound[0]!.actor_id).toBe("contract-outbound-target")
    expect(outbound[0]!.operation).toBe("step")
    const sourceSnapshot = await readFencedExitSnapshot(runtime, turn!.instance.id)
    const broadcasts = parseRows(sourceSnapshot.broadcastRows)
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]!.message_id).toBe(turn!.message.id)
    expect(Number(broadcasts[0]!.state_revision)).toBe(Number(turn!.message.sequence))
    await releaseLease(leaseOfTurn(turn!))

    const outboundInstanceId = String(outbound[0]!.instance_id)
    for (;;) {
      const outboundTurn = await runtime.repository.claim("worker-b", {
        instanceId: outboundInstanceId,
      })
      if (!outboundTurn) break
      await finishTurn(outboundTurn)
    }
    const invariants = await readActivationInvariants(runtime)
    expect(invariants.readyMessages).toEqual([])
    expect(invariants.claims).toEqual([])
    expect(invariants.messages.every((message) => message.completedAtMilliseconds !== null)).toBe(
      true,
    )
  })

  it("rejects contract states that break fencing or lose message accounting", () => {
    const syntheticFence = {
      instanceId: "instance-1",
      activationOwnerId: "worker-1",
      activationToken: "token-1",
      activationExpiresAtMilliseconds: 1_000,
      activationGeneration: 1n,
    }
    const syntheticClaim = {
      messageId: "message-1",
      instanceId: "instance-1",
      sequence: 1,
      processId: "worker-1",
      activationToken: "token-1",
      activationGeneration: 1n,
      claimedAtMilliseconds: 100,
    }
    const syntheticMessages = [
      {
        messageId: "message-1",
        instanceId: "instance-1",
        sequence: 1,
        completedAtMilliseconds: null,
        deadLettered: false,
      },
    ]

    const syntheticLease = {
      instanceId: "instance-1",
      processId: "worker-1",
      activationToken: "token-1",
      activationGeneration: 1n,
    }
    expect(
      turnExitPreconditionSchema.safeParse({
        lease: syntheticLease,
        messageId: "message-1",
        claim: syntheticClaim,
        fence: syntheticFence,
        nowMilliseconds: 999,
      }).success,
    ).toBe(true)
    expect(
      turnExitPreconditionSchema.safeParse({
        lease: syntheticLease,
        messageId: "message-1",
        claim: syntheticClaim,
        fence: syntheticFence,
        nowMilliseconds: 1_000,
      }).success,
    ).toBe(false)
    expect(
      turnExitPreconditionSchema.safeParse({
        lease: syntheticLease,
        messageId: "message-1",
        claim: syntheticClaim,
        fence: syntheticFence,
        nowMilliseconds: 1_000,
        tolerateExpiredLease: true,
      }).success,
    ).toBe(true)
    expect(
      leaseRenewalPreconditionSchema.safeParse({
        lease: syntheticLease,
        fence: syntheticFence,
        nowMilliseconds: 500,
      }).success,
    ).toBe(true)
    expect(
      leaseRenewalPreconditionSchema.safeParse({
        lease: syntheticLease,
        fence: syntheticFence,
        nowMilliseconds: 1_000,
      }).success,
    ).toBe(false)
    expect(
      leaseReleasePreconditionSchema.safeParse({
        lease: syntheticLease,
        fence: syntheticFence,
        hasClaim: false,
      }).success,
    ).toBe(true)
    expect(
      leaseReleasePreconditionSchema.safeParse({
        lease: syntheticLease,
        fence: syntheticFence,
        hasClaim: true,
      }).success,
    ).toBe(false)
    expect(
      freshClaimPostconditionSchema.safeParse({
        before: syntheticFence,
        after: { ...syntheticFence, activationGeneration: 3n },
        lease: {
          instanceId: "instance-1",
          processId: "worker-1",
          activationToken: "token-2",
          activationGeneration: 3n,
        },
        leaseDurationMilliseconds: 1_000,
        claimedAtMilliseconds: 1_000,
      }).success,
    ).toBe(false)
    expect(
      turnExitPreconditionSchema.safeParse({
        lease: {
          instanceId: "instance-1",
          processId: "worker-1",
          activationToken: "token-1",
          activationGeneration: 1n,
        },
        messageId: "message-1",
        claim: syntheticClaim,
        fence: syntheticFence,
        nowMilliseconds: 1_000,
      }).success,
    ).toBe(false)
    expect(
      activationReleasePostconditionSchema.safeParse({
        lease: {
          instanceId: "instance-1",
          processId: "worker-2",
          activationToken: "token-2",
          activationGeneration: 1n,
        },
        before: syntheticFence,
        after: {
          ...syntheticFence,
          activationOwnerId: null,
          activationToken: null,
          activationExpiresAtMilliseconds: null,
        },
      }).success,
    ).toBe(false)
    expect(
      activationInvariantsSchema.safeParse({
        fences: [syntheticFence],
        claims: [syntheticClaim],
        readyMessages: [{ messageId: "message-1", instanceId: "instance-1", sequence: 1 }],
        messages: syntheticMessages,
      }).success,
    ).toBe(false)
    expect(
      activationInvariantsSchema.safeParse({
        fences: [syntheticFence],
        claims: [{ ...syntheticClaim, activationToken: "token-old" }],
        readyMessages: [],
        messages: syntheticMessages,
      }).success,
    ).toBe(false)
    expect(
      activationInvariantsSchema.safeParse({
        fences: [syntheticFence],
        claims: [],
        readyMessages: [],
        messages: syntheticMessages,
      }).success,
    ).toBe(false)
    const snapshotBase = {
      state: '{"count":0}',
      stateVersion: 1,
      stateRevision: 0,
      fence: syntheticFence,
      claims: [syntheticClaim],
      readyMessages: [],
      messageCompletions: [
        {
          messageId: "message-1",
          sequence: 1,
          result: null,
          rejection: null,
          error: null,
          completedAtMilliseconds: null,
        },
      ],
      effectRows: "[]",
      reminderRows: "[]",
      broadcastRows: "[]",
    }
    const snapshot = assertSchema(fencedExitSnapshotSchema, snapshotBase, "synthetic snapshot")
    expect(
      staleExitPostconditionSchema.safeParse({ before: snapshot, after: snapshot }).success,
    ).toBe(true)
    expect(
      staleExitPostconditionSchema.safeParse({
        before: snapshot,
        after: { ...snapshot, state: '{"count":1}' },
      }).success,
    ).toBe(false)
    expect(
      activationInvariantsSchema.safeParse({
        fences: [syntheticFence],
        claims: [],
        readyMessages: [],
        messages: [
          {
            messageId: "message-1",
            instanceId: "instance-1",
            sequence: 1,
            completedAtMilliseconds: 1_000,
            deadLettered: false,
          },
        ],
      }).success,
    ).toBe(true)
    expect(
      commitPostconditionSchema.safeParse({
        claim: syntheticClaim,
        outcome: "reject",
        stateBefore: '{"count":0}',
        stateAfter: '{"count":1}',
        stateVersionBefore: 1,
        stateVersionAfter: 2,
        stateRevisionBefore: 0,
        stateRevisionAfter: 1,
        claimRemoved: true,
        backInReady: false,
        terminal: true,
      }).success,
    ).toBe(false)
  })
})

async function expectStaleExit(
  exit: StaleExit,
  staleTurn: ClaimedTurn,
  before: FencedExitSnapshot,
): Promise<void> {
  if (exit === "complete") {
    let commitActionCalls = 0
    await expect(
      runtime.repository.complete(staleTurn, {
        state: { stale: true },
        stateVersion: 999,
        result: { stale: true },
        broadcastProjection: { observables: { stale: true }, invalidations: ["contract"] },
        intents: staleIntents(simulatedNow),
        executeCommitAction: async () => {
          commitActionCalls += 1
        },
      }),
    ).rejects.toBeInstanceOf(LostActivation)
    expect(commitActionCalls).toBe(0)
  } else if (exit === "reject") {
    await expect(
      runtime.repository.reject(staleTurn, {
        code: "stale",
        message: "stale rejection",
        details: { stale: true },
      }),
    ).rejects.toBeInstanceOf(LostActivation)
  } else if (exit === "fail") {
    await expect(
      runtime.repository.fail(staleTurn, { error: new Error("stale failure"), retryable: true }),
    ).rejects.toBeInstanceOf(LostActivation)
  } else if (exit === "renew") {
    await expect(runtime.repository.renewTurn(staleTurn)).rejects.toBeInstanceOf(LostActivation)
  } else {
    await expect(runtime.repository.releaseFailedTurnSetup(staleTurn)).rejects.toBeInstanceOf(
      LostActivation,
    )
  }
  const after = await readFencedExitSnapshot(runtime, staleTurn.instance.id)
  assertSchema(staleExitPostconditionSchema, { before, after }, `stale ${exit}`)
  expect(await readOutboundRows(staleIntents(simulatedNow))).toEqual([])
}

interface FenceRow {
  state: string
  state_version: number | bigint
  state_revision: number | bigint
  activation_owner_id: string | null
  activation_token: string | null
  activation_expires_at_ms: number | bigint | null
  activation_generation: number | bigint
}

interface ClaimRow {
  message_id: string
  instance_id: string
  sequence: number | bigint
  process_id: string
  activation_token: string
  activation_generation: number | bigint
  claimed_at_ms: number | bigint
}

interface ReadyRow {
  message_id: string
  instance_id: string
  sequence: number | bigint
}

interface MessageCompletionRow {
  id: string
  sequence: number | bigint
  result: string | null
  rejection: string | null
  error: string | null
  completed_at_ms: number | bigint | null
}

interface MessageAccountingRow {
  id: string
  instance_id: string
  sequence: number | bigint
  completed_at_ms: number | bigint | null
  dead_lettered: number | bigint
}

function toBigInt(value: number | bigint): bigint {
  return typeof value === "bigint" ? value : BigInt(value)
}

function toNumber(value: number | bigint): number {
  return typeof value === "number" ? value : Number(value)
}

function nullableNumber(value: number | bigint | null): number | null {
  return value === null ? null : toNumber(value)
}

function leaseOfTurn(turn: ClaimedTurn): ActivationLease {
  return {
    instanceId: turn.instance.id,
    processId: turn.processId,
    activationToken: turn.activationToken,
    activationGeneration: turn.activationGeneration,
  }
}

async function readActivationFence(
  runtime: SolidObjectsRuntime,
  instanceId: string,
): Promise<ActivationFence> {
  const row = await runtime.settings.database.connection((connection) =>
    connection.get<FenceRow>(
      `SELECT state, state_version, state_revision, activation_owner_id, activation_token,
        activation_expires_at_ms, activation_generation
       FROM ${runtime.repository.table("instances")} WHERE id = ?`,
      [instanceId],
    ),
  )
  if (!row) throw new Error(`instance ${instanceId} does not exist`)
  return activationFenceSchema.parse({
    instanceId,
    activationOwnerId: row.activation_owner_id,
    activationToken: row.activation_token,
    activationExpiresAtMilliseconds: nullableNumber(row.activation_expires_at_ms),
    activationGeneration: toBigInt(row.activation_generation),
  })
}

function toClaim(row: ClaimRow): ActivationClaim {
  return activationClaimSchema.parse({
    messageId: row.message_id,
    instanceId: row.instance_id,
    sequence: toNumber(row.sequence),
    processId: row.process_id,
    activationToken: row.activation_token,
    activationGeneration: toBigInt(row.activation_generation),
    claimedAtMilliseconds: toNumber(row.claimed_at_ms),
  })
}

/** Reads and validates the whole-database activation invariants. */
async function readActivationInvariants(runtime: SolidObjectsRuntime) {
  const tables = {
    instances: runtime.repository.table("instances"),
    claims: runtime.repository.table("claimed_messages"),
    ready: runtime.repository.table("ready_messages"),
    messages: runtime.repository.table("messages"),
    deadLetters: runtime.repository.table("dead_letters"),
  }
  const raw = await runtime.settings.database.connection(async (connection) => {
    const fences = await connection.all<FenceRow & { id: string }>(
      `SELECT id, state, state_version, state_revision, activation_owner_id, activation_token,
        activation_expires_at_ms, activation_generation
       FROM ${tables.instances} ORDER BY id`,
    )
    const claims = await connection.all<ClaimRow>(
      `SELECT message_id, instance_id, sequence, process_id, activation_token,
        activation_generation, claimed_at_ms
       FROM ${tables.claims} ORDER BY instance_id, sequence, message_id`,
    )
    const ready = await connection.all<ReadyRow>(
      `SELECT message_id, instance_id, sequence
       FROM ${tables.ready} ORDER BY instance_id, sequence, message_id`,
    )
    const messages = await connection.all<MessageAccountingRow>(
      `SELECT id, instance_id, sequence, completed_at_ms,
        EXISTS (
          SELECT 1 FROM ${tables.deadLetters} dead WHERE dead.message_id = ${tables.messages}.id
        ) AS dead_lettered
       FROM ${tables.messages} ORDER BY instance_id, sequence, id`,
    )
    const duplicateClaims = await connection.all<{
      instance_id: string
      claim_count: number | bigint
    }>(
      `SELECT instance_id, COUNT(*) AS claim_count FROM ${tables.claims}
       GROUP BY instance_id HAVING COUNT(*) > 1`,
    )
    return { fences, claims, ready, messages, duplicateClaims }
  })
  if (raw.duplicateClaims.length > 0) {
    throw new Error(`one claim per instance violated: ${JSON.stringify(raw.duplicateClaims)}`)
  }
  const parsed = activationInvariantsSchema.safeParse({
    fences: raw.fences.map((row) => ({
      instanceId: row.id,
      activationOwnerId: row.activation_owner_id,
      activationToken: row.activation_token,
      activationExpiresAtMilliseconds: nullableNumber(row.activation_expires_at_ms),
      activationGeneration: toBigInt(row.activation_generation),
    })),
    claims: raw.claims.map(toClaim),
    readyMessages: raw.ready.map((row) => ({
      messageId: row.message_id,
      instanceId: row.instance_id,
      sequence: toNumber(row.sequence),
    })),
    messages: raw.messages.map((row) => ({
      messageId: row.id,
      instanceId: row.instance_id,
      sequence: toNumber(row.sequence),
      completedAtMilliseconds: nullableNumber(row.completed_at_ms),
      deadLettered: toNumber(row.dead_lettered) === 1,
    })),
  })
  if (!parsed.success) {
    throw new Error(`activation invariants violated: ${JSON.stringify(parsed.error.issues)}`)
  }
  return parsed.data
}

function serializeRows(rows: readonly Record<string, unknown>[]): string {
  return JSON.stringify(rows, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  )
}

/** Reads everything a stale turn exit must leave unchanged for one instance. */
async function readFencedExitSnapshot(
  runtime: SolidObjectsRuntime,
  instanceId: string,
): Promise<FencedExitSnapshot> {
  const tables = {
    instances: runtime.repository.table("instances"),
    claims: runtime.repository.table("claimed_messages"),
    ready: runtime.repository.table("ready_messages"),
    messages: runtime.repository.table("messages"),
    effects: runtime.repository.table("effects"),
    reminders: runtime.repository.table("reminders"),
    broadcasts: runtime.repository.table("broadcasts"),
  }
  const raw = await runtime.settings.database.connection(async (connection) => {
    const instance = await connection.get<FenceRow>(
      `SELECT state, state_version, state_revision, activation_owner_id, activation_token,
        activation_expires_at_ms, activation_generation
       FROM ${tables.instances} WHERE id = ?`,
      [instanceId],
    )
    const claims = await connection.all<ClaimRow>(
      `SELECT message_id, instance_id, sequence, process_id, activation_token,
        activation_generation, claimed_at_ms
       FROM ${tables.claims} WHERE instance_id = ? ORDER BY message_id`,
      [instanceId],
    )
    const ready = await connection.all<ReadyRow>(
      `SELECT message_id, instance_id, sequence
       FROM ${tables.ready} WHERE instance_id = ? ORDER BY sequence, message_id`,
      [instanceId],
    )
    const messages = await connection.all<MessageCompletionRow>(
      `SELECT id, sequence, result, rejection, error, completed_at_ms
       FROM ${tables.messages} WHERE instance_id = ? ORDER BY sequence, id`,
      [instanceId],
    )
    const effects = await connection.all<Record<string, unknown>>(
      `SELECT * FROM ${tables.effects} WHERE instance_id = ? ORDER BY id`,
      [instanceId],
    )
    const reminders = await connection.all<Record<string, unknown>>(
      `SELECT * FROM ${tables.reminders} WHERE instance_id = ? ORDER BY id`,
      [instanceId],
    )
    const broadcasts = await connection.all<Record<string, unknown>>(
      `SELECT * FROM ${tables.broadcasts} WHERE instance_id = ? ORDER BY id`,
      [instanceId],
    )
    return { instance, claims, ready, messages, effects, reminders, broadcasts }
  })
  if (!raw.instance) throw new Error(`instance ${instanceId} does not exist`)
  return fencedExitSnapshotSchema.parse({
    state: raw.instance.state,
    stateVersion: toNumber(raw.instance.state_version),
    stateRevision: toNumber(raw.instance.state_revision),
    fence: {
      instanceId,
      activationOwnerId: raw.instance.activation_owner_id,
      activationToken: raw.instance.activation_token,
      activationExpiresAtMilliseconds: nullableNumber(raw.instance.activation_expires_at_ms),
      activationGeneration: toBigInt(raw.instance.activation_generation),
    },
    claims: raw.claims.map(toClaim),
    readyMessages: raw.ready.map((row) => ({
      messageId: row.message_id,
      sequence: toNumber(row.sequence),
    })),
    messageCompletions: raw.messages.map((row) => ({
      messageId: row.id,
      sequence: toNumber(row.sequence),
      result: row.result,
      rejection: row.rejection,
      error: row.error,
      completedAtMilliseconds: nullableNumber(row.completed_at_ms),
    })),
    effectRows: serializeRows(raw.effects),
    reminderRows: serializeRows(raw.reminders),
    broadcastRows: serializeRows(raw.broadcasts),
  })
}

function parseRows(serialized: string): Array<Record<string, unknown>> {
  return JSON.parse(serialized) as Array<Record<string, unknown>>
}

function rowsAdded(
  beforeSerialized: string,
  afterSerialized: string,
): Array<Record<string, unknown>> {
  const beforeIds = new Set(parseRows(beforeSerialized).map((row) => String(row.id)))
  return parseRows(afterSerialized).filter((row) => !beforeIds.has(String(row.id)))
}

async function readOutboundRows(intents: ActorIntents): Promise<Array<Record<string, unknown>>> {
  if (intents.outboundMessages.length === 0) return []
  const rows = await runtime.settings.database.connection(async (connection) =>
    connection.all<Record<string, unknown>>(
      `SELECT * FROM ${runtime.repository.table("messages")}`,
    ),
  )
  return rows.filter((row) =>
    intents.outboundMessages.some(
      (intent) =>
        row.actor_type === intent.actorType &&
        row.actor_id === intent.actorId &&
        row.operation === intent.operation,
    ),
  )
}
