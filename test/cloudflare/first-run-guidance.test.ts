import { env } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import { Actor } from "../../src/core.js"
import { createRuntime, durableObjects } from "../../src/cloudflare/index.js"
import { Counter } from "./worker.js"

class UnregisteredCounter extends Actor {
  static override readonly actorType = "UnregisteredCounter"
}

const runtime = () =>
  createRuntime({
    backend: durableObjects({ namespace: env.ACTORS, sessions: env.SESSIONS }),
  })

describe("Cloudflare first-run failure guidance", () => {
  it("names the authorization callback and the deny-by-default rule when a policy denies", async () => {
    const reference = runtime().ref(Counter, "first-run-guidance")

    await expect(reference.increment()).rejects.toMatchObject({
      name: "Unauthorized",
      message:
        "actor operation is not authorized: authorizeMessage returned false; authorization denies by default, so set authorizeMessage in configure()",
    })
    await expect(reference.doubled).rejects.toMatchObject({
      name: "Unauthorized",
      message:
        "actor operation is not authorized: authorizeQuery returned false; authorization denies by default, so set authorizeQuery in configure()",
    })
    await expect(reference.snapshot()).rejects.toMatchObject({
      name: "Unauthorized",
      message:
        "actor snapshot is not authorized: authorizeQuery returned false; authorization denies by default, so set authorizeQuery in configure()",
    })
    await expect(reference.destroy()).rejects.toMatchObject({
      name: "Unauthorized",
      message:
        "actor destruction is not authorized: authorizeDestroy returned false; authorization denies by default, so set authorizeDestroy in configure()",
    })
    await expect(reference.diagnostics()).rejects.toMatchObject({
      name: "Unauthorized",
      message:
        "actor administration is not authorized: authorizeAdministration returned false; authorization denies by default, so set authorizeAdministration in configure()",
    })
  })

  it("names authorizeSubscription when a subscription request is denied", async () => {
    const reply = await env.ACTORS.getByName(
      JSON.stringify(["Counter", "denied-subscription"]),
    ).request({
      actorType: "Counter",
      actorId: "denied-subscription",
      method: "subscribe",
      authorizationContext: null,
      payload: {
        subscriptionId: "subscription",
        sessionName: "session",
        expiresAt: Date.now() + 60_000,
        payloads: [],
      },
    })

    expect(reply).toMatchObject({
      ok: false,
      error: {
        name: "Unauthorized",
        message:
          "actor subscription is not authorized: authorizeSubscription returned false; authorization denies by default, so set authorizeSubscription in configure()",
      },
    })
  })

  it("tells the caller to list an unknown actor type in the host actors array", async () => {
    const reference = runtime().ref(UnregisteredCounter, "one")

    await expect(reference.snapshot({ authorizationContext: "allowed" })).rejects.toMatchObject({
      name: "UnknownActorType",
      message:
        "unknown actor type UnregisteredCounter: this Durable Object host has not registered the actor class; add the actor class to the actors array passed to createDurableObjectsHost({ actors: [...] }) before using it",
    })
  })

  it("explains why a realtime session was rejected", async () => {
    const response = await runtime().openWebSocket({
      sessionId: "unauthenticated",
      expiresAt: new Date(Date.now() + 60_000),
    })

    expect(response.status).toBe(401)
    expect(await response.text()).toBe(
      "session is not authorized: resolveAuthorizationContext returned null or the session expiry has passed",
    )
  })
})
