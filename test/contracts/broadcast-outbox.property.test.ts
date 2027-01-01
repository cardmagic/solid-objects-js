import { afterEach, beforeEach, describe, expect, it } from "vitest"
import fc from "fast-check"
import { z } from "zod"
import { Actor, broadcastInvalidation, broadcastValue } from "../../src/actor.js"
import type { BroadcastEvent } from "../../src/configuration.js"
import { LostActivation, NonRetryableError } from "../../src/errors.js"
import { createRuntime, type SolidObjectsRuntime } from "../../src/runtime.js"
import { sqlite } from "../../src/database/sqlite.js"
import type { DatabaseConnection } from "../../src/database/types.js"
import type { BroadcastRow, MessageRow } from "../../src/records.js"
import {
  broadcastClaimPreconditionSchema,
  broadcastClaimantProcessSchema,
  broadcastDeadLetterRetryPostconditionSchema,
  broadcastDeliveryEventSchema,
  broadcastDeliveryInvariantSchema,
  broadcastDeliveryPostconditionSchema,
  broadcastMessageFactSchema,
  broadcastNonDeadRetryPostconditionSchema,
  broadcastProjectionExpectationSchema,
  broadcastRecordSchema,
  broadcastStagingInvariantSchema,
  broadcastStagingPostconditionSchema,
  broadcastStaleClaimantPreconditionSchema,
  broadcastTakeoverPostconditionSchema,
  staleBroadcastClaimantPostconditionSchema,
  type BroadcastClaimPrecondition,
  type BroadcastClaimSource,
  type BroadcastClaimantProcess,
  type BroadcastDeliveryEvent,
  type BroadcastDeliveryOutcome,
  type BroadcastMessageFact,
  type BroadcastProjectionExpectation,
  type BroadcastRecord,
  type BroadcastStagingOutcome,
} from "../../src/contracts/broadcast-outbox.js"
import { controlledDatabaseClock } from "../support/fenced-commit.js"

const PROCESS_ALIVE_THRESHOLD_MILLISECONDS = 1_000
const MAX_ATTEMPTS = 4
const RETRY_DELAY_MILLISECONDS = 1_000
const TABLE_PREFIX = "broadcast_outbox_contract_"
const SOURCE_ACTOR_TYPE = "ContractBroadcastActor"
const ACTOR_A = "contract-origin-a"
const ACTOR_B = "contract-origin-b"

const BROADCAST_OUTBOX_SEEDS = {
  committedTurnsBroadcast: 4_817_231,
  atLeastOnceAcrossCrashes: 5_926_417,
  retryExhaustionToDead: 2_731_964,
  staleClaimantRefused: 8_149_505,
  manualRetryDeadBroadcast: 3_648_279,
  blockedInstanceDoesNotBlockOthers: 6_305_812,
} as const

const COMMIT_OPERATIONS = ["increment", "incrementAndInvalidate", "invalidate", "noChange"] as const
type CommitOperation = (typeof COMMIT_OPERATIONS)[number]

const FAILURE_OPERATIONS = ["failRaise", "failReject"] as const
type FailureOperation = (typeof FAILURE_OPERATIONS)[number]

type BroadcastOperation = CommitOperation | FailureOperation

const CRASH_POINTS = ["after-claim", "after-receiver"] as const
type CrashPoint = (typeof CRASH_POINTS)[number]

const STALE_CLAIMANT_ACTIONS = ["complete", "fail"] as const
type StaleClaimantAction = (typeof STALE_CLAIMANT_ACTIONS)[number]

const FAILURE_MODES = ["error", "non-retryable"] as const
type FailureMode = (typeof FAILURE_MODES)[number]

interface OperationInput {
  operation: BroadcastOperation
  by: number
}

class ContractBroadcastActor extends Actor {
  static override readonly actorType = SOURCE_ACTOR_TYPE

  count = 0
  label = "initial-label"
  note = "initial-note"

  increment(input: { by: number }): void {
    this.count += input.by
    this.label = `${this.label}/${input.by}`
  }

  incrementAndInvalidate(input: { by: number; note: string }): void {
    this.count += input.by
    this.label = `${this.label}/${input.by}`
    this.note = input.note
  }

  invalidate(input: { note: string }): void {
    this.note = input.note
  }

  noChange(): void {}

  failRaise(input: { by: number }): void {
    this.count += input.by
    throw new Error("contract actor failed after changing state")
  }

  failReject(input: { by: number }): void {
    this.count += input.by
    this.reject("contract_broadcast_rejected", {
      message: "contract actor rejected its turn",
    })
  }

  override observables() {
    return {
      count: broadcastValue(this.count),
      label: broadcastValue(this.label),
      note: broadcastInvalidation(this.note),
    }
  }
}

let simulatedNow = 0
let runtime: SolidObjectsRuntime
let receivedEvents: BroadcastDeliveryEvent[] = []
let receiverHandler: (event: BroadcastDeliveryEvent) => void | Promise<void> = () => {}
let claimCount = 0

beforeEach(async () => {
  simulatedNow = Date.now()
  receivedEvents = []
  receiverHandler = () => {}
  claimCount = 0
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
      const delivered = event as unknown as BroadcastDeliveryEvent
      receivedEvents.push(delivered)
      await receiverHandler(delivered)
    },
  })
  runtime.register(ContractBroadcastActor)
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

function messagesTable(): string {
  return runtime.repository.table("messages")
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

async function readMessageRows(): Promise<MessageRow[]> {
  return readAll<MessageRow>(
    `SELECT * FROM ${messagesTable()} WHERE actor_type = ? ORDER BY created_at_ms, id`,
    [SOURCE_ACTOR_TYPE],
  )
}

async function resetSample(): Promise<void> {
  await runtime.repository.resetForTesting()
  receivedEvents = []
  receiverHandler = () => {}
  claimCount = 0
  noteSerials.clear()
}

async function sendOperation(actorId: string, input: OperationInput): Promise<void> {
  const serial = (noteSerials.get(actorId) ?? 0) + 1
  noteSerials.set(actorId, serial)
  const note = `${actorId}-note-${serial}`
  const ref = runtime.ref(ContractBroadcastActor, actorId)
  switch (input.operation) {
    case "increment":
      await ref.send.increment({ by: input.by })
      return
    case "incrementAndInvalidate":
      await ref.send.incrementAndInvalidate({ by: input.by, note })
      return
    case "invalidate":
      await ref.send.invalidate({ note })
      return
    case "noChange":
      await ref.send.noChange()
      return
    case "failRaise":
      await ref.send.failRaise({ by: input.by })
      return
    case "failReject":
      await ref.send.failReject({ by: input.by })
      return
  }
}

const noteSerials = new Map<string, number>()

function messageFactFromRow(row: MessageRow): BroadcastMessageFact {
  const completed = row.completed_at_ms !== null
  const committed = completed && row.error === null && row.rejection === null
  return assertSchema(
    broadcastMessageFactSchema,
    {
      messageId: row.id,
      instanceId: row.instance_id,
      actorType: row.actor_type,
      actorId: row.actor_id,
      sequence: Number(row.sequence),
      operation: row.operation,
      committed,
    },
    `message fact ${row.id}`,
  )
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

interface ClaimResult {
  before: BroadcastRecord
  claimed: BroadcastRecord
  raw: BroadcastRow
  source: BroadcastClaimSource
}

async function claimBroadcast(): Promise<ClaimResult | undefined> {
  claimCount += 1
  const processId = `contract-broadcast-worker-${claimCount}`
  await runtime.repository.registerProcess(processId, "broadcast_worker")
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

function assertDeliveryInvariant(events: readonly BroadcastDeliveryEvent[]): Promise<void> {
  return readBroadcastRecords().then((broadcasts) => {
    assertSchema(
      broadcastDeliveryInvariantSchema,
      { broadcasts, events },
      "broadcast delivery invariants",
    )
  })
}

async function drainActorMessages(): Promise<MessageRow[]> {
  const rows = await readMessageRows()
  const maxPasses = 1 + MAX_ATTEMPTS * Math.max(1, rows.length)
  for (let pass = 0; pass < maxPasses; pass += 1) {
    await runtime.worker().runUntilIdle()
    const messages = await readMessageRows()
    if (messages.every((row) => row.completed_at_ms !== null)) return messages
    advance(RETRY_DELAY_MILLISECONDS)
  }
  throw new Error("actor messages did not settle within the attempt budget")
}

function expectedProjection(
  operation: BroadcastOperation,
  stateBefore: { count: number; label: string; note: string },
  input: { by: number; noteSerial: number },
  actorId: string,
  messageId: string,
  instanceId: string,
  sequence: number,
): {
  state: { count: number; label: string; note: string }
  expectation: BroadcastProjectionExpectation | undefined
  failure: boolean
} {
  const state = { ...stateBefore }
  let changedCount = false
  let changedLabel = false
  let changedNote = false
  let failure = false
  switch (operation) {
    case "increment":
      state.count += input.by
      state.label = `${state.label}/${input.by}`
      changedCount = true
      changedLabel = true
      break
    case "incrementAndInvalidate":
      state.count += input.by
      state.label = `${state.label}/${input.by}`
      state.note = `${actorId}-note-${input.noteSerial}`
      changedCount = true
      changedLabel = true
      changedNote = true
      break
    case "invalidate":
      state.note = `${actorId}-note-${input.noteSerial}`
      changedNote = true
      break
    case "noChange":
      break
    case "failRaise":
    case "failReject":
      failure = true
      break
  }
  if (failure) return { state: stateBefore, expectation: undefined, failure }
  if (!changedCount && !changedLabel && !changedNote) {
    return { state, expectation: undefined, failure }
  }
  const observables: Record<string, number | string> = {}
  if (changedCount) observables.count = state.count
  if (changedLabel) observables.label = state.label
  const invalidations: string[] = []
  if (changedNote) invalidations.push("note")
  return {
    state,
    expectation: assertSchema(
      broadcastProjectionExpectationSchema,
      {
        messageId,
        instanceId,
        actorType: SOURCE_ACTOR_TYPE,
        actorId,
        stateRevision: sequence,
        observablesJson: JSON.stringify(observables),
        invalidationsJson: JSON.stringify(invalidations),
      },
      `expected broadcast projection for ${messageId}`,
    ),
    failure: false,
  }
}

describe("broadcast outbox delivery contract", () => {
  it(
    "leaves a broadcast only for committed turns and with their observable projection",
    { timeout: 60_000 },
    async () => {
      const seed = BROADCAST_OUTBOX_SEEDS.committedTurnsBroadcast
      await checkWithSeed(seed, async () => {
        const operationArbitrary = fc.oneof(
          { weight: 4, arbitrary: fc.constantFrom<CommitOperation>(...COMMIT_OPERATIONS) },
          { weight: 1, arbitrary: fc.constantFrom<FailureOperation>(...FAILURE_OPERATIONS) },
        )
        const scenarioArbitrary = fc.record({
          failingActor: fc.constantFrom<"a" | "b">("a", "b"),
          failureOperation: fc.constantFrom<FailureOperation>(...FAILURE_OPERATIONS),
          failureBy: fc.integer({ min: 1, max: 3 }),
          operationsA: fc.array(operationArbitrary, { minLength: 0, maxLength: 3 }),
          operationsB: fc.array(operationArbitrary, { minLength: 0, maxLength: 3 }),
          by: fc.integer({ min: 1, max: 3 }),
        })
        await fc.assert(
          fc.asyncProperty(scenarioArbitrary, async (scenario) => {
            await resetSample()
            const sequences: Record<"a" | "b", OperationInput[]> = {
              a: [
                { operation: "increment", by: scenario.by },
                ...scenario.operationsA.map((operation) => ({
                  operation,
                  by: scenario.by,
                })),
              ],
              b: [
                { operation: "increment", by: scenario.by },
                ...scenario.operationsB.map((operation) => ({
                  operation,
                  by: scenario.by,
                })),
              ],
            }
            sequences[scenario.failingActor] = [
              { operation: scenario.failureOperation, by: scenario.failureBy },
              ...sequences[scenario.failingActor],
            ]
            const actorIds = { a: ACTOR_A, b: ACTOR_B }
            for (const key of ["a", "b"] as const) {
              for (const input of sequences[key]) {
                await sendOperation(actorIds[key], input)
              }
            }
            const messages = await drainActorMessages()
            expect(messages).toHaveLength(sequences.a.length + sequences.b.length)
            const facts = messages.map(messageFactFromRow)
            const broadcasts = await readBroadcastRecords()
            const factsById = new Map(facts.map((fact) => [fact.messageId, fact]))
            const models: Record<"a" | "b", { count: number; label: string; note: string }> = {
              a: { count: 0, label: "initial-label", note: "initial-note" },
              b: { count: 0, label: "initial-label", note: "initial-note" },
            }
            let expectedBroadcastCount = 0
            for (const key of ["a", "b"] as const) {
              const actorRows = messages
                .filter((row) => row.actor_id === actorIds[key])
                .sort((left, right) => Number(left.sequence) - Number(right.sequence))
              expect(actorRows.map((row) => Number(row.sequence))).toEqual(
                Array.from({ length: actorRows.length }, (_, index) => index + 1),
              )
              let serial = 0
              for (const row of actorRows) {
                serial += 1
                const fact = factsById.get(row.id)
                if (!fact) throw new Error(`message ${row.id} has no fact`)
                const parsedArguments = JSON.parse(row.arguments) as { by?: unknown }
                const by = typeof parsedArguments.by === "number" ? parsedArguments.by : 0
                const operation = row.operation as BroadcastOperation
                if (![...COMMIT_OPERATIONS, ...FAILURE_OPERATIONS].includes(operation)) {
                  throw new Error(`unexpected contract operation ${row.operation}`)
                }
                const expected = expectedProjection(
                  operation,
                  models[key],
                  { by, noteSerial: serial },
                  actorIds[key],
                  row.id,
                  row.instance_id,
                  fact.sequence,
                )
                models[key] = expected.state
                const persisted = broadcasts.filter((record) => record.messageId === row.id)
                const outcome: BroadcastStagingOutcome = fact.committed
                  ? "commit"
                  : row.rejection !== null
                    ? "reject"
                    : "raise"
                if (fact.committed && expected.failure) {
                  throw new Error(`failure operation ${operation} committed unexpectedly`)
                }
                if (expected.expectation) expectedBroadcastCount += 1
                assertSchema(
                  broadcastStagingPostconditionSchema,
                  {
                    message: fact,
                    outcome,
                    expected: expected.expectation ? [expected.expectation] : [],
                    persisted,
                  },
                  `broadcast staging postcondition for ${row.id}`,
                )
                if (fact.committed) {
                  expect(persisted).toHaveLength(expected.expectation ? 1 : 0)
                } else {
                  expect(persisted).toHaveLength(0)
                }
              }
            }
            expect(broadcasts).toHaveLength(expectedBroadcastCount)
            assertSchema(
              broadcastStagingInvariantSchema,
              { messages: facts, broadcasts },
              "broadcast staging invariants",
            )
          }),
          { seed, numRuns: 15 },
        )
      })
    },
  )

  it(
    "delivers at least once across crashes and refuses to lose a broadcast to a takeover",
    { timeout: 60_000 },
    async () => {
      const seed = BROADCAST_OUTBOX_SEEDS.atLeastOnceAcrossCrashes
      await checkWithSeed(seed, async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.record({
              crashPoints: fc.array(fc.constantFrom<CrashPoint>(...CRASH_POINTS), {
                minLength: 1,
                maxLength: 2,
              }),
              by: fc.integer({ min: 1, max: 4 }),
            }),
            async (scenario) => {
              await resetSample()
              await sendOperation(ACTOR_A, { operation: "increment", by: scenario.by })
              await drainActorMessages()
              const broadcasts = await readBroadcastRecords()
              expect(broadcasts).toHaveLength(1)
              const initial = broadcasts[0]
              if (!initial) throw new Error("expected one staged broadcast")
              expect(initial.status).toBe("pending")

              let previousClaim: ClaimResult | undefined
              let crashedAfterReceiver = 0
              let claim: ClaimResult | undefined
              const stalledExecutions: Promise<void>[] = []
              const releaseStalledReceivers: Array<() => void> = []
              for (const crashPoint of scenario.crashPoints) {
                claim = await claimBroadcast()
                if (!claim) throw new Error("expected a claimable broadcast")
                expect(claim.claimed.id).toBe(initial.id)
                if (previousClaim) {
                  assertSchema(
                    broadcastTakeoverPostconditionSchema,
                    {
                      crashed: previousClaim.claimed,
                      takeover: claim.claimed,
                      crashedProcessId: previousClaim.claimed.claimedBy,
                      takeoverProcessId: claim.claimed.claimedBy,
                    },
                    `broadcast takeover after ${crashPoint}`,
                  )
                  expect(claim.source).toBe("stale-processing")
                } else {
                  expect(claim.source).toBe("pending")
                }
                previousClaim = claim
                if (crashPoint === "after-receiver") {
                  crashedAfterReceiver += 1
                  const reachedReceiver = Promise.withResolvers<void>()
                  const receiverGate = Promise.withResolvers<void>()
                  let receiverReached = false
                  receiverHandler = () => {
                    receiverReached = true
                    reachedReceiver.resolve()
                    return receiverGate.promise
                  }
                  const stalled = runtime.executeBroadcast(claim.raw)
                  stalledExecutions.push(stalled)
                  await Promise.race([reachedReceiver.promise, stalled])
                  expect(receiverReached).toBe(true)
                  releaseStalledReceivers.push(() => receiverGate.resolve())
                  receiverHandler = () => {}
                }
                claim = undefined
                advance(PROCESS_ALIVE_THRESHOLD_MILLISECONDS + 1)
              }
              if (!claim) {
                claim = await claimBroadcast()
                if (!claim) throw new Error("expected a takeover claim")
              }
              if (previousClaim) {
                assertSchema(
                  broadcastTakeoverPostconditionSchema,
                  {
                    crashed: previousClaim.claimed,
                    takeover: claim.claimed,
                    crashedProcessId: previousClaim.claimed.claimedBy,
                    takeoverProcessId: claim.claimed.claimedBy,
                  },
                  "broadcast takeover before final delivery",
                )
                expect(claim.source).toBe("stale-processing")
              }
              for (const release of releaseStalledReceivers) release()
              const stalledOutcomes = await Promise.allSettled(stalledExecutions)
              for (const outcome of stalledOutcomes) {
                expect(outcome.status).toBe("rejected")
                if (outcome.status === "rejected") {
                  expect(outcome.reason).toBeInstanceOf(LostActivation)
                }
              }
              const delivered = await executeClaimedBroadcast(claim)
              assertDelivery(claim.claimed, delivered, "delivered", "broadcast final delivery")
              expect(delivered.status).toBe("delivered")
              expect(delivered.attemptCount).toBe(scenario.crashPoints.length + 1)
              expect(receivedEvents.length).toBeGreaterThanOrEqual(1 + crashedAfterReceiver)
              await assertDeliveryInvariant(receivedEvents)
            },
          ),
          { seed, numRuns: 12 },
        )
      })
    },
  )

  it(
    "retries a failed broadcast until dead and then allows the next revision to deliver",
    { timeout: 60_000 },
    async () => {
      const seed = BROADCAST_OUTBOX_SEEDS.retryExhaustionToDead
      await checkWithSeed(seed, async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.record({
              by: fc.integer({ min: 1, max: 4 }),
              errorModes: fc.array(fc.constantFrom<FailureMode>(...FAILURE_MODES), {
                minLength: MAX_ATTEMPTS,
                maxLength: MAX_ATTEMPTS,
              }),
            }),
            async (scenario) => {
              await resetSample()
              let errorIndex = 0
              receiverHandler = () => {
                const mode = scenario.errorModes[errorIndex] ?? "error"
                errorIndex += 1
                if (mode === "non-retryable") {
                  throw new NonRetryableError("contract broadcast receiver failed permanently")
                }
                throw new Error("contract broadcast receiver failed")
              }
              await sendOperation(ACTOR_A, { operation: "increment", by: scenario.by })
              await drainActorMessages()
              const staged = await readBroadcastRecords()
              expect(staged).toHaveLength(1)
              const target = staged[0]
              if (!target) throw new Error("expected a staged broadcast")
              expect(target.status).toBe("pending")
              expect(target.attemptCount).toBe(0)

              expect(await runtime.deadLetters.broadcasts.all()).toHaveLength(0)
              for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
                const claim = await claimBroadcast()
                if (!claim) throw new Error(`expected a claim on attempt ${attempt}`)
                expect(claim.claimed.id).toBe(target.id)
                expect(claim.source).toBe("pending")
                const after = await executeClaimedBroadcast(claim)
                const outcome: BroadcastDeliveryOutcome =
                  attempt === MAX_ATTEMPTS ? "dead" : "pending"
                assertDelivery(claim.claimed, after, outcome, `broadcast attempt ${attempt}`)
                expect(after.status).toBe(outcome)
                expect(after.attemptCount).toBe(attempt)
                expect(after.claimedBy).toBeNull()
                expect(after.errorJson).not.toBeNull()
                if (outcome === "pending") {
                  expect(after.availableAtMilliseconds).toBe(
                    simulatedNow + RETRY_DELAY_MILLISECONDS,
                  )
                  expect(await runtime.deadLetters.broadcasts.all()).toHaveLength(0)
                  advance(RETRY_DELAY_MILLISECONDS)
                } else {
                  expect(after.availableAtMilliseconds).toBe(claim.claimed.availableAtMilliseconds)
                  expect(after.attemptCount).toBe(MAX_ATTEMPTS)
                }
              }
              const dead = await readBroadcastRecord(target.id)
              expect(dead.status).toBe("dead")
              const deadLetters = await runtime.deadLetters.broadcasts.all()
              expect(deadLetters.map((row) => row.id)).toEqual([target.id])
              expect(deadLetters[0]?.status).toBe("dead")

              receiverHandler = () => {}
              await sendOperation(ACTOR_A, { operation: "increment", by: scenario.by })
              await drainActorMessages()
              const afterNextRevision = await readBroadcastRecords()
              const nextRevision = afterNextRevision.find(
                (record) => record.actorId === ACTOR_A && record.stateRevision === 2,
              )
              if (!nextRevision) throw new Error("expected the next revision broadcast")
              const nextClaim = await claimBroadcast()
              if (!nextClaim) throw new Error("expected the next revision to be claimable")
              expect(nextClaim.claimed.id).toBe(nextRevision.id)
              expect(nextClaim.source).toBe("pending")
              const nextDelivered = await executeClaimedBroadcast(nextClaim)
              assertDelivery(
                nextClaim.claimed,
                nextDelivered,
                "delivered",
                "next revision delivered after earlier revision died",
              )
              expect(nextDelivered.status).toBe("delivered")
              expect(nextDelivered.attemptCount).toBe(1)
              expect((await readBroadcastRecord(target.id)).status).toBe("dead")
              await assertDeliveryInvariant(receivedEvents)
            },
          ),
          { seed, numRuns: 8 },
        )
      })
    },
  )

  it("marks a broadcast dead when its attempt count already exceeds maxAttempts", async () => {
    await resetSample()
    receiverHandler = () => {
      throw new Error("contract broadcast receiver failed")
    }
    await sendOperation(ACTOR_A, { operation: "increment", by: 1 })
    await drainActorMessages()
    const [staged] = await readBroadcastRecords()
    if (!staged) throw new Error("expected a staged broadcast")
    await executeSql(`UPDATE ${broadcastsTable()} SET attempt_count = ? WHERE id = ?`, [
      MAX_ATTEMPTS,
      staged.id,
    ])
    const claim = await claimBroadcast()
    if (!claim) throw new Error("expected a claim beyond maxAttempts")
    expect(claim.claimed.attemptCount).toBe(MAX_ATTEMPTS + 1)
    const after = await executeClaimedBroadcast(claim)
    assertDelivery(claim.claimed, after, "dead", "broadcast beyond maxAttempts")
    expect(after.status).toBe("dead")
    expect(after.attemptCount).toBe(MAX_ATTEMPTS + 1)
    expect((await runtime.deadLetters.broadcasts.all()).map((row) => row.id)).toEqual([staged.id])
  })

  it(
    "refuses a stale claimant's completion and failure and fences it out of the row",
    { timeout: 60_000 },
    async () => {
      const seed = BROADCAST_OUTBOX_SEEDS.staleClaimantRefused
      await checkWithSeed(seed, async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.record({
              staleActions: fc.array(
                fc.constantFrom<StaleClaimantAction>(...STALE_CLAIMANT_ACTIONS),
                { minLength: 1, maxLength: 3 },
              ),
              by: fc.integer({ min: 1, max: 4 }),
            }),
            async (scenario) => {
              await resetSample()
              await sendOperation(ACTOR_A, { operation: "increment", by: scenario.by })
              await drainActorMessages()
              const firstClaim = await claimBroadcast()
              if (!firstClaim) throw new Error("expected the original claim")
              const staleClaimantId = firstClaim.claimed.claimedBy
              if (staleClaimantId === null) throw new Error("expected a claimed broadcast")
              await sendOperation(ACTOR_A, { operation: "increment", by: scenario.by })
              await drainActorMessages()
              const stagedWhileClaimed = await readBroadcastRecords()
              expect(stagedWhileClaimed).toHaveLength(2)
              const queuedRevision = stagedWhileClaimed.find(
                (record) => record.actorId === ACTOR_A && record.stateRevision === 2,
              )
              if (!queuedRevision) throw new Error("expected a second revision broadcast")
              expect(queuedRevision.status).toBe("pending")
              expect(queuedRevision.attemptCount).toBe(0)
              expect(await claimBroadcast()).toBeUndefined()
              expect(await readBroadcastRecord(queuedRevision.id)).toEqual(queuedRevision)
              advance(PROCESS_ALIVE_THRESHOLD_MILLISECONDS + 1)
              const takeover = await claimBroadcast()
              if (!takeover) throw new Error("expected a stale takeover claim")
              expect(takeover.source).toBe("stale-processing")
              assertSchema(
                broadcastTakeoverPostconditionSchema,
                {
                  crashed: firstClaim.claimed,
                  takeover: takeover.claimed,
                  crashedProcessId: staleClaimantId,
                  takeoverProcessId: takeover.claimed.claimedBy,
                },
                "broadcast stale takeover",
              )
              const beforeStaleActions = takeover.claimed
              for (const action of scenario.staleActions) {
                if (action === "complete") {
                  await expect(
                    runtime.repository.completeBroadcast(firstClaim.raw),
                  ).rejects.toBeInstanceOf(LostActivation)
                } else {
                  await expect(
                    runtime.repository.failBroadcast(firstClaim.raw, new Error("stale claimant")),
                  ).rejects.toBeInstanceOf(LostActivation)
                }
              }
              const afterStaleActions = await readBroadcastRecord(beforeStaleActions.id)
              assertSchema(
                broadcastStaleClaimantPreconditionSchema,
                {
                  broadcast: beforeStaleActions,
                  staleClaimantId,
                },
                "broadcast stale claimant precondition",
              )
              assertSchema(
                staleBroadcastClaimantPostconditionSchema,
                {
                  before: beforeStaleActions,
                  after: afterStaleActions,
                  staleClaimantId,
                  refusedOperations: scenario.staleActions,
                },
                "broadcast stale claimant postcondition",
              )
              expect(afterStaleActions).toEqual(beforeStaleActions)
              const delivered = await executeClaimedBroadcast(takeover)
              assertDelivery(
                takeover.claimed,
                delivered,
                "delivered",
                "takeover delivery after stale claimant refusal",
              )
              expect(delivered.status).toBe("delivered")
              expect(receivedEvents).toHaveLength(1)
              await assertDeliveryInvariant(receivedEvents)
            },
          ),
          { seed, numRuns: 10 },
        )
      })
    },
  )

  it(
    "revives a dead broadcast through manual retry and delivers it again",
    { timeout: 60_000 },
    async () => {
      const seed = BROADCAST_OUTBOX_SEEDS.manualRetryDeadBroadcast
      await checkWithSeed(seed, async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.record({
              by: fc.integer({ min: 1, max: 4 }),
              errorModes: fc.array(fc.constantFrom<FailureMode>(...FAILURE_MODES), {
                minLength: MAX_ATTEMPTS,
                maxLength: MAX_ATTEMPTS,
              }),
            }),
            async (scenario) => {
              await resetSample()
              let errorIndex = 0
              receiverHandler = () => {
                const mode = scenario.errorModes[errorIndex] ?? "error"
                errorIndex += 1
                if (mode === "non-retryable") {
                  throw new NonRetryableError("contract broadcast receiver failed permanently")
                }
                throw new Error("contract broadcast receiver failed")
              }
              await sendOperation(ACTOR_A, { operation: "increment", by: scenario.by })
              await drainActorMessages()
              const staged = await readBroadcastRecords()
              expect(staged).toHaveLength(1)
              const target = staged[0]
              if (!target) throw new Error("expected a staged broadcast")

              for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
                const claim = await claimBroadcast()
                if (!claim) throw new Error(`expected a claim on attempt ${attempt}`)
                expect(claim.claimed.id).toBe(target.id)
                expect(claim.source).toBe("pending")
                const after = await executeClaimedBroadcast(claim)
                const outcome: BroadcastDeliveryOutcome =
                  attempt === MAX_ATTEMPTS ? "dead" : "pending"
                assertDelivery(claim.claimed, after, outcome, `manual retry attempt ${attempt}`)
                if (outcome === "pending") {
                  expect(after.status).toBe("pending")
                  expect(after.availableAtMilliseconds).toBe(
                    simulatedNow + RETRY_DELAY_MILLISECONDS,
                  )
                  advance(RETRY_DELAY_MILLISECONDS)
                } else {
                  expect(after.status).toBe("dead")
                  expect(after.availableAtMilliseconds).toBe(claim.claimed.availableAtMilliseconds)
                }
              }
              const dead = await readBroadcastRecord(target.id)
              expect(dead.status).toBe("dead")
              expect(dead.errorJson).not.toBeNull()
              expect(dead.failedAtMilliseconds).toBe(simulatedNow)
              expect(dead.availableAtMilliseconds).toBe(simulatedNow)

              advance(RETRY_DELAY_MILLISECONDS)
              const retryNow = simulatedNow
              const retriedRow = await runtime.deadLetters.broadcasts.retry(dead.id)
              const retried = await readBroadcastRecord(dead.id)
              assertSchema(
                broadcastDeadLetterRetryPostconditionSchema,
                {
                  dead,
                  retried,
                  nowMilliseconds: retryNow,
                },
                "manual dead-letter retry postcondition",
              )
              expect(retriedRow.status).toBe("pending")
              expect(retriedRow.attemptCount).toBe(0)
              expect(retriedRow.availableAt.getTime()).toBe(retryNow)
              expect(await runtime.deadLetters.broadcasts.all()).toHaveLength(0)

              receiverHandler = () => {}
              const claim = await claimBroadcast()
              if (!claim) throw new Error("expected the revived broadcast to be claimable")
              expect(claim.claimed.id).toBe(dead.id)
              expect(claim.claimed.attemptCount).toBe(1)
              expect(claim.source).toBe("pending")
              const delivered = await executeClaimedBroadcast(claim)
              assertDelivery(claim.claimed, delivered, "delivered", "revived broadcast delivery")
              expect(delivered.status).toBe("delivered")
              expect(delivered.attemptCount).toBe(1)
              expect(delivered.errorJson).toBeNull()
              expect(delivered.claimedBy).toBeNull()
              expect(receivedEvents).toHaveLength(MAX_ATTEMPTS + 1)
              await assertDeliveryInvariant(receivedEvents)

              const beforeNonDeadRetry = await readBroadcastRecord(dead.id)
              const nonDeadRetryRow = await runtime.deadLetters.broadcasts.retry(dead.id)
              const afterNonDeadRetry = await readBroadcastRecord(dead.id)
              assertSchema(
                broadcastNonDeadRetryPostconditionSchema,
                {
                  before: beforeNonDeadRetry,
                  after: afterNonDeadRetry,
                  returnedStatus: nonDeadRetryRow.status,
                },
                "manual retry of a non-dead broadcast postcondition",
              )
              expect(afterNonDeadRetry).toEqual(beforeNonDeadRetry)
            },
          ),
          { seed, numRuns: 8 },
        )
      })
    },
  )

  it(
    "keeps a blocked instance from delaying another instance and delivers revisions in order",
    { timeout: 60_000 },
    async () => {
      const seed = BROADCAST_OUTBOX_SEEDS.blockedInstanceDoesNotBlockOthers
      await checkWithSeed(seed, async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.record({
              aOperations: fc.array(fc.integer({ min: 1, max: 3 }), {
                minLength: 2,
                maxLength: 3,
              }),
              bOperations: fc.array(fc.integer({ min: 1, max: 3 }), {
                minLength: 1,
                maxLength: 2,
              }),
            }),
            async (scenario) => {
              await resetSample()
              let failFirstAttempt = true
              receiverHandler = (event) => {
                if (event.actorId === ACTOR_A && event.revision === "1" && failFirstAttempt) {
                  failFirstAttempt = false
                  throw new Error("contract receiver failed once")
                }
              }
              await sendOperation(ACTOR_A, {
                operation: "increment",
                by: scenario.aOperations[0] ?? 1,
              })
              await drainActorMessages()
              const initialClaim = await claimBroadcast()
              if (!initialClaim) throw new Error("expected the first A claim")
              const aRevisionOne = initialClaim.claimed
              expect(aRevisionOne.actorId).toBe(ACTOR_A)
              expect(aRevisionOne.stateRevision).toBe(1)
              const afterFailure = await executeClaimedBroadcast(initialClaim)
              assertDelivery(
                initialClaim.claimed,
                afterFailure,
                "pending",
                "first A revision failed delivery",
              )
              expect(afterFailure.status).toBe("pending")
              expect(afterFailure.availableAtMilliseconds).toBe(
                simulatedNow + RETRY_DELAY_MILLISECONDS,
              )
              expect(receivedEvents).toHaveLength(1)

              for (const by of scenario.aOperations.slice(1)) {
                await sendOperation(ACTOR_A, { operation: "increment", by })
              }
              for (const by of scenario.bOperations) {
                await sendOperation(ACTOR_B, { operation: "increment", by })
              }
              await drainActorMessages()
              const staged = await readBroadcastRecords()
              const aRecords = staged.filter((record) => record.actorId === ACTOR_A)
              const bRecords = staged
                .filter((record) => record.actorId === ACTOR_B)
                .sort((left, right) => left.stateRevision - right.stateRevision)
              expect(aRecords).toHaveLength(scenario.aOperations.length)
              expect(bRecords).toHaveLength(scenario.bOperations.length)
              for (const record of aRecords) {
                if (record.id === aRevisionOne.id) {
                  expect(record.status).toBe("pending")
                  expect(record.attemptCount).toBe(1)
                } else {
                  expect(record.status).toBe("pending")
                  expect(record.attemptCount).toBe(0)
                }
              }

              const expectedEventSequence: Array<{ actorId: string; revision: string }> = [
                { actorId: ACTOR_A, revision: "1" },
              ]
              for (const bRecord of bRecords) {
                const claim = await claimBroadcast()
                if (!claim) throw new Error(`expected B revision ${bRecord.stateRevision} claim`)
                expect(claim.claimed.actorId).toBe(ACTOR_B)
                expect(claim.claimed.id).toBe(bRecord.id)
                expect(claim.source).toBe("pending")
                const delivered = await executeClaimedBroadcast(claim)
                assertDelivery(
                  claim.claimed,
                  delivered,
                  "delivered",
                  `B revision ${bRecord.stateRevision} delivered while A is blocked`,
                )
                expect(delivered.status).toBe("delivered")
                expectedEventSequence.push({
                  actorId: ACTOR_B,
                  revision: String(bRecord.stateRevision),
                })
              }
              expect(await claimBroadcast()).toBeUndefined()
              const stillBlocked = await readBroadcastRecords()
              for (const record of stillBlocked.filter((r) => r.actorId === ACTOR_A)) {
                expect(record.status).toBe("pending")
                expect(record.claimedBy).toBeNull()
              }

              advance(RETRY_DELAY_MILLISECONDS)
              const expectedARevisions = scenario.aOperations.length
              for (let revision = 1; revision <= expectedARevisions; revision += 1) {
                const claim = await claimBroadcast()
                if (!claim) throw new Error(`expected A revision ${revision} claim`)
                expect(claim.claimed.actorId).toBe(ACTOR_A)
                expect(claim.claimed.stateRevision).toBe(revision)
                expect(claim.source).toBe("pending")
                const delivered = await executeClaimedBroadcast(claim)
                assertDelivery(
                  claim.claimed,
                  delivered,
                  "delivered",
                  `A revision ${revision} delivered after retry delay`,
                )
                expect(delivered.status).toBe("delivered")
                expectedEventSequence.push({
                  actorId: ACTOR_A,
                  revision: String(revision),
                })
              }
              expect(
                receivedEvents.map((event) => ({
                  actorId: event.actorId,
                  revision: event.revision,
                })),
              ).toEqual(expectedEventSequence)
              expect(await claimBroadcast()).toBeUndefined()
              await assertDeliveryInvariant(receivedEvents)
            },
          ),
          { seed, numRuns: 8 },
        )
      })
    },
  )

  it(
    "persists no broadcast when a turn loses its activation fence",
    { timeout: 30_000 },
    async () => {
      await resetSample()
      await runtime.repository.registerProcess("contract-broadcast-fence-loser", "worker")
      await runtime.repository.registerProcess("contract-broadcast-fence-winner", "worker")
      const message = await runtime.repository.enqueue({
        actorType: SOURCE_ACTOR_TYPE,
        actorId: ACTOR_A,
        operation: "increment",
        deliveryMode: "async",
        arguments: { by: 1 },
      })
      const staleTurn = await runtime.repository.claim("contract-broadcast-fence-loser", {
        instanceId: message.instance_id,
      })
      if (!staleTurn) throw new Error("expected the losing worker to claim the turn")
      advance(runtime.settings.leaseDurationMilliseconds + 1)
      const takeover = await runtime.repository.claim("contract-broadcast-fence-winner", {
        instanceId: message.instance_id,
      })
      expect(takeover).toBeDefined()
      await expect(
        runtime.repository.complete(staleTurn, {
          state: { count: 1, label: "initial-label/1", note: "initial-note" },
          stateVersion: 1,
          result: null,
          broadcastProjection: {
            observables: { count: 1, label: "initial-label/1" },
            invalidations: [],
          },
          intents: { effects: [], commitActions: [], reminders: [], outboundMessages: [] },
          executeCommitAction: async () => {},
        }),
      ).rejects.toBeInstanceOf(LostActivation)

      const messages = await readMessageRows()
      expect(messages).toHaveLength(1)
      const facts = messages.map(messageFactFromRow)
      const fact = facts[0]
      if (!fact) throw new Error("expected the fenced message fact")
      const broadcasts = await readBroadcastRecords()
      expect(broadcasts).toHaveLength(0)
      assertSchema(
        broadcastStagingPostconditionSchema,
        {
          message: fact,
          outcome: "lose-fence",
          expected: [],
          persisted: [],
        },
        "broadcast staging postcondition for a lost activation fence",
      )
      assertSchema(
        broadcastStagingInvariantSchema,
        { messages: facts, broadcasts },
        "broadcast staging invariants after a lost activation fence",
      )
    },
  )

  it("rejects non-JSON observable values in a delivery event", () => {
    const valid = {
      actorType: SOURCE_ACTOR_TYPE,
      actorId: ACTOR_A,
      instanceId: "contract-instance",
      revision: "1",
      observables: { count: 1, nested: { label: "label", items: [true, null] } },
      invalidations: ["note"],
    }
    const parsed = assertSchema(broadcastDeliveryEventSchema, valid, "valid delivery event")
    expect(parsed.observables).toEqual(valid.observables)
    for (const observables of [
      { count: undefined },
      { count: Number.NaN },
      { count: Number.POSITIVE_INFINITY },
      { count: () => 1 },
    ]) {
      expect(broadcastDeliveryEventSchema.safeParse({ ...valid, observables }).success).toBe(false)
    }
  })

  it("checks previous owner liveness and identity for stale-processing takeover", () => {
    const previous: BroadcastRecord = {
      id: "broadcast-1",
      messageId: "message-1",
      instanceId: "contract-instance",
      actorType: SOURCE_ACTOR_TYPE,
      actorId: ACTOR_A,
      stateRevision: 1,
      observablesJson: JSON.stringify({ count: 1 }),
      invalidationsJson: JSON.stringify([]),
      status: "processing",
      attemptCount: 1,
      availableAtMilliseconds: 100,
      failedAtMilliseconds: null,
      claimedBy: "process-a",
      errorJson: null,
    }
    const owner: BroadcastClaimantProcess = {
      processId: "process-a",
      shutdownState: "running",
      heartbeatAtMilliseconds: 400,
    }
    const claimed: BroadcastRecord = {
      ...previous,
      attemptCount: 2,
      claimedBy: "process-b",
    }
    const liveTakeover: BroadcastClaimPrecondition = {
      broadcasts: [previous],
      claimed,
      processId: "process-b",
      claimedFrom: "stale-processing",
      nowMilliseconds: 500,
      previousOwner: owner,
      processAliveThresholdMilliseconds: PROCESS_ALIVE_THRESHOLD_MILLISECONDS,
    }
    expect(broadcastClaimPreconditionSchema.safeParse(liveTakeover).success).toBe(false)
    expect(
      broadcastClaimPreconditionSchema.safeParse({
        ...liveTakeover,
        nowMilliseconds: 1500,
      }).success,
    ).toBe(true)
    for (const shutdownState of ["draining", "stopped"] as const) {
      expect(
        broadcastClaimPreconditionSchema.safeParse({
          ...liveTakeover,
          previousOwner: { ...owner, shutdownState },
        }).success,
      ).toBe(true)
    }
    expect(
      broadcastClaimPreconditionSchema.safeParse({
        ...liveTakeover,
        processId: "process-a",
        claimed: { ...claimed, claimedBy: "process-a" },
        previousOwner: { ...owner, heartbeatAtMilliseconds: 100 },
        nowMilliseconds: 1500,
      }).success,
    ).toBe(false)
  })
})
