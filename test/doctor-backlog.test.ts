import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class BacklogEffectActor extends Actor {
  static override readonly actorType = "DoctorBacklogEffectActor"

  place(): void {
    this.emit("explode", { arguments: { order: "secret-order" } })
  }
}

class BacklogMessageActor extends Actor {
  static override readonly actorType = "DoctorBacklogMessageActor"

  fail(): void {
    throw new Error("secret-message-failure")
  }
}

class BacklogBroadcastActor extends Actor {
  static override readonly actorType = "DoctorBacklogBroadcastActor"

  count = 0

  touch(): void {
    this.count += 1
  }

  override observables(): { count: number } {
    return { count: this.count }
  }
}

class BacklogReminderActor extends Actor {
  static override readonly actorType = "DoctorBacklogReminderActor"

  arm({ at }: { at: string }): void {
    this.schedule({ at: new Date(at) }).increment()
  }

  increment(): void {}
}

let runtime: SolidObjectsRuntime | undefined
let deliverBroadcast: () => void = () => {}

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
  deliverBroadcast = () => {}
})

describe("doctor backlog check", () => {
  it("passes with zero counts on a fresh runtime", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    const report = await runtime.doctor.run({ roundTrip: "skip" })

    expect(report.healthy).toBe(true)
    expect(check(report, "backlog")).toEqual({
      name: "backlog",
      status: "pass",
      message: "no dead letters, paused reminders, or running redrives",
      details: {
        deadLetters: 0,
        deadEffects: 0,
        deadBroadcasts: 0,
        pausedReminders: 0,
        runningRedrives: 0,
      },
    })
  })

  it("warns with dead letter, effect, and broadcast counts and nothing else", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadMessage(runtime)
    await createDeadEffects(runtime, 2)
    await createDeadBroadcast(runtime)

    const report = await runtime.doctor.run({ roundTrip: "skip" })

    expect(report.healthy).toBe(true)
    const backlog = check(report, "backlog")
    expect(backlog).toMatchObject({
      status: "warn",
      message: "backlog: 1 dead letter, 2 dead effects, 1 dead broadcast",
      details: {
        deadLetters: 1,
        deadEffects: 2,
        deadBroadcasts: 1,
        pausedReminders: 0,
        runningRedrives: 0,
      },
    })
    expect(Object.keys(backlog.details ?? {}).sort()).toEqual([
      "deadBroadcasts",
      "deadEffects",
      "deadLetters",
      "pausedReminders",
      "runningRedrives",
    ])
    for (const value of Object.values(backlog.details ?? {})) {
      expect(typeof value).toBe("number")
    }
    const serialized = JSON.stringify(backlog.details)
    expect(serialized).not.toContain("secret-order")
    expect(serialized).not.toContain("secret-effect-failure")
    expect(serialized).not.toContain("secret-message-failure")

    const output: string[] = []
    const exitCode = await runCli(["doctor", "--skip-round-trip"], {
      loadRuntime: async () => runtime!,
      write: (value) => output.push(value),
      closeRuntime: false,
    })
    expect(exitCode).toBe(0)
    const printed = JSON.parse(output.join("")) as Awaited<
      ReturnType<SolidObjectsRuntime["doctor"]["run"]>
    >
    expect(printed.healthy).toBe(true)
    expect(printed.checks.find(({ name }) => name === "backlog")).toMatchObject({
      status: "warn",
      details: backlog.details,
    })
  })

  it("warns with the paused reminder count", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await pauseReminder(runtime, "paused")

    const report = await runtime.doctor.run({ roundTrip: "skip" })

    expect(report.healthy).toBe(true)
    expect(check(report, "backlog")).toMatchObject({
      status: "warn",
      message: "backlog: 1 paused reminder",
      details: {
        deadLetters: 0,
        deadEffects: 0,
        deadBroadcasts: 0,
        pausedReminders: 1,
        runningRedrives: 0,
      },
    })
  })

  it("warns with the running redrive count", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadEffects(runtime, 1)
    await runtime.redrives.start({
      kind: "effect",
      filters: { actorType: null, failedAfter: null, limit: null },
    })

    const report = await runtime.doctor.run({ roundTrip: "skip" })

    expect(report.healthy).toBe(true)
    expect(check(report, "backlog")).toMatchObject({
      status: "warn",
      message: "backlog: 1 dead effect, 1 running redrive",
      details: {
        deadLetters: 0,
        deadEffects: 1,
        deadBroadcasts: 0,
        pausedReminders: 0,
        runningRedrives: 1,
      },
    })
  })

  it("skips the backlog check when the schema check fails", async () => {
    runtime = configuredRuntime()

    const report = await runtime.doctor.run({ roundTrip: "skip" })

    expect(report.healthy).toBe(false)
    expect(check(report, "backlog")).toEqual({
      name: "backlog",
      status: "skip",
      message: "schema check failed",
    })
  })

  it("includes the backlog check in solid-objects doctor output", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const output: string[] = []

    const exitCode = await runCli(["doctor", "--skip-round-trip"], {
      loadRuntime: async () => runtime!,
      write: (value) => output.push(value),
      closeRuntime: false,
    })

    expect(exitCode).toBe(0)
    const report = JSON.parse(output.join("")) as Awaited<
      ReturnType<SolidObjectsRuntime["doctor"]["run"]>
    >
    expect(report.healthy).toBe(true)
    expect(report.checks.find(({ name }) => name === "backlog")).toEqual({
      name: "backlog",
      status: "pass",
      message: "no dead letters, paused reminders, or running redrives",
      details: {
        deadLetters: 0,
        deadEffects: 0,
        deadBroadcasts: 0,
        pausedReminders: 0,
        runningRedrives: 0,
      },
    })
  })
})

function check(report: Awaited<ReturnType<SolidObjectsRuntime["doctor"]["run"]>>, name: string) {
  const result = report.checks.find((candidate) => candidate.name === name)
  if (!result) throw new Error(`missing doctor check ${name}`)
  return result
}

async function pauseReminder(started: SolidObjectsRuntime, actorId: string): Promise<string> {
  await BacklogReminderActor.ref(actorId).arm({ at: new Date(Date.now() - 1_000).toISOString() })
  await started.settings.database.connection((connection) =>
    connection.run(`UPDATE ${started.repository.table("reminders")} SET message_operation = ?`, [
      "removedOperation",
    ]),
  )
  expect(await started.reminderScheduler().runOnce()).toBe(1)
  const paused = await started.reminders.all({
    actorType: BacklogReminderActor.actorType,
    status: "paused",
    authorizationContext: "operator",
  })
  const reminder = paused.items.find((item) => item.actorId === actorId)
  if (!reminder) throw new Error("paused reminder was not recorded")
  return reminder.id
}

async function createDeadEffects(
  currentRuntime: SolidObjectsRuntime,
  count: number,
): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await currentRuntime.ref(BacklogEffectActor, `order-${index}`).send.place()
  }
  await currentRuntime.worker().runUntilIdle()
  await currentRuntime.effectWorker().runUntilIdle()
  expect(await currentRuntime.deadLetters.effects.all()).toHaveLength(count)
}

async function createDeadBroadcast(currentRuntime: SolidObjectsRuntime): Promise<void> {
  deliverBroadcast = () => {
    throw new Error("transport down")
  }
  await currentRuntime.ref(BacklogBroadcastActor, "one").send.touch()
  await currentRuntime.worker().runUntilIdle()
  await currentRuntime.broadcastWorker().runUntilIdle()
  expect(await currentRuntime.deadLetters.broadcasts.all()).toHaveLength(1)
}

async function createDeadMessage(currentRuntime: SolidObjectsRuntime): Promise<void> {
  await currentRuntime.ref(BacklogMessageActor, "one").send.fail()
  await currentRuntime.worker().runUntilIdle()
  expect(await currentRuntime.deadLetters.all()).toHaveLength(1)
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    authorizeSubscription: () => false,
    maxAttempts: 1,
    retryDelayMilliseconds: () => 0,
    broadcast: async () => deliverBroadcast(),
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  })
  runtime.register(BacklogEffectActor)
  runtime.register(BacklogMessageActor)
  runtime.register(BacklogBroadcastActor)
  runtime.register(BacklogReminderActor)
  runtime.registerEffect("explode", () => {
    throw new Error("secret-effect-failure")
  })
  return runtime
}
