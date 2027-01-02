import { z } from "zod"
import { authorizationDenialSchema, durableMessageReadPaths } from "./authorization.js"

/**
 * Authorization exceptions for internal-enqueue host paths.
 *
 * Public message and query boundaries (`sendMessage()`, `invoke()`,
 * `reference.send`, `reference.call`, and the reference read/wait methods) use
 * `authorizeMessage` or `authorizeQuery` as recorded in
 * `src/contracts/authorization.ts`. Three host paths enqueue messages with
 * `deliveryMode: "internal"` without calling `authorizeMessage`. Each host is
 * responsible for deciding whether the input it passes to these APIs is
 * trusted:
 *
 * 1. `runtime.enqueueInternalMessage()` and
 *    `runtime.enqueueInternalMessageInTransaction()` are the trusted-host
 *    runtime API. They require a registered actor type, a registered operation,
 *    and a JSON object payload within the configured payload size limit.
 *    `actorId` is an opaque string and may be empty. They do not call
 *    `authorizeMessage`; code that exposes them to untrusted input
 *    is responsible for authenticating that input.
 * 2. `receiveTransmitEnvelope()` in `src/transmit.ts` is the durable transmit
 *    route. The host route that receives an envelope must authenticate the
 *    sender before handing it to the runtime. It enqueues with the
 *    `transmit:<effectId>` idempotency key. Repository idempotency is scoped to
 *    `(actor_type, actor_id, idempotency_key)`: replaying the same envelope for
 *    the same actor returns the first message, the same effect ID for another
 *    actor creates a separate message, and reusing the key for the same actor
 *    with a different invocation raises `IdempotencyConflict`. Idempotency is
 *    retained only while the matching message row exists; retention pruning
 *    lets a later call with the same key create and execute a new message.
 * 3. The browser tab host in `src/browser/tab-host.ts` performs work for a
 *    connected same-origin tab. Its `BroadcastChannel` carries no
 *    authentication, so the trust boundary is the origin, like the rest of the
 *    browser protocol. It enqueues each request with the `tab:<requestId>`
 *    idempotency key (deduplicating retried requests for the same actor) and
 *    then calls the authorized `MessageReference.wait()` path to read the
 *    result. That wait authorizes the read at the start of the wait; it does
 *    not gate the enqueue, so the internal message can execute even when the
 *    host returns `Unauthorized` for the result. `parseTabMessage()` validates
 *    protocol, version, and kind but not `requestId`: a missing request ID is
 *    interpolated as `tab:undefined`, and an empty one produces bare `tab:`.
 *
 * This contract covers the host-facing callers of the two runtime internal
 * enqueue methods. Other runtime-internal writes that use
 * `deliveryMode: "internal"` (actor outbound messages, effect success and
 * failure callbacks, reminders, dead-letter retries, and effect recovery) are
 * created inside repository and runtime processing rather than through these
 * entry points.
 *
 * Any other reference to the internal enqueue methods is an exception that
 * must be added to this contract. A message enqueued by an internal path is
 * still authorized when a caller later reads it: `status()`, `result()`,
 * `outcome()`, and `wait()` ask `authorizeMessage` again with the read's
 * authorization context, so a reader without authorization receives
 * `Unauthorized` even though the internal message may have executed. A message
 * stored with an empty actor ID is authorized with that same empty value:
 * `authorizationInputSchema` accepts the stored value for durable reads, and
 * `runtime.findBy()` authorizes the stored operation the same way before
 * resolving to `undefined` when denied. `snapshotAuthorizationInputSchema`
 * keeps requiring a non-empty actor ID because snapshots take an actor
 * reference.
 */

export const internalEnqueueDeliveryMode = "internal" as const
export const internalEnqueueDeliveryModeSchema = z.literal(internalEnqueueDeliveryMode)

export const transmitIdempotencyKeyPrefix = "transmit:" as const
export const tabHostIdempotencyKeyPrefix = "tab:" as const
export const internalEnqueueIdempotencyKeyPrefixSchema = z.enum([
  transmitIdempotencyKeyPrefix,
  tabHostIdempotencyKeyPrefix,
])

/**
 * Every source file in `src/` that calls, defines, or otherwise references
 * `enqueueInternalMessage()` or `enqueueInternalMessageInTransaction()`. The
 * contract test scans `src/` and fails when another file starts referencing
 * either method or an allowlisted file gains another reference, so a new
 * internal exception cannot be added without recording it here.
 */
export const internalEnqueueSourceFiles = [
  "src/runtime.ts",
  "src/transmit.ts",
  "src/browser/tab-host.ts",
] as const
export const internalEnqueueSourceFileSchema = z.enum(internalEnqueueSourceFiles)

export const internalAuthorizationExceptionNames = [
  "runtime.enqueueInternalMessage",
  "runtime.enqueueInternalMessageInTransaction",
  "receiveTransmitEnvelope",
  "browserTabHost",
] as const
export const internalAuthorizationExceptionNameSchema = z.enum(internalAuthorizationExceptionNames)

/**
 * One documented internal authorization exception. `callsAuthorizeMessage` is
 * always false for these paths: the runtime does not call `authorizeMessage`
 * before enqueueing. Each path's host decides whether the input is trusted and
 * authorizes later result reads separately.
 * `idempotencyKeyPrefix` is null when the caller supplies its own key (the
 * runtime methods take an optional idempotencyKey), and names the fixed prefix
 * when the path builds its own deduplication key.
 */
export const internalAuthorizationExceptionSchema = z
  .object({
    name: internalAuthorizationExceptionNameSchema,
    sourceFile: internalEnqueueSourceFileSchema,
    callsAuthorizeMessage: z.literal(false),
    idempotencyKeyPrefix: internalEnqueueIdempotencyKeyPrefixSchema.nullable(),
  })
  .strict()
export type InternalAuthorizationException = z.infer<typeof internalAuthorizationExceptionSchema>

export const internalAuthorizationExceptions = [
  {
    name: "runtime.enqueueInternalMessage",
    sourceFile: "src/runtime.ts",
    callsAuthorizeMessage: false,
    idempotencyKeyPrefix: null,
  },
  {
    name: "runtime.enqueueInternalMessageInTransaction",
    sourceFile: "src/runtime.ts",
    callsAuthorizeMessage: false,
    idempotencyKeyPrefix: null,
  },
  {
    name: "receiveTransmitEnvelope",
    sourceFile: "src/transmit.ts",
    callsAuthorizeMessage: false,
    idempotencyKeyPrefix: transmitIdempotencyKeyPrefix,
  },
  {
    name: "browserTabHost",
    sourceFile: "src/browser/tab-host.ts",
    callsAuthorizeMessage: false,
    idempotencyKeyPrefix: tabHostIdempotencyKeyPrefix,
  },
] as const satisfies readonly InternalAuthorizationException[]

/**
 * The shape of a message row stored by any internal enqueue path. The row's
 * `delivery_mode` is `"internal"`, and its status is the normal message status
 * (`ready` before a worker claims it, `completed` after execution). `actorId`
 * and `idempotencyKey` are opaque strings: the runtime does not reject empty
 * values, and an omitted idempotency key is stored as null. A row stored with
 * an empty actor ID still authorizes later durable reads and lookups with
 * `actorId: ""`; the authorization input contract admits that stored value.
 */
export const internalEnqueuedMessageStatusSchema = z.enum([
  "ready",
  "claimed",
  "completed",
  "rejected",
  "dead",
  "unknown",
])

export const internalEnqueuedMessageSchema = z
  .object({
    actorType: z.string().min(1),
    actorId: z.string(),
    operation: z.string().min(1),
    deliveryMode: internalEnqueueDeliveryModeSchema,
    idempotencyKey: z.string().nullable(),
    status: internalEnqueuedMessageStatusSchema,
  })
  .strict()
export type InternalEnqueuedMessage = z.infer<typeof internalEnqueuedMessageSchema>

/**
 * A transmit envelope with a non-empty effect ID uses the idempotency key
 * `transmit:<effectId>`. For the same actor, repeated identical envelopes
 * return the first message. Repository idempotency is keyed by
 * `(actor_type, actor_id, idempotency_key)`: another actor with the same effect
 * ID gets a separate message, and reusing the key for the same actor with a
 * different invocation raises `IdempotencyConflict`. The key deduplicates only
 * while the message row exists; retention pruning allows a later call with the
 * same key to create a new message.
 */
export const transmitIdempotencyKeySchema = z
  .string()
  .startsWith(transmitIdempotencyKeyPrefix)
  .refine(
    (value) => value.length > transmitIdempotencyKeyPrefix.length,
    "transmit idempotency key must include an effect ID",
  )

/**
 * The browser tab host keys each invocation by `tab:<requestId>`. For the same
 * actor, repeated requests with the same request ID deduplicate to the same
 * internal message; repository idempotency is scoped per actor. The key is
 * retained only while the message row exists. `parseTabMessage()` does not
 * validate `requestId`: a missing field yields `tab:undefined`, which this
 * schema accepts, while an empty field yields bare `tab:`, which it rejects.
 */
export const tabHostIdempotencyKeySchema = z
  .string()
  .startsWith(tabHostIdempotencyKeyPrefix)
  .refine(
    (value) => value.length > tabHostIdempotencyKeyPrefix.length,
    "tab host idempotency key must include a request ID",
  )

/**
 * The text of the `Unauthorized` error the tab host returns when its runtime
 * has no `authorizeMessage` callback or that callback denies the message read.
 * The host enqueues with the `tab:<requestId>` key and then calls
 * `MessageReference.wait()`, which authorizes the read before waiting. The
 * enqueue itself is not authorized, so the internal message may still execute
 * when the host returns this denial.
 */
export const tabHostAuthorizationDenialText =
  "Unauthorized: actor message is not authorized: authorizeMessage returned false; " +
  "authorization denies by default, so set authorizeMessage in configure()"

export const internalAuthorizationPolicySchema = z.enum(["absent", "explicitDeny"])

export const tabHostAuthorizationDenialSchema = z
  .object({
    policy: internalAuthorizationPolicySchema,
    errorName: z.literal("Unauthorized"),
    errorText: z.literal(tabHostAuthorizationDenialText),
  })
  .strict()
  .superRefine((denial, context) => {
    const parsed = authorizationDenialSchema.safeParse({
      kind: "message",
      callback: "authorizeMessage",
      name: denial.errorName,
      text: denial.errorText,
    })
    if (!parsed.success) {
      context.addIssue({
        code: "custom",
        message: parsed.error.issues.map((issue) => issue.message).join("; "),
      })
    }
  })
export type TabHostAuthorizationDenial = z.infer<typeof tabHostAuthorizationDenialSchema>

/**
 * The read paths that authorize an internal message again. They are the same
 * durable message reads the public authorization contract defines, and each
 * one raises `Unauthorized` when `authorizeMessage` denies the read.
 */
export const internalEnqueuedMessageReadPaths = durableMessageReadPaths
export type InternalEnqueuedMessageReadPath = (typeof durableMessageReadPaths)[number]
