import { afterEach, describe, expect, it, vi } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import type { DatabaseConnection } from "../src/database/types.js"
import { sqlite } from "../src/database/sqlite.js"
import { SolidObjectsError, Unauthorized } from "../src/errors.js"
import { UnknownInstance } from "../src/index.js"
import type { InstanceRow } from "../src/records.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class PauseInstanceActor extends Actor {
  static override readonly actorType = "PauseInstanceActor"

  count = 0

  ping(): void {
    this.count += 1
  }
}

interface AuditRow {
  action: string
  kind: string
  subject_id: string | null
  filters: string | null
  actor: string | null
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("instance pause and resume", () => {
  it("runs the pause transaction at READ COMMITTED", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createInstance(runtime, "read-committed")
    const database = runtime.settings.database
    const originalTransaction = database.transaction.bind(database)
    const transactionOptions: unknown[] = []
    const transaction = vi
      .spyOn(database, "transaction")
      .mockImplementation((callback, options) => {
        transactionOptions.push(options)
        return originalTransaction(callback, options)
      })

    await runtime.administration.pause({
      actorType: PauseInstanceActor.actorType,
      actorId: "read-committed",
      authorizationContext: "operator",
    })

    expect(transactionOptions).toEqual([{ isolationLevel: "read_committed" }])
    transaction.mockRestore()
  })

  it("writes one instance.pause row and pauses the instance", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    const instanceId = await createInstance(runtime, "active")
    await stampUpdatedAt(runtime, "active")

    const paused = await runtime.administration.pause({
      actorType: PauseInstanceActor.actorType,
      actorId: "active",
      authorizationContext: "operator",
    })

    expect(paused).toEqual({
      actorType: PauseInstanceActor.actorType,
      actorId: "active",
      paused: true,
      changed: true,
    })
    const instance = await instanceFor(runtime, "active")
    expect(Number(instance?.paused)).toBe(1)
    expect(Number(instance?.updated_at_ms)).toBeGreaterThan(1)
    const events = await auditRows(runtime)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      action: "instance.pause",
      kind: "instance",
      subject_id: instanceId,
      filters: null,
      actor: "operator",
    })
  })

  it("writes one instance.resume row and wakes actors only when resumed", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createInstance(runtime, "wake-up")
    const wakeUp = vi.spyOn(runtime as unknown as { wakeUp(role: string): void }, "wakeUp")

    await runtime.administration.pause({
      actorType: PauseInstanceActor.actorType,
      actorId: "wake-up",
      authorizationContext: "operator",
    })
    expect(wakeUp).not.toHaveBeenCalled()
    await stampUpdatedAt(runtime, "wake-up")

    const resumed = await runtime.administration.resume({
      actorType: PauseInstanceActor.actorType,
      actorId: "wake-up",
      authorizationContext: "operator",
    })

    expect(resumed).toEqual({
      actorType: PauseInstanceActor.actorType,
      actorId: "wake-up",
      paused: false,
      changed: true,
    })
    expect(wakeUp.mock.calls).toEqual([["actors"]])
    const instance = await instanceFor(runtime, "wake-up")
    expect(Number(instance?.paused)).toBe(0)
    expect(Number(instance?.updated_at_ms)).toBeGreaterThan(1)
    expect((await auditRows(runtime)).map(({ action }) => action)).toEqual([
      "instance.pause",
      "instance.resume",
    ])

    await runtime.administration.resume({
      actorType: PauseInstanceActor.actorType,
      actorId: "wake-up",
      authorizationContext: "operator",
    })
    expect(wakeUp.mock.calls).toEqual([["actors"]])
  })

  it("treats a repeated pause or resume as a no-op without an audit row", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createInstance(runtime, "repeat")

    await runtime.administration.pause({
      actorType: PauseInstanceActor.actorType,
      actorId: "repeat",
      authorizationContext: "operator",
    })
    const pausedAt = Number((await instanceFor(runtime, "repeat"))?.updated_at_ms)
    const repeatedPause = await runtime.administration.pause({
      actorType: PauseInstanceActor.actorType,
      actorId: "repeat",
      authorizationContext: "operator",
    })

    expect(repeatedPause).toEqual({
      actorType: PauseInstanceActor.actorType,
      actorId: "repeat",
      paused: true,
      changed: false,
    })
    expect(Number((await instanceFor(runtime, "repeat"))?.updated_at_ms)).toBe(pausedAt)
    expect((await auditRows(runtime)).map(({ action }) => action)).toEqual(["instance.pause"])

    await runtime.administration.resume({
      actorType: PauseInstanceActor.actorType,
      actorId: "repeat",
      authorizationContext: "operator",
    })
    const resumedAt = Number((await instanceFor(runtime, "repeat"))?.updated_at_ms)
    const repeatedResume = await runtime.administration.resume({
      actorType: PauseInstanceActor.actorType,
      actorId: "repeat",
      authorizationContext: "operator",
    })

    expect(repeatedResume).toEqual({
      actorType: PauseInstanceActor.actorType,
      actorId: "repeat",
      paused: false,
      changed: false,
    })
    expect(Number((await instanceFor(runtime, "repeat"))?.updated_at_ms)).toBe(resumedAt)
    expect((await auditRows(runtime)).map(({ action }) => action)).toEqual([
      "instance.pause",
      "instance.resume",
    ])
  })

  it("records the configured administrationIdentity value", async () => {
    runtime = configuredRuntime({
      administrationIdentity: (context) => `user:${(context as { id: number }).id}`,
    })
    await runtime.install()
    await createInstance(runtime, "identity")

    await runtime.administration.pause({
      actorType: PauseInstanceActor.actorType,
      actorId: "identity",
      authorizationContext: { id: 42 },
    })

    expect((await auditRows(runtime))[0]).toMatchObject({ actor: "user:42" })
  })

  it("resolves administrationIdentity only for the change that writes the row", async () => {
    const contexts: unknown[] = []
    runtime = configuredRuntime({
      administrationIdentity: (context) => {
        contexts.push(context)
        return "operator"
      },
    })
    await runtime.install()
    await createInstance(runtime, "identity-scope")

    await runtime.administration.pause({
      actorType: PauseInstanceActor.actorType,
      actorId: "identity-scope",
      authorizationContext: "first",
    })
    await runtime.administration.pause({
      actorType: PauseInstanceActor.actorType,
      actorId: "identity-scope",
      authorizationContext: "repeat",
    })
    await runtime.administration.resume({
      actorType: PauseInstanceActor.actorType,
      actorId: "identity-scope",
      authorizationContext: "resume",
    })
    await runtime.administration.resume({
      actorType: PauseInstanceActor.actorType,
      actorId: "identity-scope",
      authorizationContext: "repeat-resume",
    })

    expect(contexts).toEqual(["first", "resume"])
    expect((await auditRows(runtime)).map(({ actor }) => actor)).toEqual(["operator", "operator"])
  })

  it("resolves administrationIdentity before the pause transaction opens", async () => {
    const transactionActive: (boolean | undefined)[] = []
    runtime = configuredRuntime({
      administrationIdentity: () => {
        transactionActive.push(runtime!.settings.database.transactionActive?.())
        return "operator"
      },
    })
    await runtime.install()
    await createInstance(runtime, "identity-outside-transaction")

    await runtime.administration.pause({
      actorType: PauseInstanceActor.actorType,
      actorId: "identity-outside-transaction",
      authorizationContext: "operator",
    })

    expect(transactionActive).toEqual([false])
    expect((await auditRows(runtime)).map(({ actor }) => actor)).toEqual(["operator"])
  })

  it("lets administrationIdentity read the database while pausing", async () => {
    runtime = configuredRuntime({
      administrationIdentity: async () => {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const read = runtime!.administrationEvents
            .all({ authorizationContext: "operator" })
            .then(() => "operator")
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("administrationIdentity waited for the pause")),
              3_000,
            )
          })
          return await Promise.race([read, timeout])
        } finally {
          clearTimeout(timer)
        }
      },
    })
    await runtime.install()
    await createInstance(runtime, "database-identity")

    await runtime.administration.pause({
      actorType: PauseInstanceActor.actorType,
      actorId: "database-identity",
      authorizationContext: "operator",
    })

    expect((await auditRows(runtime)).map(({ actor }) => actor)).toEqual(["operator"])
  })

  it("writes one row for two concurrent pauses", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createInstance(runtime, "concurrent")

    const paused = await Promise.all([
      runtime.administration.pause({
        actorType: PauseInstanceActor.actorType,
        actorId: "concurrent",
        authorizationContext: "operator",
      }),
      runtime.administration.pause({
        actorType: PauseInstanceActor.actorType,
        actorId: "concurrent",
        authorizationContext: "operator",
      }),
    ])

    expect(paused.map(({ paused: value }) => value)).toEqual([true, true])
    expect(paused.filter(({ changed }) => changed)).toHaveLength(1)
    expect((await auditRows(runtime)).map(({ action }) => action)).toEqual(["instance.pause"])
  })

  it("treats a lost update race as a no-op without an audit row", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createInstance(runtime, "optimistic")
    const stale = await instanceFor(runtime, "optimistic")
    await runtime.repository.setInstancePaused({
      actorType: PauseInstanceActor.actorType,
      actorId: "optimistic",
      paused: true,
    })
    const repository = runtime.repository as unknown as {
      findInstance(options: {
        connection: DatabaseConnection
        actorType: string
        actorId: string
      }): Promise<InstanceRow | undefined>
    }
    const original = repository.findInstance.bind(repository)
    let reads = 0
    const spy = vi.spyOn(repository, "findInstance").mockImplementation(async (options) => {
      reads += 1
      return reads === 1 ? stale! : await original(options)
    })
    let audits = 0

    const result = await runtime.repository.setInstancePaused({
      actorType: PauseInstanceActor.actorType,
      actorId: "optimistic",
      paused: true,
      audit: async () => {
        audits += 1
      },
    })

    spy.mockRestore()
    expect(result.changed).toBe(false)
    expect(Number(result.instance.paused)).toBe(1)
    expect(audits).toBe(0)
    expect(reads).toBe(2)
  })

  it("records the replacement instance id when the instance is destroyed and recreated", async () => {
    let identityReads = 0
    runtime = configuredRuntime({
      administrationIdentity: async () => {
        identityReads += 1
        if (identityReads === 1) {
          await PauseInstanceActor.ref("recreate").destroy()
          await PauseInstanceActor.ref("recreate").ping()
        }
        return "operator"
      },
    })
    await runtime.install()
    const originalId = await createInstance(runtime, "recreate")

    const paused = await runtime.administration.pause({
      actorType: PauseInstanceActor.actorType,
      actorId: "recreate",
      authorizationContext: "operator",
    })

    const replacement = await instanceFor(runtime, "recreate")
    expect(replacement).toBeDefined()
    expect(replacement!.id).not.toBe(originalId)
    expect(paused).toEqual({
      actorType: PauseInstanceActor.actorType,
      actorId: "recreate",
      paused: true,
      changed: true,
    })
    expect(Number(replacement!.paused)).toBe(1)
    const rows = await auditRows(runtime)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ action: "instance.pause", subject_id: replacement!.id })
  })

  it("rolls back a pause or resume when the instance state changes after the identity read", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createInstance(runtime, "pre-read-pause-race")
    await createInstance(runtime, "pre-read-resume-race")
    const active = await instanceFor(runtime, "pre-read-pause-race")
    const paused = await runtime.repository.setInstancePaused({
      actorType: PauseInstanceActor.actorType,
      actorId: "pre-read-resume-race",
      paused: true,
    })
    expect(Number(active?.paused)).toBe(0)
    expect(paused.changed).toBe(true)
    const findInstance = vi.spyOn(runtime.repository, "findInstanceByIdentity")

    findInstance.mockResolvedValueOnce({ ...active!, paused: 1 })
    await expect(
      runtime.administration.pause({
        actorType: PauseInstanceActor.actorType,
        actorId: "pre-read-pause-race",
        authorizationContext: "operator",
      }),
    ).rejects.toThrow("changed while pausing")
    expect(Number((await instanceFor(runtime, "pre-read-pause-race"))?.paused)).toBe(0)

    findInstance.mockResolvedValueOnce({ ...paused.instance, paused: 0 })
    await expect(
      runtime.administration.resume({
        actorType: PauseInstanceActor.actorType,
        actorId: "pre-read-resume-race",
        authorizationContext: "operator",
      }),
    ).rejects.toThrow("changed while resuming")
    findInstance.mockRestore()
    expect(Number((await instanceFor(runtime, "pre-read-resume-race"))?.paused)).toBe(1)
    expect(await auditRows(runtime)).toHaveLength(0)
  })

  it("writes no row for a refused caller and does not look up the instance", async () => {
    const calls: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        calls.push(input)
        return input.action !== "pause" && input.action !== "resume"
      },
    })
    await runtime.install()
    await createInstance(runtime, "refused-active")
    await createInstance(runtime, "refused-paused")
    await runtime.repository.setInstancePaused({
      actorType: PauseInstanceActor.actorType,
      actorId: "refused-paused",
      paused: true,
    })
    const findInstance = vi.spyOn(runtime.repository, "findInstanceByIdentity")
    findInstance.mockClear()

    await expect(
      runtime.administration.pause({
        actorType: PauseInstanceActor.actorType,
        actorId: "refused-active",
        authorizationContext: "denied",
      }),
    ).rejects.toBeInstanceOf(Unauthorized)
    await expect(
      runtime.administration.resume({
        actorType: PauseInstanceActor.actorType,
        actorId: "refused-paused",
        authorizationContext: "denied",
      }),
    ).rejects.toBeInstanceOf(Unauthorized)

    expect(findInstance).not.toHaveBeenCalled()
    findInstance.mockRestore()
    expect(calls).toEqual([
      {
        action: "pause",
        resource: "instances",
        resourceId: JSON.stringify([PauseInstanceActor.actorType, "refused-active"]),
        authorizationContext: "denied",
      },
      {
        action: "resume",
        resource: "instances",
        resourceId: JSON.stringify([PauseInstanceActor.actorType, "refused-paused"]),
        authorizationContext: "denied",
      },
    ])
    expect(Number((await instanceFor(runtime, "refused-active"))?.paused)).toBe(0)
    expect(Number((await instanceFor(runtime, "refused-paused"))?.paused)).toBe(1)
    expect(await auditRows(runtime)).toHaveLength(0)
  })

  it("rejects an unknown instance with UnknownInstance and does not consult administrationIdentity", async () => {
    runtime = configuredRuntime({
      administrationIdentity: () => {
        throw new Error("administrationIdentity must not run")
      },
    })
    await runtime.install()

    for (const action of ["pause", "resume"] as const) {
      const error = await rejectionOf(
        runtime.administration[action]({
          actorType: "MissingActor",
          actorId: "missing-1",
          authorizationContext: "operator",
        }),
      )
      expect(error).toBeInstanceOf(UnknownInstance)
      expect(error).toBeInstanceOf(SolidObjectsError)
      expect(error).toMatchObject({
        name: "UnknownInstance",
        message: "unknown instance MissingActor missing-1",
      })
    }
    expect(await auditRows(runtime)).toHaveLength(0)
  })

  it("rejects a destroyed instance with UnknownInstance without recreating it", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createInstance(runtime, "destroyed")
    await PauseInstanceActor.ref("destroyed").destroy()
    expect(await instanceFor(runtime, "destroyed")).toBeUndefined()

    for (const action of ["pause", "resume"] as const) {
      const error = await rejectionOf(
        runtime.administration[action]({
          actorType: PauseInstanceActor.actorType,
          actorId: "destroyed",
          authorizationContext: "operator",
        }),
      )
      expect(error).toBeInstanceOf(UnknownInstance)
      expect(error).toBeInstanceOf(SolidObjectsError)
      expect(error).toMatchObject({
        name: "UnknownInstance",
        message: `unknown instance ${PauseInstanceActor.actorType} destroyed`,
      })
    }
    expect(await instanceFor(runtime, "destroyed")).toBeUndefined()
    expect(await auditRows(runtime)).toHaveLength(0)
  })

  it("throws UnknownInstance from repository.setInstancePaused for an unknown instance", async () => {
    runtime = configuredRuntime()
    await runtime.install()

    const error = await rejectionOf(
      runtime.repository.setInstancePaused({
        actorType: "MissingActor",
        actorId: "missing-1",
        paused: true,
      }),
    )

    expect(error).toBeInstanceOf(UnknownInstance)
    expect(error).toBeInstanceOf(SolidObjectsError)
    expect(error).toMatchObject({
      name: "UnknownInstance",
      message: "unknown instance MissingActor missing-1",
    })
  })

  it("throws UnknownInstance when the instance disappears between the pause reads", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createInstance(runtime, "vanishing")
    const repository = runtime.repository as unknown as {
      findInstance(options: {
        connection: DatabaseConnection
        actorType: string
        actorId: string
      }): Promise<InstanceRow | undefined>
    }
    const original = repository.findInstance.bind(repository)
    let reads = 0
    const spy = vi.spyOn(repository, "findInstance").mockImplementation(async (options) => {
      reads += 1
      return reads === 1 ? await original(options) : undefined
    })

    const error = await rejectionOf(
      runtime.repository.setInstancePaused({
        actorType: PauseInstanceActor.actorType,
        actorId: "vanishing",
        paused: true,
      }),
    )

    spy.mockRestore()
    expect(error).toBeInstanceOf(UnknownInstance)
    expect(error).toBeInstanceOf(SolidObjectsError)
    expect(error).toMatchObject({
      name: "UnknownInstance",
      message: `unknown instance ${PauseInstanceActor.actorType} vanishing`,
    })
    expect(reads).toBe(2)
    expect(Number((await instanceFor(runtime, "vanishing"))?.paused)).toBe(0)
    expect(await auditRows(runtime)).toHaveLength(0)
  })

  it("rolls back the pause when the audit write fails", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createInstance(runtime, "rollback")

    await expect(
      runtime.repository.setInstancePaused({
        actorType: PauseInstanceActor.actorType,
        actorId: "rollback",
        paused: true,
        audit: async () => {
          throw new Error("audit write failed")
        },
      }),
    ).rejects.toThrow("audit write failed")

    expect(Number((await instanceFor(runtime, "rollback"))?.paused)).toBe(0)
    expect(await auditRows(runtime)).toHaveLength(0)
  })

  it("holds a message sent to a paused actor until it is resumed", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await PauseInstanceActor.ref("queued").ping()
    await runtime.administration.pause({
      actorType: PauseInstanceActor.actorType,
      actorId: "queued",
      authorizationContext: "operator",
    })
    const queued = await PauseInstanceActor.ref("queued").send.ping()

    expect(await runtime.testing.drain({ roles: ["actors"] })).toBe(0)
    await runtime.administration.resume({
      actorType: PauseInstanceActor.actorType,
      actorId: "queued",
      authorizationContext: "operator",
    })
    expect(await runtime.testing.drain({ roles: ["actors"] })).toBe(1)
    expect(await queued.status()).toBe("completed")
    expect(await PauseInstanceActor.ref("queued").count).toBe(2)
  })
})

async function createInstance(started: SolidObjectsRuntime, actorId: string): Promise<string> {
  await PauseInstanceActor.ref(actorId).ping()
  const instance = await instanceFor(started, actorId)
  expect(instance).toBeDefined()
  return instance!.id
}

async function instanceFor(
  started: SolidObjectsRuntime,
  actorId: string,
): Promise<Awaited<ReturnType<SolidObjectsRuntime["repository"]["findInstanceByIdentity"]>>> {
  return await started.repository.findInstanceByIdentity(PauseInstanceActor.actorType, actorId)
}

async function stampUpdatedAt(started: SolidObjectsRuntime, actorId: string): Promise<void> {
  await started.settings.database.connection((connection) =>
    connection.run(
      `UPDATE ${started.repository.table("instances")} SET updated_at_ms = 1
       WHERE actor_type = ? AND actor_id = ?`,
      [PauseInstanceActor.actorType, actorId],
    ),
  )
}

async function auditRows(active: SolidObjectsRuntime): Promise<AuditRow[]> {
  return await active.settings.database.connection((connection) =>
    connection.all<AuditRow>(
      `SELECT action, kind, subject_id, filters, actor FROM
       ${active.repository.table("administration_events")} ORDER BY id`,
    ),
  )
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  return undefined
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  return configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    ...overrides,
  })
}
