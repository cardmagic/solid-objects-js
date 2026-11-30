import { expect } from "vitest"
import { Actor } from "../../src/actor.js"
import type { SolidObjectsRuntime } from "../../src/runtime.js"

export class SettledErrorsActor extends Actor {
  static override readonly actorType = "SettledErrorsActor"

  count = 0

  retryThenSucceed(): number {
    if (this.currentMessage!.attempt < 2) throw new Error("transient failure")
    this.count += 1
    return this.count
  }

  retryThenReject(): void {
    if (this.currentMessage!.attempt < 2) throw new Error("transient failure")
    this.reject("refused", { message: "not allowed" })
  }

  alwaysFail(): void {
    throw new Error("permanent failure")
  }
}

export function registerSettledErrors(runtime: SolidObjectsRuntime): void {
  runtime.register(SettledErrorsActor)
}

// Requires maxAttempts: 2, a zero retry delay, and authorizers that allow every call.
export async function verifySettledErrors(runtime: SolidObjectsRuntime): Promise<void> {
  const actor = runtime.ref(SettledErrorsActor, "settled-errors")
  const completed = await actor.send.retryThenSucceed()
  const rejected = await actor.send.retryThenReject()
  const dead = await runtime.ref(SettledErrorsActor, "settled-errors-dead").send.alwaysFail()
  await runtime.testing.drain({ roles: ["actors"] })

  await expectSettled()
  await expect(storedErrors()).resolves.toEqual([null, null])

  const staleError = JSON.stringify({ name: "Error", message: "stale" })
  await runtime.settings.database.transaction((connection) =>
    connection.run(
      `UPDATE ${runtime.repository.table("messages")} SET error = ? WHERE id IN (?, ?)`,
      [staleError, completed.id, rejected.id],
    ),
  )
  await expect(storedErrors()).resolves.toEqual([staleError, staleError])

  await expectSettled()

  async function expectSettled(): Promise<void> {
    await expect(completed.outcome()).resolves.toEqual({
      status: "completed",
      result: 1,
      error: undefined,
      rejection: undefined,
      attempts: 2,
    })
    await expect(rejected.outcome()).resolves.toMatchObject({
      status: "rejected",
      error: undefined,
      rejection: { code: "refused", message: "not allowed" },
      attempts: 2,
    })
    await expect(dead.outcome()).resolves.toMatchObject({
      status: "dead",
      error: { name: "Error", message: "permanent failure" },
      attempts: 2,
    })

    const outcomes = await runtime.reconciliation.outcomesFor({
      messageIds: [completed.id, rejected.id, dead.id],
    })
    expect(outcomes[completed.id]).toMatchObject({
      status: "completed",
      error: undefined,
      attempts: 2,
    })
    expect(outcomes[rejected.id]).toMatchObject({
      status: "rejected",
      error: undefined,
      rejection: { code: "refused", message: "not allowed" },
      attempts: 2,
    })
    expect(outcomes[dead.id]).toMatchObject({
      status: "dead",
      error: { name: "Error", message: "permanent failure" },
      attempts: 2,
    })
  }

  async function storedErrors(): Promise<(string | null)[]> {
    const rows = await runtime.settings.database.connection((connection) =>
      connection.all<{ error: string | null }>(
        `SELECT error FROM ${runtime.repository.table("messages")} WHERE id IN (?, ?)`,
        [completed.id, rejected.id],
      ),
    )
    return rows.map(({ error }) => error)
  }
}
