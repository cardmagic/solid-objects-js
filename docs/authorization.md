# Authorization

An actor identifier is not a capability. Message, query, destruction,
subscription, and administration policies deny by default.
Applications must authorize the current server-side subject at every entry
point.

## A policy for a service or a background job

A background job or another service is also a caller. Give it a principal
object, not a bare string. The policy compares the actor type, the actor ID,
and the operation with the grants of that principal.

A policy that checks only the service name or only the actor type is not
sufficient. The actor ID comes from the caller. With such a policy, a caller
that knows an actor ID can act on that actor.

In this example, an invoice job closes the month for one tenant. Each tenant
has one `TenantBilling` actor, and its actor ID is the tenant ID. The policy
allows `closeMonth` only on the actor of the tenant that the principal names.
Save this module as `tenant-billing.ts`:

```typescript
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
```

Build the principal on the server, from data that the job runner trusts. Do
not read the principal from the job payload or from a request. Pass the
principal on each call:

```typescript
import { billingRuntime, TenantBilling, type ServicePrincipal } from "./tenant-billing.js"

const runtime = billingRuntime({ path: "app.sqlite3" })
await runtime.install()

const principal: ServicePrincipal = { service: "invoice-job", tenantId: "acme" }

await runtime
  .ref(TenantBilling, "acme")
  .with({ authorizationContext: principal })
  .closeMonth({ month: "2026-11" })
```

The same principal cannot act on the actor of a different tenant. This call
fails with `Unauthorized`:

```typescript
await runtime
  .ref(TenantBilling, "globex")
  .with({ authorizationContext: principal })
  .closeMonth({ month: "2026-11" })
```

The policy also denies a different actor type, an operation that the service
has no grant for, a service with no grant, a missing context, and a bare
string context. The example sets no `authorizeQuery`, so the runtime denies
every query.

## Entry points

Dead-letter inspection and retry call `authorizeAdministration` with an action,
resource, optional resource ID, and the caller's authorization context. Retry
authorization happens before lookup so a denied caller cannot use record IDs as
an existence oracle.

Reconciliation reads call `authorizeAdministration` with the resource
`instances` and the actions `active`, `withoutPendingWork`, `statesFor`,
`instancesFor`, and `orphaned`. `outcomesFor` uses the resource `messages`. It
runs no message or query policy, and it returns caller-chosen idempotency keys.

Pausing or resuming an instance calls `authorizeAdministration` with the
resource `instances`, the action `pause` or `resume`, and the resource ID
`JSON.stringify([actorType, actorId])`. The check runs before the instance
lookup, so a denied caller cannot use actor IDs as an existence oracle.

Actor diagnostics and actor observers call `authorizeAdministration` with the
resource `actor_diagnostics` and the resource ID
`JSON.stringify([actorType, actorId])`. `diagnostics()` uses the action
`inspect`. `observe()` and `on()` use the action `observe`. The check runs before
any queue read or observer registration.

`runtime.realtime` is transport-neutral. The host application authenticates its
WebSocket or stream connection, passes that fresh server-side subject as the
session's `authorizationContext`, and forwards incoming protocol messages to
`session.receive()`. Every subscribe request calls `authorizeSubscription`
before actor type lookup, so denied callers cannot probe the registry. A new
connection must use a newly resolved authorization context. Do not copy a user
object from an earlier request. Do not trust an actor ID that the browser
supplies.

Successful subscription authorization allows the `broadcastValue()` portion of
the explicit `observables()` projection for that actor. The immediate committed
replay is part of that portion. Unwrapped observables and values marked with
`broadcastInvalidation()` disclose only their names, not their values.
Subscription authorization does not
authorize actor state, operations, queries, destruction, or administration.
The runtime removes all registrations when the host calls `session.close()`.

Requested personalized payloads cross both boundaries. The runtime first calls
`authorizeSubscription`, then calls `authorizeQuery` with the payload name and
the same fresh session authorization context before every projection. A false
query decision omits that payload. Projection and authorization failures are
confined to the payload name and emit metadata-only instrumentation; they do
not reject observable delivery or expose exception messages.

The optional operator dashboard applies `authorizeAdministration` before every
data route. Each route supplies its own action, resource, optional resource ID,
and the host-provided request authorization context. Dashboard authorization
does not replace host authentication. State-changing routes additionally
require a masked token backed by the host's `DashboardSession`.
