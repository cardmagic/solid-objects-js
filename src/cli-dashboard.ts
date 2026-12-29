import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { SolidObjectsRuntime } from "./runtime.js"
import { createDashboard, createNodeDashboardHandler } from "./web/index.js"

const DASHBOARD_MOUNT_PATH = "/solid-objects/dashboard"

export interface DashboardServerOptions {
  readonly runtime: SolidObjectsRuntime
  readonly port: number
  readonly authorizationContext: unknown
  readonly signal?: AbortSignal
  readonly write: (value: string) => void
}

export async function serveDashboard(options: DashboardServerOptions): Promise<void> {
  if (options.signal?.aborted) return
  const dashboard = createDashboard({
    runtime: options.runtime,
    mountPath: DASHBOARD_MOUNT_PATH,
    access: "authorized-read-only",
  })
  const handler = createNodeDashboardHandler({
    dashboard,
    resolveContext: () => ({ authorizationContext: options.authorizationContext }),
  })
  let port = options.port
  const server = createServer((request, response) => {
    if (!trustedHost(request, port)) {
      writeText(response, { status: 403, body: "Forbidden" })
      return
    }
    const url = requestUrl(request)
    if (url === undefined) {
      writeText(response, { status: 404, body: "Not Found" })
      return
    }
    if (request.method === "GET" && url.pathname === "/") {
      response.statusCode = 302
      response.setHeader("location", `${DASHBOARD_MOUNT_PATH}${url.search}`)
      response.end()
      return
    }
    handler(request, response)
  })
  const bound = await listen(server, options.port)
  port = bound.port
  try {
    options.write(`http://${bound.address}:${bound.port}${DASHBOARD_MOUNT_PATH}\n`)
    await waitForAbort(options.signal)
  } finally {
    await closeServer(server)
  }
}

function trustedHost(request: IncomingMessage, port: number): boolean {
  const host = request.headers.host?.toLowerCase()
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`
}

function requestUrl(request: IncomingMessage): URL | undefined {
  try {
    return new URL(request.url ?? "/", "http://localhost")
  } catch {
    return undefined
  }
}

function writeText(response: ServerResponse, options: { status: number; body: string }): void {
  response.statusCode = options.status
  response.setHeader("content-type", "text/plain; charset=utf-8")
  response.end(options.body)
}

async function listen(
  server: Server,
  port: number,
): Promise<{ readonly address: string; readonly port: number }> {
  return await new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error)
    }
    server.once("error", onError)
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError)
      const address = server.address()
      if (!address || typeof address === "string") {
        reject(new Error("dashboard server did not bind a TCP port"))
        return
      }
      resolve({ address: address.address, port: address.port })
    })
  })
}

async function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return await new Promise<void>(() => {})
  if (signal.aborted) return
  await new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true })
  })
}

async function closeServer(server: Server): Promise<void> {
  const closed = new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
  server.closeAllConnections()
  await closed
}
