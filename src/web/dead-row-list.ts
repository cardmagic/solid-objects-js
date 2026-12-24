import type { SolidObjectsRuntime } from "../runtime.js"
import type { DashboardPageResult, DashboardRecord } from "./store.js"

export type DeadRowKind = "effects" | "broadcasts"

export interface DeadRowListOptions {
  readonly kind: DeadRowKind
  readonly page?: string | null | undefined
  readonly perPage?: string | null | undefined
  readonly status?: string | null | undefined
  readonly actorType?: string | null | undefined
  readonly actorId?: string | null | undefined
}

const STATUSES: Record<DeadRowKind, readonly string[]> = {
  effects: ["pending", "processing", "completed", "dead"],
  broadcasts: ["pending", "processing", "delivered", "dead"],
}

export async function deadRowList(
  runtime: SolidObjectsRuntime,
  options: DeadRowListOptions,
): Promise<DashboardPageResult> {
  const perPage = boundedInteger(options.perPage, { fallback: 25, maximum: 200 })
  const status = STATUSES[options.kind].find((candidate) => candidate === options.status)
  const actorType = nonBlank(options.actorType)
  const actorId = nonBlank(options.actorId)
  return runtime.settings.database.connection(async (connection) => {
    const effects = options.kind === "effects"
    const from = effects
      ? `${runtime.repository.table("effects")} effects
        INNER JOIN ${runtime.repository.table("instances")} instances ON instances.id = effects.instance_id`
      : `${runtime.repository.table("broadcasts")} broadcasts`
    const actorPrefix = effects ? "instances" : "broadcasts"
    const conditions: string[] = []
    const parameters: unknown[] = []
    if (status !== undefined) {
      conditions.push(`${options.kind}.status = ?`)
      parameters.push(status)
    }
    if (actorType !== undefined) {
      conditions.push(`${actorPrefix}.actor_type = ?`)
      parameters.push(actorType)
    }
    if (actorId !== undefined) {
      conditions.push(`${actorPrefix}.actor_id = ?`)
      parameters.push(actorId)
    }
    const where = conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`
    const select = effects ? "effects.*, instances.actor_type, instances.actor_id" : "broadcasts.*"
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
      `SELECT ${select}
        FROM ${from}${where}
        ORDER BY ${options.kind}.available_at_ms DESC, ${options.kind}.id DESC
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
