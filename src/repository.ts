import { randomUUID } from "./platform/uuid.js"
import { hostIdentity } from "./platform/host-identity.js"
import {
  ActorDestroyed,
  IdempotencyConflict,
  LostActivation,
  MailboxFull,
  ReminderNotPaused,
  UnknownDeadLetter,
  UnknownReminder,
} from "./errors.js"
import { UnknownInstance } from "./unknown-instance.js"
import type { ActorIntents } from "./actor.js"
import type { RuntimeSettings } from "./configuration.js"
import type { Database, DatabaseConnection } from "./database/types.js"
import type {
  BroadcastRow,
  ActivationLease,
  ClaimedTurn,
  DeadLetterRow,
  EffectRow,
  EnqueueInput,
  InstanceRow,
  RememberedKey,
  MessageRow,
  ProcessRow,
  ReminderRow,
} from "./records.js"
import { jsonObject, normalizeJson, utf8ByteLength } from "./serialization.js"
import type { RetentionTarget } from "./retention.js"
import type {
  EffectFailurePayload,
  EffectSuccessPayload,
  JsonObject,
  JsonValue,
  MessageStatus,
  SerializedError,
} from "./types.js"
import { VERSION } from "./version.js"
import { EffectRecoveryCoordinator } from "./effect-recovery-coordinator.js"
import type { WakeUpAdapter } from "./wake-up.js"

export interface SyncDiagnosticsRecord {
  message: MessageRow
  instance: InstanceRow
  process: ProcessRow | undefined
  status: "ready" | "claimed" | "completed" | "rejected" | "dead" | "unknown"
  readyAvailableAtMilliseconds: number | undefined
  blocker:
    | (MessageRow & {
        membership_status: "ready" | "claimed"
      })
    | undefined
  nowMilliseconds: number
}

export interface MessageOutcomeRow {
  id: string
  actor_type: string
  actor_id: string
  idempotency_key: string | null
  delivery_mode: MessageRow["delivery_mode"]
  error: string | null
  rejection: string | null
  attempt_count: number | bigint
  membership_status: MessageStatus
  retried_message_id: string | null
  dead_letter_id: string | null
}

export interface EffectActorRow {
  id: string
  actor_type: string
  actor_id: string
}

export type InstanceSummaryRow = Pick<
  InstanceRow,
  "actor_id" | "state_version" | "state_revision" | "paused"
>

interface ActivationFenceRow {
  activation_owner_id: string | null
  activation_token: string | null
  activation_generation: number | bigint
  activation_expires_at_ms: number | bigint | null
}

interface MessageClaimFenceRow {
  instance_id: string
  sequence: number | bigint
  process_id: string
  activation_token: string
  activation_generation: number | bigint
}

export class Repository {
  constructor(
    private readonly settings: RuntimeSettings,
    private readonly options: { wakeUpAdapter: () => Promise<WakeUpAdapter> },
  ) {}

  table(name: string): string {
    return `${this.settings.tableNamePrefix}${name}`
  }

  async registerProcess(processId: string, kind: string): Promise<void> {
    await this.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      await this.writeProcessRow({ connection, processId, kind, now })
    })
  }

  private async writeProcessRow(options: {
    connection: DatabaseConnection
    processId: string
    kind: string
    now: number
  }): Promise<void> {
    await options.connection.run(
      `INSERT INTO ${this.table("processes")}
       (id, kind, hostname, host_process_id, metadata, started_at_ms, heartbeat_at_ms,
        shutdown_state)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'running')
       ON CONFLICT(id) DO UPDATE SET heartbeat_at_ms = excluded.heartbeat_at_ms,
         hostname = excluded.hostname, host_process_id = excluded.host_process_id,
         metadata = excluded.metadata, shutdown_requested_at_ms = NULL,
         stopped_at_ms = NULL, shutdown_state = 'running'`,
      [
        options.processId,
        options.kind,
        hostIdentity().hostname,
        hostIdentity().hostProcessId,
        JSON.stringify({
          solidObjectsVersion: VERSION,
          nodeVersion: hostIdentity().runtimeVersion,
        }),
        options.now,
        options.now,
      ],
    )
  }

  private async refreshClaimingProcess(options: {
    connection: DatabaseConnection
    processId: string
    kind: string
    now: number
  }): Promise<void> {
    if (!this.settings.singleOwner) return
    await this.writeProcessRow(options)
  }

  async startDrainingProcess(processId: string): Promise<void> {
    await this.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      await connection.run(
        `UPDATE ${this.table("processes")}
         SET shutdown_state = 'draining', shutdown_requested_at_ms = ?
         WHERE id = ? AND shutdown_state = 'running'`,
        [now, processId],
      )
    })
  }

  async stopProcess(processId: string): Promise<void> {
    await this.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      await this.releaseProcessOwnership({ connection, processId, now })
    })
  }

  async heartbeatProcess(processId: string): Promise<void> {
    await this.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      await connection.run(
        `UPDATE ${this.table("processes")} SET heartbeat_at_ms = ?
         WHERE id = ? AND shutdown_state = 'running'`,
        [now, processId],
      )
    })
  }

  async listProcesses(): Promise<{ rows: ProcessRow[]; staleAtMilliseconds: number }> {
    return this.settings.database.connection(async (connection) => {
      const now = await connection.nowMilliseconds()
      const rows = await connection.all<ProcessRow>(
        `SELECT * FROM ${this.table("processes")} ORDER BY kind, started_at_ms, id`,
      )
      return {
        rows,
        staleAtMilliseconds: now - this.settings.processAliveThresholdMilliseconds,
      }
    })
  }

  async liveProcesses(options: { excludedProcessIds: readonly string[] }): Promise<ProcessRow[]> {
    const rows = await this.settings.database.connection(async (connection) => {
      const now = await connection.nowMilliseconds()
      return connection.all<ProcessRow>(
        `SELECT * FROM ${this.table("processes")}
         WHERE shutdown_state <> 'stopped' AND heartbeat_at_ms > ?
         ORDER BY started_at_ms, id`,
        [now - this.settings.processAliveThresholdMilliseconds],
      )
    })
    return rows.filter((row) => !options.excludedProcessIds.includes(row.id))
  }

  async hasLiveProcessOutsideCurrentHostProcess(): Promise<boolean> {
    return this.settings.database.connection(async (connection) => {
      const now = await connection.nowMilliseconds()
      const row = await connection.get<{ present: number | bigint }>(
        `SELECT 1 AS present FROM ${this.table("processes")}
         WHERE shutdown_state <> 'stopped' AND heartbeat_at_ms > ?
           AND (hostname <> ? OR host_process_id <> ?)
         LIMIT 1`,
        [
          now - this.settings.processAliveThresholdMilliseconds,
          hostIdentity().hostname,
          hostIdentity().hostProcessId,
        ],
      )
      return row !== undefined
    })
  }

  async cleanupStaleProcesses(): Promise<number> {
    await this.effectRecoveryCoordinator().recoverAvailable()
    return this.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      const staleAt = now - this.settings.processAliveThresholdMilliseconds
      const processes = await connection.all<{ id: string }>(
        `SELECT id FROM ${this.table("processes")}
         WHERE shutdown_state <> 'stopped' AND heartbeat_at_ms <= ?
         ORDER BY id`,
        [staleAt],
      )
      for (const process of processes) {
        await this.releaseProcessOwnership({ connection, processId: process.id, now })
      }
      return processes.length
    })
  }

  private async releaseProcessOwnership(options: {
    connection: DatabaseConnection
    processId: string
    now: number
  }): Promise<void> {
    const { connection, processId, now } = options
    const claims = await connection.all<{
      message_id: string
      instance_id: string
    }>(
      `SELECT message_id, instance_id
       FROM ${this.table("claimed_messages")} WHERE process_id = ?`,
      [processId],
    )
    for (const claim of claims) {
      const instance = await this.lockActivationFence(connection, claim.instance_id)
      if (!instance) continue
      const currentClaim = await this.lockMessageClaim(connection, claim.message_id)
      if (
        !currentClaim ||
        currentClaim.instance_id !== claim.instance_id ||
        currentClaim.process_id !== processId
      ) {
        continue
      }
      const removed = await connection.run(
        `DELETE FROM ${this.table("claimed_messages")}
         WHERE message_id = ? AND instance_id = ? AND process_id = ? AND activation_token = ?
           AND activation_generation = ?`,
        [
          claim.message_id,
          claim.instance_id,
          processId,
          currentClaim.activation_token,
          currentClaim.activation_generation,
        ],
      )
      if (removed.changes !== 1) continue
      await connection.run(
        `INSERT INTO ${this.table("ready_messages")}
         (message_id, instance_id, sequence, available_at_ms)
         VALUES (?, ?, ?, ?) ON CONFLICT(message_id) DO NOTHING`,
        [
          claim.message_id,
          claim.instance_id,
          currentClaim.sequence,
          await this.recoveryAvailableAt({ connection, messageId: claim.message_id, now }),
        ],
      )
      const ownsActivation =
        instance.activation_owner_id === processId &&
        instance.activation_token === currentClaim.activation_token &&
        BigInt(instance.activation_generation) === BigInt(currentClaim.activation_generation)
      if (!ownsActivation) continue
      await connection.run(
        `UPDATE ${this.table("instances")}
         SET activation_owner_id = NULL, activation_token = NULL,
           activation_expires_at_ms = NULL, updated_at_ms = ?
         WHERE id = ? AND activation_owner_id = ? AND activation_token = ?
           AND activation_generation = ?`,
        [
          now,
          claim.instance_id,
          processId,
          currentClaim.activation_token,
          currentClaim.activation_generation,
        ],
      )
    }
    await connection.run(
      `UPDATE ${this.table("instances")}
       SET activation_owner_id = NULL, activation_token = NULL,
         activation_expires_at_ms = NULL, updated_at_ms = ?
       WHERE activation_owner_id = ?`,
      [now, processId],
    )
    await connection.run(
      `UPDATE ${this.table("effects")} SET status = 'pending', claimed_by = NULL
       WHERE status = 'processing' AND claimed_by = ? AND NOT EXISTS (
         SELECT 1 FROM ${this.table("effect_recoveries")} recoveries
         WHERE recoveries.effect_id = ${this.table("effects")}.id AND recoveries.recovery_operation IS NOT NULL
       )`,
      [processId],
    )
    await connection.run(
      `UPDATE ${this.table("reminders")} SET claimed_by = NULL, claimed_at_ms = NULL
       WHERE claimed_by = ?`,
      [processId],
    )
    await connection.run(
      `UPDATE ${this.table("broadcasts")} SET status = 'pending', claimed_by = NULL
       WHERE status = 'processing' AND claimed_by = ?`,
      [processId],
    )
    await connection.run(
      `UPDATE ${this.table("processes")}
       SET shutdown_state = 'stopped', stopped_at_ms = ?
       WHERE id = ? AND shutdown_state <> 'stopped'`,
      [now, processId],
    )
  }

  async enqueue(input: EnqueueInput): Promise<MessageRow> {
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      try {
        return await this.settings.database.transaction(async (connection) =>
          this.enqueueInTransaction(connection, input),
        )
      } catch (error) {
        if (!retryableMySQLDeadlock({ database: this.settings.database, error, attempt })) {
          throw error
        }
        await transactionRetryBackoff(attempt)
      }
    }
    throw new Error("enqueue retries exhausted")
  }

  async enqueueInTransaction(
    connection: DatabaseConnection,
    input: EnqueueInput,
  ): Promise<MessageRow> {
    const idempotencyKey: unknown = input.idempotencyKey
    if (
      idempotencyKey !== undefined &&
      idempotencyKey !== null &&
      typeof idempotencyKey !== "string"
    ) {
      throw new TypeError("idempotencyKey must be a string")
    }
    const now = await connection.nowMilliseconds()
    let identified = await this.findInstanceId({
      connection,
      actorType: input.actorType,
      actorId: input.actorId,
    })
    if (!identified) {
      const instanceId = randomUUID()
      await connection.run(
        `INSERT INTO ${this.table("instances")}
         (id, actor_type, actor_id, state, state_version, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(actor_type, actor_id) DO NOTHING`,
        [
          instanceId,
          input.actorType,
          input.actorId,
          JSON.stringify(input.initialState ?? {}),
          input.stateVersion ?? 1,
          now,
          now,
        ],
      )
      identified = await this.findInstanceId({
        connection,
        actorType: input.actorType,
        actorId: input.actorId,
        ...(this.settings.database.family === "mysql" ? { lock: "share" as const } : {}),
      })
    }
    if (!identified) throw new ActorDestroyed("actor disappeared during enqueue")
    const instance = await connection.get<InstanceRow>(
      `SELECT * FROM ${this.table("instances")} WHERE id = ?${this.rowLockClause()}`,
      [identified.id],
    )
    if (!instance) throw new ActorDestroyed("actor disappeared during enqueue")

    if (input.idempotencyKey !== undefined) {
      const existing = await connection.get<MessageRow>(
        `SELECT * FROM ${this.table("messages")} WHERE actor_type = ? AND actor_id = ? AND idempotency_key = ?`,
        [input.actorType, input.actorId, input.idempotencyKey],
      )
      if (existing) {
        if (
          existing.operation !== input.operation ||
          existing.delivery_mode !== input.deliveryMode ||
          existing.arguments !== JSON.stringify(input.arguments)
        ) {
          throw new IdempotencyConflict("idempotency key identifies a different invocation")
        }
        return existing
      }
    }

    const live = await connection.get<{ count: number | bigint }>(
      `SELECT COUNT(*) AS count FROM (
        SELECT message_id FROM ${this.table("ready_messages")} WHERE instance_id = ?
        UNION ALL
        SELECT message_id FROM ${this.table("claimed_messages")} WHERE instance_id = ?
      ) AS live_messages`,
      [instance.id, instance.id],
    )
    if (Number(live?.count ?? 0) >= this.settings.maxMailboxLength) {
      throw new MailboxFull(
        `mailbox is full for ${input.actorType}(${JSON.stringify(input.actorId)})`,
      )
    }

    const sequence = BigInt(instance.next_message_sequence)
    const messageId = randomUUID()
    const requestId = randomUUID()
    await connection.run(
      `UPDATE ${this.table("instances")} SET next_message_sequence = next_message_sequence + 1,
       updated_at_ms = ? WHERE id = ?`,
      [now, instance.id],
    )
    await connection.run(
      `INSERT INTO ${this.table("messages")}
       (id, request_id, idempotency_key, instance_id, actor_type, actor_id, sequence, operation,
        delivery_mode, arguments, max_attempts, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        messageId,
        requestId,
        input.idempotencyKey ?? null,
        instance.id,
        input.actorType,
        input.actorId,
        sequence,
        input.operation,
        input.deliveryMode,
        JSON.stringify(input.arguments),
        this.settings.maxAttempts,
        now,
        now,
      ],
    )
    await connection.run(
      `INSERT INTO ${this.table("ready_messages")}(message_id, instance_id, sequence, available_at_ms)
       VALUES (?, ?, ?, ?)`,
      [messageId, instance.id, sequence, input.availableAtMilliseconds ?? now],
    )
    const message = await connection.get<MessageRow>(
      `SELECT * FROM ${this.table("messages")} WHERE id = ?`,
      [messageId],
    )
    if (!message) throw new Error("enqueued message could not be read")
    return message
  }

  async claim(
    processId: string,
    options: { instanceId?: string; activation?: ActivationLease } = {},
  ): Promise<ClaimedTurn | undefined> {
    return this.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      await this.recoverExpiredClaims(connection, now)
      const instanceCondition =
        options.activation !== undefined || options.instanceId !== undefined
          ? "AND ready.instance_id = ?"
          : ""
      const leaseCondition = options.activation
        ? `AND instances.activation_owner_id = ? AND instances.activation_token = ?
           AND instances.activation_generation = ? AND instances.activation_expires_at_ms > ?`
        : "AND (instances.activation_owner_id IS NULL OR instances.activation_expires_at_ms <= ?)"
      const parameters: unknown[] = [now]
      if (options.activation) {
        parameters.push(
          options.activation.instanceId,
          options.activation.processId,
          options.activation.activationToken,
          options.activation.activationGeneration,
          now,
        )
      } else {
        if (options.instanceId !== undefined) parameters.push(options.instanceId)
        parameters.push(now)
      }
      const candidates = await connection.all<{ message_id: string; instance_id: string }>(
        `SELECT ready.message_id, ready.instance_id
         FROM ${this.table("ready_messages")} ready
         JOIN ${this.table("instances")} instances ON instances.id = ready.instance_id
         WHERE ready.available_at_ms <= ? AND instances.paused = 0
           ${instanceCondition}
           AND NOT EXISTS (
             SELECT 1 FROM ${this.table("claimed_messages")} claimed
             WHERE claimed.instance_id = ready.instance_id AND claimed.sequence < ready.sequence
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${this.table("ready_messages")} earlier
             WHERE earlier.instance_id = ready.instance_id AND earlier.sequence < ready.sequence
           )
           ${leaseCondition}
         ORDER BY ready.available_at_ms, ready.sequence, ready.message_id
         LIMIT ?`,
        [
          ...parameters,
          options.activation || options.instanceId ? 1 : this.settings.claimScanLimit,
        ],
      )
      for (const candidate of candidates) {
        const token = options.activation?.activationToken ?? randomUUID()
        if (options.activation) {
          return this.claimCandidate({ connection, candidate, processId, token, now })
        }
        const lease = await connection.run(
          `UPDATE ${this.table("instances")}
           SET activation_owner_id = ?, activation_token = ?, activation_generation = activation_generation + 1,
             activation_expires_at_ms = ?, updated_at_ms = ?
           WHERE id = ? AND (activation_owner_id IS NULL OR activation_expires_at_ms <= ?)`,
          [
            processId,
            token,
            now + this.settings.leaseDurationMilliseconds,
            now,
            candidate.instance_id,
            now,
          ],
        )
        if (lease.changes !== 1) continue
        return this.claimCandidate({ connection, candidate, processId, token, now })
      }
      return undefined
    })
  }

  private async claimCandidate(options: {
    connection: DatabaseConnection
    candidate: { message_id: string; instance_id: string }
    processId: string
    token: string
    now: number
  }): Promise<ClaimedTurn | undefined> {
    const { connection, candidate, processId, token, now } = options
    const instance = await connection.get<InstanceRow>(
      `SELECT * FROM ${this.table("instances")} WHERE id = ?`,
      [candidate.instance_id],
    )
    const message = await connection.get<MessageRow>(
      `SELECT * FROM ${this.table("messages")} WHERE id = ?`,
      [candidate.message_id],
    )
    if (!instance || !message) return undefined

    const removed = await connection.run(
      `DELETE FROM ${this.table("ready_messages")} WHERE message_id = ?`,
      [message.id],
    )
    if (removed.changes !== 1) return undefined
    await connection.run(
      `INSERT INTO ${this.table("claimed_messages")}
         (message_id, instance_id, sequence, process_id, activation_token, activation_generation, claimed_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        message.id,
        instance.id,
        message.sequence,
        processId,
        token,
        instance.activation_generation,
        now,
      ],
    )
    await connection.run(
      `UPDATE ${this.table("messages")} SET attempt_count = attempt_count + 1, updated_at_ms = ? WHERE id = ?`,
      [now, message.id],
    )
    await this.refreshClaimingProcess({ connection, processId, kind: "worker", now })
    message.attempt_count = Number(message.attempt_count) + 1
    return {
      instance,
      message,
      processId,
      activationToken: token,
      activationGeneration: BigInt(instance.activation_generation),
      nowMilliseconds: now,
    }
  }

  async renewTurn(turn: ClaimedTurn): Promise<void> {
    await this.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      const renewed = await connection.run(
        `UPDATE ${this.table("instances")}
         SET activation_expires_at_ms = ?, updated_at_ms = ?
         WHERE id = ? AND activation_owner_id = ? AND activation_token = ?
           AND activation_generation = ? AND activation_expires_at_ms > ?
           AND EXISTS (
             SELECT 1 FROM ${this.table("claimed_messages")} claimed
             WHERE claimed.message_id = ? AND claimed.instance_id = ?
               AND claimed.process_id = ? AND claimed.activation_token = ?
               AND claimed.activation_generation = ?
           )`,
        [
          now + this.settings.leaseDurationMilliseconds,
          now,
          turn.instance.id,
          turn.processId,
          turn.activationToken,
          turn.activationGeneration,
          now,
          turn.message.id,
          turn.instance.id,
          turn.processId,
          turn.activationToken,
          turn.activationGeneration,
        ],
      )
      if (renewed.changes !== 1) throw new LostActivation("activation lease could not be renewed")
      await connection.run(
        `UPDATE ${this.table("processes")} SET heartbeat_at_ms = ? WHERE id = ?`,
        [now, turn.processId],
      )
    })
  }

  async releaseFailedTurnSetup(turn: ClaimedTurn): Promise<void> {
    await this.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      const released = await connection.run(
        `UPDATE ${this.table("instances")}
         SET activation_owner_id = NULL, activation_token = NULL,
           activation_expires_at_ms = NULL, updated_at_ms = ?
         WHERE id = ? AND activation_owner_id = ? AND activation_token = ?
           AND activation_generation = ?`,
        [now, turn.instance.id, turn.processId, turn.activationToken, turn.activationGeneration],
      )
      if (released.changes !== 1) throw new LostActivation("activation fence no longer matches")
      const removed = await connection.run(
        `DELETE FROM ${this.table("claimed_messages")}
         WHERE message_id = ? AND instance_id = ? AND process_id = ? AND activation_token = ?
           AND activation_generation = ?`,
        [
          turn.message.id,
          turn.instance.id,
          turn.processId,
          turn.activationToken,
          turn.activationGeneration,
        ],
      )
      if (removed.changes !== 1) throw new LostActivation("message claim no longer matches")
      const restored = await connection.run(
        `INSERT INTO ${this.table("ready_messages")}
         (message_id, instance_id, sequence, available_at_ms)
         VALUES (?, ?, ?, ?) ON CONFLICT(message_id) DO NOTHING`,
        [turn.message.id, turn.instance.id, turn.message.sequence, now],
      )
      if (restored.changes !== 1) throw new LostActivation("ready membership could not be restored")
      await connection.run(
        `UPDATE ${this.table("messages")}
         SET attempt_count = attempt_count - 1, updated_at_ms = ? WHERE id = ?`,
        [now, turn.message.id],
      )
    })
  }

  async renewActivation(activation: ActivationLease): Promise<void> {
    await this.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      const renewed = await connection.run(
        `UPDATE ${this.table("instances")}
         SET activation_expires_at_ms = ?, updated_at_ms = ?
         WHERE id = ? AND activation_owner_id = ? AND activation_token = ?
           AND activation_generation = ? AND activation_expires_at_ms > ?`,
        [
          now + this.settings.leaseDurationMilliseconds,
          now,
          activation.instanceId,
          activation.processId,
          activation.activationToken,
          activation.activationGeneration,
          now,
        ],
      )
      if (renewed.changes !== 1) throw new LostActivation("activation lease could not be renewed")
      await connection.run(
        `UPDATE ${this.table("processes")} SET heartbeat_at_ms = ? WHERE id = ?`,
        [now, activation.processId],
      )
    })
  }

  async releaseActivation(activation: ActivationLease): Promise<{ readyMessagesWaiting: boolean }> {
    return this.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      const released = await connection.run(
        `UPDATE ${this.table("instances")}
         SET activation_owner_id = NULL, activation_token = NULL,
           activation_expires_at_ms = NULL, updated_at_ms = ?
         WHERE id = ? AND activation_owner_id = ? AND activation_token = ?
           AND activation_generation = ?
           AND NOT EXISTS (
             SELECT 1 FROM ${this.table("claimed_messages")} claimed
             WHERE claimed.instance_id = ?
           )`,
        [
          now,
          activation.instanceId,
          activation.processId,
          activation.activationToken,
          activation.activationGeneration,
          activation.instanceId,
        ],
      )
      if (!this.settings.singleOwner || released.changes !== 1) {
        return { readyMessagesWaiting: false }
      }
      const waiting = await connection.get<{ present: number | bigint }>(
        `SELECT 1 AS present FROM ${this.table("ready_messages")} WHERE instance_id = ? LIMIT 1`,
        [activation.instanceId],
      )
      return { readyMessagesWaiting: waiting !== undefined }
    })
  }

  async yieldReadyMessages(instanceId: string): Promise<number> {
    return this.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      const yielded = await connection.run(
        `UPDATE ${this.table("ready_messages")} SET available_at_ms = ?
         WHERE instance_id = ? AND available_at_ms <= ?`,
        [now, instanceId, now],
      )
      return yielded.changes
    })
  }

  async complete(
    turn: ClaimedTurn,
    input: {
      state: Record<string, JsonValue>
      stateVersion: number
      result: JsonValue
      broadcastProjection?: {
        observables: Record<string, JsonValue>
        invalidations: readonly string[]
      }
      intents: ActorIntents
      executeCommitAction(
        intent: ActorIntents["commitActions"][number],
        connection: DatabaseConnection,
      ): Promise<void>
    },
  ): Promise<{
    reminderReplacements: Array<{
      reminderId: string
      operation: string
      previousRunAtMilliseconds: number
      nextRunAtMilliseconds: number
    }>
  }> {
    const reminderReplacements: Array<{
      reminderId: string
      operation: string
      previousRunAtMilliseconds: number
      nextRunAtMilliseconds: number
    }> = []
    await this.settings.database.transaction(async (connection) => {
      const now = await this.assertFence(connection, turn)
      for (const intent of input.intents.commitActions) {
        await input.executeCommitAction(intent, connection)
      }

      await connection.run(
        `UPDATE ${this.table("instances")} SET state = ?, state_version = ?, state_revision = ?,
         completed_idempotency_keys = ?, updated_at_ms = ? WHERE id = ?`,
        [
          JSON.stringify(input.state),
          input.stateVersion,
          turn.message.sequence,
          await this.rememberedKeys(connection, turn),
          now,
          turn.instance.id,
        ],
      )
      await connection.run(
        `UPDATE ${this.table("messages")} SET result = ?, error = NULL, completed_at_ms = ?, updated_at_ms = ? WHERE id = ?`,
        [JSON.stringify(input.result), now, now, turn.message.id],
      )
      await connection.run(`DELETE FROM ${this.table("claimed_messages")} WHERE message_id = ?`, [
        turn.message.id,
      ])

      for (const [position, effect] of input.intents.effects.entries()) {
        const effectId = effect.id ?? randomUUID()
        await connection.run(
          `INSERT INTO ${this.table("effects")}
           (id, message_id, instance_id, name, arguments, success_operation, failure_operation,
            status, max_attempts, available_at_ms, position)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
          [
            effectId,
            turn.message.id,
            turn.instance.id,
            effect.name,
            JSON.stringify(effect.arguments),
            effect.successOperation ?? null,
            effect.failureOperation ?? null,
            this.settings.maxAttempts,
            now,
            position,
          ],
        )
        if (effect.recoveryOperation !== undefined || effect.statusOperation !== undefined) {
          await connection.run(
            `INSERT INTO ${this.table("effect_recoveries")}
            (effect_id, instance_id, recovery_operation, status_operation, recovery_timeout_ms)
            VALUES (?, ?, ?, ?, ?)`,
            [
              effectId,
              turn.instance.id,
              effect.recoveryOperation ?? null,
              effect.statusOperation ?? null,
              effect.recoveryTimeoutMilliseconds ?? null,
            ],
          )
        }
      }

      await this.effectRecoveryCoordinator().check({
        connection,
        origin: turn.instance,
        intents: input.intents.effectRecoveries ?? [],
      })

      for (const reminder of input.intents.reminders) {
        if (reminder.cancel === "all") {
          await connection.run(
            `DELETE FROM ${this.table("reminders")}
             WHERE instance_id = ? AND COALESCE(message_operation, operation) = ?`,
            [turn.instance.id, reminder.operation],
          )
          continue
        }
        if (reminder.cancel === "one") {
          await connection.run(
            `DELETE FROM ${this.table("reminders")} WHERE instance_id = ? AND operation = ?`,
            [turn.instance.id, reminder.name],
          )
          continue
        }
        const existing = await connection.get<{ id: string; run_at_ms: number | bigint }>(
          `SELECT id, run_at_ms FROM ${this.table("reminders")}
           WHERE instance_id = ? AND operation = ?`,
          [turn.instance.id, reminder.name],
        )
        if (existing && Number(existing.run_at_ms) !== reminder.atMilliseconds) {
          reminderReplacements.push({
            reminderId: existing.id,
            operation: reminder.operation,
            previousRunAtMilliseconds: Number(existing.run_at_ms),
            nextRunAtMilliseconds: reminder.atMilliseconds,
          })
        }
        await connection.run(
          `INSERT INTO ${this.table("reminders")}
           (id, instance_id, operation, message_operation, run_at_ms, arguments, interval_ms,
            missed_policy, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'scheduled')
           ON CONFLICT(instance_id, operation) DO UPDATE SET run_at_ms = excluded.run_at_ms,
             message_operation = excluded.message_operation,
             arguments = excluded.arguments, interval_ms = excluded.interval_ms,
             missed_policy = excluded.missed_policy, status = 'scheduled', error = NULL`,
          [
            randomUUID(),
            turn.instance.id,
            reminder.name,
            reminder.operation,
            reminder.atMilliseconds,
            JSON.stringify(reminder.arguments),
            reminder.intervalMilliseconds ?? null,
            reminder.missedPolicy,
          ],
        )
      }

      for (const outbound of input.intents.outboundMessages) {
        await this.enqueueInTransaction(connection, {
          actorType: outbound.actorType,
          actorId: outbound.actorId,
          operation: outbound.operation,
          deliveryMode: "internal",
          arguments: outbound.arguments,
          ...(outbound.availableAtMilliseconds === undefined
            ? {}
            : { availableAtMilliseconds: outbound.availableAtMilliseconds }),
          ...(outbound.idempotencyKey === undefined
            ? {}
            : { idempotencyKey: outbound.idempotencyKey }),
        })
      }

      if (input.broadcastProjection !== undefined) {
        await connection.run(
          `INSERT INTO ${this.table("broadcasts")}
           (id, message_id, instance_id, actor_type, actor_id, state_revision, observables,
            invalidations, status, available_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
          [
            randomUUID(),
            turn.message.id,
            turn.instance.id,
            turn.message.actor_type,
            turn.message.actor_id,
            turn.message.sequence,
            JSON.stringify(input.broadcastProjection.observables),
            JSON.stringify(input.broadcastProjection.invalidations),
            now,
          ],
        )
      }
    })
    return { reminderReplacements }
  }

  async listReminders(options: {
    actorType?: string
    actorId?: string
    status?: "scheduled" | "paused" | "completed"
    cursor?: string
    limit: number
  }): Promise<ReminderRow[]> {
    const conditions: string[] = []
    const parameters: unknown[] = []
    if (options.actorType !== undefined) {
      conditions.push("instances.actor_type = ?")
      parameters.push(options.actorType)
    }
    if (options.actorId !== undefined) {
      conditions.push("instances.actor_id = ?")
      parameters.push(options.actorId)
    }
    if (options.status !== undefined) {
      conditions.push("reminders.status = ?")
      parameters.push(options.status)
    }
    if (options.cursor !== undefined) {
      conditions.push("reminders.id > ?")
      parameters.push(options.cursor)
    }
    parameters.push(options.limit + 1)
    const where = conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`
    return this.settings.database.connection((connection) =>
      connection.all<ReminderRow>(
        `SELECT reminders.*, instances.actor_type, instances.actor_id
         FROM ${this.table("reminders")} reminders
         JOIN ${this.table("instances")} instances ON instances.id = reminders.instance_id
         ${where} ORDER BY reminders.id LIMIT ?`,
        parameters,
      ),
    )
  }

  async findReminder(id: string): Promise<ReminderRow | undefined> {
    return this.settings.database.connection((connection) =>
      this.findReminderInConnection(connection, id),
    )
  }

  async resumeReminder(options: {
    id: string
    runAtMilliseconds?: number
    audit?: (connection: DatabaseConnection) => Promise<void>
  }): Promise<{ reminder: ReminderRow; resumed: boolean }> {
    return this.settings.database.transaction(
      async (connection) => {
        const reminder = await this.findReminderInConnection(connection, options.id)
        if (!reminder) throw new UnknownReminder(`unknown reminder ${options.id}`)
        if (reminder.status === "completed") {
          throw new ReminderNotPaused(`completed reminder ${options.id} cannot be resumed`)
        }
        if (reminder.status === "scheduled") return { reminder, resumed: false }
        const runAt = options.runAtMilliseconds ?? (await connection.nowMilliseconds())
        const updated = await connection.run(
          `UPDATE ${this.table("reminders")}
           SET status = 'scheduled', run_at_ms = ?, error = NULL, claimed_by = NULL, claimed_at_ms = NULL
           WHERE id = ? AND status = 'paused'`,
          [runAt, options.id],
        )
        const resumed = await this.findReminderInConnection(connection, options.id)
        if (!resumed) throw new UnknownReminder(`unknown reminder ${options.id}`)
        if (updated.changes !== 1) return { reminder: resumed, resumed: false }
        await options.audit?.(connection)
        return { reminder: resumed, resumed: true }
      },
      { isolationLevel: "read_committed" },
    )
  }

  private async findReminderInConnection(
    connection: DatabaseConnection,
    id: string,
  ): Promise<ReminderRow | undefined> {
    return connection.get<ReminderRow>(
      `SELECT reminders.*, instances.actor_type, instances.actor_id
       FROM ${this.table("reminders")} reminders
       JOIN ${this.table("instances")} instances ON instances.id = reminders.instance_id
       WHERE reminders.id = ?`,
      [id],
    )
  }

  async reject(
    turn: ClaimedTurn,
    rejection: { code: string; message: string; details: unknown },
  ): Promise<void> {
    await this.settings.database.transaction(async (connection) => {
      const now = await this.assertFence(connection, turn)
      await connection.run(
        `UPDATE ${this.table("messages")} SET rejection = ?, error = NULL, completed_at_ms = ?, updated_at_ms = ? WHERE id = ?`,
        [JSON.stringify(rejection), now, now, turn.message.id],
      )
      await this.rememberKeys(connection, turn)
      await this.releaseClaim({ connection, turn })
    })
  }

  async fail(
    turn: ClaimedTurn,
    options: { error: unknown; retryable: boolean },
  ): Promise<"dead" | "retrying"> {
    return this.settings.database.transaction(async (connection) => {
      const now = await this.assertFence(connection, turn)
      const errorRecord = safeError(options.error)
      const exhausted =
        !options.retryable ||
        Number(turn.message.attempt_count) >= Number(turn.message.max_attempts)
      if (exhausted) {
        await connection.run(
          `UPDATE ${this.table("messages")} SET error = ?, completed_at_ms = ?, updated_at_ms = ? WHERE id = ?`,
          [JSON.stringify(errorRecord), now, now, turn.message.id],
        )
        await connection.run(
          `INSERT INTO ${this.table("dead_letters")}
           (id, message_id, instance_id, attempts, error, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            turn.message.id,
            turn.instance.id,
            turn.message.attempt_count,
            JSON.stringify(errorRecord),
            now,
          ],
        )
        await this.rememberKeys(connection, turn)
        await this.releaseClaim({ connection, turn })
        return "dead" as const
      }

      const availableAt =
        now + this.settings.retryDelayMilliseconds(Number(turn.message.attempt_count))
      await connection.run(
        `UPDATE ${this.table("messages")} SET error = ?, updated_at_ms = ? WHERE id = ?`,
        [JSON.stringify(errorRecord), now, turn.message.id],
      )
      await connection.run(`DELETE FROM ${this.table("claimed_messages")} WHERE message_id = ?`, [
        turn.message.id,
      ])
      await connection.run(
        `INSERT INTO ${this.table("ready_messages")}(message_id, instance_id, sequence, available_at_ms)
         VALUES (?, ?, ?, ?)`,
        [turn.message.id, turn.instance.id, turn.message.sequence, availableAt],
      )
      return "retrying" as const
    })
  }

  async findMessage(id: string): Promise<MessageRow | undefined> {
    return this.settings.database.connection((connection) =>
      connection.get<MessageRow>(`SELECT * FROM ${this.table("messages")} WHERE id = ?`, [id]),
    )
  }

  async findMessageByRequestId(requestId: string): Promise<MessageRow | undefined> {
    return this.settings.database.connection((connection) =>
      connection.get<MessageRow>(`SELECT * FROM ${this.table("messages")} WHERE request_id = ?`, [
        requestId,
      ]),
    )
  }

  async rememberedIdempotencyKey(input: {
    actorType: string
    actorId: string
    idempotencyKey: string
  }): Promise<RememberedKey | undefined> {
    const row = await this.settings.database.connection((connection) =>
      connection.get<Pick<InstanceRow, "completed_idempotency_keys">>(
        `SELECT completed_idempotency_keys FROM ${this.table("instances")}
         WHERE actor_type = ? AND actor_id = ?`,
        [input.actorType, input.actorId],
      ),
    )
    return rememberedList(row?.completed_idempotency_keys ?? null).find(
      (entry) => entry.key === input.idempotencyKey,
    )
  }

  async findMessageByIdempotencyKey(input: {
    actorType: string
    actorId: string
    idempotencyKey: string
  }): Promise<MessageRow | undefined> {
    return this.settings.database.connection((connection) =>
      connection.get<MessageRow>(
        `SELECT * FROM ${this.table("messages")}
         WHERE actor_type = ? AND actor_id = ? AND idempotency_key = ?`,
        [input.actorType, input.actorId, input.idempotencyKey],
      ),
    )
  }

  async messageSnapshot(
    id: string,
  ): Promise<{ message: MessageRow | undefined; status: MessageStatus }> {
    return this.settings.database.connection(async (connection) => {
      const row = await connection.get<MessageRow & { membership_status: MessageStatus }>(
        `SELECT messages.*, ${this.messageStatusCase()} AS membership_status
         FROM ${this.table("messages")} messages WHERE messages.id = ?`,
        [id],
      )
      if (!row) return { message: undefined, status: "unknown" }
      const { membership_status: status, ...message } = row
      return { message, status }
    })
  }

  async messageOutcomesFor(messageIds: readonly string[]): Promise<MessageOutcomeRow[]> {
    if (messageIds.length === 0) return []
    return this.settings.database.connection((connection) =>
      connection.all<MessageOutcomeRow>(
        `SELECT messages.id, messages.actor_type, messages.actor_id, messages.idempotency_key,
           messages.delivery_mode, messages.error, messages.rejection, messages.attempt_count,
           ${this.messageStatusCase()} AS membership_status,
           (SELECT retried_message_id FROM ${this.table("dead_letters")}
             WHERE message_id = messages.id) AS retried_message_id,
           (SELECT MIN(id) FROM ${this.table("dead_letters")}
             WHERE retried_message_id = messages.id) AS dead_letter_id
         FROM ${this.table("messages")} messages
         WHERE messages.id IN (${parameterList(messageIds.length)})`,
        [...messageIds],
      ),
    )
  }

  async effectActorsFor(effectIds: readonly string[]): Promise<EffectActorRow[]> {
    if (effectIds.length === 0) return []
    return this.settings.database.connection((connection) =>
      connection.all<EffectActorRow>(
        `SELECT effects.id, instances.actor_type, instances.actor_id
         FROM ${this.table("effects")} effects
         JOIN ${this.table("instances")} instances ON instances.id = effects.instance_id
         WHERE effects.id IN (${parameterList(effectIds.length)})`,
        [...effectIds],
      ),
    )
  }

  private messageStatusCase(): string {
    return `CASE
          WHEN messages.rejection IS NOT NULL THEN 'rejected'
          WHEN EXISTS (SELECT 1 FROM ${this.table("dead_letters")} WHERE message_id = messages.id) THEN 'dead'
          WHEN messages.completed_at_ms IS NOT NULL THEN 'completed'
          WHEN EXISTS (SELECT 1 FROM ${this.table("claimed_messages")} WHERE message_id = messages.id) THEN 'claimed'
          WHEN EXISTS (SELECT 1 FROM ${this.table("ready_messages")} WHERE message_id = messages.id) THEN 'ready'
          ELSE 'unknown' END`
  }

  async messageWithStatus(
    id: string,
  ): Promise<{ message: MessageRow; status: MessageStatus } | undefined> {
    return this.settings.database.connection(async (connection) => {
      const message = await connection.get<MessageRow>(
        `SELECT * FROM ${this.table("messages")} WHERE id = ?`,
        [id],
      )
      if (!message) return undefined
      return { message, status: await this.statusOf({ connection, message }) }
    })
  }

  async messageStatus(id: string): Promise<MessageStatus> {
    return (await this.messageWithStatus(id))?.status ?? "unknown"
  }

  private async statusOf(options: {
    connection: DatabaseConnection
    message: MessageRow
  }): Promise<MessageStatus> {
    const { connection, message } = options
    if (message.rejection !== null) return "rejected"
    if (message.completed_at_ms !== null) {
      const dead = await connection.get<{ found: number | bigint }>(
        `SELECT 1 AS found FROM ${this.table("dead_letters")} WHERE message_id = ?`,
        [message.id],
      )
      return dead ? "dead" : "completed"
    }
    const claimed = await connection.get<{ found: number | bigint }>(
      `SELECT 1 AS found FROM ${this.table("claimed_messages")} WHERE message_id = ?`,
      [message.id],
    )
    if (claimed) return "claimed"
    const ready = await connection.get<{ found: number | bigint }>(
      `SELECT 1 AS found FROM ${this.table("ready_messages")} WHERE message_id = ?`,
      [message.id],
    )
    return ready ? "ready" : "unknown"
  }

  async syncDiagnostics(messageId: string): Promise<SyncDiagnosticsRecord | undefined> {
    return this.settings.database.connection(async (connection) => {
      const message = await connection.get<MessageRow>(
        `SELECT * FROM ${this.table("messages")} WHERE id = ?`,
        [messageId],
      )
      if (!message) return undefined
      const instance = await connection.get<InstanceRow>(
        `SELECT * FROM ${this.table("instances")} WHERE id = ?`,
        [message.instance_id],
      )
      if (!instance) return undefined
      const process = instance.activation_owner_id
        ? await connection.get<ProcessRow>(
            `SELECT * FROM ${this.table("processes")} WHERE id = ?`,
            [instance.activation_owner_id],
          )
        : undefined
      const claimed = await connection.get<{ found: number | bigint }>(
        `SELECT 1 AS found FROM ${this.table("claimed_messages")} WHERE message_id = ?`,
        [message.id],
      )
      const ready = await connection.get<{ available_at_ms: number | bigint }>(
        `SELECT available_at_ms FROM ${this.table("ready_messages")} WHERE message_id = ?`,
        [message.id],
      )
      const dead =
        message.completed_at_ms === null
          ? undefined
          : await connection.get<{ found: number | bigint }>(
              `SELECT 1 AS found FROM ${this.table("dead_letters")} WHERE message_id = ?`,
              [message.id],
            )
      const blocker = await connection.get<MessageRow & { membership_status: "ready" | "claimed" }>(
        `SELECT messages.*,
           CASE WHEN claimed.message_id IS NOT NULL THEN 'claimed' ELSE 'ready' END AS membership_status
         FROM ${this.table("messages")} messages
         LEFT JOIN ${this.table("ready_messages")} ready ON ready.message_id = messages.id
         LEFT JOIN ${this.table("claimed_messages")} claimed ON claimed.message_id = messages.id
         WHERE messages.instance_id = ? AND messages.sequence < ?
           AND (ready.message_id IS NOT NULL OR claimed.message_id IS NOT NULL)
         ORDER BY messages.sequence LIMIT 1`,
        [message.instance_id, message.sequence],
      )
      const status = message.rejection
        ? "rejected"
        : message.completed_at_ms !== null
          ? dead
            ? "dead"
            : "completed"
          : claimed
            ? "claimed"
            : ready
              ? "ready"
              : "unknown"
      return {
        message,
        instance,
        process,
        status,
        readyAvailableAtMilliseconds:
          ready === undefined ? undefined : Number(ready.available_at_ms),
        blocker,
        nowMilliseconds: await connection.nowMilliseconds(),
      }
    })
  }

  async listDeadLetters(): Promise<DeadLetterRow[]> {
    return this.settings.database.connection((connection) =>
      connection.all<DeadLetterRow>(
        `SELECT dead_letters.*, messages.actor_type, messages.actor_id, messages.operation,
          messages.delivery_mode, messages.arguments
         FROM ${this.table("dead_letters")} dead_letters
         JOIN ${this.table("messages")} messages ON messages.id = dead_letters.message_id
         ORDER BY dead_letters.created_at_ms DESC, dead_letters.id DESC`,
      ),
    )
  }

  async findDeadLetter(id: string): Promise<DeadLetterRow | undefined> {
    return this.settings.database.connection((connection) =>
      this.findDeadLetterInConnection(connection, id),
    )
  }

  async retryDeadLetter(options: {
    id: string
    initialState: JsonObject
    stateVersion: number
    audit?: (connection: DatabaseConnection) => Promise<void>
  }): Promise<MessageRow> {
    return this.settings.database.transaction(async (connection) => {
      await options.audit?.(connection)
      const deadLetter = await this.findDeadLetterInConnection(connection, options.id)
      if (!deadLetter) throw new UnknownDeadLetter(`unknown dead letter ${options.id}`)
      if (deadLetter.retried_message_id) {
        const retriedMessage = await connection.get<MessageRow>(
          `SELECT * FROM ${this.table("messages")} WHERE id = ?`,
          [deadLetter.retried_message_id],
        )
        if (!retriedMessage) {
          throw new Error(`retried message ${deadLetter.retried_message_id} is missing`)
        }
        return retriedMessage
      }

      const retriedMessage = await this.enqueueInTransaction(connection, {
        actorType: deadLetter.actor_type,
        actorId: deadLetter.actor_id,
        operation: deadLetter.operation,
        deliveryMode: deadLetter.delivery_mode,
        arguments: jsonObject(JSON.parse(deadLetter.arguments)),
        initialState: options.initialState,
        stateVersion: options.stateVersion,
        idempotencyKey: `dead-letter:${deadLetter.id}`,
      })
      await connection.run(
        `UPDATE ${this.table("dead_letters")} SET retried_message_id = ? WHERE id = ?`,
        [retriedMessage.id, deadLetter.id],
      )
      return retriedMessage
    })
  }

  async remindersForInstance(instanceId: string): Promise<ReminderRow[]> {
    return this.settings.database.connection((connection) =>
      connection.all<ReminderRow>(
        `SELECT * FROM ${this.table("reminders")} WHERE instance_id = ? ORDER BY operation`,
        [instanceId],
      ),
    )
  }

  async findInstanceByIdentity(
    actorType: string,
    actorId: string,
  ): Promise<InstanceRow | undefined> {
    return this.settings.database.connection((connection) =>
      this.findInstance({ connection, actorType, actorId }),
    )
  }

  async setInstancePaused(options: {
    actorType: string
    actorId: string
    paused: boolean
    audit?: (connection: DatabaseConnection, instance: InstanceRow) => Promise<void>
  }): Promise<{ instance: InstanceRow; changed: boolean }> {
    const paused = options.paused ? 1 : 0
    return this.settings.database.transaction(
      async (connection) => {
        const instance = await this.findInstance({
          connection,
          actorType: options.actorType,
          actorId: options.actorId,
        })
        if (!instance) {
          throw new UnknownInstance(`unknown instance ${options.actorType} ${options.actorId}`)
        }
        if (Number(instance.paused) === paused) return { instance, changed: false }
        const updated = await connection.run(
          `UPDATE ${this.table("instances")}
           SET paused = ?, updated_at_ms = ?
           WHERE id = ? AND paused = ?`,
          [paused, await connection.nowMilliseconds(), instance.id, 1 - paused],
        )
        const current = await this.findInstance({
          connection,
          actorType: options.actorType,
          actorId: options.actorId,
        })
        if (!current) {
          throw new UnknownInstance(`unknown instance ${options.actorType} ${options.actorId}`)
        }
        if (updated.changes !== 1) return { instance: current, changed: false }
        await options.audit?.(connection, current)
        return { instance: current, changed: true }
      },
      { isolationLevel: "read_committed" },
    )
  }

  async activeInstances(options: {
    actorType?: string
    cursor?: string
    limit: number
  }): Promise<InstanceRow[]> {
    return this.instancesByPausedState(0, options)
  }

  async pausedInstances(options: {
    actorType?: string
    cursor?: string
    limit: number
  }): Promise<InstanceRow[]> {
    return this.instancesByPausedState(1, options)
  }

  private async instancesByPausedState(
    paused: 0 | 1,
    options: {
      actorType?: string
      cursor?: string
      limit: number
    },
  ): Promise<InstanceRow[]> {
    const conditions = [`paused = ${paused}`]
    const parameters: unknown[] = []
    if (options.actorType !== undefined) {
      conditions.push("actor_type = ?")
      parameters.push(options.actorType)
    }
    if (options.cursor !== undefined) {
      conditions.push("id > ?")
      parameters.push(options.cursor)
    }
    parameters.push(options.limit + 1)
    return this.settings.database.connection((connection) =>
      connection.all<InstanceRow>(
        `SELECT * FROM ${this.table("instances")}
         WHERE ${conditions.join(" AND ")}
         ORDER BY id LIMIT ?`,
        parameters,
      ),
    )
  }

  async instancesWithoutPendingWork(options: {
    actorType?: string
    cursor?: string
    limit: number
    quietForMilliseconds: number
  }): Promise<InstanceRow[]> {
    return this.settings.database.connection(async (connection) => {
      const now = await connection.nowMilliseconds()
      const conditions = [
        "instances.paused = 0",
        "instances.updated_at_ms <= ?",
        `NOT EXISTS (
          SELECT 1 FROM ${this.table("ready_messages")} ready
          WHERE ready.instance_id = instances.id
        )`,
        `NOT EXISTS (
          SELECT 1 FROM ${this.table("claimed_messages")} claimed
          WHERE claimed.instance_id = instances.id
        )`,
        `NOT EXISTS (
          SELECT 1 FROM ${this.table("reminders")} reminders
          WHERE reminders.instance_id = instances.id AND reminders.status = 'scheduled'
        )`,
      ]
      const parameters: unknown[] = [now - options.quietForMilliseconds]
      if (options.actorType !== undefined) {
        conditions.push("instances.actor_type = ?")
        parameters.push(options.actorType)
      }
      if (options.cursor !== undefined) {
        conditions.push("instances.id > ?")
        parameters.push(options.cursor)
      }
      parameters.push(options.limit + 1)
      return connection.all<InstanceRow>(
        `SELECT instances.* FROM ${this.table("instances")} instances
         WHERE ${conditions.join(" AND ")}
         ORDER BY instances.id LIMIT ?`,
        parameters,
      )
    })
  }

  async instanceStatesFor(options: {
    actorType: string
    actorIds: readonly string[]
  }): Promise<InstanceRow[]> {
    if (options.actorIds.length === 0) return []
    return this.settings.database.connection((connection) =>
      connection.all<InstanceRow>(
        `SELECT * FROM ${this.table("instances")}
         WHERE actor_type = ?
           AND actor_id IN (${parameterList(options.actorIds.length)})`,
        [options.actorType, ...options.actorIds],
      ),
    )
  }

  async instanceSummariesFor(options: {
    actorType: string
    actorIds: readonly string[]
  }): Promise<InstanceSummaryRow[]> {
    if (options.actorIds.length === 0) return []
    return this.settings.database.connection((connection) =>
      connection.all<InstanceSummaryRow>(
        `SELECT actor_id, state_version, state_revision, paused FROM ${this.table("instances")}
         WHERE actor_type = ?
           AND actor_id IN (${parameterList(options.actorIds.length)})`,
        [options.actorType, ...options.actorIds],
      ),
    )
  }

  async orphanedInstances(options: {
    actorType: string
    ownerIds: readonly string[]
    cursor?: string
    limit: number
  }): Promise<InstanceRow[]> {
    const conditions = ["actor_type = ?"]
    const parameters: unknown[] = [options.actorType]
    if (options.ownerIds.length > 0) {
      conditions.push(`actor_id NOT IN (${parameterList(options.ownerIds.length)})`)
      parameters.push(...options.ownerIds)
    }
    if (options.cursor !== undefined) {
      conditions.push("id > ?")
      parameters.push(options.cursor)
    }
    parameters.push(options.limit + 1)
    return this.settings.database.connection((connection) =>
      connection.all<InstanceRow>(
        `SELECT * FROM ${this.table("instances")}
         WHERE ${conditions.join(" AND ")}
         ORDER BY id LIMIT ?`,
        parameters,
      ),
    )
  }

  async previewRetention(target: RetentionTarget): Promise<number> {
    return this.settings.database.connection(async (connection) => {
      const now = await connection.nowMilliseconds()
      const predicate = this.retentionPredicate({ target, now })
      const row = await connection.get<{ count: number | bigint }>(
        `SELECT COUNT(*) AS count FROM ${this.table(target)} WHERE ${predicate.sql}`,
        predicate.parameters,
      )
      return Number(row?.count ?? 0)
    })
  }

  async pruneRetention(target: RetentionTarget): Promise<number> {
    if (target === "messages") return this.pruneMessagesByPage()
    let count = 0
    while (true) {
      const batch = await this.pruneRetentionBatch({ target })
      if (batch.deleted === 0) return count
      count += batch.deleted
    }
  }

  private async pruneMessagesByPage(): Promise<number> {
    let count = 0
    let after: string | undefined
    while (true) {
      const batch = await this.pruneRetentionBatch({ target: "messages", after })
      count += batch.deleted
      if (batch.candidateIds.length < this.settings.pruneBatchSize) return count
      after = batch.candidateIds.at(-1)
    }
  }

  private async pruneRetentionBatch(options: {
    target: RetentionTarget
    after?: string | undefined
  }): Promise<{ candidateIds: string[]; deleted: number }> {
    const table = this.table(options.target)
    return this.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      const predicate = this.retentionPredicate({ target: options.target, now })
      const cursor =
        options.after === undefined
          ? { sql: "", parameters: [] }
          : { sql: ` AND ${table}.id > ?`, parameters: [options.after] }
      const candidates = await connection.all<{ id: string }>(
        `SELECT id FROM ${table} WHERE ${predicate.sql}${cursor.sql}
         ORDER BY id LIMIT ?`,
        [...predicate.parameters, ...cursor.parameters, this.settings.pruneBatchSize],
      )
      const candidateIds = candidates.map(({ id }) => id)
      if (candidateIds.length === 0) return { candidateIds, deleted: 0 }
      const result = await connection.run(
        `DELETE FROM ${table}
         WHERE id IN (${parameterList(candidateIds.length)})
           AND ${predicate.sql}`,
        [...candidateIds, ...predicate.parameters],
      )
      return { candidateIds, deleted: result.changes }
    })
  }

  private retentionPredicate(options: { target: RetentionTarget; now: number }): {
    sql: string
    parameters: unknown[]
  } {
    if (options.target === "messages") return this.messageRetentionPredicate(options.now)
    if (options.target === "instances") return this.instanceRetentionPredicate(options.now)
    return this.processRetentionPredicate(options.now)
  }

  private messageRetentionPredicate(now: number): { sql: string; parameters: unknown[] } {
    const table = this.table("messages")
    const retention = retentionPolicy({
      table,
      timestampColumn: "completed_at_ms",
      defaultRetention: this.settings.messageRetentionMilliseconds,
      overrides: this.settings.messageRetentionByActorType,
      now,
    })
    return {
      sql: `${retention.sql}
        AND ${table}.completed_at_ms IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("ready_messages")} ready
          WHERE ready.message_id = ${table}.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("claimed_messages")} claimed
          WHERE claimed.message_id = ${table}.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("dead_letters")} dead
          WHERE dead.message_id = ${table}.id OR dead.retried_message_id = ${table}.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("effects")} effects
          WHERE effects.message_id = ${table}.id AND effects.status != 'completed'
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("broadcasts")} broadcasts
          WHERE broadcasts.message_id = ${table}.id AND broadcasts.status != 'delivered'
        )`,
      parameters: retention.parameters,
    }
  }

  private instanceRetentionPredicate(now: number): { sql: string; parameters: unknown[] } {
    const table = this.table("instances")
    const retention = retentionPolicy({
      table,
      timestampColumn: "updated_at_ms",
      overrides: this.settings.instanceRetentionByActorType,
      now,
    })
    return {
      sql: `${retention.sql}
        AND ${table}.activation_owner_id IS NULL
        AND ${table}.paused = 0
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("ready_messages")} ready
          WHERE ready.instance_id = ${table}.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("claimed_messages")} claimed
          WHERE claimed.instance_id = ${table}.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("reminders")} reminders
          WHERE reminders.instance_id = ${table}.id AND reminders.status = 'scheduled'
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("effects")} effects
          WHERE effects.instance_id = ${table}.id AND effects.status != 'completed'
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("broadcasts")} broadcasts
          WHERE broadcasts.instance_id = ${table}.id AND broadcasts.status != 'delivered'
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("dead_letters")} dead
          WHERE dead.instance_id = ${table}.id
        )`,
      parameters: retention.parameters,
    }
  }

  private processRetentionPredicate(now: number): { sql: string; parameters: unknown[] } {
    const table = this.table("processes")
    return {
      sql: `${table}.shutdown_state = 'stopped'
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("effects")} effects WHERE effects.claimed_by = ${table}.id
        )
        AND ${table}.stopped_at_ms IS NOT NULL
        AND ${table}.stopped_at_ms < ?
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("claimed_messages")} claimed
          WHERE claimed.process_id = ${table}.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${this.table("instances")} instances
          WHERE instances.activation_owner_id = ${table}.id
        )`,
      parameters: [now - this.settings.processRetentionMilliseconds],
    }
  }

  private async findDeadLetterInConnection(
    connection: DatabaseConnection,
    id: string,
  ): Promise<DeadLetterRow | undefined> {
    return connection.get<DeadLetterRow>(
      `SELECT dead_letters.*, messages.actor_type, messages.actor_id, messages.operation,
        messages.delivery_mode, messages.arguments
       FROM ${this.table("dead_letters")} dead_letters
       JOIN ${this.table("messages")} messages ON messages.id = dead_letters.message_id
       WHERE dead_letters.id = ?`,
      [id],
    )
  }

  async destroy(actorType: string, actorId: string): Promise<boolean> {
    return this.settings.database.transaction(async (connection) => {
      const result = await connection.run(
        `DELETE FROM ${this.table("instances")} WHERE actor_type = ? AND actor_id = ?`,
        [actorType, actorId],
      )
      return result.changes === 1
    })
  }

  async resetForTesting(): Promise<void> {
    const tables = [
      "administration_events",
      "redrives",
      "effect_recoveries",
      "dead_letters",
      "claimed_messages",
      "ready_messages",
      "broadcasts",
      "effects",
      "reminders",
      "messages",
      "instances",
      "processes",
    ]
    await this.settings.database.transaction(async (connection) => {
      for (const table of tables) await connection.run(`DELETE FROM ${this.table(table)}`)
    })
  }

  async claimEffect(processId: string): Promise<EffectRow | undefined> {
    await this.effectRecoveryCoordinator().recoverAvailable()
    return this.settings.database.transaction(
      async (connection) => {
        const now = await connection.nowMilliseconds()
        const staleAt = now - this.settings.processAliveThresholdMilliseconds
        await connection.run(
          `UPDATE ${this.table("effects")} SET status = 'pending', claimed_by = NULL
           WHERE status = 'processing' AND NOT EXISTS (
             SELECT 1 FROM ${this.table("effect_recoveries")} recoveries
             WHERE recoveries.effect_id = ${this.table("effects")}.id AND recoveries.recovery_operation IS NOT NULL
           ) AND (
             claimed_by IS NULL OR NOT EXISTS (
               SELECT 1 FROM ${this.table("processes")} processes
               WHERE processes.id = ${this.table("effects")}.claimed_by
                 AND processes.shutdown_state = 'running' AND processes.heartbeat_at_ms > ?
             )
           )`,
          [staleAt],
        )
        const effect = await connection.get<EffectCandidate>(
          `SELECT effects.*
           FROM ${this.table("effects")} effects
           WHERE effects.status = 'pending' AND effects.available_at_ms <= ?
           ORDER BY effects.available_at_ms, effects.id
           LIMIT 1${this.claimLockClause()}`,
          [now],
        )
        if (!effect) return undefined
        const claimed = await connection.run(
          `UPDATE ${this.table("effects")}
           SET status = 'processing', claimed_by = ?, attempt_count = attempt_count + 1
           WHERE id = ? AND status = 'pending'`,
          [processId, effect.id],
        )
        if (claimed.changes !== 1) return undefined
        await this.refreshClaimingProcess({ connection, processId, kind: "effect_worker", now })
        const identity = await this.loadActorIdentity(connection, effect.instance_id)
        return {
          ...effect,
          ...identity,
          status: "processing",
          claimed_by: processId,
          attempt_count: Number(effect.attempt_count) + 1,
        }
      },
      { isolationLevel: "read_committed" },
    )
  }

  async completeEffect(effect: EffectRow, result: JsonValue): Promise<void> {
    await this.settings.database.transaction(async (connection) => {
      if (!(await this.lockActivationFence(connection, effect.instance_id)))
        throw new LostActivation("effect origin no longer exists")
      const now = await connection.nowMilliseconds()
      const updated = await connection.run(
        `UPDATE ${this.table("effects")}
         SET status = 'completed', result = ?, error = NULL, claimed_by = NULL
         WHERE id = ? AND status = 'processing' AND claimed_by = ?`,
        [JSON.stringify(result), effect.id, effect.claimed_by],
      )
      if (updated.changes !== 1) throw new LostActivation("effect claim no longer matches")
      if (!effect.success_operation) return
      await this.enqueueInTransaction(connection, {
        actorType: effect.actor_type,
        actorId: effect.actor_id,
        operation: effect.success_operation,
        deliveryMode: "internal",
        arguments: jsonObject({
          effectId: effect.id,
          arguments: jsonObject(JSON.parse(effect.arguments)),
          result,
        } satisfies EffectSuccessPayload),
        idempotencyKey: `effect:${effect.id}:success`,
      })
      void now
    })
  }

  async failEffect(options: {
    effect: EffectRow
    error: unknown
    retryable: boolean
  }): Promise<void> {
    const { effect, error, retryable } = options
    await this.settings.database.transaction(async (connection) => {
      if (!(await this.lockActivationFence(connection, effect.instance_id)))
        throw new LostActivation("effect origin no longer exists")
      const now = await connection.nowMilliseconds()
      const errorRecord = safeError(error)
      const exhausted = !retryable || Number(effect.attempt_count) >= Number(effect.max_attempts)
      if (!exhausted) {
        const availableAt = now + this.settings.retryDelayMilliseconds(Number(effect.attempt_count))
        const updated = await connection.run(
          `UPDATE ${this.table("effects")}
           SET status = 'pending', error = ?, available_at_ms = ?, claimed_by = NULL
           WHERE id = ? AND status = 'processing' AND claimed_by = ?`,
          [JSON.stringify(errorRecord), availableAt, effect.id, effect.claimed_by],
        )
        if (updated.changes !== 1) throw new LostActivation("effect claim no longer matches")
        return
      }

      const updated = await connection.run(
        `UPDATE ${this.table("effects")}
         SET status = 'dead', error = ?, claimed_by = NULL, failed_at_ms = ?
         WHERE id = ? AND status = 'processing' AND claimed_by = ?`,
        [
          JSON.stringify(errorRecord),
          await connection.nowMilliseconds(),
          effect.id,
          effect.claimed_by,
        ],
      )
      if (updated.changes !== 1) throw new LostActivation("effect claim no longer matches")
      if (!effect.failure_operation) return
      await this.enqueueInTransaction(connection, {
        actorType: effect.actor_type,
        actorId: effect.actor_id,
        operation: effect.failure_operation,
        deliveryMode: "internal",
        arguments: jsonObject({
          effectId: effect.id,
          arguments: jsonObject(JSON.parse(effect.arguments)),
          error: errorRecord,
        } satisfies EffectFailurePayload),
        idempotencyKey: `effect:${effect.id}:failure`,
      })
    })
  }

  async claimReminder(
    processId: string,
    options: { nowMilliseconds?: number } = {},
  ): Promise<ReminderRow | undefined> {
    return this.settings.database.transaction(
      async (connection) => {
        const databaseNow = await connection.nowMilliseconds()
        const dueAt = options.nowMilliseconds ?? databaseNow
        const staleAt = databaseNow - this.settings.processAliveThresholdMilliseconds
        const skippedCandidateIds: string[] = []
        while (true) {
          const available = await this.findAvailableReminder({
            connection,
            dueAt,
            skippedCandidateIds,
          })
          const stale = await this.findStaleReminder({
            connection,
            dueAt,
            staleAt,
            skippedCandidateIds,
          })
          const candidate = earliestReminder(available, stale)
          if (!candidate) return undefined
          const reminder = await this.lockReminderCandidate({
            connection,
            candidate,
            dueAt,
            staleAt,
          })
          if (!reminder) {
            skippedCandidateIds.push(candidate.id)
            continue
          }
          const claimed = await this.claimReminderCandidate({
            connection,
            reminder,
            processId,
            claimedAt: databaseNow,
            staleAt,
          })
          if (claimed.changes !== 1) {
            skippedCandidateIds.push(reminder.id)
            continue
          }
          await this.refreshClaimingProcess({
            connection,
            processId,
            kind: "reminder_scheduler",
            now: databaseNow,
          })
          const identity = await this.loadActorIdentity(connection, reminder.instance_id)
          return {
            ...reminder,
            ...identity,
            claimed_by: processId,
            claimed_at_ms: databaseNow,
          }
        }
      },
      { isolationLevel: "read_committed" },
    )
  }

  private findAvailableReminder(options: {
    connection: DatabaseConnection
    dueAt: number
    skippedCandidateIds: string[]
  }): Promise<ReminderCandidate | undefined> {
    const { connection, dueAt, skippedCandidateIds } = options
    const exclusion = candidateExclusion("reminders", skippedCandidateIds)
    return connection.get<ReminderCandidate>(
      `SELECT reminders.*
       FROM ${this.table("reminders")} reminders
       WHERE reminders.status = 'scheduled' AND reminders.run_at_ms <= ?
         AND reminders.claimed_by IS NULL
         ${exclusion.sql}
       ORDER BY reminders.run_at_ms, reminders.id
       LIMIT 1`,
      [dueAt, ...exclusion.parameters],
    )
  }

  private findStaleReminder(options: {
    connection: DatabaseConnection
    dueAt: number
    staleAt: number
    skippedCandidateIds: string[]
  }): Promise<ReminderCandidate | undefined> {
    const { connection, dueAt, staleAt, skippedCandidateIds } = options
    const exclusion = candidateExclusion("reminders", skippedCandidateIds)
    return connection.get<ReminderCandidate>(
      `SELECT reminders.*
       FROM ${this.table("reminders")} reminders
       WHERE reminders.status = 'scheduled' AND reminders.run_at_ms <= ?
         AND reminders.claimed_by IS NOT NULL AND (
           reminders.claimed_at_ms <= ? OR NOT EXISTS (
             SELECT 1 FROM ${this.table("processes")} processes
             WHERE processes.id = reminders.claimed_by
               AND processes.shutdown_state = 'running' AND processes.heartbeat_at_ms > ?
           )
         )
         ${exclusion.sql}
       ORDER BY reminders.run_at_ms, reminders.id
       LIMIT 1`,
      [dueAt, staleAt, staleAt, ...exclusion.parameters],
    )
  }

  private lockReminderCandidate(options: {
    connection: DatabaseConnection
    candidate: ReminderCandidate
    dueAt: number
    staleAt: number
  }): Promise<ReminderCandidate | undefined> {
    const { connection, candidate, dueAt, staleAt } = options
    if (candidate.claimed_by === null) {
      return connection.get<ReminderCandidate>(
        `SELECT reminders.* FROM ${this.table("reminders")} reminders
         WHERE reminders.id = ? AND reminders.status = 'scheduled'
           AND reminders.run_at_ms <= ? AND reminders.claimed_by IS NULL
         LIMIT 1${this.claimLockClause()}`,
        [candidate.id, dueAt],
      )
    }
    return connection.get<ReminderCandidate>(
      `SELECT reminders.* FROM ${this.table("reminders")} reminders
       WHERE reminders.id = ? AND reminders.status = 'scheduled'
         AND reminders.run_at_ms <= ? AND reminders.claimed_by IS NOT NULL AND (
           reminders.claimed_at_ms <= ? OR NOT EXISTS (
             SELECT 1 FROM ${this.table("processes")} processes
             WHERE processes.id = reminders.claimed_by
               AND processes.shutdown_state = 'running' AND processes.heartbeat_at_ms > ?
           )
         )
       LIMIT 1${this.claimLockClause()}`,
      [candidate.id, dueAt, staleAt, staleAt],
    )
  }

  private claimReminderCandidate(options: {
    connection: DatabaseConnection
    reminder: ReminderCandidate
    processId: string
    claimedAt: number
    staleAt: number
  }): Promise<{ changes: number }> {
    const { connection, reminder, processId, claimedAt, staleAt } = options
    if (reminder.claimed_by === null) {
      return connection.run(
        `UPDATE ${this.table("reminders")} SET claimed_by = ?, claimed_at_ms = ?
         WHERE id = ? AND status = 'scheduled' AND claimed_by IS NULL`,
        [processId, claimedAt, reminder.id],
      )
    }
    return connection.run(
      `UPDATE ${this.table("reminders")} SET claimed_by = ?, claimed_at_ms = ?
       WHERE id = ? AND status = 'scheduled' AND claimed_by = ? AND (
         claimed_at_ms <= ? OR NOT EXISTS (
           SELECT 1 FROM ${this.table("processes")} processes
           WHERE processes.id = ${this.table("reminders")}.claimed_by
             AND processes.shutdown_state = 'running' AND processes.heartbeat_at_ms > ?
         )
       )`,
      [processId, claimedAt, reminder.id, reminder.claimed_by, staleAt, staleAt],
    )
  }

  async enqueueReminder(
    reminder: ReminderRow,
    options: { nowMilliseconds?: number; beforeEnqueue?: (reminder: ReminderRow) => void } = {},
  ): Promise<MessageRow | undefined> {
    return this.settings.database.transaction(async (connection) => {
      const now = options.nowMilliseconds ?? (await connection.nowMilliseconds())
      const claimed = await connection.get<ReminderRow>(
        `SELECT reminders.*, instances.actor_type, instances.actor_id
         FROM ${this.table("reminders")} reminders
         JOIN ${this.table("instances")} instances ON instances.id = reminders.instance_id
         WHERE reminders.id = ? AND reminders.status = 'scheduled' AND reminders.claimed_by = ?`,
        [reminder.id, reminder.claimed_by],
      )
      const surviving =
        !claimed &&
        (await connection.get<{ id: string }>(
          `SELECT id FROM ${this.table("reminders")} WHERE id = ?`,
          [reminder.id],
        ))
      if (!claimed && !surviving) return undefined
      if (!claimed) throw new LostActivation("reminder claim no longer matches")
      const interval = claimed.interval_ms === null ? undefined : Number(claimed.interval_ms)
      const nextRun =
        interval === undefined
          ? Number(claimed.run_at_ms)
          : nextReminderRun({
              previousRun: Number(claimed.run_at_ms),
              interval,
              missedPolicy: claimed.missed_policy,
              now,
            })
      if (!reminderShouldEnqueue({ reminder: claimed, now })) {
        await connection.run(
          `UPDATE ${this.table("reminders")}
           SET run_at_ms = ?, claimed_by = NULL, claimed_at_ms = NULL
           WHERE id = ? AND claimed_by = ?`,
          [nextRun, claimed.id, claimed.claimed_by],
        )
        return undefined
      }
      options.beforeEnqueue?.(claimed)
      const message = await this.enqueueInTransaction(connection, {
        actorType: claimed.actor_type,
        actorId: claimed.actor_id,
        operation: claimed.message_operation ?? claimed.operation,
        deliveryMode: "internal",
        arguments: jsonObject(JSON.parse(claimed.arguments)),
        idempotencyKey: `reminder:${claimed.id}:${claimed.occurrence}`,
      })
      await connection.run(
        `UPDATE ${this.table("reminders")}
         SET status = ?, occurrence = occurrence + 1, run_at_ms = ?, last_run_at_ms = ?,
             claimed_by = NULL, claimed_at_ms = NULL
         WHERE id = ? AND claimed_by = ?`,
        [
          interval === undefined ? "completed" : "scheduled",
          nextRun,
          now,
          claimed.id,
          claimed.claimed_by,
        ],
      )
      return message
    })
  }

  async releaseReminder(reminder: ReminderRow): Promise<void> {
    await this.settings.database.transaction(async (connection) => {
      await connection.run(
        `UPDATE ${this.table("reminders")} SET claimed_by = NULL, claimed_at_ms = NULL
         WHERE id = ? AND claimed_by = ?`,
        [reminder.id, reminder.claimed_by],
      )
    })
  }

  async failReminder(reminder: ReminderRow, error: unknown): Promise<void> {
    await this.settings.database.transaction(async (connection) => {
      const updated = await connection.run(
        `UPDATE ${this.table("reminders")}
         SET status = 'paused', claimed_by = NULL, claimed_at_ms = NULL, error = ?
         WHERE id = ? AND status = 'scheduled' AND claimed_by = ?`,
        [JSON.stringify(safeError(error)), reminder.id, reminder.claimed_by],
      )
      if (updated.changes !== 1) throw new LostActivation("reminder claim no longer matches")
    })
  }

  async claimBroadcast(processId: string): Promise<BroadcastRow | undefined> {
    return this.settings.database.transaction(
      async (connection) => {
        const now = await connection.nowMilliseconds()
        const staleAt = now - this.settings.processAliveThresholdMilliseconds
        const skippedCandidateIds: string[] = []
        while (true) {
          const pending = await this.findPendingBroadcast({
            connection,
            now,
            skippedCandidateIds,
          })
          const stale = await this.findStaleBroadcast({
            connection,
            staleAt,
            processId,
            skippedCandidateIds,
          })
          const candidate = earliestBroadcast(pending, stale)
          if (!candidate) return undefined
          const broadcast = await this.lockBroadcastCandidate({
            connection,
            candidate,
            now,
            staleAt,
            processId,
          })
          if (!broadcast) {
            skippedCandidateIds.push(candidate.id)
            continue
          }
          const claimed = await this.claimBroadcastCandidate({
            connection,
            broadcast,
            processId,
            staleAt,
          })
          if (claimed.changes !== 1) {
            skippedCandidateIds.push(broadcast.id)
            continue
          }
          await this.refreshClaimingProcess({
            connection,
            processId,
            kind: "broadcast_worker",
            now,
          })
          broadcast.status = "processing"
          broadcast.claimed_by = processId
          broadcast.attempt_count = Number(broadcast.attempt_count) + 1
          return broadcast
        }
      },
      { isolationLevel: "read_committed" },
    )
  }

  private findPendingBroadcast(options: {
    connection: DatabaseConnection
    now: number
    skippedCandidateIds: string[]
  }): Promise<ClaimableBroadcast | undefined> {
    const { connection, now, skippedCandidateIds } = options
    const exclusion = candidateExclusion("broadcasts", skippedCandidateIds)
    return connection.get<ClaimableBroadcast>(
      `SELECT broadcasts.* FROM ${this.table("broadcasts")} broadcasts
       WHERE broadcasts.status = 'pending' AND broadcasts.available_at_ms <= ?
         AND NOT EXISTS (
           SELECT 1 FROM ${this.table("broadcasts")} earlier
           WHERE earlier.instance_id = broadcasts.instance_id
             AND earlier.state_revision < broadcasts.state_revision
             AND earlier.status IN ('pending', 'processing')
         )
         ${exclusion.sql}
       ORDER BY broadcasts.available_at_ms, broadcasts.id
       LIMIT 1`,
      [now, ...exclusion.parameters],
    )
  }

  private findStaleBroadcast(options: {
    connection: DatabaseConnection
    staleAt: number
    processId: string
    skippedCandidateIds: string[]
  }): Promise<ClaimableBroadcast | undefined> {
    const { connection, staleAt, processId, skippedCandidateIds } = options
    const exclusion = candidateExclusion("broadcasts", skippedCandidateIds)
    return connection.get<ClaimableBroadcast>(
      `SELECT broadcasts.* FROM ${this.table("broadcasts")} broadcasts
       WHERE broadcasts.status = 'processing' AND (
         broadcasts.claimed_by IS NULL OR NOT EXISTS (
           SELECT 1 FROM ${this.table("processes")} processes
           WHERE processes.id = broadcasts.claimed_by
             AND processes.shutdown_state = 'running' AND processes.heartbeat_at_ms > ?
         )
       )
         AND (broadcasts.claimed_by IS NULL OR broadcasts.claimed_by <> ?)
         AND NOT EXISTS (
           SELECT 1 FROM ${this.table("broadcasts")} earlier
           WHERE earlier.instance_id = broadcasts.instance_id
             AND earlier.state_revision < broadcasts.state_revision
             AND earlier.status IN ('pending', 'processing')
         )
         ${exclusion.sql}
       ORDER BY broadcasts.available_at_ms, broadcasts.id
       LIMIT 1`,
      [staleAt, processId, ...exclusion.parameters],
    )
  }

  private lockBroadcastCandidate(options: {
    connection: DatabaseConnection
    candidate: ClaimableBroadcast
    now: number
    staleAt: number
    processId: string
  }): Promise<ClaimableBroadcast | undefined> {
    const { connection, candidate, now, staleAt, processId } = options
    if (candidate.status === "pending") {
      return connection.get<ClaimableBroadcast>(
        `SELECT broadcasts.* FROM ${this.table("broadcasts")} broadcasts
         WHERE broadcasts.id = ? AND broadcasts.status = 'pending'
           AND broadcasts.available_at_ms <= ? AND NOT EXISTS (
             SELECT 1 FROM ${this.table("broadcasts")} earlier
             WHERE earlier.instance_id = broadcasts.instance_id
               AND earlier.state_revision < broadcasts.state_revision
               AND earlier.status IN ('pending', 'processing')
           )
         LIMIT 1${this.claimLockClause()}`,
        [candidate.id, now],
      )
    }
    return connection.get<ClaimableBroadcast>(
      `SELECT broadcasts.* FROM ${this.table("broadcasts")} broadcasts
       WHERE broadcasts.id = ? AND broadcasts.status = 'processing' AND (
         broadcasts.claimed_by IS NULL OR NOT EXISTS (
           SELECT 1 FROM ${this.table("processes")} processes
           WHERE processes.id = broadcasts.claimed_by
             AND processes.shutdown_state = 'running' AND processes.heartbeat_at_ms > ?
         )
       )
         AND (broadcasts.claimed_by IS NULL OR broadcasts.claimed_by <> ?)
         AND NOT EXISTS (
           SELECT 1 FROM ${this.table("broadcasts")} earlier
           WHERE earlier.instance_id = broadcasts.instance_id
             AND earlier.state_revision < broadcasts.state_revision
             AND earlier.status IN ('pending', 'processing')
         )
       LIMIT 1${this.claimLockClause()}`,
      [candidate.id, staleAt, processId],
    )
  }

  private claimBroadcastCandidate(options: {
    connection: DatabaseConnection
    broadcast: ClaimableBroadcast
    processId: string
    staleAt: number
  }): Promise<{ changes: number }> {
    const { connection, broadcast, processId, staleAt } = options
    if (broadcast.status === "pending") {
      return connection.run(
        `UPDATE ${this.table("broadcasts")}
         SET status = 'processing', claimed_by = ?, attempt_count = attempt_count + 1
         WHERE id = ? AND status = 'pending'`,
        [processId, broadcast.id],
      )
    }
    return connection.run(
      `UPDATE ${this.table("broadcasts")}
       SET claimed_by = ?, attempt_count = attempt_count + 1
       WHERE id = ? AND status = 'processing' AND (
         claimed_by IS NULL OR NOT EXISTS (
           SELECT 1 FROM ${this.table("processes")} processes
           WHERE processes.id = ${this.table("broadcasts")}.claimed_by
             AND processes.shutdown_state = 'running' AND processes.heartbeat_at_ms > ?
         )
       )
         AND (${this.table("broadcasts")}.claimed_by IS NULL OR ${this.table("broadcasts")}.claimed_by <> ?)`,
      [processId, broadcast.id, staleAt, processId],
    )
  }

  async completeBroadcast(broadcast: BroadcastRow): Promise<void> {
    await this.settings.database.transaction(async (connection) => {
      const updated = await connection.run(
        `UPDATE ${this.table("broadcasts")}
         SET status = 'delivered', claimed_by = NULL, error = NULL
         WHERE id = ? AND status = 'processing' AND claimed_by = ?`,
        [broadcast.id, broadcast.claimed_by],
      )
      if (updated.changes !== 1) throw new LostActivation("broadcast claim no longer matches")
    })
  }

  async failBroadcast(broadcast: BroadcastRow, error: unknown): Promise<void> {
    await this.settings.database.transaction(async (connection) => {
      const now = await connection.nowMilliseconds()
      const exhausted = Number(broadcast.attempt_count) >= this.settings.maxAttempts
      const status = exhausted ? "dead" : "pending"
      const availableAt = exhausted
        ? Number(broadcast.available_at_ms)
        : now + this.settings.retryDelayMilliseconds(Number(broadcast.attempt_count))
      const updated = await connection.run(
        `UPDATE ${this.table("broadcasts")}
         SET status = ?, error = ?, available_at_ms = ?, claimed_by = NULL,
             failed_at_ms = ?
         WHERE id = ? AND status = 'processing' AND claimed_by = ?`,
        [
          status,
          JSON.stringify(safeError(error)),
          availableAt,
          now,
          broadcast.id,
          broadcast.claimed_by,
        ],
      )
      if (updated.changes !== 1) throw new LostActivation("broadcast claim no longer matches")
    })
  }

  private claimLockClause(): string {
    if (this.settings.database.family === "sqlite") return ""
    return " FOR UPDATE SKIP LOCKED"
  }

  private effectRecoveryCoordinator(): EffectRecoveryCoordinator {
    return new EffectRecoveryCoordinator({
      settings: this.settings,
      wakeUpAdapter: this.options.wakeUpAdapter,
      enqueue: (connection, input) => this.enqueueInTransaction(connection, input),
    })
  }

  private rowLockClause(): string {
    if (this.settings.database.family === "sqlite") return ""
    return " FOR UPDATE"
  }

  private lockActivationFence(
    connection: DatabaseConnection,
    instanceId: string,
  ): Promise<ActivationFenceRow | undefined> {
    return connection.get<ActivationFenceRow>(
      `SELECT activation_owner_id, activation_token, activation_generation,
         activation_expires_at_ms
       FROM ${this.table("instances")} WHERE id = ?${this.rowLockClause()}`,
      [instanceId],
    )
  }

  private lockMessageClaim(
    connection: DatabaseConnection,
    messageId: string,
  ): Promise<MessageClaimFenceRow | undefined> {
    return connection.get<MessageClaimFenceRow>(
      `SELECT instance_id, sequence, process_id, activation_token, activation_generation
       FROM ${this.table("claimed_messages")}
       WHERE message_id = ?${this.rowLockClause()}`,
      [messageId],
    )
  }

  private async loadActorIdentity(
    connection: DatabaseConnection,
    instanceId: string,
  ): Promise<ActorIdentity> {
    const identity = await connection.get<ActorIdentity>(
      `SELECT actor_type, actor_id FROM ${this.table("instances")} WHERE id = ?`,
      [instanceId],
    )
    if (!identity) throw new Error("claimed outbox instance does not exist")
    return identity
  }

  private findInstance(options: {
    connection: DatabaseConnection
    actorType: string
    actorId: string
  }): Promise<InstanceRow | undefined> {
    const { connection, actorType, actorId } = options
    return connection.get<InstanceRow>(
      `SELECT * FROM ${this.table("instances")} WHERE actor_type = ? AND actor_id = ?`,
      [actorType, actorId],
    )
  }

  private findInstanceId(options: {
    connection: DatabaseConnection
    actorType: string
    actorId: string
    lock?: "share"
  }): Promise<{ id: string } | undefined> {
    const { connection, actorType, actorId } = options
    return connection.get<{ id: string }>(
      `SELECT id FROM ${this.table("instances")} WHERE actor_type = ? AND actor_id = ?${
        options.lock === "share" ? " FOR SHARE" : ""
      }`,
      [actorType, actorId],
    )
  }

  private async recoveryAvailableAt(options: {
    connection: DatabaseConnection
    messageId: string
    now: number
  }): Promise<number> {
    const { connection, messageId, now } = options
    const message = await connection.get<{ attempt_count: number | bigint }>(
      `SELECT attempt_count FROM ${this.table("messages")} WHERE id = ?`,
      [messageId],
    )
    if (!message) throw new Error("claimed message does not exist")
    const attempt = Number(message.attempt_count)
    if (attempt <= 1) return now
    return now + this.settings.retryDelayMilliseconds(attempt - 1)
  }

  private async recoverExpiredClaims(connection: DatabaseConnection, now: number): Promise<void> {
    const expired = await connection.all<{
      message_id: string
      instance_id: string
      sequence: number | bigint
    }>(
      `SELECT claimed.message_id, claimed.instance_id, claimed.sequence
       FROM ${this.table("claimed_messages")} claimed
       JOIN ${this.table("instances")} instances ON instances.id = claimed.instance_id
       WHERE instances.activation_expires_at_ms <= ?`,
      [now],
    )
    for (const claim of expired) {
      const instance = await this.lockActivationFence(connection, claim.instance_id)
      if (
        !instance ||
        instance.activation_expires_at_ms === null ||
        Number(instance.activation_expires_at_ms) > now
      ) {
        continue
      }
      const currentClaim = await this.lockMessageClaim(connection, claim.message_id)
      if (
        !currentClaim ||
        currentClaim.instance_id !== claim.instance_id ||
        currentClaim.process_id !== instance.activation_owner_id ||
        currentClaim.activation_token !== instance.activation_token ||
        BigInt(currentClaim.activation_generation) !== BigInt(instance.activation_generation)
      ) {
        continue
      }
      const removed = await connection.run(
        `DELETE FROM ${this.table("claimed_messages")}
         WHERE message_id = ? AND instance_id = ? AND process_id = ? AND activation_token = ?
           AND activation_generation = ?`,
        [
          claim.message_id,
          claim.instance_id,
          currentClaim.process_id,
          currentClaim.activation_token,
          currentClaim.activation_generation,
        ],
      )
      if (removed.changes !== 1) continue
      await connection.run(
        `INSERT INTO ${this.table("ready_messages")}(message_id, instance_id, sequence, available_at_ms)
         VALUES (?, ?, ?, ?) ON CONFLICT(message_id) DO NOTHING`,
        [
          claim.message_id,
          claim.instance_id,
          currentClaim.sequence,
          await this.recoveryAvailableAt({ connection, messageId: claim.message_id, now }),
        ],
      )
      const released = await connection.run(
        `UPDATE ${this.table("instances")}
         SET activation_owner_id = NULL, activation_token = NULL, activation_expires_at_ms = NULL,
           updated_at_ms = ?
         WHERE id = ? AND activation_owner_id = ? AND activation_token = ?
           AND activation_generation = ? AND activation_expires_at_ms <= ?`,
        [
          now,
          claim.instance_id,
          currentClaim.process_id,
          currentClaim.activation_token,
          currentClaim.activation_generation,
          now,
        ],
      )
      if (released.changes !== 1) throw new Error("expired activation could not be released")
    }
  }

  private async rememberKeys(connection: DatabaseConnection, turn: ClaimedTurn): Promise<void> {
    if (turn.message.idempotency_key === null) return

    await connection.run(
      `UPDATE ${this.table("instances")} SET completed_idempotency_keys = ? WHERE id = ?`,
      [await this.rememberedKeys(connection, turn), turn.instance.id],
    )
  }

  private async rememberedKeys(
    connection: DatabaseConnection,
    turn: ClaimedTurn,
  ): Promise<string | null> {
    const row = await connection.get<Pick<InstanceRow, "completed_idempotency_keys">>(
      `SELECT completed_idempotency_keys FROM ${this.table("instances")} WHERE id = ?`,
      [turn.instance.id],
    )
    const stored = row?.completed_idempotency_keys ?? null
    const key = turn.message.idempotency_key
    if (key === null) return stored

    const remembered = rememberedList(stored)
    const entry = {
      key,
      operation: turn.message.operation,
      arguments: jsonObject(JSON.parse(turn.message.arguments)),
    }

    return JSON.stringify(
      boundedKeys({
        keys: [...remembered.filter((value) => value.key !== key), entry],
        count: this.settings.retainedIdempotencyKeys,
        bytes: this.settings.retainedIdempotencyKeysBytes,
      }),
    )
  }

  private async assertFence(connection: DatabaseConnection, turn: ClaimedTurn): Promise<number> {
    const instance = await this.lockActivationFence(connection, turn.instance.id)
    const now = await connection.nowMilliseconds()
    if (
      !instance ||
      instance.activation_owner_id !== turn.processId ||
      instance.activation_token !== turn.activationToken ||
      BigInt(instance.activation_generation) !== turn.activationGeneration ||
      instance.activation_expires_at_ms === null ||
      Number(instance.activation_expires_at_ms) <= now
    ) {
      throw new LostActivation("activation fence no longer matches")
    }
    const claim = await this.lockMessageClaim(connection, turn.message.id)
    if (
      !claim ||
      claim.instance_id !== turn.instance.id ||
      claim.process_id !== turn.processId ||
      claim.activation_token !== turn.activationToken ||
      BigInt(claim.activation_generation) !== turn.activationGeneration
    ) {
      throw new LostActivation("message claim no longer matches")
    }
    return now
  }

  private async releaseClaim(options: {
    connection: DatabaseConnection
    turn: ClaimedTurn
  }): Promise<void> {
    const { connection, turn } = options
    await connection.run(`DELETE FROM ${this.table("claimed_messages")} WHERE message_id = ?`, [
      turn.message.id,
    ])
  }
}

type ClaimableBroadcast = BroadcastRow & { status: "pending" | "processing" }
type ActorIdentity = Pick<InstanceRow, "actor_type" | "actor_id">
type EffectCandidate = Omit<EffectRow, keyof ActorIdentity>
type ReminderCandidate = Omit<ReminderRow, keyof ActorIdentity>

function candidateExclusion(
  tableAlias: "broadcasts" | "reminders",
  skippedCandidateIds: string[],
): { sql: string; parameters: string[] } {
  if (skippedCandidateIds.length === 0) return { sql: "", parameters: [] }
  const placeholders = skippedCandidateIds.map(() => "?").join(", ")
  return {
    sql: `AND ${tableAlias}.id NOT IN (${placeholders})`,
    parameters: skippedCandidateIds,
  }
}

function earliestBroadcast(
  first: ClaimableBroadcast | undefined,
  second: ClaimableBroadcast | undefined,
): ClaimableBroadcast | undefined {
  if (!first) return second
  if (!second) return first
  const availableAtDifference = Number(first.available_at_ms) - Number(second.available_at_ms)
  if (availableAtDifference < 0) return first
  if (availableAtDifference > 0) return second
  return first.id < second.id ? first : second
}

function earliestReminder(
  first: ReminderCandidate | undefined,
  second: ReminderCandidate | undefined,
): ReminderCandidate | undefined {
  if (!first) return second
  if (!second) return first
  const runAtDifference = Number(first.run_at_ms) - Number(second.run_at_ms)
  if (runAtDifference < 0) return first
  if (runAtDifference > 0) return second
  return first.id < second.id ? first : second
}

function reminderShouldEnqueue(options: { reminder: ReminderRow; now: number }): boolean {
  const interval =
    options.reminder.interval_ms === null ? undefined : Number(options.reminder.interval_ms)
  if (interval === undefined) return true
  if (options.reminder.missed_policy !== "skip") return true
  return options.now < Number(options.reminder.run_at_ms) + interval
}

function nextReminderRun(options: {
  previousRun: number
  interval: number
  missedPolicy: "latest" | "all" | "skip"
  now: number
}): number {
  const { previousRun, interval, missedPolicy, now } = options
  if (missedPolicy === "all") return previousRun + interval
  if (previousRun > now) return previousRun
  return previousRun + (Math.floor((now - previousRun) / interval) + 1) * interval
}

function safeError(error: unknown): SerializedError {
  if (error instanceof Error) {
    return jsonObject({
      name: error.name,
      message: error.message,
    } satisfies SerializedError) as SerializedError
  }
  return jsonObject({
    name: "Error",
    message: String(normalizeJson(error)),
  } satisfies SerializedError) as SerializedError
}

function retentionPolicy(options: {
  table: string
  timestampColumn: string
  defaultRetention?: number
  overrides: Readonly<Record<string, number>>
  now: number
}): { sql: string; parameters: unknown[] } {
  const entries = Object.entries(options.overrides)
  const conditions: string[] = []
  const parameters: unknown[] = []
  for (const [actorType, retention] of entries) {
    conditions.push(
      `(${options.table}.actor_type = ? AND ${options.table}.${options.timestampColumn} < ?)`,
    )
    parameters.push(actorType, options.now - retention)
  }
  if (options.defaultRetention !== undefined) {
    const exclusion = entries.length
      ? `${options.table}.actor_type NOT IN (${parameterList(entries.length)}) AND `
      : ""
    conditions.push(`(${exclusion}${options.table}.${options.timestampColumn} < ?)`)
    if (entries.length) parameters.push(...entries.map(([actorType]) => actorType))
    parameters.push(options.now - options.defaultRetention)
  }
  return {
    sql: conditions.length === 0 ? "0 = 1" : `(${conditions.join(" OR ")})`,
    parameters,
  }
}

export function boundedKeys(options: {
  keys: RememberedKey[]
  count: number
  bytes: number
}): RememberedKey[] {
  const kept = options.keys.slice(-options.count)
  while (kept.length > 0 && utf8ByteLength(JSON.stringify(kept)) > options.bytes) kept.shift()
  return kept
}

export function rememberedList(stored: string | null): RememberedKey[] {
  if (stored === null) return []
  const parsed = JSON.parse(stored) as RememberedKey[]
  if (!Array.isArray(parsed)) return []
  return parsed.filter(
    (value) =>
      value !== null &&
      typeof value === "object" &&
      typeof value.key === "string" &&
      typeof value.operation === "string" &&
      value.arguments !== null &&
      typeof value.arguments === "object" &&
      !Array.isArray(value.arguments),
  )
}

function parameterList(length: number): string {
  return Array.from({ length }, () => "?").join(", ")
}

function retryableMySQLDeadlock(options: {
  database: Database
  error: unknown
  attempt: number
}): boolean {
  if (options.database.family !== "mysql" || options.attempt >= 8) return false
  if (typeof options.error !== "object" || options.error === null) return false
  return (options.error as { code?: unknown }).code === "ER_LOCK_DEADLOCK"
}

async function transactionRetryBackoff(attempt: number): Promise<void> {
  const delay = 2 ** attempt + Math.floor(Math.random() * 5)
  await new Promise<void>((resolve) => setTimeout(resolve, delay))
}
