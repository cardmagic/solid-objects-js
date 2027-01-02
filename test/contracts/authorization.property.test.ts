import { afterEach, beforeEach, describe, expect, it } from "vitest"
import fc from "fast-check"
import type { z } from "zod"
import { Actor } from "../../src/actor.js"
import type { ActorRuntime } from "../../src/actor-runtime.js"
import type { AuthorizationInput as RuntimeAuthorizationInput } from "../../src/configuration.js"
import {
  authorizationDenialSchema,
  authorizationInputSchema,
  authorizationStorageCountsSchema,
  durableMessageReadPaths,
  messageReferenceDenialSchema,
  prunedIdempotencyKeyLookupSchema,
  prunedLookupOperationKinds,
  prunedLookupPolicies,
  snapshotAuthorizationInputSchema,
  snapshotAuthorizationOperation,
  type AuthorizationInput,
  type AuthorizationStorageCounts,
  type DurableMessageReadPath,
  type PrunedLookupOperationKind,
  type PrunedLookupPolicy,
} from "../../src/contracts/authorization.js"
import { sqlite } from "../../src/database/sqlite.js"
import { MessagePruned, Unauthorized } from "../../src/errors.js"
import { MessageReference, type ActorReference } from "../../src/reference.js"
import { createRuntime, type SolidObjectsRuntime } from "../../src/runtime.js"

const TABLE_PREFIX = "authorization_contract_"

// The `wait` read path still authorizes before waiting, so its invocation
// timeout only has to be generous enough that the parallel suite's load cannot
// expire the database deadline before the denial surfaces as Unauthorized.
const READ_WAIT_TIMEOUT_MILLISECONDS = 2_000

const SEEDS = {
  defaultDenyFresh: 0xa17001,
  defaultDenyExisting: 0xa17002,
  callbackDecides: 0xa17003,
  callbackDecidesSnapshots: 0xa17004,
  denyWritesNothing: 0xa17005,
  reauthorizeReads: 0xa17006,
  prunedLookup: 0xa17007,
  messageReferenceDenial: 0xa17008,
  callbackInputShape: 0xa17009,
} as const

abstract class AuthorizationActor extends Actor {
  amount = 0

  record(input: { amount: number }): number {
    this.amount += input.amount
    return this.amount
  }

  get total(): number {
    return this.amount
  }
}

class AuthorizationOrder extends AuthorizationActor {
  static override readonly actorType = "AuthorizationOrder"
}

class AuthorizationLedger extends AuthorizationActor {
  static override readonly actorType = "AuthorizationLedger"
}

const ACTOR_TYPES = ["AuthorizationOrder", "AuthorizationLedger"] as const
type TestActorType = (typeof ACTOR_TYPES)[number]

function actorClassFor(actorType: TestActorType) {
  return actorType === "AuthorizationOrder" ? AuthorizationOrder : AuthorizationLedger
}

function referenceFor(
  runtime: SolidObjectsRuntime,
  actorType: TestActorType,
  actorId: string,
): ActorReference<AuthorizationActor> {
  return runtime.ref(
    actorClassFor(actorType),
    actorId,
  ) as unknown as ActorReference<AuthorizationActor>
}

const actorTypeArbitrary = fc.constantFrom<TestActorType>(...ACTOR_TYPES)
const actorIdArbitrary = fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/)
const amountArbitrary = fc.integer({ min: 0, max: 100 })
const contextArbitrary = fc.option(fc.jsonValue(), { nil: undefined })
const operationArbitrary = fc.constantFrom<"record" | "total">("record", "total")
const grantOperationArbitrary = fc.constantFrom<
  "record" | "total" | typeof snapshotAuthorizationOperation
>("record", "total", snapshotAuthorizationOperation)
const rememberedOperationKindArbitrary = fc.constantFrom<PrunedLookupOperationKind>(
  ...prunedLookupOperationKinds,
)
const prunedLookupPolicyArbitrary = fc.constantFrom<PrunedLookupPolicy>(...prunedLookupPolicies)
const durableReadPathArbitrary = fc.constantFrom<DurableMessageReadPath>(...durableMessageReadPaths)
const missingMessageIdArbitrary = fc.stringMatching(/^missing-[a-z0-9]{1,12}$/)
const referenceStateArbitrary = fc.constantFrom<"missing" | "mismatched">("missing", "mismatched")
const messageReferencePolicyArbitrary = fc.constantFrom<"allow" | "unconfigured">(
  "allow",
  "unconfigured",
)

type CallbackPath = "runtimeSend" | "runtimeInvoke" | "referenceSend" | "referenceCall"
const callbackPathArbitrary: fc.Arbitrary<CallbackPath> = fc.constantFrom(
  "runtimeSend",
  "runtimeInvoke",
  "referenceSend",
  "referenceCall",
)

type SnapshotPath = "snapshot" | "snapshotWithIncarnation"
const snapshotPathArbitrary: fc.Arbitrary<SnapshotPath> = fc.constantFrom(
  "snapshot",
  "snapshotWithIncarnation",
)

type FreshPath =
  | "runtimeSend"
  | "runtimeInvoke"
  | "referenceSend"
  | "referenceCall"
  | "snapshot"
  | "snapshotWithIncarnation"
const freshPathArbitrary: fc.Arbitrary<FreshPath> = fc.constantFrom(
  "runtimeSend",
  "runtimeInvoke",
  "referenceSend",
  "referenceCall",
  "snapshot",
  "snapshotWithIncarnation",
)

type Grant = {
  actorType: TestActorType
  actorId: string
  operation: "record" | "total" | typeof snapshotAuthorizationOperation
}
const extraGrantsArbitrary = fc.array(
  fc.record({
    actorType: actorTypeArbitrary,
    actorId: actorIdArbitrary,
    operation: grantOperationArbitrary,
  }),
  { maxLength: 4 },
)

function grantKey(actorType: string, actorId: string, operation: string): string {
  return JSON.stringify([actorType, actorId, operation])
}

function expectValue<Schema extends z.ZodType>(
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

let runtime: SolidObjectsRuntime
let defaultRuntime: SolidObjectsRuntime
let messageInputs: RuntimeAuthorizationInput[]
let queryInputs: RuntimeAuthorizationInput[]
let messageDecision: (input: RuntimeAuthorizationInput) => boolean
let queryDecision: (input: RuntimeAuthorizationInput) => boolean

beforeEach(async () => {
  messageInputs = []
  queryInputs = []
  messageDecision = () => false
  queryDecision = () => false
  const database = sqlite({ path: ":memory:" })
  runtime = createRuntime({
    database,
    tableNamePrefix: TABLE_PREFIX,
    authorizeMessage: (input) => {
      messageInputs.push(input)
      return messageDecision(input)
    },
    authorizeQuery: (input) => {
      queryInputs.push(input)
      return queryDecision(input)
    },
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
  })
  defaultRuntime = createRuntime({ database, tableNamePrefix: TABLE_PREFIX })
  for (const created of [runtime, defaultRuntime]) {
    created.register(AuthorizationOrder)
    created.register(AuthorizationLedger)
  }
  await runtime.install()
})

afterEach(async () => {
  await runtime.close()
  await defaultRuntime.close()
})

function resetInputs(): void {
  messageInputs.length = 0
  queryInputs.length = 0
}

function expectedInput(options: {
  actorType: string
  actorId: string
  operation: string
  arguments: AuthorizationInput["arguments"]
  authorizationContext: unknown
}): AuthorizationInput {
  return {
    actorType: options.actorType,
    actorId: options.actorId,
    operation: options.operation,
    arguments: options.arguments,
    authorizationContext: options.authorizationContext,
  }
}

async function expectDenied(
  call: () => Promise<unknown>,
  kind: "message" | "query",
): Promise<void> {
  let caught: unknown
  try {
    await call()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(Unauthorized)
  const denial = caught as Unauthorized
  expectValue(
    authorizationDenialSchema,
    {
      kind,
      callback: kind === "message" ? "authorizeMessage" : "authorizeQuery",
      name: denial.name,
      text: String(denial),
    },
    "authorization denial",
  )
}

function expectMessageInput(expected: AuthorizationInput): void {
  expect(queryInputs).toHaveLength(0)
  expect(messageInputs).toHaveLength(1)
  const input = messageInputs[0]
  if (input === undefined) throw new Error("expected authorizeMessage to be called once")
  expect(Object.hasOwn(input, "authorizationContext")).toBe(true)
  const received = expectValue(authorizationInputSchema, input, "authorization callback input")
  expect(received).toStrictEqual(expected)
}

function expectQueryInput(expected: AuthorizationInput, snapshot = false): void {
  expect(messageInputs).toHaveLength(0)
  expect(queryInputs).toHaveLength(1)
  const input = queryInputs[0]
  if (input === undefined) throw new Error("expected authorizeQuery to be called once")
  expect(Object.hasOwn(input, "authorizationContext")).toBe(true)
  const received = expectValue(
    snapshot ? snapshotAuthorizationInputSchema : authorizationInputSchema,
    input,
    "authorization callback input",
  )
  expect(received).toStrictEqual(expected)
}

async function expectDefaultRuntimeDenies(input: RuntimeAuthorizationInput): Promise<void> {
  expect(defaultRuntime.settings.authorizationPoliciesConfigured.authorizeMessage).toBe(false)
  expect(defaultRuntime.settings.authorizationPoliciesConfigured.authorizeQuery).toBe(false)
  expect(defaultRuntime.settings.authorizeMessage).not.toBe(runtime.settings.authorizeMessage)
  expect(defaultRuntime.settings.authorizeQuery).not.toBe(runtime.settings.authorizeQuery)
  expect(await defaultRuntime.settings.authorizeMessage(input)).toBe(false)
  expect(await defaultRuntime.settings.authorizeQuery(input)).toBe(false)
  expect(messageInputs).toHaveLength(0)
  expect(queryInputs).toHaveLength(0)
}

async function tableCount(target: SolidObjectsRuntime, table: string): Promise<number> {
  const row = await target.settings.database.connection((connection) =>
    connection.get<{ count: number | bigint }>(
      `SELECT COUNT(*) AS count FROM ${target.repository.table(table)}`,
    ),
  )
  return Number(row?.count ?? 0)
}

async function storageCounts(target: SolidObjectsRuntime): Promise<AuthorizationStorageCounts> {
  return expectValue(
    authorizationStorageCountsSchema,
    {
      messages: await tableCount(target, "messages"),
      instances: await tableCount(target, "instances"),
      effects: await tableCount(target, "effects"),
      deadLetters: await tableCount(target, "dead_letters"),
    },
    "authorization storage counts",
  )
}

const storedRowTables = {
  messages: "messages",
  instances: "instances",
  readyMessages: "ready_messages",
  claimedMessages: "claimed_messages",
  effects: "effects",
  deadLetters: "dead_letters",
} as const

async function storageRows(target: SolidObjectsRuntime): Promise<Record<string, string[]>> {
  const snapshot: Array<[string, string[]]> = []
  for (const [name, table] of Object.entries(storedRowTables)) {
    const rows = await target.settings.database.connection((connection) =>
      connection.all<Record<string, unknown>>(`SELECT * FROM ${target.repository.table(table)}`),
    )
    snapshot.push([
      name,
      rows
        .map((row) =>
          JSON.stringify(row, (_key, value: unknown) =>
            typeof value === "bigint"
              ? `${value.toString()}n`
              : value instanceof Uint8Array
                ? Array.from(value)
                : value,
          ),
        )
        .sort(),
    ])
  }
  return Object.fromEntries(snapshot)
}

async function assertDeniedAndUnchanged(
  target: SolidObjectsRuntime,
  call: () => Promise<unknown>,
  kind: "message" | "query",
  expectedCounts: AuthorizationStorageCounts,
): Promise<void> {
  await expectDenied(call, kind)
  expect(await storageCounts(target)).toEqual(expectedCounts)
}

function readMessageReference(
  reference: MessageReference,
  path: DurableMessageReadPath,
  authorizationContext: unknown,
): Promise<unknown> {
  switch (path) {
    case "status":
      return reference.status({ authorizationContext })
    case "result":
      return reference.result({ authorizationContext })
    case "outcome":
      return reference.outcome({ authorizationContext })
    case "wait":
      return reference.wait({
        authorizationContext,
        timeoutMilliseconds: READ_WAIT_TIMEOUT_MILLISECONDS,
      })
  }
}

function readViaRuntime(
  target: SolidObjectsRuntime,
  reference: MessageReference,
  path: DurableMessageReadPath,
  authorizationContext: unknown,
): Promise<unknown> {
  switch (path) {
    case "status":
      return target.messageStatus(reference, { authorizationContext })
    case "result":
      return target.messageResult(reference, { authorizationContext })
    case "outcome":
      return target.messageOutcome(reference, { authorizationContext })
    case "wait":
      return target.wait(reference, {
        authorizationContext,
        timeoutMilliseconds: READ_WAIT_TIMEOUT_MILLISECONDS,
      })
  }
}

function constructedMessageReference(
  target: SolidObjectsRuntime,
  options: {
    id: string
    requestId: string
    actorType: TestActorType
    actorId: string
    sequence: bigint
  },
): MessageReference {
  return new MessageReference({
    runtime: target as unknown as ActorRuntime,
    ...options,
  })
}

function defaultDeniedInvocation(
  target: SolidObjectsRuntime,
  path: FreshPath,
  actorType: TestActorType,
  actorId: string,
  amount: number,
  context: unknown,
  operationChoice: "record" | "total",
): { kind: "message" | "query"; call: () => Promise<unknown>; input: RuntimeAuthorizationInput } {
  const reference = referenceFor(target, actorType, actorId)
  const contextOptions = { authorizationContext: context }
  const input = (
    operation: string,
    argumentsValue: RuntimeAuthorizationInput["arguments"],
  ): RuntimeAuthorizationInput => ({
    actorType,
    actorId,
    operation,
    arguments: argumentsValue,
    authorizationContext: context,
  })
  switch (path) {
    case "runtimeSend":
      return {
        kind: "message",
        input: input("record", { amount }),
        call: () =>
          target.sendMessage({
            reference,
            operation: "record",
            argumentsValue: { amount },
            options: { ...contextOptions, idempotencyKey: "default-deny-runtime-send" },
          }),
      }
    case "runtimeInvoke":
      return {
        kind: operationChoice === "record" ? "message" : "query",
        input: input(operationChoice, operationChoice === "record" ? { amount } : {}),
        call: () =>
          target.invoke({
            reference,
            operation: operationChoice,
            argumentsValue: operationChoice === "record" ? { amount } : {},
            options: { ...contextOptions, timeoutMilliseconds: 2_000 },
          }),
      }
    case "referenceSend":
      return {
        kind: "message",
        input: input("record", { amount }),
        call: () =>
          reference.send
            .with({ ...contextOptions, idempotencyKey: "default-deny-reference-send" })
            .record({ amount }),
      }
    case "referenceCall":
      return {
        kind: operationChoice === "record" ? "message" : "query",
        input: input(operationChoice, operationChoice === "record" ? { amount } : {}),
        call: () =>
          operationChoice === "record"
            ? reference.with({ ...contextOptions, timeoutMilliseconds: 2_000 }).record({ amount })
            : reference.with({ ...contextOptions, timeoutMilliseconds: 2_000 }).total,
      }
    case "snapshot":
      return {
        kind: "query",
        input: input(snapshotAuthorizationOperation, {}),
        call: () => target.snapshot(reference, contextOptions),
      }
    case "snapshotWithIncarnation":
      return {
        kind: "query",
        input: input(snapshotAuthorizationOperation, {}),
        call: () => target.snapshotWithIncarnation(reference, contextOptions),
      }
  }
}

describe("authorization contract", () => {
  it("denies sends, calls, and snapshots by default and writes nothing", async () => {
    const seed = SEEDS.defaultDenyFresh
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          freshPathArbitrary,
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          contextArbitrary,
          operationArbitrary,
          async (path, actorType, actorId, amount, context, operationChoice) => {
            resetInputs()
            const before = await storageCounts(defaultRuntime)
            const { kind, call, input } = defaultDeniedInvocation(
              defaultRuntime,
              path,
              actorType,
              actorId,
              amount,
              context,
              operationChoice,
            )
            await assertDeniedAndUnchanged(defaultRuntime, call, kind, before)
            await expectDefaultRuntimeDenies(input)
          },
        ),
        { seed },
      )
    })
  }, 30_000)

  it("denies reads of existing messages and returns absent lookups when no callback is configured", async () => {
    const seed = SEEDS.defaultDenyExisting
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          contextArbitrary,
          contextArbitrary,
          async (actorType, actorId, amount, setupContext, readContext) => {
            await runtime.repository.resetForTesting()
            resetInputs()
            messageDecision = () => true
            queryDecision = () => true

            const reference = referenceFor(runtime, actorType, actorId)
            const sent = await reference.send
              .with({ authorizationContext: setupContext, idempotencyKey: "existing-send" })
              .record({ amount })
            await runtime.worker().runUntilIdle()
            expect(await sent.result({ authorizationContext: setupContext })).toBe(amount)

            resetInputs()
            expect(
              await runtime.invoke({
                reference,
                operation: "total",
                argumentsValue: {},
                options: { authorizationContext: setupContext, idempotencyKey: "existing-query" },
              }),
            ).toBe(amount)
            resetInputs()
            const queryReference = await reference.findBy({
              idempotencyKey: "existing-query",
              authorizationContext: setupContext,
            })
            if (queryReference === undefined) throw new Error("setup query lookup failed")

            resetInputs()
            const baseline = await storageCounts(defaultRuntime)
            const deniedReference = referenceFor(defaultRuntime, actorType, actorId)
            const messageExpectation = expectedInput({
              actorType,
              actorId,
              operation: "record",
              arguments: { amount },
              authorizationContext: readContext,
            })
            const queryExpectation = expectedInput({
              actorType,
              actorId,
              operation: "total",
              arguments: {},
              authorizationContext: readContext,
            })

            for (const path of durableMessageReadPaths) {
              await assertDeniedAndUnchanged(
                defaultRuntime,
                () => readViaRuntime(defaultRuntime, sent, path, readContext),
                "message",
                baseline,
              )
              await expectDefaultRuntimeDenies(messageExpectation)
            }

            for (const path of durableMessageReadPaths) {
              await assertDeniedAndUnchanged(
                defaultRuntime,
                () => readViaRuntime(defaultRuntime, queryReference, path, readContext),
                "query",
                baseline,
              )
              await expectDefaultRuntimeDenies(queryExpectation)
            }

            expect(
              await defaultRuntime.findBy({
                requestId: sent.requestId,
                authorizationContext: readContext,
              }),
            ).toBeUndefined()
            await expectDefaultRuntimeDenies(messageExpectation)
            expect(
              await deniedReference.findBy({
                idempotencyKey: "existing-send",
                authorizationContext: readContext,
              }),
            ).toBeUndefined()
            await expectDefaultRuntimeDenies(messageExpectation)
            expect(
              await defaultRuntime.findBy({
                requestId: queryReference.requestId,
                authorizationContext: readContext,
              }),
            ).toBeUndefined()
            await expectDefaultRuntimeDenies(queryExpectation)
            expect(
              await deniedReference.findBy({
                idempotencyKey: "existing-query",
                authorizationContext: readContext,
              }),
            ).toBeUndefined()
            await expectDefaultRuntimeDenies(queryExpectation)
            expect(await storageCounts(defaultRuntime)).toEqual(baseline)
          },
        ),
        { seed },
      )
    })
  }, 30_000)

  it("consults authorizeMessage and authorizeQuery and honors the returned decision", async () => {
    const seed = SEEDS.callbackDecides
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          callbackPathArbitrary,
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          contextArbitrary,
          fc.boolean(),
          operationArbitrary,
          extraGrantsArbitrary,
          async (
            path,
            actorType,
            actorId,
            amount,
            context,
            grantCandidate,
            operationChoice,
            extraGrants,
          ) => {
            await runtime.repository.resetForTesting()
            resetInputs()

            const operation =
              path === "runtimeSend" || path === "referenceSend" ? "record" : operationChoice
            const argumentsValue = operation === "record" ? { amount } : {}
            const grants = new Set(
              extraGrants.map((grant: Grant) =>
                grantKey(grant.actorType, grant.actorId, grant.operation),
              ),
            )
            if (grantCandidate) grants.add(grantKey(actorType, actorId, operation))
            const allowed = grants.has(grantKey(actorType, actorId, operation))

            messageDecision = (input) =>
              grants.has(grantKey(input.actorType, input.actorId, input.operation))
            queryDecision = (input) =>
              grants.has(grantKey(input.actorType, input.actorId, input.operation))

            const reference = referenceFor(runtime, actorType, actorId)
            const contextOptions = { authorizationContext: context }
            const call = (): Promise<unknown> => {
              switch (path) {
                case "runtimeSend":
                  return runtime.sendMessage({
                    reference,
                    operation: "record",
                    argumentsValue: { amount },
                    options: { ...contextOptions, idempotencyKey: "callback-send" },
                  })
                case "runtimeInvoke":
                  return runtime.invoke({
                    reference,
                    operation,
                    argumentsValue,
                    options: { ...contextOptions, timeoutMilliseconds: 2_000 },
                  })
                case "referenceSend":
                  return reference.send
                    .with({ ...contextOptions, idempotencyKey: "callback-send" })
                    .record({ amount })
                case "referenceCall":
                  return operation === "record"
                    ? reference
                        .with({ ...contextOptions, timeoutMilliseconds: 2_000 })
                        .record({ amount })
                    : reference.with({ ...contextOptions, timeoutMilliseconds: 2_000 }).total
              }
            }

            if (allowed) {
              const result = await call()
              if (path === "runtimeSend" || path === "referenceSend") {
                expect(result).toBeInstanceOf(MessageReference)
                const messageReference = result as MessageReference
                expect(messageReference.actorType).toBe(actorType)
                expect(messageReference.actorId).toBe(actorId)
              } else {
                expect(result).toBe(operation === "record" ? amount : 0)
              }
            } else {
              await expectDenied(call, operation === "record" ? "message" : "query")
            }

            const expected = expectedInput({
              actorType,
              actorId,
              operation,
              arguments: argumentsValue,
              authorizationContext: context,
            })
            if (operation === "record") {
              expectMessageInput(expected)
            } else {
              expectQueryInput(expected)
            }
          },
        ),
        { seed },
      )
    })
  }, 30_000)

  it("authorizes both snapshot paths through authorizeQuery with the reserved snapshot operation", async () => {
    const seed = SEEDS.callbackDecidesSnapshots
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          snapshotPathArbitrary,
          actorTypeArbitrary,
          actorIdArbitrary,
          contextArbitrary,
          fc.boolean(),
          extraGrantsArbitrary,
          async (path, actorType, actorId, context, grantCandidate, extraGrants) => {
            await runtime.repository.resetForTesting()
            resetInputs()

            const grants = new Set(
              extraGrants.map((grant: Grant) =>
                grantKey(grant.actorType, grant.actorId, grant.operation),
              ),
            )
            if (grantCandidate) {
              grants.add(grantKey(actorType, actorId, snapshotAuthorizationOperation))
            }
            const allowed = grants.has(grantKey(actorType, actorId, snapshotAuthorizationOperation))

            messageDecision = () => {
              throw new Error("a snapshot must not call authorizeMessage")
            }
            queryDecision = (input) =>
              grants.has(grantKey(input.actorType, input.actorId, input.operation))

            const reference = referenceFor(runtime, actorType, actorId)
            const call = (): Promise<unknown> =>
              path === "snapshot"
                ? runtime.snapshot(reference, { authorizationContext: context })
                : runtime.snapshotWithIncarnation(reference, { authorizationContext: context })

            if (allowed) {
              const result = await call()
              if (path === "snapshot") {
                expect(result).toMatchObject({ amount: 0, total: 0 })
              } else {
                expect(result).toMatchObject({ snapshot: { amount: 0, total: 0 } })
                const incarnation = result as {
                  instanceId?: unknown
                  revision?: unknown
                  createdAtMs?: unknown
                }
                expect(incarnation.instanceId).toBe("0")
                expect(incarnation.revision).toBe("0")
                expect(incarnation.createdAtMs).toBe(0)
              }
            } else {
              await expectDenied(call, "query")
            }

            expectQueryInput(
              expectedInput({
                actorType,
                actorId,
                operation: snapshotAuthorizationOperation,
                arguments: {},
                authorizationContext: context,
              }),
              true,
            )
          },
        ),
        { seed },
      )
    })
  }, 30_000)

  it("grants nothing on denials and keeps existing rows on allowed sends", async () => {
    const seed = SEEDS.denyWritesNothing
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          amountArbitrary,
          contextArbitrary,
          fc.boolean(),
          fc.boolean(),
          async (actorType, actorIdBase, amountA, amountB, context, allowA, allowB) => {
            await runtime.repository.resetForTesting()
            resetInputs()

            const actorIdSeed = `${actorIdBase}s`
            const actorIdA = `${actorIdBase}a`
            const actorIdB = `${actorIdBase}b`
            const actorIdC = `${actorIdBase}c`
            const referenceSeed = referenceFor(runtime, actorType, actorIdSeed)
            const contextOptions = { authorizationContext: context }
            const seedCount = 1
            messageDecision = (input) =>
              input.operation === "record" && input.actorId === actorIdSeed
            const seeded = await runtime.sendMessage({
              reference: referenceSeed,
              operation: "record",
              argumentsValue: { amount: amountA },
              options: { ...contextOptions, idempotencyKey: "seed-existing" },
            })
            expect(seeded).toBeInstanceOf(MessageReference)
            expect(seeded.actorId).toBe(actorIdSeed)
            await runtime.worker().runUntilIdle()

            resetInputs()
            messageDecision = (input) => {
              if (input.operation !== "record") return false
              if (input.actorId === actorIdA) return allowA
              if (input.actorId === actorIdB) return allowB
              return false
            }
            queryDecision = () => false

            const referenceA = referenceFor(runtime, actorType, actorIdA)
            const referenceB = referenceFor(runtime, actorType, actorIdB)
            const referenceC = referenceFor(runtime, actorType, actorIdC)
            const before = await storageCounts(runtime)
            const beforeRows = await storageRows(runtime)

            await assertDeniedAndUnchanged(
              runtime,
              () =>
                runtime.sendMessage({
                  reference: referenceC,
                  operation: "record",
                  argumentsValue: { amount: amountA },
                  options: { ...contextOptions, idempotencyKey: "deny-runtime-send" },
                }),
              "message",
              before,
            )
            await assertDeniedAndUnchanged(
              runtime,
              () =>
                referenceC.send
                  .with({ ...contextOptions, idempotencyKey: "deny-reference-send" })
                  .record({ amount: amountA }),
              "message",
              before,
            )
            await assertDeniedAndUnchanged(
              runtime,
              () =>
                runtime.invoke({
                  reference: referenceA,
                  operation: "total",
                  argumentsValue: {},
                  options: { ...contextOptions, timeoutMilliseconds: 2_000 },
                }),
              "query",
              before,
            )
            await assertDeniedAndUnchanged(
              runtime,
              () => referenceA.with({ ...contextOptions, timeoutMilliseconds: 2_000 }).total,
              "query",
              before,
            )
            await assertDeniedAndUnchanged(
              runtime,
              () => runtime.snapshot(referenceA, contextOptions),
              "query",
              before,
            )
            await assertDeniedAndUnchanged(
              runtime,
              () => runtime.snapshotWithIncarnation(referenceA, contextOptions),
              "query",
              before,
            )
            await assertDeniedAndUnchanged(
              runtime,
              () =>
                runtime.sendMessage({
                  reference: referenceSeed,
                  operation: "record",
                  argumentsValue: { amount: amountB },
                  options: { ...contextOptions, idempotencyKey: "deny-seed-runtime-send" },
                }),
              "message",
              before,
            )
            await assertDeniedAndUnchanged(
              runtime,
              () =>
                referenceSeed.send
                  .with({ ...contextOptions, idempotencyKey: "deny-seed-reference-send" })
                  .record({ amount: amountB }),
              "message",
              before,
            )
            await assertDeniedAndUnchanged(
              runtime,
              () =>
                runtime.invoke({
                  reference: referenceSeed,
                  operation: "record",
                  argumentsValue: { amount: amountB },
                  options: { ...contextOptions, timeoutMilliseconds: 2_000 },
                }),
              "message",
              before,
            )
            await assertDeniedAndUnchanged(
              runtime,
              () =>
                runtime.invoke({
                  reference: referenceSeed,
                  operation: "total",
                  argumentsValue: {},
                  options: { ...contextOptions, timeoutMilliseconds: 2_000 },
                }),
              "query",
              before,
            )
            await assertDeniedAndUnchanged(
              runtime,
              () =>
                referenceSeed
                  .with({ ...contextOptions, timeoutMilliseconds: 2_000 })
                  .record({ amount: amountB }),
              "message",
              before,
            )
            await assertDeniedAndUnchanged(
              runtime,
              () => referenceSeed.with({ ...contextOptions, timeoutMilliseconds: 2_000 }).total,
              "query",
              before,
            )
            await assertDeniedAndUnchanged(
              runtime,
              () => runtime.snapshot(referenceSeed, contextOptions),
              "query",
              before,
            )
            await assertDeniedAndUnchanged(
              runtime,
              () => runtime.snapshotWithIncarnation(referenceSeed, contextOptions),
              "query",
              before,
            )
            expect(await storageRows(runtime)).toEqual(beforeRows)

            let allowedCount = 0
            if (allowA) {
              const sentA = await runtime.sendMessage({
                reference: referenceA,
                operation: "record",
                argumentsValue: { amount: amountA },
                options: { ...contextOptions, idempotencyKey: "allow-a" },
              })
              expect(sentA).toBeInstanceOf(MessageReference)
              expect(sentA.actorType).toBe(actorType)
              expect(sentA.actorId).toBe(actorIdA)
              allowedCount += 1
            }
            if (allowB) {
              const sentB = await runtime.sendMessage({
                reference: referenceB,
                operation: "record",
                argumentsValue: { amount: amountB },
                options: { ...contextOptions, idempotencyKey: "allow-b" },
              })
              expect(sentB).toBeInstanceOf(MessageReference)
              expect(sentB.actorType).toBe(actorType)
              expect(sentB.actorId).toBe(actorIdB)
              allowedCount += 1
            }

            expect(await storageCounts(runtime)).toEqual({
              messages: seedCount + allowedCount,
              instances: seedCount + allowedCount,
              effects: 0,
              deadLetters: 0,
            })
          },
        ),
        { seed },
      )
    })
  }, 30_000)

  it("re-authorizes every durable read and lookup with the read context", async () => {
    const seed = SEEDS.reauthorizeReads
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          contextArbitrary,
          contextArbitrary,
          async (actorType, actorId, amount, setupContext, readContext) => {
            await runtime.repository.resetForTesting()
            resetInputs()
            messageDecision = () => true
            queryDecision = () => true

            const reference = referenceFor(runtime, actorType, actorId)
            const sent = await reference.send
              .with({ authorizationContext: setupContext, idempotencyKey: "reauth-send" })
              .record({ amount })
            await runtime.worker().runUntilIdle()
            expect(await sent.result({ authorizationContext: setupContext })).toBe(amount)

            resetInputs()
            expect(
              await runtime.invoke({
                reference,
                operation: "total",
                argumentsValue: {},
                options: { authorizationContext: setupContext, idempotencyKey: "reauth-query" },
              }),
            ).toBe(amount)
            resetInputs()
            const queryReference = await reference.findBy({
              idempotencyKey: "reauth-query",
              authorizationContext: setupContext,
            })
            if (queryReference === undefined) throw new Error("setup query lookup failed")

            const baseline = await storageCounts(runtime)
            const messageExpectation = expectedInput({
              actorType,
              actorId,
              operation: "record",
              arguments: { amount },
              authorizationContext: readContext,
            })
            const queryExpectation = expectedInput({
              actorType,
              actorId,
              operation: "total",
              arguments: {},
              authorizationContext: readContext,
            })

            messageDecision = () => false
            queryDecision = () => false

            for (const path of durableMessageReadPaths) {
              resetInputs()
              await assertDeniedAndUnchanged(
                runtime,
                () => readMessageReference(sent, path, readContext),
                "message",
                baseline,
              )
              expectMessageInput(messageExpectation)
            }

            resetInputs()
            expect(
              await runtime.findBy({
                requestId: sent.requestId,
                authorizationContext: readContext,
              }),
            ).toBeUndefined()
            expectMessageInput(messageExpectation)
            resetInputs()
            expect(
              await reference.findBy({
                idempotencyKey: "reauth-send",
                authorizationContext: readContext,
              }),
            ).toBeUndefined()
            expectMessageInput(messageExpectation)

            for (const path of durableMessageReadPaths) {
              resetInputs()
              await assertDeniedAndUnchanged(
                runtime,
                () => readMessageReference(queryReference, path, readContext),
                "query",
                baseline,
              )
              expectQueryInput(queryExpectation)
            }

            resetInputs()
            expect(
              await runtime.findBy({
                requestId: queryReference.requestId,
                authorizationContext: readContext,
              }),
            ).toBeUndefined()
            expectQueryInput(queryExpectation)
            resetInputs()
            expect(
              await reference.findBy({
                idempotencyKey: "reauth-query",
                authorizationContext: readContext,
              }),
            ).toBeUndefined()
            expectQueryInput(queryExpectation)
            expect(await storageCounts(runtime)).toEqual(baseline)
          },
        ),
        { seed },
      )
    })
  }, 60_000)

  it("authorizes a remembered pruned idempotency key by the remembered operation kind", async () => {
    const seed = SEEDS.prunedLookup
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          actorTypeArbitrary,
          actorIdArbitrary,
          rememberedOperationKindArbitrary,
          amountArbitrary,
          contextArbitrary,
          contextArbitrary,
          prunedLookupPolicyArbitrary,
          async (actorType, actorId, operationKind, amount, setupContext, readContext, policy) => {
            await runtime.repository.resetForTesting()
            resetInputs()

            const operation = operationKind === "message" ? "record" : "total"
            const argumentsValue = operationKind === "message" ? { amount } : {}
            const idempotencyKey = "pruned-idempotency-key"
            const reference = referenceFor(runtime, actorType, actorId)

            messageDecision = () => true
            queryDecision = () => true
            if (operationKind === "message") {
              const sent = await reference.send
                .with({ authorizationContext: setupContext, idempotencyKey })
                .record({ amount })
              await runtime.worker().runUntilIdle()
              expect(await sent.result({ authorizationContext: setupContext })).toBe(amount)
            } else {
              expect(
                await runtime.invoke({
                  reference,
                  operation,
                  argumentsValue,
                  options: {
                    authorizationContext: setupContext,
                    idempotencyKey,
                    timeoutMilliseconds: 2_000,
                  },
                }),
              ).toBe(0)
              await runtime.worker().runUntilIdle()
            }

            const agedAt = Date.now() - 31 * 24 * 60 * 60 * 1_000
            await runtime.settings.database.connection((connection) =>
              connection.run(
                `UPDATE ${runtime.repository.table("messages")} SET completed_at_ms = ?, updated_at_ms = ? WHERE completed_at_ms IS NOT NULL`,
                [agedAt, agedAt],
              ),
            )
            expect(await runtime.retention.prune({ target: "messages" })).toEqual({
              target: "messages",
              count: 1,
            })

            const baseline = await storageCounts(runtime)
            resetInputs()

            if (policy === "allow") {
              messageDecision = () => true
              queryDecision = () => true
            } else if (policy === "deny") {
              messageDecision = () => false
              queryDecision = () => false
            }

            const target = policy === "unconfigured" ? defaultRuntime : runtime
            const lookupReference = referenceFor(target, actorType, actorId)
            let outcome: "MessagePruned" | "absent"
            try {
              const found = await lookupReference.findBy({
                idempotencyKey,
                authorizationContext: readContext,
              })
              if (found !== undefined) throw new Error("pruned lookup must resolve absent or fail")
              outcome = "absent"
            } catch (error) {
              if (!(error instanceof MessagePruned)) throw error
              outcome = "MessagePruned"
            }

            const callback =
              messageInputs.length === 0 && queryInputs.length === 0
                ? undefined
                : messageInputs.length > 0
                  ? "authorizeMessage"
                  : "authorizeQuery"
            const input = messageInputs[0] ?? queryInputs[0]
            const lookup = expectValue(
              prunedIdempotencyKeyLookupSchema,
              { operationKind, callback, input, policy, outcome },
              "pruned idempotency key lookup",
            )
            expect(lookup.outcome).toBe(policy === "allow" ? "MessagePruned" : "absent")

            const expected = expectedInput({
              actorType,
              actorId,
              operation,
              arguments: argumentsValue,
              authorizationContext: readContext,
            })
            if (policy === "unconfigured") {
              await expectDefaultRuntimeDenies(expected)
            } else if (operationKind === "message") {
              expectMessageInput(expected)
            } else {
              expectQueryInput(expected)
            }

            resetInputs()
            expect(
              await lookupReference.findBy({
                idempotencyKey: "never-sent-key",
                authorizationContext: readContext,
              }),
            ).toBeUndefined()
            expect(messageInputs).toHaveLength(0)
            expect(queryInputs).toHaveLength(0)
            if (policy === "unconfigured") await expectDefaultRuntimeDenies(expected)
            if (policy !== "allow") expect(outcome).toBe("absent")
            expect(await storageCounts(runtime)).toEqual(baseline)
          },
        ),
        { seed },
      )
    })
  }, 60_000)

  it("denies missing or mismatched message references without running callbacks", async () => {
    const seed = SEEDS.messageReferenceDenial
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          contextArbitrary,
          referenceStateArbitrary,
          durableReadPathArbitrary,
          messageReferencePolicyArbitrary,
          missingMessageIdArbitrary,
          async (
            actorType,
            actorId,
            amount,
            readContext,
            referenceState,
            path,
            policy,
            missingSuffix,
          ) => {
            await runtime.repository.resetForTesting()
            resetInputs()
            messageDecision = () => true
            queryDecision = () => true

            const setupReference = referenceFor(runtime, actorType, actorId)
            const sent = await setupReference.send
              .with({ authorizationContext: readContext, idempotencyKey: "existing-message" })
              .record({ amount })
            await runtime.worker().runUntilIdle()
            expect(await sent.result({ authorizationContext: readContext })).toBe(amount)

            const target = policy === "unconfigured" ? defaultRuntime : runtime
            const reference = constructedMessageReference(target, {
              id: referenceState === "missing" ? missingSuffix : sent.id,
              requestId:
                referenceState === "missing"
                  ? `missing-request-${missingSuffix}`
                  : `${sent.requestId}-mismatch-${missingSuffix}`,
              actorType,
              actorId,
              sequence: sent.sequence,
            })

            const deniedInput = expectedInput({
              actorType,
              actorId,
              operation: "record",
              arguments: { amount },
              authorizationContext: readContext,
            })
            const baseline = await storageCounts(runtime)
            resetInputs()
            const reads: Array<() => Promise<unknown>> = [
              () => readMessageReference(reference, path, readContext),
              () => readViaRuntime(target, reference, path, readContext),
            ]
            for (const read of reads) {
              resetInputs()
              let resolved = false
              let caught: unknown
              try {
                await read()
                resolved = true
              } catch (error) {
                caught = error
              }
              expect(resolved).toBe(false)
              expect(caught).toBeInstanceOf(Unauthorized)
              const denial = caught as Unauthorized
              expectValue(
                messageReferenceDenialSchema,
                {
                  referenceState,
                  name: denial.name,
                  text: String(denial),
                  callbackInvocations: messageInputs.length + queryInputs.length,
                },
                "message reference denial",
              )
              expect(messageInputs).toHaveLength(0)
              expect(queryInputs).toHaveLength(0)
              if (policy === "unconfigured") await expectDefaultRuntimeDenies(deniedInput)
              expect(await storageCounts(runtime)).toEqual(baseline)
            }
          },
        ),
        { seed },
      )
    })
  }, 60_000)

  it("requires the authorizationContext key and JSON argument values in callback inputs", async () => {
    const seed = SEEDS.callbackInputShape
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          contextArbitrary,
          operationArbitrary,
          fc.constantFrom<unknown>(
            undefined,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            () => 1,
            Symbol("non-json"),
            1n,
            new Date(0),
            new Map<string, unknown>(),
          ),
          async (actorType, actorId, amount, context, operationChoice, nonJsonValue) => {
            const argumentsValue = operationChoice === "record" ? { amount } : {}
            const input = expectedInput({
              actorType,
              actorId,
              operation: operationChoice,
              arguments: argumentsValue,
              authorizationContext: context,
            })
            expect(Object.hasOwn(input, "authorizationContext")).toBe(true)
            const parsed = expectValue(authorizationInputSchema, input, "authorization input")
            expect(Object.hasOwn(parsed, "authorizationContext")).toBe(true)
            expect(parsed.authorizationContext).toStrictEqual(context)

            const withoutContext = {
              actorType: input.actorType,
              actorId: input.actorId,
              operation: input.operation,
              arguments: input.arguments,
            }
            expect(Object.hasOwn(withoutContext, "authorizationContext")).toBe(false)
            expect(authorizationInputSchema.safeParse(withoutContext).success).toBe(false)

            const snapshotInput = expectedInput({
              actorType,
              actorId,
              operation: snapshotAuthorizationOperation,
              arguments: {},
              authorizationContext: context,
            })
            expectValue(
              snapshotAuthorizationInputSchema,
              snapshotInput,
              "snapshot authorization input",
            )
            const snapshotWithoutContext = {
              actorType: snapshotInput.actorType,
              actorId: snapshotInput.actorId,
              operation: snapshotInput.operation,
              arguments: snapshotInput.arguments,
            }
            expect(Object.hasOwn(snapshotWithoutContext, "authorizationContext")).toBe(false)
            expect(snapshotAuthorizationInputSchema.safeParse(snapshotWithoutContext).success).toBe(
              false,
            )

            const invalidArguments = {
              actorType,
              actorId,
              operation: "record",
              arguments: { value: nonJsonValue },
              authorizationContext: context,
            }
            expect(authorizationInputSchema.safeParse(invalidArguments).success).toBe(false)
          },
        ),
        { seed },
      )
    })
  }, 30_000)

  it("accepts a stored empty actor ID for durable reads but not snapshot inputs", () => {
    const storedActorInput = {
      actorType: "InternalOrder",
      actorId: "",
      operation: "record",
      arguments: { amount: 1 },
      authorizationContext: undefined,
    }
    const parsed = expectValue(
      authorizationInputSchema,
      storedActorInput,
      "stored actor authorization input",
    )
    expect(parsed.actorId).toBe("")
    expect(authorizationInputSchema.safeParse({ ...storedActorInput, actorType: "" }).success).toBe(
      false,
    )
    expect(authorizationInputSchema.safeParse({ ...storedActorInput, operation: "" }).success).toBe(
      false,
    )
    expect(
      snapshotAuthorizationInputSchema.safeParse({
        ...storedActorInput,
        operation: snapshotAuthorizationOperation,
        arguments: {},
      }).success,
    ).toBe(false)
  })
})
