import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { UnknownOperation } from "../src/errors.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

const FUTURE = new Date("2030-01-02T03:04:05.000Z")

class Inventory extends Actor {
  static override readonly actorType = "Inventory"

  stock = 0
  reserved = 0

  restock(): void {}
  reserve(): void {}

  get available(): number {
    return this.stock - this.reserved
  }

  run({ kind }: { kind: string }): void {
    if (kind === "schedule-typo") unknownMember(this.schedule({ at: FUTURE }), "ship")()
    if (kind === "schedule-query") unknownMember(this.schedule({ at: FUTURE }), "stock")()
    if (kind === "transmit-typo") unknownMember(this.transmit(), "ship")()
    if (kind === "transmit-query") unknownMember(this.transmit(), "stock")()
  }
}

class Sender extends Actor {
  static override readonly actorType = "Sender"

  sendToTypo({ targetId }: { targetId: string }): void {
    unknownMember(this.sendTo(Inventory.ref(targetId)), "ship")()
  }

  sendToQuery({ targetId }: { targetId: string }): void {
    unknownMember(this.sendTo(Inventory.ref(targetId)), "stock")()
  }

  sendToBlank({ targetId }: { targetId: string }): void {
    unknownMember(this.sendTo(Blank.ref(targetId)), "go")()
  }
}

class Blank extends Actor {
  static override readonly actorType = "Blank"
}

type UnknownCall = () => unknown

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("unknown operation names on staged operation maps", () => {
  it("reports the target actor type and sorted names for a sendTo typo and query name", async () => {
    const started = await start()
    const sender = started.ref(Sender, "sender")
    const listedNames =
      "available operations: reserve, restock, run; available queries: available, reserved, stock"

    const typo = await sender.send.sendToTypo({ targetId: "inventory" })
    await started.worker().runUntilIdle()
    expect(await typo.outcome()).toMatchObject({
      status: "dead",
      error: {
        name: "UnknownOperation",
        message: `unknown operation "ship" on Inventory; ${listedNames}`,
      },
    })

    const query = await sender.send.sendToQuery({ targetId: "inventory" })
    await started.worker().runUntilIdle()
    expect(await query.outcome()).toMatchObject({
      status: "dead",
      error: {
        name: "UnknownOperation",
        message:
          'cannot send query "stock" on Inventory; queries are read directly, so use reference.stock instead of sendTo(reference).stock; available operations: reserve, restock, run',
      },
    })
  })

  it("reports the current actor's type and names for schedule and transmit typos and query names", async () => {
    const started = await start()
    const inventory = started.ref(Inventory, "inventory")
    const listedNames =
      "available operations: reserve, restock, run; available queries: available, reserved, stock"

    for (const [kind, name] of [
      ["schedule-typo", "ship"],
      ["schedule-query", "stock"],
      ["transmit-typo", "ship"],
      ["transmit-query", "stock"],
    ] as const) {
      const message = await inventory.send.run({ kind })
      await started.worker().runUntilIdle()
      expect(await message.outcome()).toMatchObject({
        status: "dead",
        error: {
          name: "UnknownOperation",
          message: `unknown operation ${JSON.stringify(name)} on Inventory; ${listedNames}`,
        },
      })
    }
  })

  it("prints none for empty lists and throws when unknown properties are read", async () => {
    const started = await start()

    const sendToBlank = await started.ref(Sender, "sender").send.sendToBlank({ targetId: "blank" })
    await started.worker().runUntilIdle()
    expect(await sendToBlank.outcome()).toMatchObject({
      status: "dead",
      error: {
        name: "UnknownOperation",
        message:
          'unknown operation "go" on Blank; available operations: none; available queries: none',
      },
    })

    const actor = new Inventory("direct")
    actor.prepare(new Set(["restock", "reserve"]), {
      queries: new Set(["stock", "reserved", "available"]),
    })
    const schedule = actor.schedule({ at: FUTURE })

    expect(() => unknownMember(schedule, "ship")).toThrow(UnknownOperation)
    expect(() => unknownMember(schedule, "ship")).toThrow(
      'unknown operation "ship" on Inventory; available operations: reserve, restock; available queries: available, reserved, stock',
    )
    expect(() => unknownMember(schedule, "stock")).toThrow(
      'unknown operation "stock" on Inventory; available operations: reserve, restock; available queries: available, reserved, stock',
    )
    expect((schedule as unknown as Record<symbol, unknown>)[Symbol.toStringTag]).toBeUndefined()
    expect(() => (schedule as unknown as Record<string, unknown>).then).toThrow(UnknownOperation)

    const target = started.ref(Inventory, "target")
    const sender = new Sender("direct")
    sender.prepare(new Set())
    expect(() => unknownMember(sender.sendTo(target), "ship")).toThrow(
      'unknown operation "ship" on Inventory; available operations: reserve, restock, run; available queries: available, reserved, stock',
    )
    expect(() => unknownMember(sender.sendTo(target), "stock")).toThrow(
      'cannot send query "stock" on Inventory; queries are read directly, so use reference.stock instead of sendTo(reference).stock; available operations: reserve, restock, run',
    )
    expect(() => unknownMember(sender.transmit(), "go")).toThrow(
      'unknown operation "go" on Sender; available operations: none; available queries: none',
    )
  })
})

async function start(): Promise<SolidObjectsRuntime> {
  runtime = configuredRuntime()
  runtime.register(Inventory)
  runtime.register(Sender)
  runtime.register(Blank)
  await runtime.install()
  return runtime
}

function unknownMember(target: unknown, name: string): UnknownCall {
  return (target as Record<string, UnknownCall>)[name] as UnknownCall
}

function configuredRuntime(
  overrides: Partial<SolidObjectsConfiguration> = {},
): SolidObjectsRuntime {
  return configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    pollingIntervalMilliseconds: 1,
    syncPollingIntervalMilliseconds: 1,
    maxAttempts: 1,
    ...overrides,
  })
}
