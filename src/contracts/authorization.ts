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
 *   A lookup of an idempotency key the actor remembers after its message row
 *   was pruned authorizes the remembered operation instead: an allowed lookup
 *   raises `MessagePruned` and a denied lookup resolves to `undefined`.
 * - Durable message `status`, `result`, `outcome`, and `wait` reads authorize
 *   the stored message's operation again with the read's authorization context.
 *   A reference whose message id is missing or whose request id does not match
 *   the stored row fails closed with `Unauthorized("message result is not
 *   authorized")` before any callback runs.
 *
 * The callback receives the actor type, actor id, operation, arguments where
 * applicable, and authorization context. Public actor references and transmit
 * envelopes require a non-empty actor id, but a message enqueued through an
 * internal host path can store an empty one; durable reads and `findBy()`
 * lookups of that message authorize with the stored empty actor id (see
 * `src/contracts/authorization-internal.ts`). No configured callback means
 * deny: a send, call, snapshot, or durable read raises `Unauthorized` and
 * writes nothing; a denied `findBy()` resolves to `undefined`. A denied send
 * or call leaves messages, instances, effects, and dead letters exactly as
 * they were.
 * Property tests in `test/contracts/authorization.property.test.ts` check these
 * rules against SQLite-backed runtimes.
 *
 * A denial never writes to storage. A denied send, call, snapshot, or durable
 * read raises `Unauthorized` from the entry point and the row counts for
 * messages, instances, effects, and dead letters stay exactly as they were
 * before the call. A denied lookup resolves to `undefined` and a denied
 * durable read raises `Unauthorized` without returning the stored status or
 * result.
 */

const identifierSchema = z.string().min(1)
// Public actor references (`runtime.ref()`) and transmit envelopes reject an
// empty actor ID, but an internal enqueue path can store one. Durable reads
// and lookups of such a message authorize with the stored value, so the
// shared authorization input shape accepts any string for `actorId`. Snapshot
// inputs come from an actor reference, so `snapshotAuthorizationInputSchema`
// still requires a non-empty actor ID.
const storedActorIdSchema = z.string()
const callbackNameSchema = z.enum(["authorizeMessage", "authorizeQuery"])
const messageCallbackSchema = z.literal("authorizeMessage")
const queryCallbackSchema = z.literal("authorizeQuery")

/**
 * The two policy callbacks that guard public entry points. A runtime created
 * without either callback behaves as if the callback returned false: a send,
 * call, snapshot, or durable read throws `Unauthorized` instead of falling
 * back to shared access, and `findBy()` resolves to `undefined`.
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

const authorizationInputShape = {
  actorType: identifierSchema,
  actorId: storedActorIdSchema,
  operation: identifierSchema,
  arguments: z.record(z.string(), z.json()),
  authorizationContext: z.unknown(),
}

/**
 * Input passed to `authorizeMessage` or `authorizeQuery`. Sends and message
 * calls use `authorizeMessage`; query calls and snapshot reads use
 * `authorizeQuery`. `runtime.invoke()` and `runtime.findBy()` choose between
 * `authorizeMessage` and `authorizeQuery` by operation kind — the invoked
 * operation, or the stored (or remembered) message's operation. The callback
 * sees the target actor, the operation name, the arguments value (or an empty
 * object when none were supplied), and the caller's authorization context, so
 * its decision can depend on all of them.
 *
 * `actorType` and `operation` are non-empty. `actorId` is any string: public
 * actor references and transmit envelopes require a non-empty actor ID, but a
 * message enqueued through an internal host path can store an empty one, and
 * durable reads and lookups of that message authorize with the stored value.
 */
export const authorizationInputSchema = z.object(authorizationInputShape).strict()
export type AuthorizationInput = z.infer<typeof authorizationInputSchema>

const emptyArgumentsSchema = z.record(z.string(), z.json()).superRefine((value, context) => {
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
 * A snapshot takes an actor reference, whose actor ID `runtime.ref()` requires
 * to be non-empty, so snapshot inputs keep the non-empty actor ID rule.
 */
export const snapshotAuthorizationInputSchema = z
  .object({
    ...authorizationInputShape,
    actorId: identifierSchema,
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
 * The error a denied send, call, snapshot, or durable read boundary raises. A
 * runtime with no callback says `authorizeMessage` or `authorizeQuery` returned
 * false, and the message names the callback to configure so callers know where
 * the decision belongs. `kind` is the boundary's own classification, not a
 * caller-supplied label. A denied `runtime.findBy()` resolves to `undefined`
 * instead of raising, and a missing or mismatched message reference raises the
 * separate fail-closed `messageReferenceDenialSchema`.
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
 * Fail-closed denial for a durable message read whose reference does not name
 * a stored message: the message id is missing, or the stored row carries a
 * different request id. `status`, `result`, `outcome`, and `wait` all raise
 * `Unauthorized` with this fixed text before any `authorizeMessage` or
 * `authorizeQuery` callback runs, return no stored status or result, and leave
 * storage unchanged. This keeps the `Unauthorized` name of a callback denial
 * but is separate from `authorizationDenialSchema`, whose rules describe a
 * policy callback that returned false.
 */
export const messageReferenceDenialText = "message result is not authorized" as const

export const messageReferenceDenialSchema = z
  .object({
    referenceState: z.enum(["missing", "mismatched"]),
    name: z.literal("Unauthorized"),
    text: z.literal(`Unauthorized: ${messageReferenceDenialText}`),
    callbackInvocations: z.literal(0),
  })
  .strict()
export type MessageReferenceDenial = z.infer<typeof messageReferenceDenialSchema>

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
 * for a message id or idempotency key that does not exist, and the lookup
 * writes nothing. An allowed lookup of a remembered idempotency key whose
 * message row was pruned instead raises `MessagePruned`; see
 * `prunedIdempotencyKeyLookupSchema`.
 */
export const deniedLookupOutcomeSchema = z.undefined()
export type DeniedLookupOutcome = z.infer<typeof deniedLookupOutcomeSchema>

/**
 * The remembered operation kinds a pruned idempotency key lookup can
 * authorize. The kind comes from the operation the actor completed before its
 * message row was pruned.
 */
export const prunedLookupOperationKinds = ["message", "query"] as const
export const prunedLookupOperationKindSchema = z.enum(prunedLookupOperationKinds)
export type PrunedLookupOperationKind = (typeof prunedLookupOperationKinds)[number]

/**
 * The policy states a pruned idempotency key lookup can run under: a
 * configured callback allows or denies the remembered operation, or the
 * runtime has no callback configured.
 */
export const prunedLookupPolicies = ["allow", "deny", "unconfigured"] as const
export const prunedLookupPolicySchema = z.enum(prunedLookupPolicies)
export type PrunedLookupPolicy = (typeof prunedLookupPolicies)[number]

/**
 * Outcome of `runtime.findBy()` for an idempotency key the actor remembers
 * after retention pruned the message row. The remembered turn supplies the
 * operation and arguments. The lookup chooses the callback by the remembered
 * operation's kind — `authorizeMessage` for a message operation,
 * `authorizeQuery` for a query operation — and passes the remembered operation
 * and arguments with the current read's authorization context. An allowed
 * lookup raises `MessagePruned`; a denied lookup resolves to `undefined`, like
 * a key that was never sent, and writes nothing. With no callback configured
 * the lookup behaves as a denial: no callback runs and the lookup resolves to
 * `undefined`.
 */
export const prunedIdempotencyKeyLookupSchema = z
  .object({
    operationKind: prunedLookupOperationKindSchema,
    callback: callbackNameSchema.optional(),
    input: authorizationInputSchema.optional(),
    policy: prunedLookupPolicySchema,
    outcome: z.enum(["MessagePruned", "absent"]),
  })
  .strict()
  .superRefine((lookup, context) => {
    if (lookup.policy === "unconfigured") {
      if (lookup.callback !== undefined || lookup.input !== undefined) {
        context.addIssue({
          code: "custom",
          message: "an unconfigured policy runs no authorization callback",
        })
      }
      if (lookup.outcome !== "absent") {
        context.addIssue({
          code: "custom",
          message: "an unconfigured policy resolves a pruned lookup to undefined",
        })
      }
      return
    }

    const expectedCallback =
      lookup.operationKind === "message" ? messageCallbackSchema.value : queryCallbackSchema.value
    if (lookup.callback !== expectedCallback) {
      context.addIssue({
        code: "custom",
        message: `a pruned ${lookup.operationKind} lookup must call ${expectedCallback}`,
      })
    }
    if (lookup.input === undefined) {
      context.addIssue({
        code: "custom",
        message: "a configured policy receives the remembered operation as input",
      })
    }
    const expectedOutcome = lookup.policy === "allow" ? "MessagePruned" : "absent"
    if (lookup.outcome !== expectedOutcome) {
      context.addIssue({
        code: "custom",
        message: `a ${lookup.policy} pruned lookup must resolve to ${expectedOutcome}`,
      })
    }
  })
export type PrunedIdempotencyKeyLookup = z.infer<typeof prunedIdempotencyKeyLookupSchema>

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
