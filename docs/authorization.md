# Authorization

An actor identifier is not a capability. Message, query, destruction,
subscription, and administration policies deny by default.
Applications must authorize the current server-side subject at every entry
point.

Dead-letter inspection and retry call `authorizeAdministration` with an action,
resource, optional resource ID, and the caller's authorization context. Retry
authorization happens before lookup so a denied caller cannot use record IDs as
an existence oracle.

Reconciliation reads call `authorizeAdministration` with the resource
`instances` and the actions `active`, `withoutPendingWork`, `statesFor`,
`instancesFor`, and `orphaned`. `outcomesFor` uses the resource `messages`. It
runs no message or query policy, and it returns caller-chosen idempotency keys.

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
