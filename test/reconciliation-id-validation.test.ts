import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

const INVALID_ELEMENT_MESSAGE = "must contain only non-empty string or number actor IDs"
const INVALID_LIST_MESSAGE = "must be an array of actor IDs"

class ReconciledActor extends Actor {
  static override readonly actorType = "ReconciledActor"

  status = "new"

  setStatus({ status }: { status: string }): void {
    this.status = status
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

async function start(): Promise<SolidObjectsRuntime> {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
  })
  runtime.register(ReconciledActor)
  await runtime.install()
  for (const actorId of ["1", "null", "undefined", "keep"]) {
    await ReconciledActor.ref(actorId).setStatus({ status: actorId })
  }
  return runtime
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error("expected the call to reject")
}

describe("reconciliation actor ID validation", () => {
  it.each([
    ["a null actor ID", [null]],
    ["an undefined actor ID", [undefined]],
    ["a valid and a null actor ID", ["keep", null]],
    ["an empty string actor ID", [""]],
    ["an object actor ID", [{}]],
  ] as const)("rejects %s in actorIds", async (_label, actorIds) => {
    const started = await start()

    for (const call of [
      () =>
        started.reconciliation.statesFor({
          actorType: ReconciledActor.actorType,
          actorIds: actorIds as never,
        }),
      () =>
        started.reconciliation.instancesFor({
          actorType: ReconciledActor.actorType,
          actorIds: actorIds as never,
        }),
    ]) {
      const error = await rejection(call())
      expect(error).toBeInstanceOf(TypeError)
      expect(error).toHaveProperty("message", `actorIds ${INVALID_ELEMENT_MESSAGE}`)
    }
  })

  it.each([
    ["a string", "keep"],
    ["null", null],
    ["undefined", undefined],
  ] as const)("rejects %s actorIds", async (_label, actorIds) => {
    const started = await start()

    for (const call of [
      () =>
        started.reconciliation.statesFor({
          actorType: ReconciledActor.actorType,
          actorIds: actorIds as never,
        }),
      () =>
        started.reconciliation.instancesFor({
          actorType: ReconciledActor.actorType,
          actorIds: actorIds as never,
        }),
    ]) {
      const error = await rejection(call())
      expect(error).toBeInstanceOf(TypeError)
      expect(error).toHaveProperty("message", `actorIds ${INVALID_LIST_MESSAGE}`)
    }
  })

  it.each([
    ["a null owner ID", [null]],
    ["an undefined owner ID", [undefined]],
    ["an empty string owner ID", [""]],
    ["a valid and a null owner ID", ["keep", null]],
    ["an object owner ID", [{}]],
  ] as const)("rejects %s in ownerIds", async (_label, ownerIds) => {
    const started = await start()

    const error = await rejection(
      started.reconciliation.orphaned({
        actorType: ReconciledActor.actorType,
        ownerIds: ownerIds as never,
      }),
    )
    expect(error).toBeInstanceOf(TypeError)
    expect(error).toHaveProperty("message", `ownerIds ${INVALID_ELEMENT_MESSAGE}`)
  })

  it.each([
    ["a string", "keep"],
    ["null", null],
    ["undefined", undefined],
  ] as const)("rejects %s ownerIds", async (_label, ownerIds) => {
    const started = await start()

    const error = await rejection(
      started.reconciliation.orphaned({
        actorType: ReconciledActor.actorType,
        ownerIds: ownerIds as never,
      }),
    )
    expect(error).toBeInstanceOf(TypeError)
    expect(error).toHaveProperty("message", `ownerIds ${INVALID_LIST_MESSAGE}`)
  })

  it("rejects sparse ID lists with holes", async () => {
    const started = await start()
    const sparseLists: unknown[][] = [new Array(1), ["keep", , "other"]]

    for (const sparse of sparseLists) {
      for (const call of [
        () =>
          started.reconciliation.statesFor({
            actorType: ReconciledActor.actorType,
            actorIds: sparse as never,
          }),
        () =>
          started.reconciliation.instancesFor({
            actorType: ReconciledActor.actorType,
            actorIds: sparse as never,
          }),
      ]) {
        const error = await rejection(call())
        expect(error).toBeInstanceOf(TypeError)
        expect(error).toHaveProperty("message", `actorIds ${INVALID_ELEMENT_MESSAGE}`)
      }

      const error = await rejection(
        started.reconciliation.orphaned({
          actorType: ReconciledActor.actorType,
          ownerIds: sparse as never,
        }),
      )
      expect(error).toBeInstanceOf(TypeError)
      expect(error).toHaveProperty("message", `ownerIds ${INVALID_ELEMENT_MESSAGE}`)
    }
  })

  it("still reads valid string, numeric and empty ID lists", async () => {
    const started = await start()

    await expect(
      started.reconciliation.statesFor({
        actorType: ReconciledActor.actorType,
        actorIds: ["keep"],
      }),
    ).resolves.toEqual({ keep: { status: "keep" } })
    await expect(
      started.reconciliation.statesFor({
        actorType: ReconciledActor.actorType,
        actorIds: [1],
      }),
    ).resolves.toEqual({ "1": { status: "1" } })
    await expect(
      started.reconciliation.statesFor({
        actorType: ReconciledActor.actorType,
        actorIds: ["1"],
      }),
    ).resolves.toEqual({ "1": { status: "1" } })
    await expect(
      started.reconciliation.statesFor({
        actorType: ReconciledActor.actorType,
        actorIds: [1, "1", 1],
      }),
    ).resolves.toEqual({ "1": { status: "1" } })
    await expect(
      started.reconciliation.statesFor({
        actorType: ReconciledActor.actorType,
        actorIds: [0, -0],
      }),
    ).resolves.toEqual({})
    await expect(
      started.reconciliation.statesFor({
        actorType: ReconciledActor.actorType,
        actorIds: [],
      }),
    ).resolves.toEqual({})

    const summaries = await started.reconciliation.instancesFor({
      actorType: ReconciledActor.actorType,
      actorIds: [1],
    })
    expect(summaries).toEqual(
      await started.reconciliation.instancesFor({
        actorType: ReconciledActor.actorType,
        actorIds: ["1"],
      }),
    )
    expect(Object.keys(summaries)).toEqual(["1"])
    expect(summaries["1"]).toMatchObject({ status: "active" })
    await expect(
      started.reconciliation.instancesFor({
        actorType: ReconciledActor.actorType,
        actorIds: [],
      }),
    ).resolves.toEqual({})

    const orphaned = await started.reconciliation.orphaned({
      actorType: ReconciledActor.actorType,
      ownerIds: ["keep"],
    })
    expect(orphaned.items.map(({ actorId }) => actorId).sort()).toEqual(["1", "null", "undefined"])
    const numericOwner = await started.reconciliation.orphaned({
      actorType: ReconciledActor.actorType,
      ownerIds: [1],
    })
    expect(numericOwner.items.map(({ actorId }) => actorId).sort()).toEqual([
      "keep",
      "null",
      "undefined",
    ])
    const all = await started.reconciliation.orphaned({
      actorType: ReconciledActor.actorType,
      ownerIds: [],
    })
    expect(all.items.map(({ actorId }) => actorId).sort()).toEqual([
      "1",
      "keep",
      "null",
      "undefined",
    ])
  })
})
