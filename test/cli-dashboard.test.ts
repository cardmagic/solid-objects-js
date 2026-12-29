import { once } from "node:events"
import { createServer, request as httpRequest } from "node:http"
import { connect } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import { Actor } from "../src/actor.js"
import { runCli } from "../src/cli.js"
import type { AdministrationAuthorizationInput } from "../src/configuration.js"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

class Counter extends Actor {
  static override readonly actorType = "Counter"

  count = 0

  increment(): void {
    this.count += 1
  }
}

interface RunningDashboard {
  readonly url: string
  stop(): Promise<number>
}

let runtime: SolidObjectsRuntime | undefined
let dashboard: RunningDashboard | undefined

afterEach(async () => {
  await dashboard?.stop()
  dashboard = undefined
  await runtime?.close()
  runtime = undefined
})

describe("solid-objects dashboard", () => {
  it("serves the read-only dashboard on 127.0.0.1 and lists an existing actor", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await Counter.ref("c1").increment()

    dashboard = await startDashboard(runtime)

    const url = new URL(dashboard.url)
    expect(url.protocol).toBe("http:")
    expect(url.hostname).toBe("127.0.0.1")
    expect(url.pathname).toBe("/solid-objects/dashboard")
    expect(url.port).not.toBe("0")

    const response = await fetch(`${url.href}/instances`)

    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain("Counter")
    expect(html).toContain("c1")
  })

  it("redirects / to the dashboard, returns 404 outside the mount, and 405 for mutations", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await Counter.ref("c1").increment()

    dashboard = await startDashboard(runtime)

    const base = new URL(dashboard.url)
    const redirect = await fetch(new URL("/", base), { redirect: "manual" })
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get("location")).toBe("/solid-objects/dashboard")

    const outside = await fetch(new URL("/not-dashboard", base))
    expect(outside.status).toBe(404)

    const mutation = await fetch(`${base.href}/instances/1/pause`, { method: "POST" })
    expect(mutation.status).toBe(405)
    expect(await mutation.text()).toContain("Method Not Allowed")
  })

  it("rejects requests whose Host header is not the local address and port", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await Counter.ref("c1").increment()

    dashboard = await startDashboard(runtime)

    const base = new URL(dashboard.url)
    const instances = new URL(`${base.href}/instances`)
    const foreign = await requestWithHost(instances, "attacker.example")
    expect(foreign).toEqual({ status: 403, body: "Forbidden" })

    const wrongPort = await requestWithHost(instances, `127.0.0.1:${Number(base.port) + 1}`)
    expect(wrongPort.status).toBe(403)

    const foreignRoot = await requestWithHost(new URL("/", base), "attacker.example")
    expect(foreignRoot.status).toBe(403)

    const localhost = await requestWithHost(instances, `localhost:${base.port}`)
    expect(localhost.status).toBe(200)
    expect(localhost.body).toContain("Counter")
  })

  it("authorizes dashboard reads through authorizeAdministration with the CLI context", async () => {
    const authorizations: AdministrationAuthorizationInput[] = []
    runtime = configuredRuntime({
      authorizeAdministration: (input) => {
        authorizations.push(input)
        return true
      },
    })
    await runtime.install()
    await Counter.ref("c1").increment()

    dashboard = await startDashboard(runtime)

    const response = await fetch(`${dashboard.url}/instances`)

    expect(response.status).toBe(200)
    expect(await response.text()).toContain("Counter")
    expect(authorizations).toContainEqual({
      action: "index",
      resource: "instances",
      authorizationContext: { source: "cli" },
    })
  })

  it("returns 403 for dashboard reads denied by authorizeAdministration", async () => {
    runtime = configuredRuntime({ authorizeAdministration: () => false })
    await runtime.install()
    await Counter.ref("c1").increment()

    dashboard = await startDashboard(runtime)

    const response = await fetch(`${dashboard.url}/instances`)

    expect(response.status).toBe(403)
    expect(await response.text()).toBe("Forbidden")
  })

  it("closes the server and open connections and exits 0 when the signal aborts", async () => {
    runtime = configuredRuntime()
    await runtime.install()
    await Counter.ref("c1").increment()

    dashboard = await startDashboard(runtime)
    const response = await fetch(`${dashboard.url}/instances`)
    expect(response.status).toBe(200)
    await response.text()

    const base = new URL(dashboard.url)
    const socket = connect({ host: "127.0.0.1", port: Number(base.port) })
    socket.on("error", () => {})
    await once(socket, "connect")
    socket.write(`GET ${base.pathname} HTTP/1.1\r\nHost: 127.0.0.1:${base.port}\r\n`)
    const socketClosed = new Promise<void>((resolve) => {
      socket.once("close", () => resolve())
    })

    try {
      expect(await dashboard.stop()).toBe(0)
      await socketClosed
    } finally {
      socket.destroy()
    }

    await expect(fetch(`${dashboard.url}/instances`)).rejects.toThrow()
  })

  it("returns 0 without starting a server when the signal is already aborted", async () => {
    runtime = configuredRuntime()
    const controller = new AbortController()
    controller.abort()
    const output: string[] = []

    const exitCode = await runCli(["dashboard", "--port", "0"], {
      signal: controller.signal,
      loadRuntime: async () => runtime!,
      write: (value) => output.push(value),
      closeRuntime: false,
    })

    expect(exitCode).toBe(0)
    expect(output).toEqual([])
  })

  it("rejects invalid ports and extra arguments", async () => {
    runtime = configuredRuntime()
    const run = (args: readonly string[]): Promise<number> =>
      runCli(args, {
        loadRuntime: async () => runtime!,
        write: () => {},
        closeRuntime: false,
      })

    await expect(run(["dashboard", "--port"])).rejects.toThrow("--port requires a value")
    for (const value of ["abc", "1.5", "65536", "-1", "1e3"]) {
      await expect(run(["dashboard", `--port=${value}`])).rejects.toThrow(
        "--port must be an integer from 0 to 65535",
      )
    }
    await expect(run(["dashboard", "extra"])).rejects.toThrow(
      "dashboard does not accept positional arguments",
    )
    await expect(run(["dashboard", "--unknown=1"])).rejects.toThrow(
      "dashboard does not accept --unknown",
    )
  })

  it("fails with the listening error when the port is already in use", async () => {
    runtime = configuredRuntime()
    const occupied = createServer()
    occupied.listen(0, "127.0.0.1")
    await once(occupied, "listening")
    const address = occupied.address()
    if (!address || typeof address === "string") throw new Error("expected a TCP port")

    try {
      await expect(
        runCli(["dashboard", "--port", String(address.port)], {
          loadRuntime: async () => runtime!,
          write: () => {},
          closeRuntime: false,
        }),
      ).rejects.toMatchObject({ code: "EADDRINUSE" })
    } finally {
      occupied.close()
      await once(occupied, "close")
    }
  })

  it("lists the dashboard command in --help", async () => {
    const output: string[] = []

    expect(await runCli(["--help"], { write: (value) => output.push(value) })).toBe(0)
    expect(output.join("").split("\n")).toContain("  dashboard [--port N]")
  })
})

async function startDashboard(activeRuntime: SolidObjectsRuntime): Promise<RunningDashboard> {
  const controller = new AbortController()
  let resolveUrl: (url: string) => void = () => {}
  const firstOutput = new Promise<string>((resolve) => {
    resolveUrl = resolve
  })
  const exitCode = runCli(["dashboard", "--port", "0"], {
    signal: controller.signal,
    loadRuntime: async () => activeRuntime,
    write: (value) => resolveUrl(value.trim()),
    closeRuntime: false,
  })
  const failed = exitCode.then((code) => {
    throw new Error(`dashboard exited with code ${code} before printing a URL`)
  })
  const url = await Promise.race([firstOutput, failed])
  return {
    url,
    stop: async () => {
      controller.abort()
      return await exitCode
    },
  }
}

function requestWithHost(url: URL, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { host },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        })
      },
    )
    request.on("error", reject)
    request.end()
  })
}

function configuredRuntime(
  overrides: {
    authorizeAdministration?: (input: AdministrationAuthorizationInput) => boolean
  } = {},
): SolidObjectsRuntime {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => true,
    authorizeAdministration: () => true,
    ...overrides,
  })
  runtime.register(Counter)
  return runtime
}
