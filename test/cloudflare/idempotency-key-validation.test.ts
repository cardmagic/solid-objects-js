import { env, runInDurableObject } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import { createRuntime, durableObjects } from "../../src/cloudflare/index.js"
import { Counter } from "./worker.js"

const runtime = () => createRuntime({ backend: durableObjects({ namespace: env.ACTORS }) })
const authorizationContext = "allowed"

const INVALID_IDEMPOTENCY_KEYS: readonly (readonly [string, unknown])[] = [
  ["a number", 5],
  ["NaN", Number.NaN],
  ["a plain object", {}],
  ["a boolean", true],
]

describe("Cloudflare runtime idempotencyKey validation", () => {
  it.each(INVALID_IDEMPOTENCY_KEYS)(
    "rejects %s idempotencyKey on async send, sync invoke, and findBy",
    async (label, idempotencyKey) => {
      const actorId = `invalid-key-${label.replaceAll(" ", "-")}`
      const reference = runtime().ref(Counter, actorId)
      const options = { authorizationContext, idempotencyKey: idempotencyKey as never }

      await expect(reference.send.with(options).increment()).rejects.toThrow(
        new TypeError("idempotencyKey must be a string"),
      )
      await expect(reference.with(options).increment()).rejects.toThrow(
        new TypeError("idempotencyKey must be a string"),
      )
      await expect(
        reference.findBy({ authorizationContext, idempotencyKey: idempotencyKey as never }),
      ).rejects.toThrow(new TypeError("idempotencyKey must be a string"))

      const stub = env.ACTORS.getByName(JSON.stringify(["Counter", actorId]))
      await runInDurableObject(stub, (_object, state) => {
        const row = state.storage.sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM messages")
          .one()
        expect(row.count).toBe(0)
      })
    },
  )

  it("keeps string, empty, null, and omitted idempotency keys working", async () => {
    const reference = runtime().ref(Counter, "valid-idempotency-key")

    const numericString = await reference.send
      .with({ authorizationContext, idempotencyKey: "5" })
      .increment()
    const duplicate = await reference.send
      .with({ authorizationContext, idempotencyKey: "5" })
      .increment()
    const explicitNull = await reference.send
      .with({ authorizationContext, idempotencyKey: null as never })
      .increment()
    const omitted = await reference.send.with({ authorizationContext }).increment()
    const empty = await reference.send
      .with({ authorizationContext, idempotencyKey: "" })
      .increment()
    const emptyDuplicate = await reference.send
      .with({ authorizationContext, idempotencyKey: "" })
      .increment()

    expect(duplicate.id).toBe(numericString.id)
    expect(emptyDuplicate.id).toBe(empty.id)
    expect(new Set([numericString.id, explicitNull.id, omitted.id, empty.id]).size).toBe(4)
    expect((await reference.findBy({ authorizationContext, idempotencyKey: "5" }))?.id).toBe(
      numericString.id,
    )
    await expect(
      reference.findBy({ authorizationContext, idempotencyKey: 5 as never }),
    ).rejects.toThrow(new TypeError("idempotencyKey must be a string"))
    expect((await reference.findBy({ authorizationContext, idempotencyKey: "" }))?.id).toBe(
      empty.id,
    )
    expect(
      await reference.findBy({ authorizationContext, idempotencyKey: "missing" }),
    ).toBeUndefined()
  })
})
