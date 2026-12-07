import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Unauthorized } from "../src/errors.js"
import type { SolidObjectsRuntime } from "../src/runtime.js"
import {
  authorizeService,
  billingRuntime,
  TenantBilling,
  type ServicePrincipal,
} from "../examples/authorization/tenant-billing.js"

const guide = readFileSync(new URL("../docs/authorization.md", import.meta.url), "utf8")
const example = readFileSync(
  new URL("../examples/authorization/tenant-billing.ts", import.meta.url),
  "utf8",
)
const principal: ServicePrincipal = { service: "invoice-job", tenantId: "acme" }

function decide(overrides: Partial<Parameters<typeof authorizeService>[0]>): boolean {
  return authorizeService({
    actorType: "TenantBilling",
    actorId: "acme",
    operation: "closeMonth",
    arguments: { month: "2026-11" },
    authorizationContext: principal,
    ...overrides,
  })
}

describe("authorization guide service policy", () => {
  it("embeds the example source and the call site that passes the principal", () => {
    expect(guide).toContain(`\`\`\`typescript\n${example}\`\`\``)
    expect(guide).toContain(".with({ authorizationContext: principal })")
  })

  it("allows the principal to run a granted operation on the actor of its own tenant", () => {
    expect(decide({})).toBe(true)
  })

  it("denies the actor of a different tenant", () => {
    expect(decide({ actorId: "globex" })).toBe(false)
  })

  it("denies a different actor type with the same actor ID", () => {
    expect(decide({ actorType: "ShoppingCart" })).toBe(false)
  })

  it("denies an operation that the service has no grant for", () => {
    expect(decide({ operation: "refund" })).toBe(false)
  })

  it("denies a service that has no grant", () => {
    expect(decide({ authorizationContext: { service: "report-job", tenantId: "acme" } })).toBe(
      false,
    )
  })

  it("denies a missing authorization context", () => {
    expect(decide({ authorizationContext: undefined })).toBe(false)
    expect(decide({ authorizationContext: null })).toBe(false)
  })

  it("denies a bare string authorization context", () => {
    expect(decide({ authorizationContext: "invoice-job" })).toBe(false)
    expect(decide({ authorizationContext: "acme" })).toBe(false)
  })
})

describe("authorization guide call site", () => {
  let directory: string
  let runtime: SolidObjectsRuntime

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "authorization-guide-"))
    runtime = billingRuntime({ path: join(directory, "app.sqlite3") })
    await runtime.install()
  })

  afterEach(async () => {
    await runtime.close()
    await rm(directory, { recursive: true, force: true })
  })

  it("runs the operation on the actor of the tenant of the principal", async () => {
    await expect(
      runtime
        .ref(TenantBilling, "acme")
        .with({ authorizationContext: principal })
        .closeMonth({ month: "2026-11" }),
    ).resolves.toEqual(["2026-11"])
  })

  it("rejects the same principal on the actor of a different tenant with Unauthorized", async () => {
    await expect(
      runtime
        .ref(TenantBilling, "globex")
        .with({ authorizationContext: principal })
        .closeMonth({ month: "2026-11" }),
    ).rejects.toBeInstanceOf(Unauthorized)
  })
})
