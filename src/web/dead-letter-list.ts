import type { SolidObjectsRuntime } from "../runtime.js"
import type { DashboardPageResult, DashboardRecord } from "./store.js"

export interface DeadLetterListOptions {
  readonly page?: string | null | undefined
  readonly perPage?: string | null | undefined
  readonly actorType?: string | undefined
  readonly actorId?: string | undefined
}

export async function deadLetterList(
  runtime: SolidObjectsRuntime,
  options: DeadLetterListOptions,
): Promise<DashboardPageResult> {
  const perPage = boundedInteger(options.perPage, { fallback: 25, maximum: 200 })
  const conditions: string[] = []
  const parameters: unknown[] = []
  if (options.actorType !== undefined) {
    conditions.push("messages.actor_type = ?")
    parameters.push(options.actorType)
  }
  if (options.actorId !== undefined) {
    conditions.push("messages.actor_id = ?")
    parameters.push(options.actorId)
  }
  const where = conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`
  return runtime.settings.database.connection(async (connection) => {
    const from = `${runtime.repository.table("dead_letters")} dead_letters
      INNER JOIN ${runtime.repository.table("messages")} messages ON messages.id = dead_letters.message_id`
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
      `SELECT dead_letters.id, dead_letters.message_id, dead_letters.instance_id, dead_letters.attempts, dead_letters.error, dead_letters.created_at_ms, dead_letters.retried_message_id, messages.actor_type, messages.actor_id, messages.operation, messages.delivery_mode, messages.arguments
        FROM ${from}${where}
        ORDER BY dead_letters.created_at_ms DESC, dead_letters.id DESC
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
