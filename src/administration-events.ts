import { SyncInsideTransaction } from "./errors.js"
import type { SolidObjectsRuntime } from "./runtime.js"
import { readonlyCopy } from "./serialization.js"
import type { AdministrationOptions, DeepReadonly, JsonObject } from "./types.js"

export interface AdministrationEvent {
  readonly id: string
  readonly action: string
  readonly kind: string
  readonly subjectId: string | null
  readonly filters: DeepReadonly<JsonObject> | null
  readonly actor: string | null
  readonly occurredAt: Date
}

export interface AdministrationEventListOptions extends AdministrationOptions {
  readonly action?: string
  readonly kind?: string
  readonly subjectId?: string
  readonly limit?: number
}

interface AdministrationEventRow {
  id: string
  action: string
  kind: string
  subject_id: string | null
  filters: string | null
  actor: string | null
  occurred_at_ms: number | bigint
}

const DEFAULT_LIMIT = 100
const MAXIMUM_LIMIT = 1000

export class AdministrationEventManager {
  constructor(private readonly runtime: SolidObjectsRuntime) {}

  async all(options: AdministrationEventListOptions = {}): Promise<readonly AdministrationEvent[]> {
    const database = this.runtime.settings.database
    if (database.transactionActive?.() || database.connectionActive?.()) {
      throw new SyncInsideTransaction({
        actorType: "administration_events",
        actorId: "",
        operation: "inspect",
      })
    }
    await this.runtime.authorizeAdministration({
      action: "inspect",
      resource: "administration_events",
      authorizationContext: options.authorizationContext,
    })
    const limit = administrationEventLimit(options.limit)
    const clauses: string[] = []
    const parameters: (string | number)[] = []
    for (const [column, value] of [
      ["action", options.action],
      ["kind", options.kind],
      ["subject_id", options.subjectId],
    ] as const) {
      if (value === undefined) continue
      clauses.push(`${column} = ?`)
      parameters.push(value)
    }
    parameters.push(limit)
    const rows = await this.runtime.settings.database.connection((connection) =>
      connection.all<AdministrationEventRow>(
        `SELECT * FROM ${this.table()}
         ${clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`}
         ORDER BY occurred_at_ms DESC, id DESC LIMIT ?`,
        parameters,
      ),
    )
    return Object.freeze(rows.map((row) => this.event(row)))
  }

  private event(row: AdministrationEventRow): AdministrationEvent {
    return Object.freeze({
      id: row.id,
      action: row.action,
      kind: row.kind,
      subjectId: row.subject_id,
      filters: row.filters === null ? null : readonlyCopy(JSON.parse(row.filters) as JsonObject),
      actor: row.actor,
      occurredAt: new Date(Number(row.occurred_at_ms)),
    })
  }

  private table(): string {
    return this.runtime.repository.table("administration_events")
  }
}

function administrationEventLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAXIMUM_LIMIT) {
    throw new RangeError("administration event limit must be an integer between 1 and 1000")
  }
  return limit
}
