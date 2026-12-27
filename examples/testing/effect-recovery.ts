import assert from "node:assert/strict"
import { fork, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  Actor,
  EffectRecoveryOutcome,
  configure,
  type ActorSnapshot,
  type EffectHandle,
  type EffectRecoveryPayload,
  type EffectRetiredPayload,
  type EffectSuccessPayload,
  type JsonValue,
  type SolidObjectsRuntime,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export type ReportArguments = { revision: number }

export type ReportExportNotification =
  | {
      readonly kind: "recovery"
      readonly outcome: typeof EffectRecoveryOutcome.Retired
      readonly arguments: ReportArguments
    }
  | { readonly kind: "status"; readonly outcome: EffectRecoveryOutcome }
  | {
      readonly kind: "success"
      readonly outcome: typeof EffectRecoveryOutcome.Completed
      readonly result: JsonValue
    }

export class ReportExport extends Actor {
  static override readonly actorType = "ReportExport"

  starts = 0
  exportEffect: EffectHandle | null = null
  notifications: ReportExportNotification[] = []

  start(): void {
    this.starts += 1
    this.exportEffect = this.emit("build_report", {
      arguments: { revision: 1 },
      onRecovery: "recover",
      onStatus: "inspect",
      onSuccess: "finished",
    })
  }

  check(): void {
    assert.ok(this.exportEffect, "check() requires an emitted effect")
    this.requestEffectRecovery(this.exportEffect)
  }

  recover(payload: EffectRetiredPayload<ReportArguments>): void {
    this.notifications.push({
      kind: "recovery",
      outcome: payload.outcome,
      arguments: payload.arguments,
    })
  }

  inspect(payload: EffectRecoveryPayload<ReportArguments, JsonValue>): void {
    this.notifications.push({ kind: "status", outcome: payload.outcome })
  }

  finished(payload: EffectSuccessPayload<ReportArguments, JsonValue>): void {
    this.notifications.push({
      kind: "success",
      outcome: EffectRecoveryOutcome.Completed,
      result: payload.result,
    })
  }
}

export interface EffectRowSummary {
  status: string
  attemptCount: number
}

export interface EffectRecoverySummary {
  afterStart: {
    starts: number
    notifications: readonly ReportExportNotification[]
    effectRows: EffectRowSummary[]
  }
  afterWorkerKilled: { effectRows: EffectRowSummary[] }
  freshHeartbeatCheck: {
    notifications: readonly ReportExportNotification[]
    effectRows: EffectRowSummary[]
  }
  staleHeartbeatCheck: {
    notifications: readonly ReportExportNotification[]
    effectRows: EffectRowSummary[]
  }
  laterCheck: {
    notifications: readonly ReportExportNotification[]
    starts: number
    effectRows: EffectRowSummary[]
  }
  temporaryStateRemoved: boolean
}

const childPath = fileURLToPath(new URL("./effect-recovery-child.ts", import.meta.url))
const sourceHooksPath = fileURLToPath(
  new URL("../../test/support/register-source-hooks.mjs", import.meta.url),
)

const helperHooksUrl = new URL("../../test/support/node-typescript-exec-argv.ts", import.meta.url)

// Published packages do not ship the test support hooks, so published examples
// fork their child without extra arguments.
const childExecArgv: () => string[] = existsSync(sourceHooksPath)
  ? (await import(helperHooksUrl.href)).nodeTypeScriptExecArgv
  : () => []

interface EffectWorkerHandle {
  child: ChildProcess
  started: Promise<void>
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

function isEffectStartedMessage(message: unknown): boolean {
  return (
    typeof message === "object" &&
    message !== null &&
    "event" in message &&
    message.event === "effect.started"
  )
}

function spawnEffectWorker(databasePath: string): EffectWorkerHandle {
  let stderr = ""
  const child = fork(childPath, [databasePath], {
    execArgv: childExecArgv(),
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  })
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      child.once("exit", (code, signal) => resolveExit({ code, signal }))
    },
  )
  const started = new Promise<void>((resolveStarted, reject) => {
    const onMessage = (message: unknown) => {
      if (!isEffectStartedMessage(message)) return
      child.off("message", onMessage)
      resolveStarted()
    }
    child.on("message", onMessage)
    child.once("error", reject)
    child.once("exit", (code, signal) => {
      child.off("message", onMessage)
      reject(
        new Error(
          `effect worker exited before starting the effect (code ${code}, signal ${signal})\n${stderr}`,
        ),
      )
    })
  })
  return { child, started, exited }
}

async function effectRows(runtime: SolidObjectsRuntime): Promise<EffectRowSummary[]> {
  return runtime.settings.database.connection(async (connection) => {
    const rows = await connection.all<{ status: string; attempt_count: number }>(
      `SELECT status, attempt_count FROM ${runtime.repository.table("effects")} ORDER BY id`,
    )
    return rows.map((row) => ({ status: row.status, attemptCount: Number(row.attempt_count) }))
  })
}

function notificationsView(
  snapshot: ActorSnapshot<ReportExport>,
): readonly ReportExportNotification[] {
  return snapshot.notifications.map((notification): ReportExportNotification => {
    switch (notification.kind) {
      case "recovery":
        return {
          kind: "recovery",
          outcome: notification.outcome,
          arguments: { revision: notification.arguments.revision },
        }
      case "status":
        return { kind: "status", outcome: notification.outcome }
      case "success":
        return {
          kind: "success",
          outcome: notification.outcome,
          result: JSON.parse(JSON.stringify(notification.result)) as JsonValue,
        }
    }
  })
}

export async function proveEffectRecovery(): Promise<EffectRecoverySummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-effect-recovery-"))
  const databasePath = join(directory, "state.sqlite3")
  const runtime = configure({
    database: sqlite({ path: databasePath }),
    // Local demo only: these callbacks allow every call, so replace them before
    // the app accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })

  let worker: EffectWorkerHandle | undefined
  let summary: Omit<EffectRecoverySummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const report = ReportExport.ref("report")

    // 1. The actor emits an effect. Nothing has claimed it yet.
    await report.start()
    const afterStartSnapshot = await report.snapshot()
    const afterStartRows = await effectRows(runtime)
    assert.equal(afterStartSnapshot.starts, 1)
    assert.deepEqual(afterStartSnapshot.notifications, [])
    assert.deepEqual(afterStartRows, [{ status: "pending", attemptCount: 0 }])

    // 2. A child effect worker claims the effect and starts the handler, then is
    // killed with SIGKILL before the handler finishes. The effect row stays
    // processing and still points at the dead worker's process row.
    worker = spawnEffectWorker(databasePath)
    await worker.started
    worker.child.kill("SIGKILL")
    const exit = await worker.exited
    assert.equal(exit.signal, "SIGKILL")
    const afterKillRows = await effectRows(runtime)
    assert.deepEqual(afterKillRows, [{ status: "processing", attemptCount: 1 }])

    // 3. The dead worker's heartbeat is still fresh, so requestEffectRecovery
    // defers retirement and reports "deferred" through onStatus.
    await report.check()
    const freshHeartbeatSnapshot = await report.snapshot()
    const freshHeartbeatRows = await effectRows(runtime)
    assert.deepEqual(freshHeartbeatSnapshot.notifications, [
      { kind: "status", outcome: EffectRecoveryOutcome.Deferred },
    ])
    assert.deepEqual(freshHeartbeatRows, [{ status: "processing", attemptCount: 1 }])

    // 4. Age the dead worker's heartbeat through the runtime database, standing
    // in for waiting out processAliveThresholdMilliseconds. The next check
    // retires the effect through onRecovery and reports "retired" through
    // onStatus in the same turn.
    // Retirement fences library state at the effect row; it does not cancel
    // external work. External actions still need their own idempotency keys.
    await runtime.settings.database.connection((connection) =>
      connection.run(
        `UPDATE ${runtime.repository.table("processes")} SET heartbeat_at_ms = 0 WHERE kind = 'effect_worker'`,
      ),
    )
    await report.check()
    const staleHeartbeatSnapshot = await report.snapshot()
    const staleHeartbeatRows = await effectRows(runtime)
    assert.deepEqual(staleHeartbeatSnapshot.notifications, [
      { kind: "status", outcome: EffectRecoveryOutcome.Deferred },
      {
        kind: "recovery",
        outcome: EffectRecoveryOutcome.Retired,
        arguments: { revision: 1 },
      },
      { kind: "status", outcome: EffectRecoveryOutcome.Retired },
    ])
    assert.deepEqual(staleHeartbeatRows, [{ status: "completed", attemptCount: 1 }])

    // 5. A later check does not emit onRecovery again and reports
    // "alreadyRetired" through onStatus.
    await report.check()
    const laterSnapshot = await report.snapshot()
    const laterRows = await effectRows(runtime)
    assert.deepEqual(laterSnapshot.notifications, [
      { kind: "status", outcome: EffectRecoveryOutcome.Deferred },
      {
        kind: "recovery",
        outcome: EffectRecoveryOutcome.Retired,
        arguments: { revision: 1 },
      },
      { kind: "status", outcome: EffectRecoveryOutcome.Retired },
      { kind: "status", outcome: EffectRecoveryOutcome.AlreadyRetired },
    ])
    assert.equal(laterSnapshot.starts, 1)
    assert.deepEqual(laterRows, [{ status: "completed", attemptCount: 1 }])

    summary = {
      afterStart: {
        starts: afterStartSnapshot.starts,
        notifications: notificationsView(afterStartSnapshot),
        effectRows: afterStartRows,
      },
      afterWorkerKilled: { effectRows: afterKillRows },
      freshHeartbeatCheck: {
        notifications: notificationsView(freshHeartbeatSnapshot),
        effectRows: freshHeartbeatRows,
      },
      staleHeartbeatCheck: {
        notifications: notificationsView(staleHeartbeatSnapshot),
        effectRows: staleHeartbeatRows,
      },
      laterCheck: {
        notifications: notificationsView(laterSnapshot),
        starts: laterSnapshot.starts,
        effectRows: laterRows,
      },
    }
  } finally {
    worker?.child.kill("SIGKILL")
    await worker?.exited
    await runtime.close()
    await rm(directory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  return { ...summary, temporaryStateRemoved: true }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveEffectRecovery()
  console.log(JSON.stringify(summary, null, 2))
}
