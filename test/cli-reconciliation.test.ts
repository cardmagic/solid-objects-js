import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  add(): void {
    this.count += 1
  }

  boom(): void {
    throw new Error("boom")
  }
}

class OtherActor extends Actor {
  static override readonly actorType = "Other"

  count = 0

  add(): void {
    this.count += 1
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("solid-objects reconciliation", () => {
  it("prints the active page with the CLI authorization context", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        authorizations.push({
          action: input.action,
          resource: input.resource,
          authorizationContext: input.authorizationContext,
        })
        return true
      },
    })
    await runtime.install()
    await seed()
    const expected = await runtime.reconciliation.active({
      authorizationContext: { source: "cli" },
    })
    authorizations.splice(0)

    const { exitCode, text } = await run(["reconciliation", "active"])

    expect(exitCode).toBe(0)
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(expected)))
    expect(actorIds(JSON.parse(text))).toEqual(["a", "b", "c"])
    expect(authorizations).toEqual([
      {
        action: "active",
        resource: "instances",
        authorizationContext: { source: "cli" },
      },
    ])
  })

  it("prints the paused page with the CLI authorization context", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        authorizations.push({
          action: input.action,
          resource: input.resource,
          authorizationContext: input.authorizationContext,
        })
        return true
      },
    })
    await runtime.install()
    await seed()
    await runtime.administration.pause({
      actorType: "Counter",
      actorId: "b",
      authorizationContext: { source: "cli" },
    })
    const expected = await runtime.reconciliation.paused({
      authorizationContext: { source: "cli" },
    })
    authorizations.splice(0)

    const { exitCode, text } = await run(["reconciliation", "paused"])

    expect(exitCode).toBe(0)
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(expected)))
    expect(actorIds(JSON.parse(text))).toEqual(["b"])
    expect(JSON.parse(text).items[0]).toMatchObject({ actorId: "b", status: "paused" })
    expect(authorizations).toEqual([
      {
        action: "paused",
        resource: "instances",
        authorizationContext: { source: "cli" },
      },
    ])
  })

  it("prints quiet instances without pending work", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seed()
    const expected = await runtime.reconciliation.withoutPendingWork({
      authorizationContext: { source: "cli" },
      quietForMilliseconds: 0,
    })

    const { exitCode, text } = await run(["reconciliation", "quiet", "--quiet-for-ms", "0"])

    expect(exitCode).toBe(0)
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(expected)))
    expect(actorIds(JSON.parse(text))).toEqual(["a", "c"])
  })

  it("prints orphaned instances for the given owner IDs", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seed()
    for (const [ownerIds, expectedActorIds] of [
      [["a"], ["b", "c"]],
      [["a", "b"], ["c"]],
      [[], ["a", "b", "c"]],
    ] as const) {
      const expected = await runtime.reconciliation.orphaned({
        authorizationContext: { source: "cli" },
        actorType: "Counter",
        ownerIds,
      })

      const { exitCode, text } = await run(["reconciliation", "orphaned", "Counter", ...ownerIds])

      expect(exitCode).toBe(0)
      expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(expected)))
      expect(actorIds(JSON.parse(text))).toEqual(expectedActorIds)
    }
  })

  it("honors --actor-type", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seed()
    await OtherActor.ref("other").add()
    const expected = await runtime.reconciliation.active({
      authorizationContext: { source: "cli" },
      actorType: "Counter",
    })

    const { exitCode, text } = await run(["reconciliation", "active", "--actor-type", "Counter"])

    expect(exitCode).toBe(0)
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(expected)))
    expect(actorIds(JSON.parse(text))).toEqual(["a", "b", "c"])

    const empty = await run(["reconciliation", "active", "--actor-type", "Nope"])
    expect(JSON.parse(empty.text)).toEqual({ items: [], nextCursor: null })

    const expectedQuiet = await runtime.reconciliation.withoutPendingWork({
      authorizationContext: { source: "cli" },
      actorType: "Counter",
      quietForMilliseconds: 0,
    })
    const quiet = await run([
      "reconciliation",
      "quiet",
      "--quiet-for-ms",
      "0",
      "--actor-type",
      "Counter",
    ])
    expect(JSON.parse(quiet.text)).toEqual(JSON.parse(JSON.stringify(expectedQuiet)))
    expect(actorIds(JSON.parse(quiet.text))).toEqual(["a", "c"])
  })

  it("honors --actor-type, --limit, and --cursor for paused instances", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seed()
    await OtherActor.ref("other").add()
    for (const [actorType, actorId] of [
      ["Counter", "a"],
      ["Counter", "b"],
      ["Counter", "c"],
      ["Other", "other"],
    ] as const) {
      await runtime.administration.pause({
        actorType,
        actorId,
        authorizationContext: { source: "cli" },
      })
    }

    const expectedAll = await runtime.reconciliation.paused({
      authorizationContext: { source: "cli" },
    })
    const all = await run(["reconciliation", "paused"])

    expect(all.exitCode).toBe(0)
    expect(JSON.parse(all.text)).toEqual(JSON.parse(JSON.stringify(expectedAll)))
    expect(actorIds(JSON.parse(all.text))).toEqual(["a", "b", "c", "other"])

    const expectedFirst = await runtime.reconciliation.paused({
      authorizationContext: { source: "cli" },
      actorType: "Counter",
      limit: 1,
    })
    const first = await run(["reconciliation", "paused", "--actor-type", "Counter", "--limit", "1"])

    expect(JSON.parse(first.text)).toEqual(JSON.parse(JSON.stringify(expectedFirst)))
    const firstPage = JSON.parse(first.text)
    expect(firstPage.items).toHaveLength(1)
    expect(firstPage.items[0].actorType).toBe("Counter")
    expect(firstPage.nextCursor).toEqual(expect.any(String))

    const second = await run([
      "reconciliation",
      "paused",
      "--actor-type",
      "Counter",
      "--limit",
      "1",
      "--cursor",
      firstPage.nextCursor,
    ])

    expect(second.exitCode).toBe(0)
    const secondPage = JSON.parse(second.text)
    expect(secondPage.items).toHaveLength(1)
    expect(secondPage.items[0].actorType).toBe("Counter")
    expect(secondPage.items[0].id).not.toBe(firstPage.items[0].id)
  })

  it("honors --limit and --cursor", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seed()
    const expectedFirst = await runtime.reconciliation.active({
      authorizationContext: { source: "cli" },
      limit: 1,
    })

    const first = await run(["reconciliation", "active", "--limit", "1"])

    expect(first.exitCode).toBe(0)
    expect(JSON.parse(first.text)).toEqual(JSON.parse(JSON.stringify(expectedFirst)))
    const firstPage = JSON.parse(first.text)
    expect(firstPage.items).toHaveLength(1)
    expect(firstPage.nextCursor).toEqual(expect.any(String))

    const inline = await run(["reconciliation", "active", "--limit=1"])
    expect(JSON.parse(inline.text)).toEqual(firstPage)

    const expectedSecond = await runtime.reconciliation.active({
      authorizationContext: { source: "cli" },
      cursor: firstPage.nextCursor,
      limit: 1,
    })
    const second = await run([
      "reconciliation",
      "active",
      "--limit",
      "1",
      "--cursor",
      firstPage.nextCursor,
    ])

    expect(second.exitCode).toBe(0)
    expect(JSON.parse(second.text)).toEqual(JSON.parse(JSON.stringify(expectedSecond)))
    const secondPage = JSON.parse(second.text)
    expect(secondPage.items).toHaveLength(1)
    expect(secondPage.items[0].id).not.toBe(firstPage.items[0].id)

    const expectedQuietFirst = await runtime.reconciliation.withoutPendingWork({
      authorizationContext: { source: "cli" },
      limit: 1,
      quietForMilliseconds: 0,
    })
    const quietFirst = await run(["reconciliation", "quiet", "--quiet-for-ms", "0", "--limit", "1"])
    expect(JSON.parse(quietFirst.text)).toEqual(JSON.parse(JSON.stringify(expectedQuietFirst)))
    const quietFirstPage = JSON.parse(quietFirst.text)
    expect(quietFirstPage.items).toHaveLength(1)
    expect(quietFirstPage.nextCursor).toEqual(expect.any(String))

    const expectedQuietSecond = await runtime.reconciliation.withoutPendingWork({
      authorizationContext: { source: "cli" },
      cursor: quietFirstPage.nextCursor,
      limit: 1,
      quietForMilliseconds: 0,
    })
    const quietSecond = await run([
      "reconciliation",
      "quiet",
      "--quiet-for-ms",
      "0",
      "--cursor",
      quietFirstPage.nextCursor,
      "--limit",
      "1",
    ])
    expect(JSON.parse(quietSecond.text)).toEqual(JSON.parse(JSON.stringify(expectedQuietSecond)))
    const quietSecondPage = JSON.parse(quietSecond.text)
    expect(quietSecondPage.items).toHaveLength(1)
    expect(quietSecondPage.items[0].id).not.toBe(quietFirstPage.items[0].id)

    const expectedOrphanedFirst = await runtime.reconciliation.orphaned({
      authorizationContext: { source: "cli" },
      actorType: "Counter",
      limit: 1,
      ownerIds: ["a"],
    })
    const orphanedFirst = await run(["reconciliation", "orphaned", "Counter", "a", "--limit", "1"])
    expect(JSON.parse(orphanedFirst.text)).toEqual(
      JSON.parse(JSON.stringify(expectedOrphanedFirst)),
    )
    const orphanedFirstPage = JSON.parse(orphanedFirst.text)
    expect(orphanedFirstPage.items).toHaveLength(1)
    expect(orphanedFirstPage.nextCursor).toEqual(expect.any(String))

    const expectedOrphanedSecond = await runtime.reconciliation.orphaned({
      authorizationContext: { source: "cli" },
      actorType: "Counter",
      cursor: orphanedFirstPage.nextCursor,
      limit: 1,
      ownerIds: ["a"],
    })
    const orphanedSecond = await run([
      "reconciliation",
      "orphaned",
      "Counter",
      "a",
      "--limit",
      "1",
      "--cursor",
      orphanedFirstPage.nextCursor,
    ])
    expect(JSON.parse(orphanedSecond.text)).toEqual(
      JSON.parse(JSON.stringify(expectedOrphanedSecond)),
    )
    const orphanedSecondPage = JSON.parse(orphanedSecond.text)
    expect(orphanedSecondPage.items).toHaveLength(1)
    expect(orphanedSecondPage.items[0].id).not.toBe(orphanedFirstPage.items[0].id)
  })

  it("lets runtime errors propagate", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seed()

    await expect(run(["reconciliation", "active", "--limit", "0"])).rejects.toThrow(TypeError)
    await expect(run(["reconciliation", "active", "--limit", "0"])).rejects.toThrow(
      "reconciliation limit must be an integer between 1 and 1000",
    )
    await expect(run(["reconciliation", "quiet"])).rejects.toThrow(
      "quietForMilliseconds must be a non-negative number",
    )
  })

  it("rejects an unknown view", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seed()

    await expect(run(["reconciliation", "bogus"])).rejects.toThrow(TypeError)
    await expect(run(["reconciliation", "bogus"])).rejects.toThrow(
      "reconciliation view must be active, paused, quiet, orphaned, outcomes, or instances",
    )
    await expect(run(["reconciliation"])).rejects.toThrow(
      "reconciliation view must be active, paused, quiet, orphaned, outcomes, or instances",
    )
  })

  it("rejects unexpected options and positionals", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seed()

    await expect(run(["reconciliation", "active", "--status", "x"])).rejects.toThrow(
      "reconciliation does not accept --status",
    )
    await expect(run(["reconciliation", "active", "extra"])).rejects.toThrow(
      "reconciliation active does not accept positional arguments",
    )
    await expect(run(["reconciliation", "paused", "extra"])).rejects.toThrow(
      "reconciliation paused does not accept positional arguments",
    )
    await expect(run(["reconciliation", "quiet", "--quiet-for-ms", "0", "extra"])).rejects.toThrow(
      "reconciliation quiet does not accept positional arguments",
    )
    await expect(
      run(["reconciliation", "orphaned", "Counter", "--actor-type", "Counter"]),
    ).rejects.toThrow("reconciliation does not accept --actor-type")
  })

  it("requires an actor type for orphaned", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await seed()

    await expect(run(["reconciliation", "orphaned"])).rejects.toThrow(
      "reconciliation orphaned requires an actor type",
    )
  })

  it("requires administration authorization", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => false })
    await runtime.install()
    await seed()

    for (const args of [
      ["reconciliation", "active"],
      ["reconciliation", "paused"],
      ["reconciliation", "quiet", "--quiet-for-ms", "0"],
      ["reconciliation", "orphaned", "Counter"],
    ]) {
      await expect(run(args)).rejects.toMatchObject({ name: "Unauthorized" })
    }
  })

  it("lists reconciliation commands in help", async () => {
    const { exitCode, text } = await run(["help"])

    expect(exitCode).toBe(0)
    expect(text).toContain(
      "  reconciliation active [--actor-type TYPE] [--cursor CURSOR] [--limit N]",
    )
    expect(text).toContain(
      "  reconciliation paused [--actor-type TYPE] [--cursor CURSOR] [--limit N]",
    )
    expect(text).toContain(
      "  reconciliation quiet --quiet-for-ms MS [--actor-type TYPE] [--cursor CURSOR] [--limit N]",
    )
    expect(text).toContain(
      "  reconciliation orphaned ACTOR_TYPE [OWNER_ID ...] [--cursor CURSOR] [--limit N]",
    )
    expect(text.indexOf("reconciliation")).toBeLessThan(text.indexOf("prune messages"))
  })
})

async function seed(): Promise<void> {
  await Counter.ref("a").add()
  await Counter.ref("b").send.boom()
  await Counter.ref("c").add()
}

async function run(args: readonly string[]): Promise<{ exitCode: number; text: string }> {
  const output: string[] = []
  const exitCode = await runCli(args, {
    loadRuntime: async () => runtime!,
    write: (value) => output.push(value),
    closeRuntime: false,
  })
  return { exitCode, text: output.join("") }
}

function actorIds(page: { items: readonly { actorId: string }[] }): string[] {
  return page.items.map((item) => item.actorId).sort()
}

function configuredRuntime(
  overrides: {
    authorizeAdministration?: (input: {
      action: string
      resource: string
      authorizationContext: unknown
    }) => boolean
  } = {},
): SolidObjectsRuntime {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: ({ authorizationContext }) =>
      (authorizationContext as { source?: string } | undefined)?.source === "cli",
    ...overrides,
  })
  return runtime
}
