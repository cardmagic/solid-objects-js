import { z } from "zod"

/**
 * Contract for authorization at the core runtime's public send, call, and read
 * boundaries.
 *
 * This contract covers the `SolidObjectsRuntime` methods exercised against the
 * SQL database adapters by `test/contracts/authorization.property.test.ts`.
 * The Cloudflare host adapter exposes its own host request surface and is not
 * described by these schemas.
 *
 * The runtime asks its configured policy callbacks before any of these public
 * paths can act:
 *
 * - `runtime.sendMessage()` and the actor-reference `send` path require
 *   `authorizeMessage`.
 * - `runtime.invoke()` and the actor-reference call path require
 *   `authorizeMessage` for a message operation and `authorizeQuery` for a
 *   query operation.
 * - `runtime.snapshot()` and `runtime.snapshotWithIncarnation()` require
 *   `authorizeQuery` with the reserved `__snapshot__` operation.
 * - `runtime.findBy()` authorizes the stored message's operation; a denied
 *   lookup resolves to absent (`undefined`) instead of raising `Unauthorized`.
 * - Durable message `status`, `result`, `outcome`, and `wait` reads authorize
 *   the stored message's operation again with the read's authorization context.
 *
 * The callback receives the actor type, actor id, operation, arguments where
 * applicable, and authorization context. No configured callback means deny:
 * the boundary raises `Unauthorized` and writes nothing. A denied send or call
 * leaves messages, instances, effects, and dead letters exactly as they were.
 * Property tests in `test/contracts/authorization.property.test.ts` check these
 * rules against SQLite-backed runtimes.
 *
 * A denial never writes to storage. A denied send or call raises `Unauthorized`
 * from the entry point and the row counts for messages, instances, effects,
 * and dead letters stay exactly as they were before the call. A denied lookup
 * resolves to absent and a denied durable read raises `Unauthorized` without
 * returning the stored status or result.
 */

const identifierSchema = z.string().min(1)
const callbackNameSchema = z.enum(["authorizeMessage", "authorizeQuery"])
const messageCallbackSchema = z.literal("authorizeMessage")
const queryCallbackSchema = z.literal("authorizeQuery")

/**
 * The two policy callbacks that guard public entry points. A runtime created
 * without either callback behaves as if the callback returned false: the
 * boundary throws `Unauthorized` instead of falling back to shared access.
 */
export const authorizationCallbackNameSchema = callbackNameSchema

/**
 * The public authorization paths covered by this contract. `runtime.invoke()`
 * and the actor-reference call path choose their callback from whether the
 * invoked operation is a message operation or a query operation.
 */
export const publicAuthorizationPaths = [
  "runtime.sendMessage",
  "runtime.invoke",
  "reference.send",
  "reference.call",
  "runtime.snapshot",
  "runtime.snapshotWithIncarnation",
  "runtime.findBy",
  "message.status",
  "message.result",
  "message.outcome",
  "message.wait",
] as const
export type PublicAuthorizationPath = (typeof publicAuthorizationPaths)[number]
export const publicAuthorizationPathSchema = z.enum(publicAuthorizationPaths)

/**
 * Snapshot reads are authorized as queries under this reserved operation name.
 * A policy that allows a query operation does not automatically allow a
 * snapshot of the actor; it must allow `__snapshot__` explicitly.
 */
export const snapshotAuthorizationOperation = "__snapshot__" as const
export type SnapshotAuthorizationOperation = typeof snapshotAuthorizationOperation
export const snapshotAuthorizationOperationSchema = z.literal(snapshotAuthorizationOperation)

const authorizationContextSchema = z.unknown().optional()

const authorizationInputShape = {
  actorType: identifierSchema,
  actorId: identifierSchema,
  operation: identifierSchema,
  arguments: z.record(z.string(), z.unknown()),
  authorizationContext: authorizationContextSchema,
}

/**
 * Input passed to `authorizeMessage` for `runtime.sendMessage()`,
 * `runtime.invoke()`, and actor-reference send or message-call paths, and to
 * `authorizeQuery` for query calls, `runtime.findBy()`, and snapshot reads.
 * The callback sees the target actor, the operation name, the arguments value
 * (or an empty object when none were supplied), and the caller's
 * authorization context, so its decision can depend on all of them.
 */
export const authorizationInputSchema = z.object(authorizationInputShape).strict()
export type AuthorizationInput = z.infer<typeof authorizationInputSchema>

const emptyArgumentsSchema = z.record(z.string(), z.unknown()).superRefine((value, context) => {
  if (Object.keys(value).length !== 0) {
    context.addIssue({
      code: "custom",
      message: "snapshot authorization arguments must be an empty object",
    })
  }
})

/**
 * Snapshot reads for both `runtime.snapshot()` and
 * `runtime.snapshotWithIncarnation()` always pass the reserved `__snapshot__`
 * operation and empty arguments to `authorizeQuery`. They carry no
 * caller-supplied query operation, so a policy that grants access to
 * individual getters still needs a separate decision for the snapshot itself.
 */
export const snapshotAuthorizationInputSchema = z
  .object({
    ...authorizationInputShape,
    operation: snapshotAuthorizationOperationSchema,
    arguments: emptyArgumentsSchema,
  })
  .strict()
export type SnapshotAuthorizationInput = z.infer<typeof snapshotAuthorizationInputSchema>

const authorizationDenialTextSchema = z
  .string()
  .refine(
    (value) => value.startsWith("Unauthorized: actor "),
    "denial text must start with the Unauthorized actor prefix",
  )

/**
 * The error a denied public boundary raises. A runtime with no callback says
 * `authorizeMessage` or `authorizeQuery` returned false, and the message
 * names the callback to configure so callers know where the decision belongs.
 * `kind` is the boundary's own classification, not a caller-supplied label.
 */
export const authorizationDenialSchema = z
  .object({
    kind: z.enum(["message", "query"]),
    callback: callbackNameSchema,
    name: z.literal("Unauthorized"),
    text: authorizationDenialTextSchema,
  })
  .strict()
  .superRefine((denial, context) => {
    const expectedCallback =
      denial.kind === "message" ? messageCallbackSchema.value : queryCallbackSchema.value
    if (denial.callback !== expectedCallback) {
      context.addIssue({
        code: "custom",
        message: `a denied ${denial.kind} boundary must name ${expectedCallback}`,
      })
    }
    const expectedPrefix = `Unauthorized: actor ${denial.kind} is not authorized: `
    if (!denial.text.startsWith(expectedPrefix)) {
      context.addIssue({
        code: "custom",
        message: `a denied ${denial.kind} boundary must start with "${expectedPrefix}"`,
      })
    }
    const expectedSuffix = `${denial.callback} returned false; authorization denies by default, so set ${denial.callback} in configure()`
    if (!denial.text.endsWith(expectedSuffix)) {
      context.addIssue({
        code: "custom",
        message: `a denied ${denial.kind} boundary must end with "${expectedSuffix}"`,
      })
    }
  })
export type AuthorizationDenial = z.infer<typeof authorizationDenialSchema>

/**
 * Durable message reads (`status`, `result`, `outcome`, and `wait`) each
 * authorize their stored message's operation again with the authorization
 * context supplied to the read, not the context of the original send. Revoking
 * a caller's authorization affects every read even when the caller previously
 * saw the message from a send or lookup. A denied read raises `Unauthorized`
 * without returning the stored status or result.
 */
export const durableMessageReadPaths = ["status", "result", "outcome", "wait"] as const
export type DurableMessageReadPath = (typeof durableMessageReadPaths)[number]

/**
 * A denied `runtime.findBy()` lookup resolves to `undefined` (absent) instead
 * of raising `Unauthorized`. A denied caller receives the same absent value as
 * for a message id or idempotency key that does not exist.
 */
export const deniedLookupOutcomeSchema = z.undefined()
export type DeniedLookupOutcome = z.infer<typeof deniedLookupOutcomeSchema>

/**
 * The four tables a denied public boundary must leave untouched. A send or
 * call that is denied before enqueueing writes neither its message nor the
 * target instance row, so a fresh runtime remains empty and an existing
 * runtime keeps its exact row counts.
 */
export const authorizationStorageCountsSchema = z
  .object({
    messages: z.number().int().nonnegative(),
    instances: z.number().int().nonnegative(),
    effects: z.number().int().nonnegative(),
    deadLetters: z.number().int().nonnegative(),
  })
  .strict()
export type AuthorizationStorageCounts = z.infer<typeof authorizationStorageCountsSchema>
