import { afterEach, beforeEach, describe, expect, it } from "vitest"
import fc from "fast-check"
import { z } from "zod"
import { Actor, broadcastValue } from "../../src/actor.js"
import type { BroadcastEvent } from "../../src/configuration.js"
import { LostActivation } from "../../src/errors.js"
import { createRuntime, type SolidObjectsRuntime } from "../../src/runtime.js"
import { sqlite } from "../../src/database/sqlite.js"
import type { DatabaseConnection } from "../../src/database/types.js"
import type { BroadcastRow } from "../../src/records.js"
import {
  broadcastClaimPreconditionSchema,
  broadcastClaimantProcessSchema,
  broadcastDeliveryInvariantSchema,
  broadcastDeliveryPostconditionSchema,
  broadcastRecordSchema,
  broadcastStaleClaimantPreconditionSchema,
  broadcastTakeoverPostconditionSchema,
  staleBroadcastClaimantPostconditionSchema,
  type BroadcastClaimSource,
  type BroadcastClaimantProcess,
  type BroadcastDeliveryEvent,
  type BroadcastDeliveryOutcome,
  type BroadcastRecord,
} from "../../src/contracts/broadcast-outbox.js"
import { controlledDatabaseClock } from "../support/fenced-commit.js"

const PROCESS_ALIVE_THRESHOLD_MILLISECONDS = 1_000
const MAX_ATTEMPTS = 4
const RETRY_DELAY_MILLISECONDS = 1_000
const TABLE_PREFIX = "broadcast_reclaim_contract_"
const SOURCE_ACTOR_TYPE = "ContractReclaimActor"
const START_MILLISECONDS = 1_800_000_000_000

const ACTOR_IDS = ["contract-reclaim-a", "contract-reclaim-b", "contract-reclaim-c"] as const

const STALE_OWNER_STATES = ["old-heartbeat", "draining", "stopped", "missing"] as const
type StaleOwnerState = (typeof STALE_OWNER_STATES)[number]

const RECLAIM_BRANCHES = ["refuse-own-reclaim", "different-process-takeover"] as const
type ReclaimBranch = (typeof RECLAIM_BRANCHES)[number]

const LATE_CLAIMANT_ACTIONS = ["complete", "fail"] as const
type LateClaimantAction = (typeof LATE_CLAIMANT_ACTIONS)[number]

const SAME_PROCESS_RECLAIM_SEEDS = {
  staleOwnerSkippedOrTakenOver: 7_409_263,
} as const

class ContractReclaimActor extends Actor {
  static override readonly actorType = SOURCE_ACTOR_TYPE

  count = 0

  increment(input: { by: number }): void {
    this.count += input.by
  }

  override observables() {
    return { count: broadcastValue(this.count) }
  }
}

let simulatedNow = 0
let runtime: SolidObjectsRuntime
let receivedEvents: BroadcastDeliveryEvent[] = []

beforeEach(async () => {
  simulatedNow = START_MILLISECONDS
  receivedEvents = []
  const database = controlledDatabaseClock(sqlite({ path: ":memory:" }), () => simulatedNow)
  runtime = createRuntime({
    database: database.database,
    tableNamePrefix: TABLE_PREFIX,
    processAliveThresholdMilliseconds: PROCESS_ALIVE_THRESHOLD_MILLISECONDS,
    retryDelayMilliseconds: () => RETRY_DELAY_MILLISECONDS,
    maxAttempts: MAX_ATTEMPTS,
    claimScanLimit: 100,
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    authorizeSubscription: () => true,
    broadcast: async (event: BroadcastEvent) => {
      receivedEvents.push(event as unknown as BroadcastDeliveryEvent)
    },
  })
  runtime.register(ContractReclaimActor)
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
    if (!(error instanceof Error)) throw error
    throw new Error(`fast-check seed ${seed}: ${error.message}`, { cause: error })
  }
}

async function readAll<Row extends object>(
  sql: string,
  parameters: readonly unknown[] = [],
): Promise<Row[]> {
  return runtime.settings.database.connection((connection: DatabaseConnection) =>
    connection.all<Row>(sql, parameters),
  )
}

async function executeSql(sql: string, parameters: readonly unknown[] = []): Promise<void> {
  await runtime.settings.database.connection(async (connection) => {
    await connection.run(sql, parameters)
  })
}

function broadcastsTable(): string {
  return runtime.repository.table("broadcasts")
}

type BroadcastRowWithFailure = BroadcastRow & { failed_at_ms?: number | bigint | null }

function toBroadcastRecord(row: BroadcastRowWithFailure): BroadcastRecord {
  return assertSchema(
    broadcastRecordSchema,
    {
      id: row.id,
      messageId: row.message_id,
      instanceId: row.instance_id,
      actorType: row.actor_type,
      actorId: row.actor_id,
      stateRevision: Number(row.state_revision),
      observablesJson: row.observables,
      invalidationsJson: row.invalidations ?? "[]",
      status: row.status,
      attemptCount: Number(row.attempt_count),
      availableAtMilliseconds: Number(row.available_at_ms),
      failedAtMilliseconds:
        row.failed_at_ms === undefined || row.failed_at_ms === null
          ? null
          : Number(row.failed_at_ms),
      claimedBy: row.claimed_by,
      errorJson: row.error,
    },
    `broadcast record ${row.id}`,
  )
}

async function readBroadcastRecords(): Promise<BroadcastRecord[]> {
  const rows = await readAll<BroadcastRowWithFailure>(
    `SELECT * FROM ${broadcastsTable()} WHERE actor_type = ? ORDER BY available_at_ms, id`,
    [SOURCE_ACTOR_TYPE],
  )
  return rows.map(toBroadcastRecord)
}

async function readBroadcastRecord(id: string): Promise<BroadcastRecord> {
  const rows = await readAll<BroadcastRowWithFailure>(
    `SELECT * FROM ${broadcastsTable()} WHERE id = ?`,
    [id],
  )
  const row = rows[0]
  if (!row) throw new Error(`expected broadcast ${id} to exist`)
  return toBroadcastRecord(row)
}

type ProcessOwnerRow = {
  id: string
  shutdown_state: BroadcastClaimantProcess["shutdownState"]
  heartbeat_at_ms: number | bigint
}

async function readProcessOwner(processId: string): Promise<BroadcastClaimantProcess | null> {
  const rows = await readAll<ProcessOwnerRow>(
    `SELECT id, shutdown_state, heartbeat_at_ms FROM ${runtime.repository.table("processes")} WHERE id = ?`,
    [processId],
  )
  const row = rows[0]
  if (!row) return null
  return assertSchema(
    broadcastClaimantProcessSchema,
    {
      processId: row.id,
      shutdownState: row.shutdown_state,
      heartbeatAtMilliseconds: Number(row.heartbeat_at_ms),
    },
    `claimant process ${processId}`,
  )
}

async function resetSample(): Promise<void> {
  await runtime.repository.resetForTesting()
  receivedEvents = []
}

async function sendIncrement(actorId: string, by: number): Promise<void> {
  await runtime.ref(ContractReclaimActor, actorId).send.increment({ by })
}

async function drainActorMessages(): Promise<void> {
  await runtime.worker().runUntilIdle()
}

async function makeProcessStale(processId: string, staleState: StaleOwnerState): Promise<void> {
  const processes = runtime.repository.table("processes")
  switch (staleState) {
    case "old-heartbeat":
      advance(PROCESS_ALIVE_THRESHOLD_MILLISECONDS + 1)
      return
    case "draining":
      await executeSql(`UPDATE ${processes} SET shutdown_state = 'draining' WHERE id = ?`, [
        processId,
      ])
      return
    case "stopped":
      await executeSql(`UPDATE ${processes} SET shutdown_state = 'stopped' WHERE id = ?`, [
        processId,
      ])
      return
    case "missing":
      await executeSql(`DELETE FROM ${processes} WHERE id = ?`, [processId])
      return
  }
}

interface ClaimResult {
  before: BroadcastRecord
  claimed: BroadcastRecord
  raw: BroadcastRow
  source: BroadcastClaimSource
}

async function claimBroadcastAs(processId: string): Promise<ClaimResult | undefined> {
  const beforeRecords = await readBroadcastRecords()
  const raw = await runtime.repository.claimBroadcast(processId)
  if (!raw) return undefined
  const previous = beforeRecords.find((record) => record.id === raw.id)
  if (!previous) throw new Error(`expected broadcast ${raw.id} to exist before its claim`)
  const source: BroadcastClaimSource =
    previous.status === "pending"
      ? "pending"
      : previous.status === "processing"
        ? "stale-processing"
        : (() => {
            throw new Error(`broadcast ${raw.id} was ${previous.status} and could not be claimed`)
          })()
  const claimed = await readBroadcastRecord(raw.id)
  const previousOwner =
    previous.claimedBy === null ? null : await readProcessOwner(previous.claimedBy)
  assertSchema(
    broadcastClaimPreconditionSchema,
    {
      broadcasts: beforeRecords,
      claimed,
      processId,
      claimedFrom: source,
      nowMilliseconds: simulatedNow,
      previousOwner,
      processAliveThresholdMilliseconds: PROCESS_ALIVE_THRESHOLD_MILLISECONDS,
    },
    `broadcast claim precondition for ${raw.id}`,
  )
  const returned = toBroadcastRecord(raw)
  expect(returned).toEqual(claimed)
  return { before: previous, claimed, raw, source }
}

async function executeClaimedBroadcast(claim: ClaimResult): Promise<BroadcastRecord> {
  await runtime.executeBroadcast(claim.raw)
  return readBroadcastRecord(claim.claimed.id)
}

function assertDelivery(
  before: BroadcastRecord,
  after: BroadcastRecord,
  outcome: BroadcastDeliveryOutcome,
  label: string,
): void {
  assertSchema(
    broadcastDeliveryPostconditionSchema,
    {
      before,
      after,
      outcome,
      processId: before.claimedBy,
      maxAttempts: MAX_ATTEMPTS,
      retryDelayMilliseconds: runtime.settings.retryDelayMilliseconds(before.attemptCount),
      nowMilliseconds: simulatedNow,
    },
    label,
  )
}

async function assertDeliveryInvariant(): Promise<void> {
  const broadcasts = await readBroadcastRecords()
  assertSchema(
    broadcastDeliveryInvariantSchema,
    { broadcasts, events: receivedEvents },
    "broadcast delivery invariants",
  )
}

describe("same-process stale broadcast reclaim", () => {
  it(
    "keeps a process off its own stale broadcast while another process may take it over",
    { timeout: 60_000 },
    async () => {
      const seed = SAME_PROCESS_RECLAIM_SEEDS.staleOwnerSkippedOrTakenOver
      await checkWithSeed(seed, async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.record({
              actors: fc.uniqueArray(fc.constantFrom(...ACTOR_IDS), {
                minLength: 2,
                maxLength: 3,
              }),
              ownerProcessSerial: fc.integer({ min: 1, max: 1_000_000 }),
              otherProcessSerial: fc.integer({ min: 1, max: 1_000_000 }),
              staleState: fc.constantFrom<StaleOwnerState>(...STALE_OWNER_STATES),
              branch: fc.constantFrom<ReclaimBranch>(...RECLAIM_BRANCHES),
              lateAction: fc.constantFrom<LateClaimantAction>(...LATE_CLAIMANT_ACTIONS),
              by: fc.integer({ min: 1, max: 3 }),
            }),
            async (scenario) => {
              await resetSample()
              const [primaryActor, ...otherActors] = scenario.actors
              if (!primaryActor) throw new Error("expected a primary actor")
              const ownerProcess = `contract-reclaim-owner-${scenario.ownerProcessSerial}`
              const otherProcess = `contract-reclaim-taker-${scenario.otherProcessSerial}`

              await sendIncrement(primaryActor, scenario.by)
              await drainActorMessages()
              await runtime.repository.registerProcess(ownerProcess, "broadcast_worker")
              const original = await claimBroadcastAs(ownerProcess)
              if (!original) throw new Error("expected the original claim")
              expect(original.source).toBe("pending")
              expect(original.claimed.claimedBy).toBe(ownerProcess)
              expect(original.claimed.attemptCount).toBe(1)
              const originalClaimed = original.claimed

              advance(1)
              for (const actorId of otherActors) {
                await sendIncrement(actorId, scenario.by)
              }
              await drainActorMessages()

              await makeProcessStale(ownerProcess, scenario.staleState)

              // P must skip its own stale broadcast and still claim another
              // eligible broadcast without starving behind the excluded row.
              const nextClaim = await claimBroadcastAs(ownerProcess)
              if (!nextClaim) throw new Error("expected another eligible broadcast to be claimable")
              expect(nextClaim.source).toBe("pending")
              expect(nextClaim.claimed.id).not.toBe(originalClaimed.id)
              expect(otherActors).toContain(nextClaim.claimed.actorId)
              expect(nextClaim.claimed.claimedBy).toBe(ownerProcess)
              expect(nextClaim.claimed.attemptCount).toBe(1)

              const untouched = await readBroadcastRecord(originalClaimed.id)
              expect(untouched).toEqual(originalClaimed)
              expect(untouched.attemptCount).toBe(originalClaimed.attemptCount)

              if (scenario.branch === "refuse-own-reclaim") {
                // The original claim stays valid for P even after P is stale.
                const delivered = await executeClaimedBroadcast(original)
                assertDelivery(originalClaimed, delivered, "delivered", "same-process delivery")
                expect(delivered.status).toBe("delivered")
                expect(delivered.claimedBy).toBeNull()
                expect(delivered.attemptCount).toBe(originalClaimed.attemptCount)
                expect(receivedEvents).toHaveLength(1)
                await assertDeliveryInvariant()
                return
              }

              await runtime.repository.registerProcess(otherProcess, "broadcast_worker")
              const takeover = await claimBroadcastAs(otherProcess)
              if (!takeover) throw new Error("expected a different process to take over")
              expect(takeover.source).toBe("stale-processing")
              expect(takeover.claimed.id).toBe(originalClaimed.id)
              expect(takeover.claimed.claimedBy).toBe(otherProcess)
              expect(takeover.claimed.attemptCount).toBe(originalClaimed.attemptCount + 1)
              assertSchema(
                broadcastTakeoverPostconditionSchema,
                {
                  crashed: originalClaimed,
                  takeover: takeover.claimed,
                  crashedProcessId: ownerProcess,
                  takeoverProcessId: otherProcess,
                },
                "broadcast stale takeover",
              )

              const beforeLateAction = takeover.claimed
              if (scenario.lateAction === "complete") {
                await expect(
                  runtime.repository.completeBroadcast(original.raw),
                ).rejects.toBeInstanceOf(LostActivation)
              } else {
                await expect(
                  runtime.repository.failBroadcast(original.raw, new Error("stale claimant")),
                ).rejects.toBeInstanceOf(LostActivation)
              }
              const afterLateAction = await readBroadcastRecord(originalClaimed.id)
              assertSchema(
                broadcastStaleClaimantPreconditionSchema,
                {
                  broadcast: beforeLateAction,
                  staleClaimantId: ownerProcess,
                },
                "broadcast stale claimant precondition",
              )
              assertSchema(
                staleBroadcastClaimantPostconditionSchema,
                {
                  before: beforeLateAction,
                  after: afterLateAction,
                  staleClaimantId: ownerProcess,
                  refusedOperations: [scenario.lateAction],
                },
                "broadcast stale claimant postcondition",
              )
              expect(afterLateAction).toEqual(beforeLateAction)

              const delivered = await executeClaimedBroadcast(takeover)
              assertDelivery(takeover.claimed, delivered, "delivered", "takeover delivery")
              expect(delivered.status).toBe("delivered")
              expect(delivered.claimedBy).toBeNull()
              expect(delivered.attemptCount).toBe(takeover.claimed.attemptCount)
              expect(receivedEvents).toHaveLength(1)
              await assertDeliveryInvariant()
            },
          ),
          { seed, numRuns: 16 },
        )
      })
    },
  )

  it("lets a process claim a broadcast it failed back to pending after the retry delay", async () => {
    await resetSample()
    const actorId = ACTOR_IDS[0]
    const processId = "contract-reclaim-retry-worker"
    await sendIncrement(actorId, 1)
    await drainActorMessages()
    await runtime.repository.registerProcess(processId, "broadcast_worker")

    const first = await claimBroadcastAs(processId)
    if (!first) throw new Error("expected the original pending claim")
    expect(first.source).toBe("pending")
    expect(first.claimed.attemptCount).toBe(1)

    await runtime.repository.failBroadcast(first.raw, new Error("receiver failed once"))
    const pendingAgain = await readBroadcastRecord(first.claimed.id)
    expect(pendingAgain.status).toBe("pending")
    expect(pendingAgain.claimedBy).toBeNull()
    expect(pendingAgain.attemptCount).toBe(1)
    expect(await claimBroadcastAs(processId)).toBeUndefined()
    expect(await readBroadcastRecord(first.claimed.id)).toEqual(pendingAgain)

    advance(RETRY_DELAY_MILLISECONDS)
    const reclaimed = await claimBroadcastAs(processId)
    if (!reclaimed) throw new Error("expected the failed broadcast to be claimable again")
    expect(reclaimed.source).toBe("pending")
    expect(reclaimed.claimed.id).toBe(first.claimed.id)
    expect(reclaimed.claimed.claimedBy).toBe(processId)
    expect(reclaimed.claimed.attemptCount).toBe(2)

    const delivered = await executeClaimedBroadcast(reclaimed)
    assertDelivery(reclaimed.claimed, delivered, "delivered", "pending retry delivery")
    expect(delivered.status).toBe("delivered")
    expect(delivered.claimedBy).toBeNull()
    expect(delivered.attemptCount).toBe(2)
  })
})
