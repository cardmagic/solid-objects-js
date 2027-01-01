import { z } from "zod"
import { authorizationDenialSchema, durableMessageReadPaths } from "./authorization.js"

/**
 * Internal delivery authorization exceptions.
 *
 * Public message boundaries (`sendMessage()`, `invoke()`, and the reference
 * methods that read or wait on a message) call `authorizeMessage`. Three
 * trusted-host paths enqueue messages with `deliveryMode: "internal"` without
 * calling `authorizeMessage`, because the host has already decided that the
 * message may run:
 *
 * 1. `runtime.enqueueInternalMessage()` and
 *    `runtime.enqueueInternalMessageInTransaction()` are the trusted-host
 *    runtime API. They check that the actor registers the operation and that
 *    the payload is a JSON object, then enqueue an internal message. They do
 *    not call `authorizeMessage`; callers that expose them to untrusted input
 *    are responsible for authenticating that input.
 * 2. `receiveTransmitEnvelope()` in `src/transmit.ts` is the durable
 *    transmit route. The host route that receives an envelope must
 *    authenticate the sender before handing it to the runtime.
 *    `receiveTransmitEnvelope()` deduplicates repeated delivery with the
 *    `transmit:<effectId>` idempotency key.
 * 3. The browser tab host in `src/browser/tab-host.ts` performs work for a
 *    connected tab. It enqueues the request with the `tab:<requestId>`
 *    idempotency key and then reads the result through the authorized
 *    `MessageReference.wait()` path.
 *
 * Any other caller of the internal enqueue methods is an exception that must
 * be added to this contract. A message enqueued by an internal path is still
 * authorized when a caller later reads it: `status()`, `result()`, `outcome()`,
 * and `wait()` ask `authorizeMessage` again with the read's authorization
 * context, so a reader without authorization receives `Unauthorized` even
 * though the internal message itself ran.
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
 * Every source file in `src/` that calls `enqueueInternalMessage()` or
 * `enqueueInternalMessageInTransaction()`. The contract test scans `src/` and
 * fails when another file starts calling either method, so a new internal
 * exception cannot be added without recording it here.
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
 * always false for these paths: the trusted host owns the authorization
 * decision, and the runtime does not call `authorizeMessage` before enqueueing.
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
 * (`ready` before a worker claims it, `completed` after execution).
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
    actorId: z.string().min(1),
    operation: z.string().min(1),
    deliveryMode: internalEnqueueDeliveryModeSchema,
    idempotencyKey: z.string().min(1).nullable(),
    status: internalEnqueuedMessageStatusSchema,
  })
  .strict()
export type InternalEnqueuedMessage = z.infer<typeof internalEnqueuedMessageSchema>

/**
 * A transmit envelope with a non-empty effect ID uses the idempotency key
 * `transmit:<effectId>`. Repeated envelopes with the same effect ID therefore
 * return the first message instead of creating a second one.
 */
export const transmitIdempotencyKeySchema = z
  .string()
  .startsWith(transmitIdempotencyKeyPrefix)
  .refine(
    (value) => value.length > transmitIdempotencyKeyPrefix.length,
    "transmit idempotency key must include an effect ID",
  )

/**
 * The browser tab host keys each invocation by
 * `tab:<requestId>`. Repeated requests for the same request ID deduplicate to
 * the same internal message.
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
 * has no `authorizeMessage` callback or that callback denies the read. The
 * internal message has already executed once by the time the host reads the
 * result through `MessageReference.wait()`, and that read is authorized like
 * any other durable message read.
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
