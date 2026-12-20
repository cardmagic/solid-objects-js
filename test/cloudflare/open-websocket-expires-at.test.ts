import { env } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import { createRuntime, durableObjects } from "../../src/cloudflare/index.js"

const INVALID_EXPIRES_AT: readonly (readonly [string, unknown])[] = [
  ["an undefined value", undefined],
  ["null", null],
  ["a date string", "2031-01-01"],
  ["an epoch number", Date.UTC(2031, 0, 1)],
  ["a plain object", { getTime: () => 0 }],
  ["an object that inherits Date.prototype", Object.create(Date.prototype)],
]

function runtimeWithSessionSpy() {
  let sessionLookups = 0
  const sessions = {
    getByName: (name: string) => {
      sessionLookups += 1
      return env.SESSIONS.getByName(name)
    },
  }
  return {
    runtime: createRuntime({ backend: durableObjects({ namespace: env.ACTORS, sessions }) }),
    sessionLookups: () => sessionLookups,
  }
}

describe("Cloudflare runtime openWebSocket expiresAt", () => {
  it.each(INVALID_EXPIRES_AT)("rejects %s expiresAt", async (_label, expiresAt) => {
    const { runtime, sessionLookups } = runtimeWithSessionSpy()

    await expect(
      runtime.openWebSocket({ sessionId: "test-session", expiresAt: expiresAt as Date }),
    ).rejects.toThrow(new TypeError("session expiresAt must be a valid date"))

    expect(sessionLookups()).toBe(0)
  })

  it("rejects missing options and a missing expiresAt", async () => {
    const { runtime, sessionLookups } = runtimeWithSessionSpy()

    await expect(
      // @ts-expect-error Exercise missing options from JavaScript.
      runtime.openWebSocket(),
    ).rejects.toThrow(new TypeError("session expiresAt must be a valid date"))
    await expect(
      // @ts-expect-error Exercise a missing expiresAt from JavaScript.
      runtime.openWebSocket({ sessionId: "test-session" }),
    ).rejects.toThrow(new TypeError("session expiresAt must be a valid date"))

    expect(sessionLookups()).toBe(0)
  })

  it("keeps rejecting an invalid or past Date and accepts a future Date", async () => {
    const { runtime, sessionLookups } = runtimeWithSessionSpy()

    await expect(
      runtime.openWebSocket({ sessionId: "test-session", expiresAt: new Date(Number.NaN) }),
    ).rejects.toThrow(new TypeError("session expiry must be in the future"))
    await expect(
      runtime.openWebSocket({ sessionId: "test-session", expiresAt: new Date(Date.now() - 1_000) }),
    ).rejects.toThrow(new TypeError("session expiry must be in the future"))
    expect(sessionLookups()).toBe(0)

    const response = await runtime.openWebSocket({
      sessionId: "test-session",
      expiresAt: new Date(Date.now() + 60_000),
    })
    expect(response.status).toBe(101)
    response.webSocket?.accept()
    response.webSocket?.close()
    expect(sessionLookups()).toBe(1)
  })

  it("accepts a future Date subclass", async () => {
    const { runtime, sessionLookups } = runtimeWithSessionSpy()
    class FutureDate extends Date {}

    const response = await runtime.openWebSocket({
      sessionId: "test-session",
      expiresAt: new FutureDate(Date.now() + 60_000),
    })
    expect(response.status).toBe(101)
    response.webSocket?.accept()
    response.webSocket?.close()
    expect(sessionLookups()).toBe(1)
  })
})
