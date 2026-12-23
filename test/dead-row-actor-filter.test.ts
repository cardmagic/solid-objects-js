import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { Unauthorized } from "../src/errors.js"
import type { DeadRowListOptions } from "../src/index.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class BillingEffectActor extends Actor {
  static override readonly actorType = "BillingEffectActor"

  place({ order }: { order: string }): void {
    this.emit("charge", { arguments: { order } })
  }
}

class ShippingEffectActor extends Actor {
  static override readonly actorType = "ShippingEffectActor"

  place({ order }: { order: string }): void {
    this.emit("charge", { arguments: { order } })
  }
}

class BillingBroadcastActor extends Actor {
  static override readonly actorType = "BillingBroadcastActor"

  count = 0

  touch(): void {
    this.count += 1
  }

  override observables(): { count: number } {
    return { count: this.count }
  }
}

class ShippingBroadcastActor extends Actor {
  static override readonly actorType = "ShippingBroadcastActor"

  count = 0

  touch(): void {
    this.count += 1
  }

  override observables(): { count: number } {
    return { count: this.count }
  }
}

let runtime: SolidObjectsRuntime | undefined
let deliverBroadcast: () => void = () => {}

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
  deliverBroadcast = () => {}
})

describe("dead-row listing by actor", () => {
  it("filters dead effects by actorType, actorId, and both together", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadRows(runtime)

    const all = await runtime.deadLetters.effects.all({ authorizationContext: "operator" })
    expect(all).toHaveLength(3)
    expect(actorKeys(all).sort()).toEqual([
      ["BillingEffectActor", "order-1"],
      ["BillingEffectActor", "order-2"],
      ["ShippingEffectActor", "order-2"],
    ])

    const billingOptions: DeadRowListOptions = {
      authorizationContext: "operator",
      actorType: "BillingEffectActor",
    }
    const billing = await runtime.deadLetters.effects.all(billingOptions)
    expect(billing).toEqual(all.filter((row) => row.actorType === "BillingEffectActor"))
    expect(actorKeys(billing).sort()).toEqual([
      ["BillingEffectActor", "order-1"],
      ["BillingEffectActor", "order-2"],
    ])
    expect(Object.isFrozen(billing)).toBe(true)
    expect(Object.isFrozen(billing[0])).toBe(true)

    const actorOrder2 = await runtime.deadLetters.effects.all({
      authorizationContext: "operator",
      actorId: "order-2",
    })
    expect(actorKeys(actorOrder2).sort()).toEqual([
      ["BillingEffectActor", "order-2"],
      ["ShippingEffectActor", "order-2"],
    ])

    const oneRow = await runtime.deadLetters.effects.all({
      authorizationContext: "operator",
      actorType: "BillingEffectActor",
      actorId: "order-2",
    })
    expect(actorKeys(oneRow)).toEqual([["BillingEffectActor", "order-2"]])

    const noRows = await runtime.deadLetters.effects.all({
      authorizationContext: "operator",
      actorType: "ShippingEffectActor",
      actorId: "order-1",
    })
    expect(noRows).toEqual([])
    expect(Object.isFrozen(noRows)).toBe(true)
  })

  it("filters dead broadcasts by actorType, actorId, and both together", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadRows(runtime)

    const all = await runtime.deadLetters.broadcasts.all({ authorizationContext: "operator" })
    expect(all).toHaveLength(3)
    expect(actorKeys(all).sort()).toEqual([
      ["BillingBroadcastActor", "one"],
      ["BillingBroadcastActor", "two"],
      ["ShippingBroadcastActor", "two"],
    ])

    const billingOptions: DeadRowListOptions = {
      authorizationContext: "operator",
      actorType: "BillingBroadcastActor",
    }
    const billing = await runtime.deadLetters.broadcasts.all(billingOptions)
    expect(billing).toEqual(all.filter((row) => row.actorType === "BillingBroadcastActor"))
    expect(actorKeys(billing).sort()).toEqual([
      ["BillingBroadcastActor", "one"],
      ["BillingBroadcastActor", "two"],
    ])
    expect(Object.isFrozen(billing)).toBe(true)
    expect(Object.isFrozen(billing[0])).toBe(true)

    const actorTwo = await runtime.deadLetters.broadcasts.all({
      authorizationContext: "operator",
      actorId: "two",
    })
    expect(actorKeys(actorTwo).sort()).toEqual([
      ["BillingBroadcastActor", "two"],
      ["ShippingBroadcastActor", "two"],
    ])

    const oneRow = await runtime.deadLetters.broadcasts.all({
      authorizationContext: "operator",
      actorType: "BillingBroadcastActor",
      actorId: "one",
    })
    expect(actorKeys(oneRow)).toEqual([["BillingBroadcastActor", "one"]])

    const noRows = await runtime.deadLetters.broadcasts.all({
      authorizationContext: "operator",
      actorType: "ShippingBroadcastActor",
      actorId: "one",
    })
    expect(noRows).toEqual([])
    expect(Object.isFrozen(noRows)).toBe(true)
  })

  it("authorizes inspection before applying actor filters", async () => {
    const authorizations: unknown[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        authorizations.push({
          action: input.action,
          resource: input.resource,
          authorizationContext: input.authorizationContext,
        })
        return input.authorizationContext === "operator"
      },
    })
    await runtime.install()
    await createDeadRows(runtime)
    authorizations.length = 0

    await expect(
      runtime.deadLetters.effects.all({
        authorizationContext: "intruder",
        actorType: "BillingEffectActor",
        actorId: "order-1",
      }),
    ).rejects.toBeInstanceOf(Unauthorized)
    await expect(
      runtime.deadLetters.broadcasts.all({
        authorizationContext: "intruder",
        actorType: "BillingBroadcastActor",
      }),
    ).rejects.toBeInstanceOf(Unauthorized)
    expect(
      await runtime.deadLetters.effects.all({ authorizationContext: "operator" }),
    ).toHaveLength(3)
    expect(
      await runtime.deadLetters.broadcasts.all({ authorizationContext: "operator" }),
    ).toHaveLength(3)
    expect(authorizations).toEqual([
      { action: "inspect", resource: "effect_dead_letters", authorizationContext: "intruder" },
      { action: "inspect", resource: "broadcast_dead_letters", authorizationContext: "intruder" },
      { action: "inspect", resource: "effect_dead_letters", authorizationContext: "operator" },
      { action: "inspect", resource: "broadcast_dead_letters", authorizationContext: "operator" },
    ])
  })
})

async function createDeadRows(currentRuntime: SolidObjectsRuntime): Promise<void> {
  await currentRuntime.ref(BillingEffectActor, "order-1").send.place({ order: "order-1" })
  await currentRuntime.ref(BillingEffectActor, "order-2").send.place({ order: "order-2" })
  await currentRuntime.ref(ShippingEffectActor, "order-2").send.place({ order: "order-2" })
  await currentRuntime.worker().runUntilIdle()
  await currentRuntime.effectWorker().runUntilIdle()
  expect(
    await currentRuntime.deadLetters.effects.all({ authorizationContext: "operator" }),
  ).toHaveLength(3)

  deliverBroadcast = () => {
    throw new Error("transport down")
  }
  await currentRuntime.ref(BillingBroadcastActor, "one").send.touch()
  await currentRuntime.ref(BillingBroadcastActor, "two").send.touch()
  await currentRuntime.ref(ShippingBroadcastActor, "two").send.touch()
  await currentRuntime.worker().runUntilIdle()
  await currentRuntime.broadcastWorker().runUntilIdle()
  expect(
    await currentRuntime.deadLetters.broadcasts.all({ authorizationContext: "operator" }),
  ).toHaveLength(3)
}

function actorKeys(rows: readonly { actorType: string; actorId: string }[]): [string, string][] {
  return rows.map(({ actorType, actorId }) => [actorType, actorId])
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
    maxAttempts: 1,
    retryDelayMilliseconds: () => 0,
    broadcast: async () => deliverBroadcast(),
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  })
  runtime.register(BillingEffectActor)
  runtime.register(ShippingEffectActor)
  runtime.register(BillingBroadcastActor)
  runtime.register(ShippingBroadcastActor)
  runtime.registerEffect("charge", () => {
    throw new Error("declined")
  })
  return runtime
}
