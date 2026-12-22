import type { SolidObjectsRuntime } from "./runtime.js"
import type { SnapshotOptions } from "./types.js"

export interface DiagnosticSummary {
  readonly sampled: number
  readonly truncated: boolean
  readonly oldestAgeMilliseconds: number | null
}

export interface ActorDiagnostics {
  readonly actorType: string
  readonly actorId: string
  readonly incarnation: string | null
  readonly revision: string | null
  readonly adapter: string
  readonly occurredAt: string
  readonly limit: number
  readonly mailbox: DiagnosticSummary
  /** Present in SQL diagnostics; the Durable Objects host omits it. */
  readonly claimed?: DiagnosticSummary
  readonly outbox: DiagnosticSummary
  /** Present in SQL diagnostics; the Durable Objects host omits it. */
  readonly outboxBreakdown?: {
    readonly effects: {
      readonly pending: DiagnosticSummary
      readonly processing: DiagnosticSummary
    }
    readonly broadcasts: {
      readonly pending: DiagnosticSummary
      readonly processing: DiagnosticSummary
    }
  }
  /** Present in SQL diagnostics; the Durable Objects host omits it. */
  readonly activation?: {
    readonly paused: boolean
    readonly active: boolean
    readonly generation: string
    /** UTC ISO 8601 time of the latest completed, rejected, or dead message still retained. */
    readonly lastCompletedAt: string | null
  }
  readonly reminders: DiagnosticSummary
  readonly retries: DiagnosticSummary
  readonly recoveryFailures: DiagnosticSummary
}

export interface DiagnosticOptions extends SnapshotOptions {
  limit?: number
}

export function diagnosticLimit(limit = 100): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new RangeError("diagnostic limit must be an integer between 1 and 100")
  return limit
}

export async function actorDiagnostics(options: {
  runtime: SolidObjectsRuntime
  actorType: string
  actorId: string
  options: DiagnosticOptions
}): Promise<ActorDiagnostics> {
  const { runtime, actorType, actorId } = options
  await runtime.authorizeAdministration({
    action: "inspect",
    resource: "actor_diagnostics",
    resourceId: JSON.stringify([actorType, actorId]),
    authorizationContext: options.options.authorizationContext,
  })
  const limit = diagnosticLimit(options.options.limit)
  const instance = await runtime.repository.findInstanceByIdentity(actorType, actorId)
  return runtime.settings.database.connection(async (connection) => {
    const now = await connection.nowMilliseconds()
    const table = (name: string) => runtime.repository.table(name)
    const queries = {
      mailbox: `SELECT available_at_ms AS at FROM ${table("ready_messages")} WHERE instance_id = ? UNION ALL SELECT claimed_at_ms AS at FROM ${table("claimed_messages")} WHERE instance_id = ?`,
      claimed: `SELECT claimed_at_ms AS at FROM ${table("claimed_messages")} WHERE instance_id = ?`,
      outbox: `SELECT available_at_ms AS at FROM ${table("effects")} WHERE instance_id = ? AND status IN ('pending', 'processing') UNION ALL SELECT available_at_ms AS at FROM ${table("broadcasts")} WHERE instance_id = ? AND status IN ('pending', 'processing')`,
      effectsPending: `SELECT available_at_ms AS at FROM ${table("effects")} WHERE instance_id = ? AND status = 'pending'`,
      effectsProcessing: `SELECT available_at_ms AS at FROM ${table("effects")} WHERE instance_id = ? AND status = 'processing'`,
      broadcastsPending: `SELECT available_at_ms AS at FROM ${table("broadcasts")} WHERE instance_id = ? AND status = 'pending'`,
      broadcastsProcessing: `SELECT available_at_ms AS at FROM ${table("broadcasts")} WHERE instance_id = ? AND status = 'processing'`,
      reminders: `SELECT run_at_ms AS at FROM ${table("reminders")} WHERE instance_id = ? AND status IN ('scheduled', 'paused')`,
      retries: `SELECT ready.available_at_ms AS at FROM ${table("ready_messages")} ready JOIN ${table("messages")} message ON message.id = ready.message_id WHERE ready.instance_id = ? AND message.attempt_count > 0 AND message.error IS NOT NULL`,
      recoveryFailures: `SELECT dead.created_at_ms AS at FROM ${table("dead_letters")} dead JOIN ${table("messages")} message ON message.id = dead.message_id WHERE dead.instance_id = ? AND message.delivery_mode = 'internal' AND message.idempotency_key LIKE 'effect:%:recovery'`,
    }
    const summarize = async (name: keyof typeof queries): Promise<DiagnosticSummary> => {
      const parameters = [instance?.id ?? ""]
      if (name === "mailbox" || name === "outbox") parameters.push(instance?.id ?? "")
      const rows = instance
        ? await connection.all<{ at: number | bigint }>(
            `${queries[name]} ORDER BY at LIMIT ${limit + 1}`,
            parameters,
          )
        : []
      return diagnosticSummary({
        timestamps: rows.map((row) => Number(row.at)),
        now,
        limit,
      })
    }
    const lastCompletion = instance
      ? await connection.get<{ at: number | bigint | null }>(
          // An actor runs one turn at a time in mailbox sequence order, so the
          // last completed message is the completed row with the highest
          // sequence. The unique (instance_id, sequence) index scans backward
          // from the highest sequence and stops at the first completed row, so
          // it probes at most the queued or in-flight mailbox tail instead of
          // all retained history.
          `SELECT completed_at_ms AS at FROM ${table("messages")}
           WHERE instance_id = ? AND completed_at_ms IS NOT NULL
           ORDER BY sequence DESC LIMIT 1`,
          [instance.id],
        )
      : undefined
    const result: ActorDiagnostics = Object.freeze({
      actorType,
      actorId,
      incarnation: instance?.id ?? null,
      revision: instance ? String(instance.state_revision) : null,
      adapter: runtime.settings.database.family,
      occurredAt: new Date(now).toISOString(),
      limit,
      mailbox: await summarize("mailbox"),
      claimed: await summarize("claimed"),
      outbox: await summarize("outbox"),
      outboxBreakdown: Object.freeze({
        effects: Object.freeze({
          pending: await summarize("effectsPending"),
          processing: await summarize("effectsProcessing"),
        }),
        broadcasts: Object.freeze({
          pending: await summarize("broadcastsPending"),
          processing: await summarize("broadcastsProcessing"),
        }),
      }),
      activation: Object.freeze({
        paused: instance ? Number(instance.paused) === 1 : false,
        active:
          instance !== undefined &&
          instance.activation_owner_id !== null &&
          instance.activation_expires_at_ms !== null &&
          Number(instance.activation_expires_at_ms) > now,
        generation: instance ? String(instance.activation_generation) : "0",
        lastCompletedAt:
          lastCompletion?.at === null || lastCompletion?.at === undefined
            ? null
            : new Date(Number(lastCompletion.at)).toISOString(),
      }),
      reminders: await summarize("reminders"),
      retries: await summarize("retries"),
      recoveryFailures: await summarize("recoveryFailures"),
    })
    runtime.emitInstrumentation("mailbox.depth", {
      actorType,
      actorId,
      instanceId: instance?.id ?? null,
      count: result.mailbox.sampled,
      truncated: result.mailbox.truncated,
      depth: result.mailbox.truncated ? null : result.mailbox.sampled,
    })
    return result
  })
}

export function diagnosticSummary(options: {
  timestamps: number[]
  now: number
  limit: number
}): DiagnosticSummary {
  return Object.freeze({
    sampled: Math.min(options.timestamps.length, options.limit),
    truncated: options.timestamps.length > options.limit,
    oldestAgeMilliseconds:
      options.timestamps.length === 0
        ? null
        : Math.max(0, options.now - Math.min(...options.timestamps)),
  })
}
