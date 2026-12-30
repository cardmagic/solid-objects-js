import { afterEach, beforeEach, describe, expect, it } from "vitest"
import fc from "fast-check"
import type { z } from "zod"
import { Actor } from "../../src/actor.js"
import { IdempotencyConflict, LostActivation, NonRetryableError } from "../../src/errors.js"
import { createRuntime, type SolidObjectsRuntime } from "../../src/runtime.js"
import { sqlite } from "../../src/database/sqlite.js"
import type { DatabaseConnection } from "../../src/database/types.js"
import type { EffectRow, MessageRow } from "../../src/records.js"
import type { EffectIntent } from "../../src/actor.js"
import type { EffectHandle, JsonObject, JsonValue } from "../../src/types.js"
import {
  effectDeliveryPostconditionSchema,
  effectDeliveryPreconditionSchema,
  effectDrainPostconditionSchema,
  effectRecordSchema,
  effectResultIdempotencyKey,
  effectResultMessageInvariantsSchema,
  effectStagingPostconditionSchema,
  effectStagingPreconditionSchema,
  effectStaleClaimantPreconditionSchema,
  hostTransactionPostconditionSchema,
  idempotentSendConflictSchema,
  idempotentSendInvariantsSchema,
  idempotentSendPostconditionSchema,
  idempotentSendScopePostconditionSchema,
  messageIdentitySchema,
  resultMessageSchema,
  staleEffectClaimantPostconditionSchema,
  type EffectDelivery,
  type EffectRecord,
  type EffectStagingOutcome,
  type MessageIdentity,
  type ResultMessage,
} from "../../src/contracts/effect-outbox.js"
import { controlledDatabaseClock } from "../support/fenced-commit.js"

const SEEDS = {
  rollbackLeavesNothing: 0x51eed1,
  atLeastOnceAcrossCrashes: 0x51eed2,
  resultDedupe: 0x51eed3,
  idempotentSend: 0x51eed4,
  staleClaimantRefused: 0x51eed5,
  hostTransactionRollback: 0x51eed6,
} as const

const LEASE_DURATION_MILLISECONDS = 1_000
const LEASE_RENEWAL_INTERVAL_MILLISECONDS = 100
const PROCESS_ALIVE_THRESHOLD_MILLISECONDS = 1_000
const MAX_ATTEMPTS = 4
const TABLE_PREFIX = "effect_outbox_contract_"
const SOURCE_ACTOR_TYPE = "ContractOutboxActor"
const SOURCE_ACTOR_ID = "contract-origin"
const TURN_WORKER_ID = "contract-turn-worker"
const RECOVERY_ACTOR_ID = "contract-recovery-origin"
const EFFECT_NAME = "contractNotify"

const HANDLER_MODES = ["succeed", "fail-retryable", "fail-non-retryable"] as const
type HandlerMode = (typeof HANDLER_MODES)[number]

const CRASH_POINTS = ["after-claim", "after-handler", "after-completion"] as const
type CrashPoint = (typeof CRASH_POINTS)[number]

interface CrashPlan {
  handlerMode: HandlerMode
  crashPoint: CrashPoint
}

const crashPlanArbitrary: fc.Arbitrary<CrashPlan> = fc.oneof(
  fc.record({
    handlerMode: fc.constant<HandlerMode>("succeed"),
    crashPoint: fc.constant<CrashPoint>("after-completion"),
  }),
  fc.record({
    handlerMode: fc.constantFrom(...HANDLER_MODES),
    crashPoint: fc.constantFrom<CrashPoint>("after-claim", "after-handler"),
  }),
)

const ACTIONS = [
  { claimant: "live", transition: "complete" },
  { claimant: "live", transition: "fail-retryable" },
  { claimant: "live", transition: "fail-non-retryable" },
  { claimant: "stale", transition: "complete" },
  { claimant: "stale", transition: "fail-retryable" },
  { claimant: "stale", transition: "fail-non-retryable" },
] as const

const DELIVERY_OUTCOMES = ["complete", "fail-retryable", "fail-non-retryable"] as const
type DeliveryOutcome = (typeof DELIVERY_OUTCOMES)[number]

const STALE_OUTCOMES = ["complete", "fail-retryable", "fail-non-retryable"] as const

let simulatedNow = 0
let runtime: SolidObjectsRuntime

class ContractMessageTarget extends Actor {
  static override readonly actorType = "ContractMessageTarget"

  value = 0

  record(input: { value: number }): number {
    this.value += input.value
    return this.value
  }

  store(input: { value: number }): number {
    this.value = input.value
    return this.value
  }
}

class ContractHostTarget extends Actor {
  static override readonly actorType = "ContractHostTarget"

  value = 0

  record(input: { value: number }): number {
    this.value += input.value
    return this.value
  }
}

class ContractEffectStagingActor extends Actor {
  static override readonly actorType = "ContractEffectStagingActor"

  staged = 0

  run(input: { outcome: EffectStagingOutcome; effectCount: number }): { staged: number } {
    for (let index = 0; index < input.effectCount; index += 1) {
      this.emit(EFFECT_NAME, { arguments: { index } })
      this.staged += 1
    }
    if (input.outcome === "raise") {
      throw new Error("contract actor raised after staging effects")
    }
    if (input.outcome === "reject") {
      this.reject("contract_rejected", { message: "contract actor rejected after staging effects" })
    }
    return { staged: this.staged }
  }
}

class ContractRecoveryActor extends Actor {
  static override readonly actorType = "ContractRecoveryActor"

  effect: EffectHandle | null = null
  callbacks: JsonObject[] = []

  start(input: { index: number; handlerMode: HandlerMode }): void {
    this.effect = this.emit(EFFECT_NAME, {
      arguments: { index: input.index, handlerMode: input.handlerMode },
      onSuccess: "done",
      onFailure: "failed",
      onRecovery: "recover",
      onStatus: "inspect",
    })
  }

  check(): void {
    if (this.effect !== null) this.requestEffectRecovery(this.effect)
  }

  recover(payload: JsonObject): void {
    this.callbacks.push({ callback: "recover", ...payload })
  }

  inspect(payload: JsonObject): void {
    this.callbacks.push({ callback: "inspect", ...payload })
  }

  done(payload: JsonObject): void {
    this.callbacks.push({ callback: "done", ...payload })
  }

  failed(payload: JsonObject): void {
    this.callbacks.push({ callback: "failed", ...payload })
  }
}

class HostTransactionAbort extends Error {}

beforeEach(async () => {
  simulatedNow = Date.now()
  const database = controlledDatabaseClock(sqlite({ path: ":memory:" }), () => simulatedNow)
  runtime = createRuntime({
    database: database.database,
    tableNamePrefix: TABLE_PREFIX,
    leaseDurationMilliseconds: LEASE_DURATION_MILLISECONDS,
    leaseRenewalIntervalMilliseconds: LEASE_RENEWAL_INTERVAL_MILLISECONDS,
    processAliveThresholdMilliseconds: PROCESS_ALIVE_THRESHOLD_MILLISECONDS,
    retryDelayMilliseconds: () => 0,
    maxAttempts: MAX_ATTEMPTS,
    claimScanLimit: 100,
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
  })
  runtime.register(ContractMessageTarget)
  runtime.register(ContractHostTarget)
  runtime.register(ContractEffectStagingActor)
  runtime.register(ContractRecoveryActor)
  await runtime.install()
})

afterEach(async () => {
  await runtime.close()
})

function advance(milliseconds: number): void {
  simulatedNow += milliseconds
}

function assertSchema<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
  label: string,
): z.infer<Schema> {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new Error(`${label} failed contract validation: ${JSON.stringify(parsed.error.issues)}`)
  }
  return parsed.data
}

async function checkWithSeed(seed: number, body: () => Promise<void>): Promise<void> {
  try {
    await body()
  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`fast-check seed ${seed}: ${error.message}`, { cause: error })
    }
    throw error
  }
}

async function readAll<Row extends object>(
  sql: string,
  parameters: unknown[] = [],
): Promise<Row[]> {
  return runtime.settings.database.connection((connection: DatabaseConnection) =>
    connection.all<Row>(sql, parameters),
  )
}

function effectTable(): string {
  return runtime.repository.table("effects")
}

function messageTable(): string {
  return runtime.repository.table("messages")
}

function instancesTable(): string {
  return runtime.repository.table("instances")
}

function toEffectRecord(row: EffectRow): EffectRecord {
  return assertSchema(
    effectRecordSchema,
    {
      effectId: row.id,
      messageId: row.message_id,
      instanceId: row.instance_id,
      actorType: row.actor_type,
      actorId: row.actor_id,
      name: row.name,
      argumentsJson: row.arguments,
      successOperation: row.success_operation,
      failureOperation: row.failure_operation,
      status: row.status,
      attemptCount: Number(row.attempt_count),
      maxAttempts: Number(row.max_attempts),
      availableAtMilliseconds: Number(row.available_at_ms),
      claimedBy: row.claimed_by,
      resultJson: row.result,
      errorJson: row.error,
    },
    `effect ${row.id}`,
  )
}

async function readEffectRecords(): Promise<EffectRecord[]> {
  const rows = await readAll<EffectRow>(
    `SELECT effects.*, instances.actor_type AS actor_type, instances.actor_id AS actor_id
     FROM ${effectTable()} effects
     JOIN ${instancesTable()} instances ON instances.id = effects.instance_id
     ORDER BY effects.available_at_ms, effects.id`,
  )
  return rows.map(toEffectRecord)
}

async function readEffectRecord(effectId: string): Promise<EffectRecord> {
  const record = (await readEffectRecords()).find((candidate) => candidate.effectId === effectId)
  if (!record) throw new Error(`effect ${effectId} was not persisted`)
  return record
}

async function readMessageIdentities(): Promise<MessageIdentity[]> {
  const rows = await readAll<MessageRow>(`SELECT * FROM ${messageTable()} ORDER BY sequence, id`)
  return rows.map((row) =>
    assertSchema(
      messageIdentitySchema,
      {
        messageId: row.id,
        requestId: row.request_id,
        actorType: row.actor_type,
        actorId: row.actor_id,
        operation: row.operation,
        deliveryMode: row.delivery_mode,
        argumentsJson: row.arguments,
        idempotencyKey: row.idempotency_key,
      },
      `message ${row.id}`,
    ),
  )
}

async function readMessageIdentity(messageId: string): Promise<MessageIdentity> {
  const rows = await readAll<MessageRow>(`SELECT * FROM ${messageTable()} WHERE id = ?`, [
    messageId,
  ])
  const row = rows[0]
  if (!row) throw new Error(`message ${messageId} was not persisted`)
  return assertSchema(
    messageIdentitySchema,
    {
      messageId: row.id,
      requestId: row.request_id,
      actorType: row.actor_type,
      actorId: row.actor_id,
      operation: row.operation,
      deliveryMode: row.delivery_mode,
      argumentsJson: row.arguments,
      idempotencyKey: row.idempotency_key,
    },
    `message ${row.id}`,
  )
}

async function readResultMessages(): Promise<ResultMessage[]> {
  const messages = await readMessageIdentities()
  return messages.flatMap((message) => {
    if (
      message.idempotencyKey === null ||
      !message.idempotencyKey.startsWith("effect:") ||
      !/:(?:success|failure)$/.test(message.idempotencyKey)
    ) {
      return []
    }
    return [
      assertSchema(
        resultMessageSchema,
        {
          messageId: message.messageId,
          actorType: message.actorType,
          actorId: message.actorId,
          operation: message.operation,
          deliveryMode: message.deliveryMode,
          idempotencyKey: message.idempotencyKey,
        },
        `result message ${message.messageId}`,
      ),
    ]
  })
}

function parseEffectArguments(row: EffectRow): { index: number; handlerMode: HandlerMode } {
  const parsed: unknown = JSON.parse(row.arguments)
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("effect arguments are not a JSON object")
  }
  const candidate = parsed as { index?: unknown; handlerMode?: unknown }
  if (
    typeof candidate.index !== "number" ||
    !HANDLER_MODES.includes(candidate.handlerMode as HandlerMode)
  ) {
    throw new Error("effect arguments do not match the contract")
  }
  return { index: candidate.index, handlerMode: candidate.handlerMode as HandlerMode }
}

async function stageEffects(effectIds: string[], handlerMode: HandlerMode): Promise<MessageRow> {
  await runtime.repository.registerProcess(TURN_WORKER_ID, "worker")
  const message = await runtime.repository.enqueue({
    actorType: SOURCE_ACTOR_TYPE,
    actorId: SOURCE_ACTOR_ID,
    operation: "step",
    deliveryMode: "async",
    arguments: {},
  })
  const turn = await runtime.repository.claim(TURN_WORKER_ID, {
    instanceId: message.instance_id,
  })
  if (!turn) throw new Error("expected a claimed turn")
  const effects: EffectIntent[] = effectIds.map((id, index) => ({
    id,
    name: EFFECT_NAME,
    arguments: { index, handlerMode },
    successOperation: "done",
    failureOperation: "failed",
  }))
  await runtime.repository.complete(turn, {
    state: { staged: true },
    stateVersion: 2,
    result: { ok: true },
    intents: { effects, commitActions: [], reminders: [], outboundMessages: [] },
    executeCommitAction: async () => {},
  })
  return message
}

async function claimEffectAs(owner: string): Promise<EffectRow> {
  await runtime.repository.registerProcess(owner, "effect_worker")
  const claimed = await runtime.repository.claimEffect(owner)
  if (!claimed) throw new Error(`expected a claimable effect for ${owner}`)
  return claimed
}

describe("effect and outbox delivery contract", () => {
  it("leaves no effect rows when a turn does not commit", { timeout: 30_000 }, async () => {
    const seed = SEEDS.rollbackLeavesNothing
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom<EffectStagingOutcome>("commit", "raise", "reject", "lose-fence"),
          fc.integer({ min: 0, max: 5 }),
          async (outcome, stagedEffectCount) => {
            await runtime.repository.resetForTesting()
            let message: MessageRow
            let stagedIntents: Array<{
              name: string
              argumentsJson: string
              successOperation: string | null
              failureOperation: string | null
            }>
            if (outcome === "lose-fence") {
              await runtime.repository.registerProcess(TURN_WORKER_ID, "worker")
              await runtime.repository.registerProcess("contract-worker-b", "worker")
              message = await runtime.repository.enqueue({
                actorType: SOURCE_ACTOR_TYPE,
                actorId: SOURCE_ACTOR_ID,
                operation: "step",
                deliveryMode: "async",
                arguments: {},
              })
              const turn = await runtime.repository.claim(TURN_WORKER_ID, {
                instanceId: message.instance_id,
              })
              if (!turn) throw new Error("expected a claimed turn")
              const effectIds = Array.from(
                { length: stagedEffectCount },
                (_, index) => `rollback-effect-${index}`,
              )
              const effects: EffectIntent[] = effectIds.map((id, index) => ({
                id,
                name: EFFECT_NAME,
                arguments: { index, handlerMode: "succeed" },
                successOperation: "done",
                failureOperation: "failed",
              }))
              stagedIntents = effects.map((effect) => ({
                name: effect.name,
                argumentsJson: JSON.stringify(effect.arguments),
                successOperation: effect.successOperation ?? null,
                failureOperation: effect.failureOperation ?? null,
              }))
              advance(LEASE_DURATION_MILLISECONDS + 1)
              const takeover = await runtime.repository.claim("contract-worker-b", {
                instanceId: message.instance_id,
              })
              expect(takeover).toBeDefined()
              await expect(
                runtime.repository.complete(turn, {
                  state: { committed: true },
                  stateVersion: 2,
                  result: { ok: true },
                  intents: { effects, commitActions: [], reminders: [], outboundMessages: [] },
                  executeCommitAction: async () => {},
                }),
              ).rejects.toBeInstanceOf(LostActivation)
            } else {
              message = await runtime.repository.enqueue({
                actorType: ContractEffectStagingActor.actorType,
                actorId: `${SOURCE_ACTOR_ID}-${outcome}`,
                operation: "run",
                deliveryMode: "async",
                arguments: { outcome, effectCount: stagedEffectCount },
              })
              await runtime.worker().runUntilIdle()
              stagedIntents = Array.from({ length: stagedEffectCount }, (_, index) => ({
                name: EFFECT_NAME,
                argumentsJson: JSON.stringify({ index }),
                successOperation: null,
                failureOperation: null,
              }))
            }
            const persisted = await readEffectRecords()
            assertSchema(
              effectStagingPostconditionSchema,
              {
                turnMessageId: message.id,
                outcome,
                stagedEffectCount,
                stagedIntents,
                persistedEffects: persisted,
              },
              `staging postcondition for ${outcome}`,
            )
            if (outcome === "commit") {
              expect(persisted).toHaveLength(stagedEffectCount)
              for (const effect of persisted) {
                expect(effect.name).toBe(EFFECT_NAME)
                assertSchema(
                  effectStagingPreconditionSchema,
                  { turnMessageId: message.id, turnCommitted: true, effect },
                  `staging precondition for ${effect.effectId}`,
                )
              }
            } else {
              expect(persisted).toEqual([])
            }
          },
        ),
        { seed },
      )
    })
  })

  it(
    "delivers every committed effect at least once across crashes and applies each once through a deduplicating sink",
    { timeout: 60_000 },
    async () => {
      const seed = SEEDS.atLeastOnceAcrossCrashes
      const deliveries: EffectDelivery[] = []
      const appliedEffectIds: string[] = []
      const applied = new Set<string>()
      const handleDelivery = (
        effectId: string,
        attempt: number,
        argumentsValue: { index: number; handlerMode: HandlerMode },
      ): { index: number } => {
        deliveries.push({ effectId, attempt })
        if (!applied.has(effectId)) {
          applied.add(effectId)
          appliedEffectIds.push(effectId)
        }
        if (argumentsValue.handlerMode === "fail-retryable") {
          throw new Error("contract effect failed retryably")
        }
        if (argumentsValue.handlerMode === "fail-non-retryable") {
          throw new NonRetryableError("contract effect failed permanently")
        }
        return { index: argumentsValue.index }
      }
      runtime.registerEffect(EFFECT_NAME, (argumentsValue, context) => {
        const candidate = argumentsValue as { index?: unknown; handlerMode?: unknown }
        if (
          typeof candidate.index !== "number" ||
          !HANDLER_MODES.includes(candidate.handlerMode as HandlerMode)
        ) {
          throw new Error("contract effect arguments do not match the contract")
        }
        return handleDelivery(context.id, context.attempt, {
          index: candidate.index,
          handlerMode: candidate.handlerMode as HandlerMode,
        })
      })
      await checkWithSeed(seed, async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.integer({ min: 1, max: 5 }),
            crashPlanArbitrary,
            async (effectCount, plan) => {
              await runtime.repository.resetForTesting()
              deliveries.length = 0
              appliedEffectIds.length = 0
              applied.clear()
              const effectIds = Array.from(
                { length: effectCount },
                (_, index) => `delivery-effect-${index}`,
              )
              const message = await stageEffects(effectIds, plan.handlerMode)
              const firstClaim = await claimEffectAs("crash-owner")
              if (plan.crashPoint === "after-claim") {
                advance(PROCESS_ALIVE_THRESHOLD_MILLISECONDS + 1)
              } else if (plan.crashPoint === "after-handler") {
                try {
                  handleDelivery(
                    firstClaim.id,
                    Number(firstClaim.attempt_count),
                    parseEffectArguments(firstClaim),
                  )
                } catch {
                  // The simulated process died before it could record the handler outcome.
                }
                advance(PROCESS_ALIVE_THRESHOLD_MILLISECONDS + 1)
              } else {
                await runtime.executeEffect(firstClaim)
              }
              await runtime.effectWorker().runUntilIdle({ maxEffects: 10_000 })
              const committedEffects = (await readEffectRecords()).filter(
                (effect) => effect.messageId === message.id,
              )
              if (plan.handlerMode === "succeed") {
                expect(committedEffects.map((effect) => effect.status)).toEqual(
                  effectIds.map(() => "completed"),
                )
              }
              assertSchema(
                effectDrainPostconditionSchema,
                {
                  committedEffectIds: effectIds,
                  effects: committedEffects,
                  deliveries,
                  appliedEffectIds,
                },
                "drain postcondition",
              )
              assertSchema(
                effectResultMessageInvariantsSchema,
                {
                  effects: committedEffects,
                  resultMessages: await readResultMessages(),
                },
                "result message invariants",
              )
            },
          ),
          { seed },
        )
      })
    },
  )

  it("deduplicates completion and failure result messages", { timeout: 30_000 }, async () => {
    const seed = SEEDS.resultDedupe
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.constantFrom(...ACTIONS), { minLength: 1, maxLength: 10 }),
          fc.oneof(
            fc.constant(null),
            fc.integer({ min: -20, max: 20 }),
            fc.string({ maxLength: 8 }),
          ),
          async (actions, resultValue: JsonValue) => {
            await runtime.repository.resetForTesting()
            const effectId = "result-dedupe-effect"
            await stageEffects([effectId], "succeed")
            const snapshots: EffectRow[] = []
            const claimNext = async (): Promise<EffectRow | undefined> => {
              const claimed = await runtime.repository.claimEffect(
                `result-owner-${snapshots.length}`,
              )
              if (claimed) snapshots.push(claimed)
              return claimed
            }
            let live: EffectRow | undefined = await claimNext()
            const staleClaimantIdFor = (snapshot: EffectRow): string => {
              const claimant = snapshot.claimed_by
              if (claimant === null) throw new Error("claimed effect snapshot has no claimant")
              return claimant
            }
            const performStaleAttempt = async (
              stale: EffectRow,
              transition: DeliveryOutcome,
            ): Promise<void> => {
              const staleClaimantId = staleClaimantIdFor(stale)
              const before = await readEffectRecord(effectId)
              assertSchema(
                effectStaleClaimantPreconditionSchema,
                { effect: before, staleClaimantId },
                "stale claimant precondition",
              )
              const messageCountBefore = (await readResultMessages()).length
              if (transition === "complete") {
                await expect(
                  runtime.repository.completeEffect(stale, resultValue),
                ).rejects.toBeInstanceOf(LostActivation)
              } else {
                await expect(
                  runtime.repository.failEffect({
                    effect: stale,
                    error: new Error("stale owner failure"),
                    retryable: transition === "fail-retryable",
                  }),
                ).rejects.toBeInstanceOf(LostActivation)
              }
              const after = await readEffectRecord(effectId)
              const messageCountAfter = (await readResultMessages()).length
              assertSchema(
                staleEffectClaimantPostconditionSchema,
                {
                  before,
                  after,
                  staleClaimantId,
                  resultMessageCountBefore: messageCountBefore,
                  resultMessageCountAfter: messageCountAfter,
                },
                "stale claimant postcondition",
              )
            }
            for (const action of actions) {
              if (live === undefined) {
                const reclaimed = await claimNext()
                if (reclaimed !== undefined) live = reclaimed
              }
              if (live === undefined) {
                const stale = snapshots[snapshots.length - 1]
                if (!stale) throw new Error("expected a prior effect claim snapshot")
                await performStaleAttempt(stale, action.transition)
                continue
              }
              if (action.claimant === "stale") {
                let stale = snapshots.find((snapshot) => snapshot.claimed_by !== live?.claimed_by)
                if (!stale) {
                  const previous = live
                  advance(PROCESS_ALIVE_THRESHOLD_MILLISECONDS + 1)
                  const takenOver = await claimNext()
                  if (!takenOver) throw new Error("expected a takeover claim")
                  stale = previous
                  live = takenOver
                }
                await performStaleAttempt(stale, action.transition)
                continue
              }
              const ownerId = live.claimed_by
              if (ownerId === null) throw new Error("claimed effect has no owner")
              const before = await readEffectRecord(effectId)
              assertSchema(
                effectDeliveryPreconditionSchema,
                { effect: before, processId: ownerId },
                "delivery precondition",
              )
              if (action.transition === "complete") {
                await runtime.repository.completeEffect(live, resultValue)
                const after = await readEffectRecord(effectId)
                assertSchema(
                  effectDeliveryPostconditionSchema,
                  {
                    before,
                    processId: ownerId,
                    outcome: "completed",
                    retryable: false,
                    after,
                    resultMessages: await readResultMessages(),
                  },
                  "completed delivery postcondition",
                )
              } else {
                const retryable = action.transition === "fail-retryable"
                await runtime.repository.failEffect({
                  effect: live,
                  error: new Error("contract failure"),
                  retryable,
                })
                const after = await readEffectRecord(effectId)
                const exhausted = before.attemptCount >= before.maxAttempts
                const outcome = retryable && !exhausted ? "pending" : "dead"
                assertSchema(
                  effectDeliveryPostconditionSchema,
                  {
                    before,
                    processId: ownerId,
                    outcome,
                    retryable,
                    after,
                    resultMessages: await readResultMessages(),
                  },
                  `${outcome} delivery postcondition`,
                )
              }
              live = undefined
              const records = await readEffectRecords()
              const resultMessages = await readResultMessages()
              assertSchema(
                effectResultMessageInvariantsSchema,
                { effects: records, resultMessages },
                "result message invariants",
              )
            }
            const finalRecords = await readEffectRecords()
            const finalMessages = await readResultMessages()
            assertSchema(
              effectResultMessageInvariantsSchema,
              { effects: finalRecords, resultMessages: finalMessages },
              "final result message invariants",
            )
            expect(
              finalMessages.filter(
                (entry) => entry.idempotencyKey === effectResultIdempotencyKey(effectId, "success"),
              ),
            ).toHaveLength(
              finalRecords.find((record) => record.effectId === effectId)?.status === "completed"
                ? 1
                : 0,
            )
            expect(
              finalMessages.filter(
                (entry) => entry.idempotencyKey === effectResultIdempotencyKey(effectId, "failure"),
              ).length,
            ).toBeLessThanOrEqual(1)
          },
        ),
        { seed },
      )
    })
  })

  it("deduplicates actor-to-actor messages on idempotency keys", { timeout: 30_000 }, async () => {
    const seed = SEEDS.idempotentSend
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.uuid(),
          fc.uuid(),
          fc.constantFrom("record", "store"),
          fc.integer({ min: -50, max: 50 }),
          async (key, scopeId, operation, value) => {
            await runtime.repository.resetForTesting()
            const firstActorId = `contract-sender-a-${scopeId}`
            const secondActorId = `contract-sender-b-${scopeId}`
            const firstReference = runtime.ref(ContractMessageTarget, firstActorId)
            const secondReference = runtime.ref(ContractMessageTarget, secondActorId)
            const argsValue = { value }
            const first = await runtime.sendMessage({
              reference: firstReference,
              operation,
              argumentsValue: argsValue,
              options: { idempotencyKey: key },
            })
            const original = await readMessageIdentity(first.id)
            expect(original.idempotencyKey).toBe(key)
            const replay = await runtime.sendMessage({
              reference: firstReference,
              operation,
              argumentsValue: argsValue,
              options: { idempotencyKey: key },
            })
            const replayed = await readMessageIdentity(replay.id)
            assertSchema(
              idempotentSendPostconditionSchema,
              { original, replay: replayed },
              "idempotent replay postcondition",
            )
            expect(await readMessageIdentities()).toHaveLength(1)
            const conflictingOperation = operation === "record" ? "store" : "record"
            await expect(
              runtime.sendMessage({
                reference: firstReference,
                operation: conflictingOperation,
                argumentsValue: argsValue,
                options: { idempotencyKey: key },
              }),
            ).rejects.toBeInstanceOf(IdempotencyConflict)
            assertSchema(
              idempotentSendConflictSchema,
              {
                existing: original,
                attempted: {
                  operation: conflictingOperation,
                  argumentsJson: JSON.stringify(argsValue),
                },
              },
              "idempotency conflict on operation",
            )
            const conflictingArguments = { value: value + 1 }
            await expect(
              runtime.sendMessage({
                reference: firstReference,
                operation,
                argumentsValue: conflictingArguments,
                options: { idempotencyKey: key },
              }),
            ).rejects.toBeInstanceOf(IdempotencyConflict)
            assertSchema(
              idempotentSendConflictSchema,
              {
                existing: original,
                attempted: {
                  operation,
                  argumentsJson: JSON.stringify(conflictingArguments),
                },
              },
              "idempotency conflict on arguments",
            )
            expect(await readMessageIdentities()).toHaveLength(1)
            const second = await runtime.sendMessage({
              reference: secondReference,
              operation,
              argumentsValue: argsValue,
              options: { idempotencyKey: key },
            })
            const secondIdentity = await readMessageIdentity(second.id)
            assertSchema(
              idempotentSendScopePostconditionSchema,
              { first: original, second: secondIdentity },
              "idempotency key scope postcondition",
            )
            const messages = await readMessageIdentities()
            expect(messages).toHaveLength(2)
            assertSchema(idempotentSendInvariantsSchema, { messages }, "idempotent send invariants")
          },
        ),
        { seed },
      )
    })
  })

  it(
    "refuses completion or failure from a stale effect claimant",
    { timeout: 30_000 },
    async () => {
      const seed = SEEDS.staleClaimantRefused
      await checkWithSeed(seed, async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.constantFrom(...STALE_OUTCOMES),
            fc.integer({ min: -20, max: 20 }),
            async (transition: DeliveryOutcome, resultValue: number) => {
              await runtime.repository.resetForTesting()
              const effectId = "stale-claimant-effect"
              await stageEffects([effectId], "succeed")
              const oldClaim = await claimEffectAs("stale-owner")
              const oldClaimant = oldClaim.claimed_by
              if (oldClaimant === null) throw new Error("old effect claim has no owner")
              advance(PROCESS_ALIVE_THRESHOLD_MILLISECONDS + 1)
              const newClaim = await claimEffectAs("current-owner")
              const currentOwner = newClaim.claimed_by
              if (currentOwner === null) throw new Error("current effect claim has no owner")
              expect(newClaim.id).toBe(oldClaim.id)
              expect(currentOwner).not.toBe(oldClaimant)
              const before = await readEffectRecord(effectId)
              assertSchema(
                effectDeliveryPreconditionSchema,
                { effect: before, processId: currentOwner },
                "current claimant delivery precondition",
              )
              assertSchema(
                effectStaleClaimantPreconditionSchema,
                { effect: before, staleClaimantId: oldClaimant },
                "stale claimant precondition",
              )
              const messageCountBefore = (await readResultMessages()).length
              if (transition === "complete") {
                await expect(
                  runtime.repository.completeEffect(oldClaim, resultValue),
                ).rejects.toBeInstanceOf(LostActivation)
              } else {
                await expect(
                  runtime.repository.failEffect({
                    effect: oldClaim,
                    error: new Error("stale owner failure"),
                    retryable: transition === "fail-retryable",
                  }),
                ).rejects.toBeInstanceOf(LostActivation)
              }
              const after = await readEffectRecord(effectId)
              const messageCountAfter = (await readResultMessages()).length
              assertSchema(
                staleEffectClaimantPostconditionSchema,
                {
                  before,
                  after,
                  staleClaimantId: oldClaimant,
                  resultMessageCountBefore: messageCountBefore,
                  resultMessageCountAfter: messageCountAfter,
                },
                "stale claimant postcondition",
              )
              await runtime.repository.completeEffect(newClaim, resultValue)
              const completed = await readEffectRecord(effectId)
              const resultMessages = await readResultMessages()
              assertSchema(
                effectDeliveryPostconditionSchema,
                {
                  before: after,
                  processId: currentOwner,
                  outcome: "completed",
                  retryable: false,
                  after: completed,
                  resultMessages,
                },
                "current claimant completion postcondition",
              )
              assertSchema(
                effectResultMessageInvariantsSchema,
                { effects: await readEffectRecords(), resultMessages },
                "result message invariants",
              )
            },
          ),
          { seed },
        )
      })
    },
  )

  it("counts every claim of an effect, even when claims are lost past maxAttempts", async () => {
    await runtime.repository.resetForTesting()
    const effectId = "reclaimed-effect"
    await stageEffects([effectId], "succeed")
    for (let attempt = 1; attempt <= MAX_ATTEMPTS + 1; attempt += 1) {
      const claimed = await claimEffectAs(`reclaim-owner-${attempt}`)
      expect(Number(claimed.attempt_count)).toBe(attempt)
      advance(PROCESS_ALIVE_THRESHOLD_MILLISECONDS + 1)
    }
    const record = await readEffectRecord(effectId)
    expect(record.attemptCount).toBe(MAX_ATTEMPTS + 1)
    expect(record.attemptCount).toBeGreaterThan(record.maxAttempts)
  })

  it("ends an effect dead after maxAttempts retryable failures and enqueues one failure result", async () => {
    await runtime.repository.resetForTesting()
    const effectId = "exhausted-effect"
    await stageEffects([effectId], "fail-retryable")
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const owner = `exhaust-owner-${attempt}`
      const claimed = await claimEffectAs(owner)
      expect(Number(claimed.attempt_count)).toBe(attempt)
      const before = await readEffectRecord(effectId)
      assertSchema(
        effectDeliveryPreconditionSchema,
        { effect: before, processId: owner },
        `retryable delivery precondition at attempt ${attempt}`,
      )
      await runtime.repository.failEffect({
        effect: claimed,
        error: new Error(`contract retryable failure ${attempt}`),
        retryable: true,
      })
      const after = await readEffectRecord(effectId)
      const outcome = attempt === MAX_ATTEMPTS ? "dead" : "pending"
      assertSchema(
        effectDeliveryPostconditionSchema,
        {
          before,
          processId: owner,
          outcome,
          retryable: true,
          after,
          resultMessages: await readResultMessages(),
        },
        `${outcome} retryable delivery postcondition at attempt ${attempt}`,
      )
    }
    const record = await readEffectRecord(effectId)
    expect(record.status).toBe("dead")
    expect(record.attemptCount).toBe(MAX_ATTEMPTS)
    const resultMessages = await readResultMessages()
    assertSchema(
      effectResultMessageInvariantsSchema,
      { effects: await readEffectRecords(), resultMessages },
      "exhausted effect result message invariants",
    )
    expect(
      resultMessages.filter(
        (message) => message.idempotencyKey === effectResultIdempotencyKey(effectId, "failure"),
      ),
    ).toHaveLength(1)
  })

  it(
    "retires a recovery-managed effect through the recovery coordinator and stops ordinary delivery",
    { timeout: 30_000 },
    async () => {
      await runtime.repository.resetForTesting()
      const actorRef = runtime.ref(ContractRecoveryActor, RECOVERY_ACTOR_ID)
      await actorRef.start({ index: 0, handlerMode: "succeed" })
      const [stagedEffect, ...extraEffects] = await readEffectRecords()
      if (!stagedEffect) throw new Error("expected the recovery-managed effect to be staged")
      expect(extraEffects).toEqual([])
      const effectId = stagedEffect.effectId

      const [binding] = await readAll<{
        recovery_operation: string | null
        status_operation: string | null
        retired_at_ms: number | null
      }>(
        `SELECT recovery_operation, status_operation, retired_at_ms
         FROM ${runtime.repository.table("effect_recoveries")}
         WHERE effect_id = ?`,
        [effectId],
      )
      if (!binding) throw new Error("expected a recovery binding for the staged effect")
      expect(binding.recovery_operation).toBe("recover")
      expect(binding.status_operation).toBe("inspect")
      expect(binding.retired_at_ms).toBeNull()

      const claimed = await claimEffectAs("recovery-owner")
      expect(claimed.id).toBe(effectId)
      expect(claimed.status).toBe("processing")
      expect(claimed.claimed_by).toBe("recovery-owner")
      advance(PROCESS_ALIVE_THRESHOLD_MILLISECONDS + 1)
      await actorRef.check()

      const retired = await readEffectRecord(effectId)
      expect(retired).toMatchObject({
        status: "completed",
        attemptCount: 1,
        claimedBy: null,
        resultJson: null,
        errorJson: null,
      })
      const [retiredBinding] = await readAll<{ retired_at_ms: number | null }>(
        `SELECT retired_at_ms
         FROM ${runtime.repository.table("effect_recoveries")}
         WHERE effect_id = ?`,
        [effectId],
      )
      if (!retiredBinding) throw new Error("expected a retired recovery binding")
      expect(Number(retiredBinding.retired_at_ms)).toBe(simulatedNow)

      const expectedPayload = {
        effectId,
        arguments: { index: 0, handlerMode: "succeed" },
        outcome: "retired",
      }
      const callbacks = (await readMessageIdentities()).filter(
        (message) => message.deliveryMode === "internal",
      )
      expect(callbacks).toHaveLength(2)
      const recoveryMessage = callbacks.find((message) => message.operation === "recover")
      if (!recoveryMessage) throw new Error("expected a recovery callback message")
      expect(recoveryMessage).toMatchObject({
        actorType: ContractRecoveryActor.actorType,
        actorId: RECOVERY_ACTOR_ID,
        operation: "recover",
        deliveryMode: "internal",
        idempotencyKey: `effect:${effectId}:recovery`,
      })
      expect(JSON.parse(recoveryMessage.argumentsJson)).toEqual(expectedPayload)
      const statusMessage = callbacks.find((message) => message.operation === "inspect")
      if (!statusMessage) throw new Error("expected a status callback message")
      expect(statusMessage).toMatchObject({
        actorType: ContractRecoveryActor.actorType,
        actorId: RECOVERY_ACTOR_ID,
        operation: "inspect",
        deliveryMode: "internal",
      })
      expect(statusMessage.idempotencyKey).toMatch(
        new RegExp(`^effect:${effectId}:check:[0-9a-f-]+$`),
      )
      expect(JSON.parse(statusMessage.argumentsJson)).toEqual(expectedPayload)

      const resultMessages = await readResultMessages()
      expect(resultMessages).toEqual([])
      assertSchema(
        effectResultMessageInvariantsSchema,
        { effects: await readEffectRecords(), resultMessages },
        "recovery-managed effect result message invariants",
      )

      await expect(
        runtime.repository.completeEffect(claimed, { late: true }),
      ).rejects.toBeInstanceOf(LostActivation)
      await expect(
        runtime.repository.failEffect({
          effect: claimed,
          error: new Error("late recovery owner failure"),
          retryable: true,
        }),
      ).rejects.toBeInstanceOf(LostActivation)
      expect(await readEffectRecord(effectId)).toEqual(retired)

      await runtime.worker().runUntilIdle()
      const snapshot = await actorRef.snapshot()
      expect(snapshot.callbacks).toEqual([
        { callback: "recover", ...expectedPayload },
        { callback: "inspect", ...expectedPayload },
      ])
    },
  )

  it(
    "rolls back messages enqueued and effect rows written in a host transaction and keeps them on commit",
    { timeout: 30_000 },
    async () => {
      const seed = SEEDS.hostTransactionRollback
      await checkWithSeed(seed, async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.constantFrom("commit", "rollback"),
            fc.constantFrom("internal", "async"),
            fc.integer({ min: 1, max: 4 }),
            fc.integer({ min: 1, max: 3 }),
            fc.boolean(),
            fc.uuid(),
            async (outcome, mode, messageCount, stagedEffectCount, withKey, scopeId) => {
              await runtime.repository.resetForTesting()
              const actorId = `contract-host-target-${scopeId}`
              const expectedEffectIds = Array.from(
                { length: stagedEffectCount },
                (_, index) => `host-effect-${scopeId}-${index}`,
              )
              let aborted = false
              try {
                await runtime.settings.database.transaction(
                  async (connection: DatabaseConnection) => {
                    let firstMessage: MessageRow | undefined
                    for (let index = 0; index < messageCount; index += 1) {
                      const idempotencyKey = withKey ? `host-${scopeId}-${index}` : undefined
                      if (mode === "internal") {
                        const message = await runtime.enqueueInternalMessageInTransaction(
                          connection,
                          {
                            actorType: ContractHostTarget.actorType,
                            actorId,
                            operation: "record",
                            argumentsValue: { value: index },
                            ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
                          },
                        )
                        firstMessage ??= message
                      } else {
                        const message = await runtime.repository.enqueueInTransaction(connection, {
                          actorType: ContractHostTarget.actorType,
                          actorId,
                          operation: "record",
                          deliveryMode: "async",
                          arguments: { value: index },
                          initialState: { value: 0 },
                          stateVersion: 1,
                          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
                        })
                        firstMessage ??= message
                      }
                    }
                    if (!firstMessage) throw new Error("expected a message in the host transaction")
                    // Messages use the supported runtime and repository enqueue paths.
                    // The runtime has no public API for staging effects on a
                    // caller-supplied connection, so the effect-row inserts below are
                    // a database-level check that the same host transaction keeps or
                    // rolls back rows written with the columns turn completion writes.
                    for (let index = 0; index < stagedEffectCount; index += 1) {
                      await connection.run(
                        `INSERT INTO ${effectTable()}
                         (id, message_id, instance_id, name, arguments, success_operation, failure_operation,
                          status, max_attempts, available_at_ms, position)
                         VALUES (?, ?, ?, ?, ?, NULL, NULL, 'pending', ?, ?, ?)`,
                        [
                          expectedEffectIds[index],
                          firstMessage.id,
                          firstMessage.instance_id,
                          EFFECT_NAME,
                          JSON.stringify({ index }),
                          MAX_ATTEMPTS,
                          simulatedNow,
                          index,
                        ],
                      )
                    }
                    if (outcome === "rollback") throw new HostTransactionAbort()
                  },
                )
              } catch (error) {
                if (error instanceof HostTransactionAbort) {
                  aborted = true
                } else {
                  throw error
                }
              }
              expect(aborted).toBe(outcome === "rollback")
              const messages = await readMessageIdentities()
              const effects = await readEffectRecords()
              assertSchema(
                hostTransactionPostconditionSchema,
                {
                  outcome,
                  enqueuedMessageCount: messageCount,
                  stagedEffectCount,
                  remainingMessages: messages,
                  remainingEffectIds: effects.map((effect) => effect.effectId),
                },
                `host transaction postcondition for ${outcome}`,
              )
              if (outcome === "rollback") {
                expect(messages).toEqual([])
                expect(effects).toEqual([])
                expect(await runtime.worker().runUntilIdle()).toBe(0)
              } else {
                expect(messages).toHaveLength(messageCount)
                expect(effects.map((effect) => effect.effectId).sort()).toEqual(
                  [...expectedEffectIds].sort(),
                )
                expect(await runtime.worker().runUntilIdle()).toBe(messageCount)
                const expectedValue = (messageCount * (messageCount - 1)) / 2
                await expect(
                  runtime.ref(ContractHostTarget, actorId).snapshot(),
                ).resolves.toMatchObject({ value: expectedValue })
                assertSchema(
                  idempotentSendInvariantsSchema,
                  { messages: await readMessageIdentities() },
                  "committed host transaction invariants",
                )
              }
            },
          ),
          { seed },
        )
      })
    },
  )
})
