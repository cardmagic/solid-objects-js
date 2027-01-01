import { readdirSync, readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import fc from "fast-check"
import { z } from "zod"
import { Actor } from "../../src/actor.js"
import type { AuthorizationInput as RuntimeAuthorizationInput } from "../../src/configuration.js"
import {
  authorizationDenialSchema,
  authorizationInputSchema,
  authorizationStorageCountsSchema,
  type AuthorizationInput,
  type AuthorizationStorageCounts,
} from "../../src/contracts/authorization.js"
import {
  internalAuthorizationExceptionNameSchema,
  internalAuthorizationExceptionSchema,
  internalAuthorizationExceptionNames,
  internalAuthorizationExceptions,
  internalEnqueuedMessageReadPaths,
  internalEnqueuedMessageSchema,
  internalEnqueueSourceFileSchema,
  internalEnqueueSourceFiles,
  tabHostAuthorizationDenialSchema,
  tabHostIdempotencyKeySchema,
  transmitIdempotencyKeySchema,
  type InternalEnqueuedMessageReadPath,
} from "../../src/contracts/authorization-internal.js"
import { sqlite } from "../../src/database/sqlite.js"
import { InvalidPayload, Unauthorized } from "../../src/errors.js"
import "../../src/platform/node.js"
import { createRuntime, type SolidObjectsRuntime } from "../../src/runtime.js"
import {
  connectTabClient,
  startTabHost,
  TabInvocationFailed,
  type TabClient,
  type TabHost,
} from "../../src/browser/tab-host.js"
import type { MessageReference } from "../../src/reference.js"
import type { MessageRow } from "../../src/records.js"
import { receiveTransmitEnvelope, type TransmitEnvelope } from "../../src/transmit.js"

const TABLE_PREFIX = "authorization_internal_contract_"

const SEEDS = {
  enqueueInternalWithoutAuthorization: 0xa17101,
  enqueueInternalTransactionRollback: 0xa17102,
  transmitEnvelopeDeduplication: 0xa17103,
  invalidTransmitEnvelopeWritesNothing: 0xa17104,
  internalMessageReadsReauthorize: 0xa17105,
  publicBoundaryStillDenies: 0xa17106,
  tabHostGeneratedAuthorization: 0xa17107,
} as const

const EMPTY_STORAGE_COUNTS: AuthorizationStorageCounts = {
  messages: 0,
  instances: 0,
  effects: 0,
  deadLetters: 0,
}

let executionCount = 0

abstract class InternalActor extends Actor {
  amount = 0

  record(input: { amount: number }): number {
    executionCount += 1
    this.amount += input.amount
    return this.amount
  }

  get total(): number {
    return this.amount
  }
}

class InternalOrder extends InternalActor {
  static override readonly actorType = "InternalOrder"
}

class InternalLedger extends InternalActor {
  static override readonly actorType = "InternalLedger"
}

const ACTOR_TYPES = ["InternalOrder", "InternalLedger"] as const
type TestActorType = (typeof ACTOR_TYPES)[number]

function actorClassFor(actorType: TestActorType) {
  return actorType === "InternalOrder" ? InternalOrder : InternalLedger
}

const actorTypeArbitrary = fc.constantFrom<TestActorType>(...ACTOR_TYPES)
const actorIdArbitrary = fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/)
const amountArbitrary = fc.integer({ min: 0, max: 100 })
const idempotencyKeyArbitrary = fc.stringMatching(/^[a-z][a-z0-9:_-]{0,15}$/)
const effectIdArbitrary = fc.stringMatching(/^[a-zA-Z0-9-]{1,16}$/)
const contextArbitrary = fc.option(fc.jsonValue(), { nil: undefined })

type PolicyKind = "absent" | "explicitDeny"
const policyArbitrary = fc.constantFrom<PolicyKind>("absent", "explicitDeny")

type TabAuthorizationMode = "allow" | "absent" | "deny"
const tabAuthorizationModeArbitrary = fc.constantFrom<TabAuthorizationMode>(
  "allow",
  "absent",
  "deny",
)

type EnqueueVia = "direct" | "transaction"
const enqueueViaArbitrary = fc.constantFrom<EnqueueVia>("direct", "transaction")

type InvalidEnvelopeCase =
  | "emptyEffectId"
  | "emptyActorType"
  | "emptyActorId"
  | "emptyOperation"
  | "argumentsArray"
  | "argumentsNull"
  | "argumentsString"
const invalidEnvelopeCaseArbitrary = fc.constantFrom<InvalidEnvelopeCase>(
  "emptyEffectId",
  "emptyActorType",
  "emptyActorId",
  "emptyOperation",
  "argumentsArray",
  "argumentsNull",
  "argumentsString",
)

const TRANSMIT_IDEMPOTENCY_PREFIX = "transmit:"
const TAB_HOST_IDEMPOTENCY_PREFIX = "tab:"
const TAB_HOST_DENIAL_TEXT =
  "Unauthorized: actor message is not authorized: authorizeMessage returned false; " +
  "authorization denies by default, so set authorizeMessage in configure()"

interface InternalEnqueueOptions {
  actorType: TestActorType
  actorId: string
  operation: "record"
  argumentsValue: { amount: number }
  idempotencyKey: string
}

function referenceFor(target: SolidObjectsRuntime, actorType: TestActorType, actorId: string) {
  return target.ref(actorClassFor(actorType), actorId)
}

let runtime: SolidObjectsRuntime
let defaultRuntime: SolidObjectsRuntime
let messageInputs: RuntimeAuthorizationInput[] = []
let queryInputs: RuntimeAuthorizationInput[] = []

beforeEach(async () => {
  executionCount = 0
  messageInputs = []
  queryInputs = []
  const database = sqlite({ path: ":memory:" })
  runtime = createRuntime({
    database,
    tableNamePrefix: TABLE_PREFIX,
    authorizeMessage: (input) => {
      messageInputs.push(input)
      return false
    },
    authorizeQuery: (input) => {
      queryInputs.push(input)
      return false
    },
    authorizeDestroy: () => false,
    authorizeAdministration: () => false,
    authorizeSubscription: () => false,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    maxAttempts: 2,
  })
  defaultRuntime = createRuntime({
    database,
    tableNamePrefix: TABLE_PREFIX,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    maxAttempts: 2,
  })
  for (const created of [runtime, defaultRuntime]) {
    created.register(InternalOrder)
    created.register(InternalLedger)
    await created.install()
  }
})

afterEach(async () => {
  for (const client of clients) client.close()
  clients.length = 0
  await Promise.all(hosts.map((host) => host.close()))
  hosts.length = 0
  await runtime.close()
  await defaultRuntime.close()
})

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

function resetInputs(): void {
  messageInputs.length = 0
  queryInputs.length = 0
}

function expectNoInputs(): void {
  expect(messageInputs).toHaveLength(0)
  expect(queryInputs).toHaveLength(0)
}

function runtimeForPolicy(policy: PolicyKind): SolidObjectsRuntime {
  return policy === "explicitDeny" ? runtime : defaultRuntime
}

async function resetDatabase(): Promise<void> {
  await runtime.repository.resetForTesting()
  resetInputs()
  executionCount = 0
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

async function storedMessages(
  target: SolidObjectsRuntime,
): Promise<Array<z.infer<typeof internalEnqueuedMessageSchema>>> {
  const ids = await target.settings.database.connection((connection) =>
    connection.all<{ id: string }>(
      `SELECT id FROM ${target.repository.table("messages")} ORDER BY sequence`,
    ),
  )
  const messages: Array<z.infer<typeof internalEnqueuedMessageSchema>> = []
  for (const row of ids) {
    const snapshot = await target.repository.messageSnapshot(row.id)
    if (!snapshot.message) throw new Error(`stored message ${row.id} was not found`)
    messages.push(
      expectValue(
        internalEnqueuedMessageSchema,
        {
          actorType: snapshot.message.actor_type,
          actorId: snapshot.message.actor_id,
          operation: snapshot.message.operation,
          deliveryMode: snapshot.message.delivery_mode,
          idempotencyKey: snapshot.message.idempotency_key,
          status: snapshot.status,
        },
        "internal enqueued message",
      ),
    )
  }
  return messages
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

function expectedInput(options: {
  actorType: string
  actorId: string
  operation: string
  arguments: Record<string, unknown>
  authorizationContext?: unknown
}): AuthorizationInput {
  return expectValue(
    authorizationInputSchema,
    {
      actorType: options.actorType,
      actorId: options.actorId,
      operation: options.operation,
      arguments: options.arguments,
      authorizationContext: options.authorizationContext,
    },
    "authorization callback input",
  )
}

function expectSingleMessageInput(expected: AuthorizationInput): void {
  expect(queryInputs).toHaveLength(0)
  expect(messageInputs).toHaveLength(1)
  expect(messageInputs[0]).toEqual(expected)
}

function readMessageReference(
  reference: MessageReference,
  path: InternalEnqueuedMessageReadPath,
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
      return reference.wait({ authorizationContext, timeoutMilliseconds: 250 })
  }
}

async function enqueueThrough(
  target: SolidObjectsRuntime,
  via: EnqueueVia,
  options: InternalEnqueueOptions,
): Promise<{ messageId: string; committedRow?: MessageRow }> {
  if (via === "direct") {
    const reference = await target.enqueueInternalMessage(options)
    return { messageId: reference.id }
  }
  const committedRow = await target.settings.database.transaction((connection) =>
    target.enqueueInternalMessageInTransaction(connection, options),
  )
  return { messageId: committedRow.id, committedRow }
}

function invalidTransmitEnvelope(
  variant: InvalidEnvelopeCase,
  input: { actorType: TestActorType; actorId: string; effectId: string; amount: number },
): unknown {
  const envelope = {
    effectId: input.effectId,
    actorType: input.actorType,
    actorId: input.actorId,
    operation: "record",
    arguments: { amount: input.amount },
  }
  switch (variant) {
    case "emptyEffectId":
      return { ...envelope, effectId: "" }
    case "emptyActorType":
      return { ...envelope, actorType: "" }
    case "emptyActorId":
      return { ...envelope, actorId: "" }
    case "emptyOperation":
      return { ...envelope, operation: "" }
    case "argumentsArray":
      return { ...envelope, arguments: [input.amount] }
    case "argumentsNull":
      return { ...envelope, arguments: null }
    case "argumentsString":
      return { ...envelope, arguments: String(input.amount) }
  }
}

const INTERNAL_ENQUEUE_CALL = /\benqueueInternalMessage(?:InTransaction)?\b(?:\s*<[^>()\n]*>)?\s*\(/

function readSourceFiles(root: URL = new URL("../../src/", import.meta.url)): Map<string, string> {
  const files = new Map<string, string>()
  const walk = (directory: URL, relative: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    )
    for (const entry of entries) {
      if (entry.isDirectory()) {
        walk(new URL(`${entry.name}/`, directory), `${relative}${entry.name}/`)
        continue
      }
      if (!entry.name.endsWith(".ts")) continue
      files.set(
        `src/${relative}${entry.name}`,
        readFileSync(new URL(entry.name, directory), "utf8"),
      )
    }
  }
  walk(root, "")
  return files
}

function stripCommentLines(source: string): string {
  return source
    .split("\n")
    .filter((line) => {
      const trimmed = line.trimStart()
      return !(trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*"))
    })
    .join("\n")
}

function internalEnqueueSourceMatches(sources: ReadonlyMap<string, string>): string[] {
  const matches: string[] = []
  for (const [file, source] of sources) {
    if (INTERNAL_ENQUEUE_CALL.test(stripCommentLines(source))) matches.push(file)
  }
  return matches.sort()
}

const hosts: TabHost[] = []
const clients: TabClient[] = []

function startContractHost(input: {
  authorization: "allow" | "deny" | "absent"
  actorType: TestActorType
  actorId: string
  onAuthorizeMessage?: (value: RuntimeAuthorizationInput) => void
  onAuthorizeQuery?: (value: RuntimeAuthorizationInput) => void
  onRuntime?: (created: SolidObjectsRuntime) => void
}): { host: TabHost; name: string } {
  const name = `authorization-internal-${crypto.randomUUID()}`
  const host = startTabHost({
    name,
    startRuntime: async () => {
      const settings =
        input.authorization === "absent"
          ? {}
          : {
              authorizeMessage: (value: RuntimeAuthorizationInput) => {
                input.onAuthorizeMessage?.(value)
                return input.authorization === "allow"
              },
              authorizeQuery: (value: RuntimeAuthorizationInput) => {
                input.onAuthorizeQuery?.(value)
                return input.authorization === "allow"
              },
              authorizeDestroy: () => input.authorization === "allow",
            }
      const created = createRuntime({
        database: sqlite({ path: ":memory:" }),
        tableNamePrefix: TABLE_PREFIX,
        pollingIntervalMilliseconds: 1,
        syncPollingIntervalMilliseconds: 1,
        maxAttempts: 2,
        ...settings,
      })
      created.register(InternalOrder)
      created.register(InternalLedger)
      await created.install()
      input.onRuntime?.(created)
      return { runtime: created }
    },
  })
  hosts.push(host)
  return { host, name }
}

function connectContractClient(name: string): TabClient {
  const client = connectTabClient({
    name,
    retryIntervalMilliseconds: 10_000,
    timeoutMilliseconds: 10_000,
  })
  clients.push(client)
  return client
}

async function waitFor(
  condition: () => Promise<boolean>,
  timeoutMilliseconds = 5_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMilliseconds
  while (performance.now() < deadline) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("condition was not met before the timeout")
}

const describeTabHost = globalThis.navigator?.locks ? describe : describe.skip

describe("internal authorization contract", () => {
  it("lists every internal authorization exception and matches the calling source files", () => {
    const exceptions = expectValue(
      z.array(internalAuthorizationExceptionSchema),
      internalAuthorizationExceptions,
      "internal authorization exceptions",
    )
    expect(exceptions.map((exception) => exception.name).sort()).toEqual(
      [...internalAuthorizationExceptionNames].sort(),
    )
    expect(exceptions.every((exception) => exception.callsAuthorizeMessage === false)).toBe(true)
    expect(new Set(exceptions.map((exception) => exception.sourceFile))).toEqual(
      new Set(internalEnqueueSourceFiles),
    )
    for (const sourceFile of internalEnqueueSourceFiles) {
      expectValue(internalEnqueueSourceFileSchema, sourceFile, "internal enqueue source file")
    }
    const byName = new Map(exceptions.map((exception) => [exception.name, exception]))
    const sourcesByName = {
      "runtime.enqueueInternalMessage": "src/runtime.ts",
      "runtime.enqueueInternalMessageInTransaction": "src/runtime.ts",
      receiveTransmitEnvelope: "src/transmit.ts",
      browserTabHost: "src/browser/tab-host.ts",
    } as const
    for (const exception of exceptions) {
      expect(exception.sourceFile).toBe(sourcesByName[exception.name])
    }
    expect(byName.get("receiveTransmitEnvelope")?.idempotencyKeyPrefix).toBe(
      TRANSMIT_IDEMPOTENCY_PREFIX,
    )
    expect(byName.get("browserTabHost")?.idempotencyKeyPrefix).toBe(TAB_HOST_IDEMPOTENCY_PREFIX)
    expect(byName.get("runtime.enqueueInternalMessage")?.idempotencyKeyPrefix).toBeNull()
    expect(
      byName.get("runtime.enqueueInternalMessageInTransaction")?.idempotencyKeyPrefix,
    ).toBeNull()
    const caught = new Set<string>()
    for (const exception of exceptions) {
      caught.add(expectValue(internalAuthorizationExceptionNameSchema, exception.name, "name"))
    }
    expect(caught.size).toBe(exceptions.length)
  })

  it("scans src/ and detects an additional caller of the internal enqueue methods", () => {
    const sources = readSourceFiles()
    expect(internalEnqueueSourceMatches(sources)).toEqual([...internalEnqueueSourceFiles].sort())

    const augmented = new Map(sources)
    augmented.set(
      "src/simulated-caller.ts",
      'export async function relay(runtime) { return runtime.enqueueInternalMessage({ actorType: "InternalOrder", actorId: "a", operation: "record" }) }\n',
    )
    augmented.set(
      "src/simulated-transaction-caller.ts",
      'export function relay(connection, runtime) { return runtime.enqueueInternalMessageInTransaction(connection, { actorType: "InternalOrder", actorId: "a", operation: "record" }) }\n',
    )
    expect(internalEnqueueSourceMatches(augmented)).toEqual(
      [
        ...internalEnqueueSourceFiles,
        "src/simulated-caller.ts",
        "src/simulated-transaction-caller.ts",
      ].sort(),
    )
  })

  it("enqueues internal messages without calling authorizeMessage for both runtime methods", async () => {
    const seed = SEEDS.enqueueInternalWithoutAuthorization
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          policyArbitrary,
          enqueueViaArbitrary,
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          idempotencyKeyArbitrary,
          async (policy, via, actorType, actorId, amount, idempotencyKey) => {
            await resetDatabase()
            const target = runtimeForPolicy(policy)
            const options: InternalEnqueueOptions = {
              actorType,
              actorId,
              operation: "record",
              argumentsValue: { amount },
              idempotencyKey,
            }

            const first = await enqueueThrough(target, via, options)
            expectNoInputs()
            const repeated = await enqueueThrough(target, via, options)
            expect(repeated.messageId).toBe(first.messageId)
            expectNoInputs()

            const messages = await storedMessages(target)
            expect(messages).toHaveLength(1)
            expect(messages[0]).toMatchObject({
              actorType,
              actorId,
              operation: "record",
              deliveryMode: "internal",
              idempotencyKey,
              status: "ready",
            })

            if (first.committedRow) target.announceInternalMessage(first.committedRow)
            expect(await target.worker().runUntilIdle()).toBe(1)
            expect(executionCount).toBe(1)
            expectNoInputs()
            const completed = await storedMessages(target)
            expect(completed).toHaveLength(1)
            expect(completed[0]).toMatchObject({
              actorType,
              actorId,
              operation: "record",
              deliveryMode: "internal",
              idempotencyKey,
              status: "completed",
            })
            expect(await tableCount(target, "messages")).toBe(1)
          },
        ),
        { seed },
      )
    })
  }, 60_000)

  it("rolls back an internal enqueue with its caller's transaction and writes nothing", async () => {
    const seed = SEEDS.enqueueInternalTransactionRollback
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          policyArbitrary,
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          idempotencyKeyArbitrary,
          async (policy, actorType, actorId, amount, idempotencyKey) => {
            await resetDatabase()
            const target = runtimeForPolicy(policy)
            const options: InternalEnqueueOptions = {
              actorType,
              actorId,
              operation: "record",
              argumentsValue: { amount },
              idempotencyKey,
            }

            await expect(
              target.settings.database.transaction(async (connection) => {
                await target.enqueueInternalMessageInTransaction(connection, options)
                throw new Error("caller rolled back after enqueueing")
              }),
            ).rejects.toThrow("caller rolled back after enqueueing")

            expect(await storageCounts(target)).toEqual(EMPTY_STORAGE_COUNTS)
            expect(await storedMessages(target)).toEqual([])
            expect(await target.worker().runUntilIdle()).toBe(0)
            expect(executionCount).toBe(0)
            expectNoInputs()
          },
        ),
        { seed },
      )
    })
  }, 60_000)

  it("enqueues a transmit envelope once for repeated effect IDs without calling authorizeMessage", async () => {
    const seed = SEEDS.transmitEnvelopeDeduplication
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          policyArbitrary,
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          effectIdArbitrary,
          async (policy, actorType, actorId, amount, effectId) => {
            await resetDatabase()
            const target = runtimeForPolicy(policy)
            const envelope: TransmitEnvelope = {
              effectId,
              actorType,
              actorId,
              operation: "record",
              arguments: { amount },
            }

            const first = await receiveTransmitEnvelope({ runtime: target, envelope })
            const repeated = await receiveTransmitEnvelope({ runtime: target, envelope })
            expect(repeated.messageId).toBe(first.messageId)
            expectNoInputs()

            const messages = await storedMessages(target)
            expect(messages).toHaveLength(1)
            expect(messages[0]).toMatchObject({
              actorType,
              actorId,
              operation: "record",
              deliveryMode: "internal",
              idempotencyKey: `${TRANSMIT_IDEMPOTENCY_PREFIX}${effectId}`,
              status: "ready",
            })
            expectValue(
              transmitIdempotencyKeySchema,
              messages[0]?.idempotencyKey,
              "transmit idempotency key",
            )
          },
        ),
        { seed },
      )
    })
  }, 30_000)

  it("rejects invalid transmit envelopes without writing or authorizing anything", async () => {
    const seed = SEEDS.invalidTransmitEnvelopeWritesNothing
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          policyArbitrary,
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          effectIdArbitrary,
          invalidEnvelopeCaseArbitrary,
          async (policy, actorType, actorId, amount, effectId, variant) => {
            await resetDatabase()
            const target = runtimeForPolicy(policy)
            const before = await storageCounts(target)
            const envelope = invalidTransmitEnvelope(variant, {
              actorType,
              actorId,
              effectId,
              amount,
            }) as TransmitEnvelope

            let caught: unknown
            try {
              await receiveTransmitEnvelope({ runtime: target, envelope })
            } catch (error) {
              caught = error
            }
            expect(caught).toBeInstanceOf(InvalidPayload)
            expect(await storageCounts(target)).toEqual(before)
            expect(await storedMessages(target)).toEqual([])
            expect(executionCount).toBe(0)
            expectNoInputs()
          },
        ),
        { seed },
      )
    })
  }, 30_000)

  it("still authorizes status, result, outcome, and wait reads of an internal message", async () => {
    const seed = SEEDS.internalMessageReadsReauthorize
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          policyArbitrary,
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          idempotencyKeyArbitrary,
          contextArbitrary,
          fc.constantFrom<InternalEnqueuedMessageReadPath>(...internalEnqueuedMessageReadPaths),
          async (
            policy,
            actorType,
            actorId,
            amount,
            idempotencyKey,
            authorizationContext,
            path,
          ) => {
            await resetDatabase()
            const target = runtimeForPolicy(policy)
            const reference = await target.enqueueInternalMessage({
              actorType,
              actorId,
              operation: "record",
              argumentsValue: { amount },
              idempotencyKey,
            })
            expect(await target.worker().runUntilIdle()).toBe(1)
            expect(executionCount).toBe(1)
            expectNoInputs()
            const before = await storageCounts(target)

            await expectDenied(
              () => readMessageReference(reference, path, authorizationContext),
              "message",
            )
            expect(await storageCounts(target)).toEqual(before)

            if (policy === "explicitDeny") {
              expectSingleMessageInput(
                expectedInput({
                  actorType,
                  actorId,
                  operation: "record",
                  arguments: { amount },
                  authorizationContext,
                }),
              )
            } else {
              expectNoInputs()
            }
          },
        ),
        { seed },
      )
    })
  }, 60_000)

  it("keeps denying public sendMessage and invoke for the same actor under both policies", async () => {
    const seed = SEEDS.publicBoundaryStillDenies
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          policyArbitrary,
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          idempotencyKeyArbitrary,
          contextArbitrary,
          async (policy, actorType, actorId, amount, idempotencyKey, authorizationContext) => {
            await resetDatabase()
            const target = runtimeForPolicy(policy)
            const reference = referenceFor(target, actorType, actorId)
            const before = await storageCounts(target)

            await expectDenied(
              () =>
                target.sendMessage({
                  reference,
                  operation: "record",
                  argumentsValue: { amount },
                  options: { authorizationContext, idempotencyKey },
                }),
              "message",
            )
            expect(await storageCounts(target)).toEqual(before)
            if (policy === "explicitDeny") {
              expectSingleMessageInput(
                expectedInput({
                  actorType,
                  actorId,
                  operation: "record",
                  arguments: { amount },
                  authorizationContext,
                }),
              )
              resetInputs()
            } else {
              expectNoInputs()
            }

            await expectDenied(
              () =>
                target.invoke({
                  reference,
                  operation: "record",
                  argumentsValue: { amount },
                  options: {
                    authorizationContext,
                    idempotencyKey,
                    timeoutMilliseconds: 2_000,
                  },
                }),
              "message",
            )
            expect(await storageCounts(target)).toEqual(before)
            expect(executionCount).toBe(0)
            if (policy === "explicitDeny") {
              expectSingleMessageInput(
                expectedInput({
                  actorType,
                  actorId,
                  operation: "record",
                  arguments: { amount },
                  authorizationContext,
                }),
              )
            } else {
              expectNoInputs()
            }
          },
        ),
        { seed },
      )
    })
  }, 30_000)
})

describeTabHost("internal authorization contract for browser tab host", () => {
  it("returns the actor result when callbacks allow and calls authorizeMessage once", async () => {
    executionCount = 0
    const messageCalls: RuntimeAuthorizationInput[] = []
    const queryCalls: RuntimeAuthorizationInput[] = []
    let hostRuntime: SolidObjectsRuntime | undefined
    const { host, name } = startContractHost({
      authorization: "allow",
      actorType: "InternalOrder",
      actorId: "tab-allowed",
      onAuthorizeMessage: (input) => {
        messageCalls.push(input)
      },
      onAuthorizeQuery: (input) => {
        queryCalls.push(input)
      },
      onRuntime: (created) => {
        hostRuntime = created
      },
    })
    await host.leadership()
    const client = connectContractClient(name)
    const amount = 7

    expect(
      await client.invoke({
        actorType: "InternalOrder",
        actorId: "tab-allowed",
        operation: "record",
        arguments: { amount },
      }),
    ).toBe(amount)

    expect(executionCount).toBe(1)
    expect(queryCalls).toHaveLength(0)
    expect(messageCalls).toHaveLength(1)
    expect(messageCalls[0]).toEqual(
      expectedInput({
        actorType: "InternalOrder",
        actorId: "tab-allowed",
        operation: "record",
        arguments: { amount },
        authorizationContext: undefined,
      }),
    )
    expect(hostRuntime).toBeDefined()
    const messages = await storedMessages(hostRuntime!)
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      actorType: "InternalOrder",
      actorId: "tab-allowed",
      operation: "record",
      deliveryMode: "internal",
      status: "completed",
    })
    expectValue(
      tabHostIdempotencyKeySchema,
      messages[0]?.idempotencyKey,
      "tab host idempotency key",
    )
  }, 20_000)

  it.each(["absent", "explicitDeny"] as const)(
    "returns Unauthorized to a tab with %s callbacks while executing the internal message once",
    async (policy) => {
      executionCount = 0
      const messageCalls: RuntimeAuthorizationInput[] = []
      let hostRuntime: SolidObjectsRuntime | undefined
      const actorId = `tab-${policy}`
      const amount = 11
      const { host, name } = startContractHost({
        authorization: policy === "explicitDeny" ? "deny" : "absent",
        actorType: "InternalLedger",
        actorId,
        onAuthorizeMessage: (input) => {
          messageCalls.push(input)
        },
        onRuntime: (created) => {
          hostRuntime = created
        },
      })
      await host.leadership()
      const client = connectContractClient(name)

      let caught: unknown
      try {
        await client.invoke({
          actorType: "InternalLedger",
          actorId,
          operation: "record",
          arguments: { amount },
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(TabInvocationFailed)
      const failure = caught as TabInvocationFailed
      expectValue(
        tabHostAuthorizationDenialSchema,
        {
          policy,
          errorName: failure.name,
          errorText: String(failure),
        },
        "tab host authorization denial",
      )
      expect(String(failure)).toBe(TAB_HOST_DENIAL_TEXT)
      if (policy === "explicitDeny") {
        expect(messageCalls).toHaveLength(1)
        expect(messageCalls[0]).toEqual(
          expectedInput({
            actorType: "InternalLedger",
            actorId,
            operation: "record",
            arguments: { amount },
            authorizationContext: undefined,
          }),
        )
      } else {
        expect(messageCalls).toHaveLength(0)
      }

      await waitFor(async () => {
        if (!hostRuntime || executionCount < 1) return false
        const messages = await storedMessages(hostRuntime)
        return messages.length === 1 && messages[0]?.status === "completed"
      })
      expect(executionCount).toBe(1)
      const messages = await storedMessages(hostRuntime!)
      expect(messages).toHaveLength(1)
      expect(messages[0]).toMatchObject({
        actorType: "InternalLedger",
        actorId,
        operation: "record",
        deliveryMode: "internal",
        status: "completed",
      })
      expectValue(
        tabHostIdempotencyKeySchema,
        messages[0]?.idempotencyKey,
        "tab host idempotency key",
      )
    },
    20_000,
  )

  it("handles generated tab invocations under allowing, denying, and absent callbacks", async () => {
    const seed = SEEDS.tabHostGeneratedAuthorization
    await checkWithSeed(seed, async () => {
      await fc.assert(
        fc.asyncProperty(
          tabAuthorizationModeArbitrary,
          actorTypeArbitrary,
          actorIdArbitrary,
          amountArbitrary,
          async (mode, actorType, actorId, amount) => {
            executionCount = 0
            const messageCalls: RuntimeAuthorizationInput[] = []
            let hostRuntime: SolidObjectsRuntime | undefined
            const { host, name } = startContractHost({
              authorization: mode,
              actorType,
              actorId,
              onAuthorizeMessage: (input) => {
                messageCalls.push(input)
              },
              onRuntime: (created) => {
                hostRuntime = created
              },
            })
            await host.leadership()
            const client = connectContractClient(name)

            if (mode === "allow") {
              expect(
                await client.invoke({
                  actorType,
                  actorId,
                  operation: "record",
                  arguments: { amount },
                }),
              ).toBe(amount)
              expect(executionCount).toBe(1)
              expect(messageCalls).toHaveLength(1)
              expect(messageCalls[0]).toEqual(
                expectedInput({
                  actorType,
                  actorId,
                  operation: "record",
                  arguments: { amount },
                  authorizationContext: undefined,
                }),
              )
            } else {
              const policy = mode === "deny" ? "explicitDeny" : "absent"
              let caught: unknown
              try {
                await client.invoke({
                  actorType,
                  actorId,
                  operation: "record",
                  arguments: { amount },
                })
              } catch (error) {
                caught = error
              }
              expect(caught).toBeInstanceOf(TabInvocationFailed)
              const failure = caught as TabInvocationFailed
              expectValue(
                tabHostAuthorizationDenialSchema,
                {
                  policy,
                  errorName: failure.name,
                  errorText: String(failure),
                },
                "tab host authorization denial",
              )
              expect(String(failure)).toBe(TAB_HOST_DENIAL_TEXT)
              if (mode === "deny") {
                expect(messageCalls).toHaveLength(1)
                expect(messageCalls[0]).toEqual(
                  expectedInput({
                    actorType,
                    actorId,
                    operation: "record",
                    arguments: { amount },
                    authorizationContext: undefined,
                  }),
                )
              } else {
                expect(messageCalls).toHaveLength(0)
              }
              await waitFor(async () => {
                if (!hostRuntime || executionCount < 1) return false
                const messages = await storedMessages(hostRuntime)
                return messages.length === 1 && messages[0]?.status === "completed"
              })
              expect(executionCount).toBe(1)
            }

            const messages = await storedMessages(hostRuntime!)
            expect(messages).toHaveLength(1)
            expect(messages[0]).toMatchObject({
              actorType,
              actorId,
              operation: "record",
              deliveryMode: "internal",
              status: "completed",
            })
            expectValue(
              tabHostIdempotencyKeySchema,
              messages[0]?.idempotencyKey,
              "tab host idempotency key",
            )
          },
        ),
        { seed, numRuns: 12 },
      )
    })
  }, 60_000)
})
