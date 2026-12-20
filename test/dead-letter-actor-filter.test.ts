import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import type { SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { Unauthorized } from "../src/errors.js"
import type { DeadLetterListOptions } from "../src/index.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class BillingPoisonActor extends Actor {
  static override readonly actorType = "BillingPoisonActor"

  charge({ account }: { account: string }): number {
    throw new Error(`charge failed for ${account}`)
  }
}

class ShippingPoisonActor extends Actor {
  static override readonly actorType = "ShippingPoisonActor"

  ship({ order }: { order: string }): number {
    throw new Error(`ship failed for ${order}`)
  }
}

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("dead-letter listing by actor", () => {
  it("filters all() by actorType, actorId, and both together", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await createDeadLetters(runtime)

    const all = await runtime.deadLetters.all({ authorizationContext: "operator" })
    expect(all).toHaveLength(3)
    expect(actorKeys(all).sort()).toEqual([
      ["BillingPoisonActor", "one"],
      ["BillingPoisonActor", "two"],
      ["ShippingPoisonActor", "one"],
    ])

    const billingOptions: DeadLetterListOptions = {
      authorizationContext: "operator",
      actorType: "BillingPoisonActor",
    }
    const billing = await runtime.deadLetters.all(billingOptions)
    expect(billing).toEqual(
      all.filter((deadLetter) => deadLetter.actorType === "BillingPoisonActor"),
    )
    expect(actorKeys(billing).sort()).toEqual([
      ["BillingPoisonActor", "one"],
      ["BillingPoisonActor", "two"],
    ])
    expect(Object.isFrozen(billing)).toBe(true)
    expect(Object.isFrozen(billing[0])).toBe(true)

    const oneBillingActor = await runtime.deadLetters.all({
      authorizationContext: "operator",
      actorType: "BillingPoisonActor",
      actorId: "two",
    })
    expect(actorKeys(oneBillingActor)).toEqual([["BillingPoisonActor", "two"]])

    expect(
      await runtime.deadLetters.all({
        authorizationContext: "operator",
        actorType: "ShippingPoisonActor",
        actorId: "two",
      }),
    ).toEqual([])

    const actorOne = await runtime.deadLetters.all({
      authorizationContext: "operator",
      actorId: "one",
    })
    expect(actorKeys(actorOne).sort()).toEqual([
      ["BillingPoisonActor", "one"],
      ["ShippingPoisonActor", "one"],
    ])

    expect(
      await runtime.deadLetters.all({
        authorizationContext: "operator",
        actorType: "BillingPoisonActor",
        actorId: "missing",
      }),
    ).toEqual([])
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
    await createDeadLetters(runtime)
    authorizations.length = 0

    await expect(
      runtime.deadLetters.all({
        authorizationContext: "intruder",
        actorType: "BillingPoisonActor",
        actorId: "one",
      }),
    ).rejects.toBeInstanceOf(Unauthorized)
    expect(await runtime.deadLetters.all({ authorizationContext: "operator" })).toHaveLength(3)
    expect(authorizations).toEqual([
      { action: "inspect", resource: "dead_letters", authorizationContext: "intruder" },
      { action: "inspect", resource: "dead_letters", authorizationContext: "operator" },
    ])
  })
})

async function createDeadLetters(currentRuntime: SolidObjectsRuntime): Promise<void> {
  const messages = [
    await BillingPoisonActor.ref("one").send.charge({ account: "one" }),
    await BillingPoisonActor.ref("two").send.charge({ account: "two" }),
    await ShippingPoisonActor.ref("one").send.ship({ order: "one" }),
  ]
  await currentRuntime.worker().runUntilIdle()
  for (const message of messages) {
    expect(await message.status()).toBe("dead")
  }
}

function actorKeys(
  deadLetters: readonly { actorType: string; actorId: string }[],
): [string, string][] {
  return deadLetters.map(({ actorType, actorId }) => [actorType, actorId])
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
    maxAttempts: 1,
    ...overrides,
  })
}
