import {
  Actor,
  createRuntime,
  type AuthorizationInput,
  type SolidObjectsRuntime,
} from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export class TenantBilling extends Actor {
  static override readonly actorType = "TenantBilling"

  closedMonths: string[] = []

  closeMonth({ month }: { month: string }): string[] {
    if (this.closedMonths.includes(month)) return this.closedMonths
    this.closedMonths = [...this.closedMonths, month]
    return this.closedMonths
  }
}

export interface ServicePrincipal {
  readonly service: string
  readonly tenantId: string
}

interface ServiceGrant {
  readonly actorType: string
  readonly operations: ReadonlySet<string>
}

const SERVICE_GRANTS: ReadonlyMap<string, ServiceGrant> = new Map([
  ["invoice-job", { actorType: TenantBilling.actorType, operations: new Set(["closeMonth"]) }],
])

export function authorizeService({
  actorType,
  actorId,
  operation,
  authorizationContext,
}: AuthorizationInput): boolean {
  if (!isServicePrincipal(authorizationContext)) return false
  const grant = SERVICE_GRANTS.get(authorizationContext.service)
  if (grant === undefined) return false
  if (actorType !== grant.actorType) return false
  if (!grant.operations.has(operation)) return false
  return actorId === authorizationContext.tenantId
}

function isServicePrincipal(value: unknown): value is ServicePrincipal {
  if (typeof value !== "object" || value === null) return false
  if (!("service" in value) || typeof value.service !== "string") return false
  return "tenantId" in value && typeof value.tenantId === "string"
}

export function billingRuntime({ path }: { path: string }): SolidObjectsRuntime {
  const runtime = createRuntime({
    database: sqlite({ path }),
    authorizeMessage: authorizeService,
  })
  runtime.register(TenantBilling)
  return runtime
}
