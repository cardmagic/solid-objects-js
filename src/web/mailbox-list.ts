import type { SolidObjectsRuntime } from "../runtime.js"
import type { DashboardPageResult, DashboardRecord } from "./store.js"

export type MailboxMembership = "ready" | "claimed"

export interface MailboxListOptions {
  readonly membership: MailboxMembership
  readonly page?: string | null | undefined
  readonly perPage?: string | null | undefined
  readonly actorType?: string | null | undefined
  readonly actorId?: string | null | undefined
}

export async function mailboxList(
  runtime: SolidObjectsRuntime,
  options: MailboxListOptions,
): Promise<DashboardPageResult> {
  const perPage = boundedInteger(options.perPage, { fallback: 25, maximum: 200 })
  const claimed = options.membership === "claimed"
  const membership = claimed ? "claimed_messages" : "ready_messages"
  const timeColumn = claimed ? "membership.claimed_at_ms" : "membership.available_at_ms"
  const actorType = nonBlank(options.actorType)
  const actorId = nonBlank(options.actorId)
  const conditions: string[] = []
  const parameters: unknown[] = []
  if (actorType !== undefined) {
    conditions.push("messages.actor_type = ?")
    parameters.push(actorType)
  }
  if (actorId !== undefined) {
    conditions.push("messages.actor_id = ?")
    parameters.push(actorId)
  }
  const where = conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`
  return runtime.settings.database.connection(async (connection) => {
    const from = `${runtime.repository.table("messages")} messages
      INNER JOIN ${runtime.repository.table(membership)} membership ON membership.message_id = messages.id`
    const count = await connection.get<{ count: number | bigint }>(
      `SELECT COUNT(*) AS count FROM ${from}${where}`,
      parameters,
    )
    const total = numeric(count?.count)
    const lastPage = Math.max(Math.ceil(total / perPage), 1)
    const page = Math.min(
      boundedInteger(options.page, { fallback: 1, maximum: lastPage }),
      lastPage,
    )
    const records = await connection.all<DashboardRecord>(
      `SELECT messages.*
        FROM ${from}${where}
        ORDER BY ${timeColumn} ASC, messages.id ASC
        LIMIT ? OFFSET ?`,
      [...parameters, perPage, (page - 1) * perPage],
    )
    return Object.freeze({
      records: Object.freeze(records.map((record) => Object.freeze(record))),
      page,
      perPage,
      total,
      lastPage,
    })
  })
}

function nonBlank(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined || value.trim() === "") return undefined
  return value
}

function boundedInteger(
  value: string | null | undefined,
  options: { fallback: number; maximum: number },
): number {
  const parsed = Number.parseInt(value ?? "", 10)
  if (!Number.isSafeInteger(parsed) || parsed < 1) return options.fallback
  return Math.min(parsed, options.maximum)
}

function numeric(value: unknown): number {
  if (typeof value === "number") return value
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string") return Number(value)
  return 0
}
