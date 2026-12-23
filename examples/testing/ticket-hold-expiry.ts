import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Actor, configure } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

const HOLD_MILLISECONDS = 10 * 60 * 1000
const EARLY_REMINDER_MILLISECONDS = 9 * 60 * 1000
const LATE_REMINDER_MILLISECONDS = 11 * 60 * 1000

export class TicketSale extends Actor {
  static override readonly actorType = "TicketSale"

  available = 1
  holds: Record<string, number> = {}

  hold({ buyer }: { buyer: string }): { held: boolean; available: number } {
    if (this.available === 0 || Object.hasOwn(this.holds, buyer)) {
      return { held: false, available: this.available }
    }

    this.available -= 1
    this.holds = { ...this.holds, [buyer]: Date.now() }
    this.schedule({ at: new Date(Date.now() + HOLD_MILLISECONDS), key: buyer }).expire({ buyer })
    return { held: true, available: this.available }
  }

  expire({ buyer }: { buyer: string }): number {
    if (!Object.hasOwn(this.holds, buyer)) return this.available

    const remainingHolds = { ...this.holds }
    delete remainingHolds[buyer]
    this.holds = remainingHolds
    this.available += 1
    return this.available
  }
}

export interface TicketHoldExpirySummary {
  firstHold: { held: boolean; available: number }
  secondHold: { held: boolean; available: number }
  drainedBeforeDue: number
  remindersDueBeforeDeadline: number
  remindersDueAfterDeadline: number
  actorTurnsAfterExpiry: number
  availableAfterExpiry: number
  holdsAfterExpiry: Record<string, number>
  reholdAfterExpiry: { held: boolean; available: number }
  availableAfterReset: number
  temporaryStateRemoved: boolean
}

export async function proveTicketHoldExpiry(): Promise<TicketHoldExpirySummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-ticket-hold-expiry-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    // Local demo only: these callbacks allow every call, so replace them before the app
    // accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
  })

  let summary: Omit<TicketHoldExpirySummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const sale = TicketSale.ref("event-42")

    const firstHold = await sale.hold({ buyer: "ann" })
    assert.deepEqual(firstHold, { held: true, available: 0 })

    const secondHold = await sale.hold({ buyer: "bob" })
    assert.deepEqual(secondHold, { held: false, available: 0 })

    const drainedBeforeDue = await runtime.testing.drain()
    assert.equal(drainedBeforeDue, 0)

    const heldAt = Date.now()
    const remindersDueBeforeDeadline = await runtime.testing.runDueReminders({
      now: new Date(heldAt + EARLY_REMINDER_MILLISECONDS),
    })
    assert.equal(remindersDueBeforeDeadline, 0)

    const remindersDueAfterDeadline = await runtime.testing.runDueReminders({
      now: new Date(heldAt + LATE_REMINDER_MILLISECONDS),
    })
    assert.equal(remindersDueAfterDeadline, 1)

    const actorTurnsAfterExpiry = await runtime.testing.drain({ roles: ["actors"] })
    assert.equal(actorTurnsAfterExpiry, 1)

    const availableAfterExpiry = await sale.available
    assert.equal(availableAfterExpiry, 1)
    const holdsAfterExpiry = await sale.holds
    assert.deepEqual(holdsAfterExpiry, {})

    const reholdAfterExpiry = await sale.hold({ buyer: "bob" })
    assert.deepEqual(reholdAfterExpiry, { held: true, available: 0 })

    await runtime.testing.reset()
    const availableAfterReset = await sale.available
    assert.equal(availableAfterReset, 1)

    summary = {
      firstHold,
      secondHold,
      drainedBeforeDue,
      remindersDueBeforeDeadline,
      remindersDueAfterDeadline,
      actorTurnsAfterExpiry,
      availableAfterExpiry,
      holdsAfterExpiry,
      reholdAfterExpiry,
      availableAfterReset,
    }
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  return { ...summary, temporaryStateRemoved: true }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveTicketHoldExpiry()
  console.log(JSON.stringify(summary, null, 2))
}
