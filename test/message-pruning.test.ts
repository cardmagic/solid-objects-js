import { afterEach, describe, expect, it } from "vitest"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import type {
  Database,
  DatabaseConnection,
  DatabaseFamily,
  DatabaseTransactionOptions,
} from "../src/database/types.js"
import { createRuntime, type SolidObjectsRuntime } from "../src/runtime.js"

const DAY = 24 * 60 * 60 * 1_000
const OLD = 31 * DAY
const ACTOR_TYPES = ["PruneActor", "ShortActor", "LongActor"] as const
const GUARDS = [
  "ready",
  "claimed",
  "deadLetter",
  "retriedDeadLetter",
  "unfinishedEffect",
  "undeliveredBroadcast",
] as const

type ActorType = (typeof ACTOR_TYPES)[number]
type Guard = (typeof GUARDS)[number]
type EffectStatus = "pending" | "processing" | "completed" | "dead"
type BroadcastStatus = "pending" | "processing" | "delivered" | "dead"
type BeforeDelete = (
  connection: DatabaseConnection,
  candidateIds: readonly string[],
) => Promise<void>

interface MessageFixture {
  id: string
  actorType?: ActorType
  completedAgo: number | null
  ready?: "ready"
  claimed?: "claimed"
  deadLetter?: { retriedMessageId: string | null }
  effects?: readonly EffectStatus[]
  broadcasts?: readonly BroadcastStatus[]
}

interface CandidatePage {
  sql: string
  parameters: readonly unknown[]
  ids: string[]
}

const runtimes: SolidObjectsRuntime[] = []

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
})

describe("message pruning", () => {
  it("prunes only terminal unreferenced history for every guard and status", async () => {
    const fixtures: MessageFixture[] = [
      { id: "plain", completedAgo: OLD },
      { id: "incomplete", completedAgo: null },
      { id: "recent", completedAgo: DAY },
      { id: "effect-completed", completedAgo: OLD, effects: ["completed"] },
      { id: "effect-pending", completedAgo: OLD, effects: ["pending"] },
      { id: "effect-processing", completedAgo: OLD, effects: ["processing"] },
      { id: "effect-dead", completedAgo: OLD, effects: ["dead"] },
      { id: "effect-mixed", completedAgo: OLD, effects: ["completed", "pending"] },
      { id: "broadcast-delivered", completedAgo: OLD, broadcasts: ["delivered"] },
      { id: "broadcast-pending", completedAgo: OLD, broadcasts: ["pending"] },
      { id: "broadcast-processing", completedAgo: OLD, broadcasts: ["processing"] },
      { id: "broadcast-dead", completedAgo: OLD, broadcasts: ["dead"] },
      { id: "broadcast-mixed", completedAgo: OLD, broadcasts: ["delivered", "pending"] },
      {
        id: "all-terminal",
        completedAgo: OLD,
        effects: ["completed", "completed"],
        broadcasts: ["delivered", "delivered"],
      },
      { id: "retried-original", completedAgo: OLD, deadLetter: { retriedMessageId: "retry" } },
      { id: "retry", completedAgo: OLD },
      { id: "short-expired", actorType: "ShortActor", completedAgo: 2 * DAY },
      { id: "short-recent", actorType: "ShortActor", completedAgo: DAY / 2 },
      { id: "long-retained", actorType: "LongActor", completedAgo: OLD },
      { id: "long-expired", actorType: "LongActor", completedAgo: 61 * DAY },
      ...guardCombinations(),
    ]
    const pruned = [
      "all-terminal",
      "broadcast-delivered",
      "effect-completed",
      "guards-none",
      "long-expired",
      "plain",
      "short-expired",
    ]
    const database = await installedDatabase({
      pruneBatchSize: 2,
      messageRetentionByActorType: { ShortActor: DAY, LongActor: 60 * DAY },
    })
    await seed(database, fixtures)
    const runtime = currentRuntime()

    expect(await runtime.retention.preview({ target: "messages" })).toEqual({
      target: "messages",
      count: pruned.length,
    })
    expect(await runtime.retention.prune({ target: "messages" })).toEqual({
      target: "messages",
      count: pruned.length,
    })
    expect(await remainingIds(database)).toEqual(
      allIds(fixtures)
        .filter((id) => !pruned.includes(id))
        .sort(),
    )
    expect(await runtime.retention.prune({ target: "messages" })).toEqual({
      target: "messages",
      count: 0,
    })
  })

  it.each([
    { prunable: 0, pageSizes: [0] },
    { prunable: 1, pageSizes: [1] },
    { prunable: 2, pageSizes: [2] },
    { prunable: 3, pageSizes: [3, 0] },
    { prunable: 4, pageSizes: [3, 1] },
    { prunable: 5, pageSizes: [3, 2] },
    { prunable: 6, pageSizes: [3, 3, 0] },
    { prunable: 7, pageSizes: [3, 3, 1] },
  ])(
    "pages through $prunable prunable messages between protected ones at batch size 3",
    async ({ prunable, pageSizes }) => {
      const fixtures = interleavedFixtures(prunable)
      const prunableIds = fixtures
        .filter((fixture) => fixture.effects === undefined)
        .map(({ id }) => id)
      const database = await installedDatabase({ pruneBatchSize: 3 })
      await seed(database, fixtures)
      const runtime = currentRuntime()

      expect(await runtime.retention.prune({ target: "messages" })).toEqual({
        target: "messages",
        count: prunable,
      })
      expect(database.candidatePages.map(({ ids }) => ids.length)).toEqual(pageSizes)
      expect(database.candidatePages.flatMap(({ ids }) => ids)).toEqual(prunableIds)
      expectEachPageToResumeAfterThePreviousPage(database.candidatePages, allIds(fixtures))
      expect(await remainingIds(database)).toEqual(
        allIds(fixtures).filter((id) => !prunableIds.includes(id)),
      )
      expect(await runtime.retention.prune({ target: "messages" })).toEqual({
        target: "messages",
        count: 0,
      })
    },
  )

  it("keeps paging when the rechecked delete removes fewer rows than a full page holds", async () => {
    const fixtures = interleavedFixtures(5)
    const prunableIds = fixtures
      .filter((fixture) => fixture.effects === undefined)
      .map(({ id }) => id)
    const firstPage = prunableIds.slice(0, 3)
    const database = await installedDatabase({ pruneBatchSize: 3 }, async (connection, ids) => {
      await insertRows(connection, {
        table: "ready_messages",
        columns: ["message_id", "instance_id", "sequence", "available_at_ms"],
        rows: ids.map((id, index) => [id, instanceId("PruneActor"), 10_000 + index, 0]),
      })
    })
    await seed(database, fixtures)
    const runtime = currentRuntime()

    expect(await runtime.retention.prune({ target: "messages" })).toEqual({
      target: "messages",
      count: 2,
    })
    expect(database.candidatePages.map(({ ids }) => ids)).toEqual([firstPage, prunableIds.slice(3)])
    expect(await remainingIds(database)).toEqual(
      allIds(fixtures).filter((id) => !prunableIds.slice(3).includes(id)),
    )
  })

  it("prunes the same messages as one unpaged pass on a large table with leading protected rows", async () => {
    const fixtures = largeFixtures()
    const unpaged = await installedDatabase({ pruneBatchSize: 10_000 })
    await seed(unpaged, fixtures)
    const unpagedCount = (await currentRuntime().retention.prune({ target: "messages" })).count
    const unpagedRemaining = await remainingIds(unpaged)
    expect(unpaged.candidatePages).toHaveLength(1)

    const paged = await installedDatabase({ pruneBatchSize: 25 })
    await seed(paged, fixtures)
    const runtime = currentRuntime()
    const preview = await runtime.retention.preview({ target: "messages" })

    expect(await runtime.retention.prune({ target: "messages" })).toEqual({
      target: "messages",
      count: unpagedCount,
    })
    expect(preview.count).toBe(unpagedCount)
    expect(unpagedCount).toBe(205)
    expect(await remainingIds(paged)).toEqual(unpagedRemaining)
    expect(paged.candidatePages.map(({ ids }) => ids.length)).toEqual([
      ...Array.from({ length: 8 }, () => 25),
      5,
    ])
    expect(paged.candidatePages[0]?.ids[0]).toBe("message-0061")
    expectEachPageToResumeAfterThePreviousPage(paged.candidatePages, allIds(fixtures))
  }, 30_000)

  it("rejects a fixture row whose value count does not match its columns", async () => {
    const database = await installedDatabase({})
    await seed(database, [
      { id: "complete", completedAgo: OLD },
      { id: "short", completedAgo: OLD },
      { id: "retry", completedAgo: OLD },
    ])

    await expect(
      database.transaction((connection) =>
        insertRows(connection, {
          table: "dead_letters",
          columns: [
            "id",
            "message_id",
            "instance_id",
            "attempts",
            "error",
            "created_at_ms",
            "retried_message_id",
          ],
          rows: [
            ["dead-complete", "complete", instanceId("PruneActor"), 3, "{}", 0, "retry"],
            ["dead-short", "short", instanceId("PruneActor"), 3, "{}", 0],
          ],
        }),
      ),
    ).rejects.toThrow("dead_letters fixture row 1 has 6 values for 7 columns")
    expect(await remainingRowCount(database, "dead_letters")).toBe(0)
  })

  it("forwards connectionActive through the pruning database double", async () => {
    const database = new PruningDatabase(sqlite({ path: ":memory:" }))
    try {
      expect(database.connectionActive()).toBe(false)
      const active = await database.connection(async () => database.connectionActive())
      expect(active).toBe(true)
      expect(database.connectionActive()).toBe(false)
    } finally {
      await database.close()
    }
  })
})

function expectEachPageToResumeAfterThePreviousPage(
  pages: readonly CandidatePage[],
  messageIds: readonly string[],
): void {
  const cursors = pages.map((page) =>
    page.parameters.find(
      (parameter) => typeof parameter === "string" && messageIds.includes(parameter),
    ),
  )
  const previousLastIds = [undefined, ...pages.slice(0, -1).map(({ ids }) => ids.at(-1))]
  expect(cursors).toEqual(previousLastIds)
}

function guardCombinations(): MessageFixture[] {
  return Array.from({ length: 2 ** GUARDS.length }, (_unused, mask) => {
    const guards = GUARDS.filter((_guard, index) => (mask & (1 << index)) !== 0)
    return guardedMessages(guards)
  }).flat()
}

function guardedMessages(guards: readonly Guard[]): MessageFixture[] {
  const id = guards.length === 0 ? "guards-none" : `guards-${guards.join("-")}`
  const message: MessageFixture = {
    id,
    completedAgo: OLD,
    ...(guards.includes("ready") ? { ready: "ready" as const } : {}),
    ...(guards.includes("claimed") ? { claimed: "claimed" as const } : {}),
    ...(guards.includes("deadLetter") ? { deadLetter: { retriedMessageId: null } } : {}),
    effects: guards.includes("unfinishedEffect") ? ["completed", "processing"] : ["completed"],
    broadcasts: guards.includes("undeliveredBroadcast")
      ? ["delivered", "processing"]
      : ["delivered"],
  }
  if (!guards.includes("retriedDeadLetter")) return [message]
  return [message, { id: `${id}-source`, completedAgo: OLD, deadLetter: { retriedMessageId: id } }]
}

function interleavedFixtures(prunable: number): MessageFixture[] {
  const protectedMessage = (position: number): MessageFixture => ({
    id: messageId(position),
    completedAgo: OLD,
    effects: ["pending"],
  })
  const leading = [0, 1, 2].map(protectedMessage)
  const interleaved = Array.from({ length: prunable }, (_unused, index) => [
    { id: messageId(3 + 2 * index), completedAgo: OLD },
    protectedMessage(4 + 2 * index),
  ]).flat()
  return [...leading, ...interleaved, protectedMessage(3 + 2 * prunable)]
}

function largeFixtures(): MessageFixture[] {
  return Array.from({ length: 300 }, (_unused, position) => {
    const terminalEffects = Array.from({ length: 10 }, () => "completed" as const)
    const terminalBroadcasts = Array.from({ length: 10 }, () => "delivered" as const)
    const leadingProtected = position <= 60
    const interleavedProtected = position % 7 === 0
    return {
      id: messageId(position),
      completedAgo: OLD,
      effects: leadingProtected ? [...terminalEffects, "pending"] : terminalEffects,
      broadcasts: interleavedProtected ? [...terminalBroadcasts, "pending"] : terminalBroadcasts,
    }
  })
}

function messageId(position: number): string {
  return `message-${String(position).padStart(4, "0")}`
}

function allIds(fixtures: readonly MessageFixture[]): string[] {
  return fixtures.map(({ id }) => id)
}

function instanceId(actorType: ActorType): string {
  return `instance-${actorType}`
}

function table(name: string): string {
  return `solid_objects_${name}`
}

function currentRuntime(): SolidObjectsRuntime {
  const runtime = runtimes.at(-1)
  if (runtime === undefined) throw new Error("no runtime is installed")
  return runtime
}

async function installedDatabase(
  configuration: Partial<SolidObjectsConfiguration>,
  beforeFirstDelete?: BeforeDelete,
): Promise<PruningDatabase> {
  const database = new PruningDatabase(sqlite({ path: ":memory:" }), beforeFirstDelete)
  const runtime = createRuntime({
    database,
    authorizeAdministration: () => true,
    ...configuration,
  })
  runtimes.push(runtime)
  await runtime.install()
  return database
}

async function remainingIds(database: Database): Promise<string[]> {
  const rows = await database.connection((connection) =>
    connection.all<{ id: string }>(`SELECT id FROM ${table("messages")} ORDER BY id`),
  )
  return rows.map(({ id }) => id)
}

async function remainingRowCount(database: Database, name: string): Promise<number> {
  const row = await database.connection((connection) =>
    connection.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table(name)}`),
  )
  return Number(row?.count)
}

async function seed(database: Database, fixtures: readonly MessageFixture[]): Promise<void> {
  await database.transaction(async (connection) => {
    const now = await connection.nowMilliseconds()
    await insertRows(connection, {
      table: "processes",
      columns: ["id", "kind", "started_at_ms", "heartbeat_at_ms", "shutdown_state"],
      rows: [["process", "worker", now, now, "running"]],
    })
    await insertRows(connection, {
      table: "instances",
      columns: [
        "id",
        "actor_type",
        "actor_id",
        "state",
        "state_version",
        "created_at_ms",
        "updated_at_ms",
      ],
      rows: [
        ...ACTOR_TYPES.map((actorType) => [
          instanceId(actorType),
          actorType,
          "actor",
          "{}",
          1,
          now,
          now,
        ]),
        ...fixtures
          .filter((fixture) => fixture.claimed !== undefined)
          .map((fixture) => [
            instanceOf(fixture),
            fixture.actorType ?? "PruneActor",
            actorIdOf(fixture),
            "{}",
            1,
            now,
            now,
          ]),
      ],
    })
    await insertRows(connection, {
      table: "messages",
      columns: [
        "id",
        "request_id",
        "instance_id",
        "actor_type",
        "actor_id",
        "sequence",
        "operation",
        "delivery_mode",
        "arguments",
        "max_attempts",
        "completed_at_ms",
        "created_at_ms",
        "updated_at_ms",
      ],
      rows: fixtures.map((fixture, index) => {
        const actorType = fixture.actorType ?? "PruneActor"
        const completedAt = fixture.completedAgo === null ? null : now - fixture.completedAgo
        return [
          fixture.id,
          fixture.id,
          instanceOf(fixture),
          actorType,
          actorIdOf(fixture),
          index + 1,
          "run",
          "async",
          "[]",
          3,
          completedAt,
          now - OLD * 3,
          now,
        ]
      }),
    })
    await insertRows(connection, {
      table: "ready_messages",
      columns: ["message_id", "instance_id", "sequence", "available_at_ms"],
      rows: fixtures.flatMap((fixture, index) =>
        fixture.ready === undefined ? [] : [[fixture.id, instanceOf(fixture), index + 1, now]],
      ),
    })
    await insertRows(connection, {
      table: "claimed_messages",
      columns: [
        "message_id",
        "instance_id",
        "sequence",
        "process_id",
        "activation_token",
        "activation_generation",
        "claimed_at_ms",
      ],
      rows: fixtures.flatMap((fixture, index) =>
        fixture.claimed === undefined
          ? []
          : [[fixture.id, instanceOf(fixture), index + 1, "process", "token", 1, now]],
      ),
    })
    await insertRows(connection, {
      table: "dead_letters",
      columns: [
        "id",
        "message_id",
        "instance_id",
        "attempts",
        "error",
        "created_at_ms",
        "retried_message_id",
      ],
      rows: fixtures.flatMap((fixture) =>
        fixture.deadLetter === undefined
          ? []
          : [
              [
                `dead-${fixture.id}`,
                fixture.id,
                instanceOf(fixture),
                3,
                "{}",
                now,
                fixture.deadLetter.retriedMessageId,
              ],
            ],
      ),
    })
    await insertRows(connection, {
      table: "effects",
      columns: [
        "id",
        "message_id",
        "instance_id",
        "name",
        "arguments",
        "status",
        "max_attempts",
        "available_at_ms",
      ],
      rows: fixtures.flatMap((fixture) =>
        (fixture.effects ?? []).map((status, index) => [
          `effect-${fixture.id}-${index}`,
          fixture.id,
          instanceOf(fixture),
          "effect",
          "[]",
          status,
          3,
          now,
        ]),
      ),
    })
    await insertRows(connection, {
      table: "broadcasts",
      columns: [
        "id",
        "message_id",
        "instance_id",
        "actor_type",
        "actor_id",
        "state_revision",
        "observables",
        "status",
        "available_at_ms",
      ],
      rows: fixtures.flatMap((fixture) =>
        (fixture.broadcasts ?? []).map((status, index) => [
          `broadcast-${fixture.id}-${index}`,
          fixture.id,
          instanceOf(fixture),
          fixture.actorType ?? "PruneActor",
          "actor",
          1,
          "[]",
          status,
          now,
        ]),
      ),
    })
  })
}

function actorIdOf(fixture: MessageFixture): string {
  return fixture.claimed === undefined ? "actor" : fixture.id
}

function instanceOf(fixture: MessageFixture): string {
  const actorType = fixture.actorType ?? "PruneActor"
  return fixture.claimed === undefined
    ? instanceId(actorType)
    : `${instanceId(actorType)}-${fixture.id}`
}

async function insertRows(
  connection: DatabaseConnection,
  options: {
    table: string
    columns: readonly string[]
    rows: readonly (readonly (string | number | null)[])[]
  },
): Promise<void> {
  const mismatchedIndex = options.rows.findIndex((row) => row.length !== options.columns.length)
  if (mismatchedIndex !== -1) {
    const valueCount = options.rows[mismatchedIndex]?.length
    throw new Error(
      `${options.table} fixture row ${mismatchedIndex} has ${valueCount} values for ${options.columns.length} columns`,
    )
  }
  const placeholders = `(${options.columns.map(() => "?").join(", ")})`
  for (let offset = 0; offset < options.rows.length; offset += 100) {
    const chunk = options.rows.slice(offset, offset + 100)
    await connection.run(
      `INSERT INTO ${table(options.table)} (${options.columns.join(", ")})
       VALUES ${chunk.map(() => placeholders).join(", ")}`,
      chunk.flat(),
    )
  }
}

class PruningDatabase implements Database {
  readonly family: DatabaseFamily
  readonly schemaIdentity: string
  readonly candidatePages: CandidatePage[] = []
  private beforeFirstDelete: BeforeDelete | undefined

  constructor(
    private readonly database: Database,
    beforeFirstDelete?: BeforeDelete,
  ) {
    this.family = database.family
    this.schemaIdentity = database.schemaIdentity
    this.beforeFirstDelete = beforeFirstDelete
  }

  connection<Result>(
    callback: (connection: DatabaseConnection) => Promise<Result>,
  ): Promise<Result> {
    return this.database.connection((connection) => callback(this.recordingConnection(connection)))
  }

  transaction<Result>(
    callback: (connection: DatabaseConnection) => Promise<Result>,
    options?: DatabaseTransactionOptions,
  ): Promise<Result> {
    return this.database.transaction(
      (connection) => callback(this.recordingConnection(connection)),
      options,
    )
  }

  transactionActive(): boolean {
    return this.database.transactionActive?.() ?? false
  }

  connectionActive(): boolean {
    return this.database.connectionActive?.() ?? false
  }

  close(): Promise<void> {
    return this.database.close()
  }

  private recordingConnection(connection: DatabaseConnection): DatabaseConnection {
    return {
      run: async (sql, parameters) => {
        await this.runBeforeFirstDelete({ connection, sql })
        return connection.run(sql, parameters)
      },
      get: (sql, parameters) => connection.get(sql, parameters),
      all: async <Row extends object>(sql: string, parameters?: readonly unknown[]) => {
        const rows = await connection.all<Row>(sql, parameters)
        if (!sql.startsWith(`SELECT id FROM ${table("messages")} WHERE`)) return rows
        this.candidatePages.push({
          sql,
          parameters: [...(parameters ?? [])],
          ids: rows.map((row) => String((row as { id: unknown }).id)),
        })
        return rows
      },
      nowMilliseconds: () => connection.nowMilliseconds(),
    }
  }

  private async runBeforeFirstDelete(options: {
    connection: DatabaseConnection
    sql: string
  }): Promise<void> {
    const hook = this.beforeFirstDelete
    if (hook === undefined) return
    if (!options.sql.trimStart().startsWith(`DELETE FROM ${table("messages")}`)) return
    this.beforeFirstDelete = undefined
    await hook(options.connection, this.candidatePages.at(-1)?.ids ?? [])
  }
}
