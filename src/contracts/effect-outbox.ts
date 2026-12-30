import { z } from "zod"

const identifierSchema = z.string().min(1)

const jsonTextSchema = z.string().superRefine((text, context) => {
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === undefined) {
      context.addIssue({ code: "custom", message: "JSON text cannot be undefined", path: [] })
    }
  } catch {
    context.addIssue({ code: "custom", message: "text is not valid JSON", path: [] })
  }
})

const nonNegativeIntegerSchema = z.number().int().min(0)

const positiveIntegerSchema = z.number().int().min(1)

const timestampSchema = nonNegativeIntegerSchema

const deliveryModeSchema = z.enum(["async", "sync", "internal"])

/**
 * The lifecycle state of a row in the effects outbox table.
 *
 * Pending effects are eligible to be claimed. Processing effects are claimed by
 * one delivering process. Completed and dead effects are terminal. A stale
 * claimant can no longer transition a processing effect it no longer owns.
 */
export const effectStatusSchema = z.enum(["pending", "processing", "completed", "dead"])
export type EffectStatus = z.infer<typeof effectStatusSchema>

/**
 * A normalized view of one row in the effects outbox table, joined with the
 * actor type and actor id of the origin instance.
 *
 * `attemptCount` counts every claim of the effect, not only handler failures:
 * a claim that is lost and reclaimed by another process increments again, so
 * `attemptCount` can exceed `maxAttempts` after repeated claim losses.
 * `maxAttempts` bounds the retryable failures recorded through `failEffect`,
 * which moves the effect to `dead` at or beyond the limit.
 */
export const effectRecordSchema = z
  .object({
    effectId: identifierSchema,
    messageId: identifierSchema,
    instanceId: identifierSchema,
    actorType: identifierSchema,
    actorId: identifierSchema,
    name: identifierSchema,
    argumentsJson: jsonTextSchema,
    successOperation: identifierSchema.nullable(),
    failureOperation: identifierSchema.nullable(),
    status: effectStatusSchema,
    attemptCount: nonNegativeIntegerSchema,
    maxAttempts: positiveIntegerSchema,
    availableAtMilliseconds: timestampSchema,
    claimedBy: identifierSchema.nullable(),
    resultJson: jsonTextSchema.nullable(),
    errorJson: jsonTextSchema.nullable(),
  })
  .strict()
  .superRefine((effect, context) => {
    if (effect.status === "processing" && effect.claimedBy === null) {
      context.addIssue({
        code: "custom",
        message: "a processing effect is claimed by the delivering process",
        path: ["claimedBy"],
      })
    }
    if (effect.status !== "processing" && effect.claimedBy !== null) {
      context.addIssue({
        code: "custom",
        message: "only a processing effect keeps a claimant",
        path: ["claimedBy"],
      })
    }
    if (
      effect.attemptCount === 0 &&
      (effect.status === "processing" || effect.status === "completed" || effect.status === "dead")
    ) {
      context.addIssue({
        code: "custom",
        message: "a claimed, completed or dead effect has been attempted at least once",
        path: ["attemptCount"],
      })
    }
    if (effect.status === "dead" && effect.errorJson === null) {
      context.addIssue({
        code: "custom",
        message: "a dead effect records the error that stopped it",
        path: ["errorJson"],
      })
    }
    if (effect.status !== "completed" && effect.resultJson !== null) {
      context.addIssue({
        code: "custom",
        message: "only a completed effect records a result",
        path: ["resultJson"],
      })
    }
  })
export type EffectRecord = z.infer<typeof effectRecordSchema>

/**
 * An effect row that is about to be written must exist only if the turn that
 * staged it commits. Recovery-managed effects that were staged with a
 * recovery operation are retired by the recovery coordinator instead of the
 * ordinary delivery path; they still obey the staging precondition.
 */
export const effectStagingPreconditionSchema = z
  .object({
    turnMessageId: identifierSchema,
    turnCommitted: z.boolean(),
    effect: effectRecordSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (!value.turnCommitted) {
      context.addIssue({
        code: "custom",
        message: "an effect row exists only if the turn that staged it committed",
        path: ["effect"],
      })
    }
    if (value.effect.messageId !== value.turnMessageId) {
      context.addIssue({
        code: "custom",
        message: "the effect row belongs to its staging turn",
        path: ["effect", "messageId"],
      })
    }
  })
export type EffectStagingPrecondition = z.infer<typeof effectStagingPreconditionSchema>

/**
 * The four ways a turn that staged effects can finish: commit, raise, reject,
 * or lose its activation fence before it can commit.
 */
export const effectStagingOutcomeSchema = z.enum(["commit", "raise", "reject", "lose-fence"])
export type EffectStagingOutcome = z.infer<typeof effectStagingOutcomeSchema>

/**
 * The identity of one effect intent staged by a turn: the effect name, its
 * serialized arguments, and the success and failure operations its result
 * messages invoke.
 */
export const stagedEffectIntentSchema = z
  .object({
    name: identifierSchema,
    argumentsJson: jsonTextSchema,
    successOperation: identifierSchema.nullable(),
    failureOperation: identifierSchema.nullable(),
  })
  .strict()
export type StagedEffectIntent = z.infer<typeof stagedEffectIntentSchema>

function stagedEffectDescriptorKey(intent: StagedEffectIntent): string {
  return JSON.stringify([
    intent.name,
    intent.argumentsJson,
    intent.successOperation,
    intent.failureOperation,
  ])
}

function persistedEffectDescriptorKey(effect: EffectRecord): string {
  return JSON.stringify([
    effect.name,
    effect.argumentsJson,
    effect.successOperation,
    effect.failureOperation,
  ])
}

/**
 * A committed turn persists every effect it staged, with the name, arguments,
 * and success and failure operations the turn staged. A turn that raised,
 * rejected, or lost its fence persists no effect row.
 */
export const effectStagingPostconditionSchema = z
  .object({
    turnMessageId: identifierSchema,
    outcome: effectStagingOutcomeSchema,
    stagedEffectCount: nonNegativeIntegerSchema,
    stagedIntents: z.array(stagedEffectIntentSchema),
    persistedEffects: z.array(effectRecordSchema),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.stagedIntents.length !== value.stagedEffectCount) {
      context.addIssue({
        code: "custom",
        message: "the staged intents match the staged effect count",
        path: ["stagedIntents"],
      })
    }
    const seen = new Set<string>()
    for (const [index, effect] of value.persistedEffects.entries()) {
      if (seen.has(effect.effectId)) {
        context.addIssue({
          code: "custom",
          message: "persisted effects have unique effect ids",
          path: ["persistedEffects", index, "effectId"],
        })
      }
      seen.add(effect.effectId)
      if (effect.messageId !== value.turnMessageId) {
        context.addIssue({
          code: "custom",
          message: "persisted effects belong to the stated turn",
          path: ["persistedEffects", index, "messageId"],
        })
      }
    }
    if (value.outcome === "commit") {
      if (value.persistedEffects.length !== value.stagedEffectCount) {
        context.addIssue({
          code: "custom",
          message: "a committed turn persists every staged effect",
          path: ["persistedEffects"],
        })
      } else {
        const stagedKeys = value.stagedIntents.map(stagedEffectDescriptorKey).sort()
        const persistedKeys = value.persistedEffects.map(persistedEffectDescriptorKey).sort()
        if (stagedKeys.some((key, index) => key !== persistedKeys[index])) {
          context.addIssue({
            code: "custom",
            message:
              "a committed turn persists each staged effect with its staged arguments and operations",
            path: ["persistedEffects"],
          })
        }
      }
    } else if (value.persistedEffects.length !== 0) {
      context.addIssue({
        code: "custom",
        message: "a turn that did not commit leaves no effect row behind",
        path: ["persistedEffects"],
      })
    }
  })
export type EffectStagingPostcondition = z.infer<typeof effectStagingPostconditionSchema>

/**
 * An effect may be delivered only while it is processing and claimed by the
 * process that is delivering it.
 */
export const effectDeliveryPreconditionSchema = z
  .object({
    effect: effectRecordSchema,
    processId: identifierSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.effect.status !== "processing") {
      context.addIssue({
        code: "custom",
        message: "an effect may be delivered only while it is claimed for processing",
        path: ["effect", "status"],
      })
    }
    if (value.effect.claimedBy !== value.processId) {
      context.addIssue({
        code: "custom",
        message: "only the claiming process may deliver its effect",
        path: ["effect", "claimedBy"],
      })
    }
  })
export type EffectDeliveryPrecondition = z.infer<typeof effectDeliveryPreconditionSchema>

/**
 * The three ways a claimed effect can leave an ordinary delivery attempt:
 * complete, return to pending for a retry, or end dead.
 */
export const effectDeliveryOutcomeSchema = z.enum(["completed", "pending", "dead"])
export type EffectDeliveryOutcome = z.infer<typeof effectDeliveryOutcomeSchema>

/**
 * The result message enqueued to the origin actor when an effect completes or
 * finally fails. Result messages are delivered internally.
 */
export const resultMessageSchema = z
  .object({
    messageId: identifierSchema,
    actorType: identifierSchema,
    actorId: identifierSchema,
    operation: identifierSchema,
    deliveryMode: z.literal("internal"),
    idempotencyKey: identifierSchema,
  })
  .strict()
  .superRefine((message, context) => {
    if (!message.idempotencyKey.startsWith("effect:")) {
      context.addIssue({
        code: "custom",
        message: "a result message uses the effect result idempotency key form",
        path: ["idempotencyKey"],
      })
    }
  })
export type ResultMessage = z.infer<typeof resultMessageSchema>

/**
 * The idempotency key used for an effect's success or failure result message.
 * Repeated delivery attempts and stale claimants reuse the same key.
 */
export function effectResultIdempotencyKey(
  effectId: string,
  result: "success" | "failure",
): string {
  return `effect:${effectId}:${result}`
}

function sameEffectFields(left: EffectRecord, right: EffectRecord): boolean {
  return (
    left.effectId === right.effectId &&
    left.messageId === right.messageId &&
    left.instanceId === right.instanceId &&
    left.actorType === right.actorType &&
    left.actorId === right.actorId &&
    left.name === right.name &&
    left.argumentsJson === right.argumentsJson &&
    left.successOperation === right.successOperation &&
    left.failureOperation === right.failureOperation &&
    left.maxAttempts === right.maxAttempts
  )
}

function deliveryIdentityMatches(before: EffectRecord, after: EffectRecord): boolean {
  return sameEffectFields(before, after) && before.attemptCount === after.attemptCount
}

function addResultMessageIssues(
  context: z.RefinementCtx,
  options: {
    effect: EffectRecord
    messages: ResultMessage[]
    expected: "success" | "failure" | "none"
    expectedOperation: string | null
  },
): void {
  const { effect, messages, expected, expectedOperation } = options
  if (expected === "none") {
    if (messages.length !== 0) {
      context.addIssue({
        code: "custom",
        message: "a delivery without a result operation enqueues no result message",
        path: ["resultMessages"],
      })
    }
    return
  }
  if (expectedOperation === null) {
    if (messages.length !== 0) {
      context.addIssue({
        code: "custom",
        message: `an effect with no ${expected} operation enqueues no ${expected} result message`,
        path: ["resultMessages"],
      })
    }
    return
  }
  if (messages.length !== 1) {
    context.addIssue({
      code: "custom",
      message: `the ${expected} outcome enqueues exactly one ${expected} result message`,
      path: ["resultMessages"],
    })
    return
  }
  const message = messages[0]
  if (!message) return
  if (message.idempotencyKey !== effectResultIdempotencyKey(effect.effectId, expected)) {
    context.addIssue({
      code: "custom",
      message: "the result message reuses the effect result idempotency key",
      path: ["resultMessages", 0, "idempotencyKey"],
    })
  }
  if (message.operation !== expectedOperation) {
    context.addIssue({
      code: "custom",
      message: `the result message invokes the effect's ${expected} operation`,
      path: ["resultMessages", 0, "operation"],
    })
  }
  if (message.actorType !== effect.actorType || message.actorId !== effect.actorId) {
    context.addIssue({
      code: "custom",
      message: "the result message goes to the origin actor",
      path: ["resultMessages", 0, "actorId"],
    })
  }
}

/**
 * A delivered effect ends completed, returns to pending for a retry, or ends
 * dead after max attempts or a non-retryable error. Completion or final
 * failure enqueues at most one result message to the origin actor. Recovery
 * managed effects staged with a recovery operation retire through the
 * recovery coordinator instead of this ordinary delivery path.
 */
export const effectDeliveryPostconditionSchema = z
  .object({
    before: effectRecordSchema,
    processId: identifierSchema,
    outcome: effectDeliveryOutcomeSchema,
    retryable: z.boolean(),
    after: effectRecordSchema,
    resultMessages: z.array(resultMessageSchema),
  })
  .strict()
  .superRefine((value, context) => {
    const { before, processId, outcome, retryable, after, resultMessages } = value
    if (before.status !== "processing" || before.claimedBy !== processId) {
      context.addIssue({
        code: "custom",
        message: "the delivering process holds the processed effect claim",
        path: ["before"],
      })
    }
    if (!deliveryIdentityMatches(before, after)) {
      context.addIssue({
        code: "custom",
        message: "delivery keeps the effect identity, arguments, operations and attempt count",
        path: ["after"],
      })
    }
    if (after.status !== outcome) {
      context.addIssue({
        code: "custom",
        message: `the effect ends ${outcome}`,
        path: ["after", "status"],
      })
    }
    if (after.status !== "processing" && after.claimedBy !== null) {
      context.addIssue({
        code: "custom",
        message: "a settled effect releases its claimant",
        path: ["after", "claimedBy"],
      })
    }
    if (outcome === "completed") {
      if (after.resultJson === null) {
        context.addIssue({
          code: "custom",
          message: "a completed effect records its handler result",
          path: ["after", "resultJson"],
        })
      }
      if (after.errorJson !== null) {
        context.addIssue({
          code: "custom",
          message: "a completed effect has no error",
          path: ["after", "errorJson"],
        })
      }
      addResultMessageIssues(context, {
        effect: before,
        messages: resultMessages,
        expected: "success",
        expectedOperation: before.successOperation,
      })
      return
    }
    if (outcome === "pending") {
      if (!retryable) {
        context.addIssue({
          code: "custom",
          message: "a non-retryable failure cannot return the effect to pending",
          path: ["retryable"],
        })
      }
      if (before.attemptCount >= before.maxAttempts) {
        context.addIssue({
          code: "custom",
          message: "a retryable failure returns to pending only while attempts remain",
          path: ["before", "attemptCount"],
        })
      }
      if (after.errorJson === null) {
        context.addIssue({
          code: "custom",
          message: "a pending retry records the error that scheduled it",
          path: ["after", "errorJson"],
        })
      }
      if (after.availableAtMilliseconds < before.availableAtMilliseconds) {
        context.addIssue({
          code: "custom",
          message: "a retry is scheduled no earlier than the claimed attempt",
          path: ["after", "availableAtMilliseconds"],
        })
      }
      addResultMessageIssues(context, {
        effect: before,
        messages: resultMessages,
        expected: "none",
        expectedOperation: null,
      })
      return
    }
    if (retryable && before.attemptCount < before.maxAttempts) {
      context.addIssue({
        code: "custom",
        message: "an effect ends dead only after max attempts or a non-retryable error",
        path: ["retryable"],
      })
    }
    if (after.errorJson === null) {
      context.addIssue({
        code: "custom",
        message: "a dead effect records the error that stopped it",
        path: ["after", "errorJson"],
      })
    }
    addResultMessageIssues(context, {
      effect: before,
      messages: resultMessages,
      expected: "failure",
      expectedOperation: before.failureOperation,
    })
  })
export type EffectDeliveryPostcondition = z.infer<typeof effectDeliveryPostconditionSchema>

/**
 * Across all delivery attempts, result messages deduplicate on their effect
 * idempotency keys: at most one success message and at most one failure
 * message per effect. Success messages exist only for completed effects and
 * failure messages only for dead effects.
 */
export const effectResultMessageInvariantsSchema = z
  .object({
    effects: z.array(effectRecordSchema),
    resultMessages: z.array(resultMessageSchema),
  })
  .strict()
  .superRefine((value, context) => {
    const effectById = new Map<string, EffectRecord>()
    for (const [index, effect] of value.effects.entries()) {
      if (effectById.has(effect.effectId)) {
        context.addIssue({
          code: "custom",
          message: "effects have unique effect ids",
          path: ["effects", index, "effectId"],
        })
      }
      effectById.set(effect.effectId, effect)
    }
    const seenKeys = new Set<string>()
    for (const [index, message] of value.resultMessages.entries()) {
      if (seenKeys.has(message.idempotencyKey)) {
        context.addIssue({
          code: "custom",
          message: "at most one result message exists per effect and outcome",
          path: ["resultMessages", index, "idempotencyKey"],
        })
      }
      seenKeys.add(message.idempotencyKey)
      const match = [...effectById.values()].find((effect) => {
        return (
          message.idempotencyKey === effectResultIdempotencyKey(effect.effectId, "success") ||
          message.idempotencyKey === effectResultIdempotencyKey(effect.effectId, "failure")
        )
      })
      if (!match) {
        context.addIssue({
          code: "custom",
          message: "a result message key belongs to a known effect result",
          path: ["resultMessages", index, "idempotencyKey"],
        })
        continue
      }
      if (message.actorType !== match.actorType || message.actorId !== match.actorId) {
        context.addIssue({
          code: "custom",
          message: "a result message goes to the origin actor",
          path: ["resultMessages", index, "actorId"],
        })
      }
      if (message.deliveryMode !== "internal") {
        context.addIssue({
          code: "custom",
          message: "a result message is delivered internally",
          path: ["resultMessages", index, "deliveryMode"],
        })
      }
      if (message.idempotencyKey === effectResultIdempotencyKey(match.effectId, "success")) {
        if (message.operation !== match.successOperation) {
          context.addIssue({
            code: "custom",
            message: "the success result message invokes the effect's success operation",
            path: ["resultMessages", index, "operation"],
          })
        }
        if (match.status !== "completed") {
          context.addIssue({
            code: "custom",
            message: "only a completed effect has a success result message",
            path: ["resultMessages", index, "idempotencyKey"],
          })
        }
      } else {
        if (message.operation !== match.failureOperation) {
          context.addIssue({
            code: "custom",
            message: "the failure result message invokes the effect's failure operation",
            path: ["resultMessages", index, "operation"],
          })
        }
        if (match.status !== "dead") {
          context.addIssue({
            code: "custom",
            message: "only a dead effect has a failure result message",
            path: ["resultMessages", index, "idempotencyKey"],
          })
        }
      }
    }
  })
export type EffectResultMessageInvariants = z.infer<typeof effectResultMessageInvariantsSchema>

/**
 * One delivery event observed by a deduplicating sink: an effect id and the
 * attempt number that reached the sink.
 */
export const effectDeliverySchema = z
  .object({
    effectId: identifierSchema,
    attempt: positiveIntegerSchema,
  })
  .strict()
export type EffectDelivery = z.infer<typeof effectDeliverySchema>

/**
 * After recovery and draining, every committed effect is completed or dead,
 * every committed effect was delivered at least once, and the deduplicating
 * sink applied every effect id exactly once.
 */
export const effectDrainPostconditionSchema = z
  .object({
    committedEffectIds: z.array(identifierSchema),
    effects: z.array(effectRecordSchema),
    deliveries: z.array(effectDeliverySchema),
    appliedEffectIds: z.array(identifierSchema),
  })
  .strict()
  .superRefine((value, context) => {
    const effectById = new Map<string, EffectRecord>()
    for (const [index, effect] of value.effects.entries()) {
      effectById.set(effect.effectId, effect)
      if (
        value.effects.some(
          (other, otherIndex) => otherIndex < index && other.effectId === effect.effectId,
        )
      ) {
        context.addIssue({
          code: "custom",
          message: "effects have unique effect ids",
          path: ["effects", index, "effectId"],
        })
      }
    }
    const committed = new Set<string>()
    for (const [index, effectId] of value.committedEffectIds.entries()) {
      if (committed.has(effectId)) {
        context.addIssue({
          code: "custom",
          message: "committed effect ids are unique",
          path: ["committedEffectIds", index],
        })
      }
      committed.add(effectId)
      const effect = effectById.get(effectId)
      if (!effect) {
        context.addIssue({
          code: "custom",
          message: "a committed effect has a persisted effect row",
          path: ["committedEffectIds", index],
        })
        continue
      }
      if (effect.status !== "completed" && effect.status !== "dead") {
        context.addIssue({
          code: "custom",
          message: "a drained committed effect is completed or dead",
          path: ["effects", value.effects.indexOf(effect), "status"],
        })
      }
    }
    const deliveryCounts = new Map<string, number>()
    for (const [index, delivery] of value.deliveries.entries()) {
      deliveryCounts.set(delivery.effectId, (deliveryCounts.get(delivery.effectId) ?? 0) + 1)
      if (!committed.has(delivery.effectId)) {
        context.addIssue({
          code: "custom",
          message: "a delivered effect belongs to the committed effects",
          path: ["deliveries", index, "effectId"],
        })
      }
    }
    for (const effectId of committed) {
      if ((deliveryCounts.get(effectId) ?? 0) === 0) {
        context.addIssue({
          code: "custom",
          message: "every committed effect is delivered at least once",
          path: ["deliveries"],
        })
      }
    }
    const appliedCounts = new Map<string, number>()
    for (const [index, effectId] of value.appliedEffectIds.entries()) {
      appliedCounts.set(effectId, (appliedCounts.get(effectId) ?? 0) + 1)
      if (!committed.has(effectId) || !deliveryCounts.has(effectId)) {
        context.addIssue({
          code: "custom",
          message: "an applied effect id was delivered for a committed effect",
          path: ["appliedEffectIds", index],
        })
      }
    }
    for (const effectId of committed) {
      if ((appliedCounts.get(effectId) ?? 0) !== 1) {
        context.addIssue({
          code: "custom",
          message: "a deduplicating sink applies each effect id exactly once",
          path: ["appliedEffectIds"],
        })
      }
    }
    for (const effectId of deliveryCounts.keys()) {
      if ((appliedCounts.get(effectId) ?? 0) !== 1) {
        context.addIssue({
          code: "custom",
          message: "a delivered effect id is applied exactly once by the deduplicating sink",
          path: ["appliedEffectIds"],
        })
      }
    }
  })
export type EffectDrainPostcondition = z.infer<typeof effectDrainPostconditionSchema>

/**
 * A stale effect claimant no longer owns the current claim on the effect. Its
 * claim was replaced by another process that now owns the effect.
 */
export const effectStaleClaimantPreconditionSchema = z
  .object({
    effect: effectRecordSchema,
    staleClaimantId: identifierSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.effect.claimedBy === value.staleClaimantId) {
      context.addIssue({
        code: "custom",
        message: "a stale claimant no longer owns the effect claim",
        path: ["effect", "claimedBy"],
      })
    }
  })
export type EffectStaleClaimantPrecondition = z.infer<typeof effectStaleClaimantPreconditionSchema>

/**
 * A stale claimant cannot complete or fail an effect that another process now
 * owns, and its refused attempt leaves the effect and its result messages
 * unchanged.
 */
export const staleEffectClaimantPostconditionSchema = z
  .object({
    before: effectRecordSchema,
    after: effectRecordSchema,
    staleClaimantId: identifierSchema,
    resultMessageCountBefore: nonNegativeIntegerSchema,
    resultMessageCountAfter: nonNegativeIntegerSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.before.claimedBy === value.staleClaimantId) {
      context.addIssue({
        code: "custom",
        message: "the refused claimant was already stale before its attempt",
        path: ["before", "claimedBy"],
      })
    }
    if (!recordsEqual(value.before, value.after)) {
      context.addIssue({
        code: "custom",
        message: "a refused stale claimant leaves the effect unchanged",
        path: ["after"],
      })
    }
    if (value.resultMessageCountAfter !== value.resultMessageCountBefore) {
      context.addIssue({
        code: "custom",
        message: "a refused stale claimant enqueues no result message",
        path: ["resultMessageCountAfter"],
      })
    }
  })
export type StaleEffectClaimantPostcondition = z.infer<
  typeof staleEffectClaimantPostconditionSchema
>

function recordsEqual(left: EffectRecord, right: EffectRecord): boolean {
  return (
    sameEffectFields(left, right) &&
    left.status === right.status &&
    left.attemptCount === right.attemptCount &&
    left.availableAtMilliseconds === right.availableAtMilliseconds &&
    left.claimedBy === right.claimedBy &&
    left.resultJson === right.resultJson &&
    left.errorJson === right.errorJson
  )
}

/**
 * The stored identity of one message row, including its idempotency key when
 * the sender supplied one.
 */
export const messageIdentitySchema = z
  .object({
    messageId: identifierSchema,
    requestId: identifierSchema,
    actorType: identifierSchema,
    actorId: identifierSchema,
    operation: identifierSchema,
    deliveryMode: deliveryModeSchema,
    argumentsJson: jsonTextSchema,
    idempotencyKey: identifierSchema.nullable(),
  })
  .strict()
export type MessageIdentity = z.infer<typeof messageIdentitySchema>

/**
 * Repeating a send with the same actor, idempotency key, operation, delivery
 * mode and arguments returns the original message rather than inserting a new
 * one.
 */
export const idempotentSendPostconditionSchema = z
  .object({
    original: messageIdentitySchema,
    replay: messageIdentitySchema,
  })
  .strict()
  .superRefine((value, context) => {
    const { original, replay } = value
    if (original.idempotencyKey === null || replay.idempotencyKey === null) {
      context.addIssue({
        code: "custom",
        message: "an idempotent replay carries an idempotency key",
        path: ["original", "idempotencyKey"],
      })
      return
    }
    if (original.idempotencyKey !== replay.idempotencyKey) {
      context.addIssue({
        code: "custom",
        message: "an idempotent replay uses the same idempotency key",
        path: ["replay", "idempotencyKey"],
      })
    }
    if (original.messageId !== replay.messageId) {
      context.addIssue({
        code: "custom",
        message: "an idempotent replay returns the original message id",
        path: ["replay", "messageId"],
      })
    }
    if (original.requestId !== replay.requestId) {
      context.addIssue({
        code: "custom",
        message: "an idempotent replay returns the original request id",
        path: ["replay", "requestId"],
      })
    }
    if (original.actorType !== replay.actorType || original.actorId !== replay.actorId) {
      context.addIssue({
        code: "custom",
        message: "an idempotent replay stays scoped to the sending actor",
        path: ["replay", "actorId"],
      })
    }
    if (original.operation !== replay.operation) {
      context.addIssue({
        code: "custom",
        message: "an idempotent replay repeats the same operation",
        path: ["replay", "operation"],
      })
    }
    if (original.deliveryMode !== replay.deliveryMode) {
      context.addIssue({
        code: "custom",
        message: "an idempotent replay repeats the same delivery mode",
        path: ["replay", "deliveryMode"],
      })
    }
    if (original.argumentsJson !== replay.argumentsJson) {
      context.addIssue({
        code: "custom",
        message: "an idempotent replay repeats the same arguments",
        path: ["replay", "argumentsJson"],
      })
    }
  })
export type IdempotentSendPostcondition = z.infer<typeof idempotentSendPostconditionSchema>

/**
 * Reusing an existing idempotency key for a different operation or arguments
 * is a conflict, not a replay.
 */
export const idempotentSendConflictSchema = z
  .object({
    existing: messageIdentitySchema,
    attempted: z
      .object({
        operation: identifierSchema,
        argumentsJson: jsonTextSchema,
      })
      .strict(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.existing.idempotencyKey === null) {
      context.addIssue({
        code: "custom",
        message: "an idempotency conflict refers to a keyed message",
        path: ["existing", "idempotencyKey"],
      })
    }
    if (
      value.existing.operation === value.attempted.operation &&
      value.existing.argumentsJson === value.attempted.argumentsJson
    ) {
      context.addIssue({
        code: "custom",
        message: "an idempotency conflict uses a different operation or arguments",
        path: ["attempted"],
      })
    }
  })
export type IdempotentSendConflict = z.infer<typeof idempotentSendConflictSchema>

/**
 * Idempotency keys are scoped to the sending actor: a different actor can use
 * the same key independently and receives its own message.
 */
export const idempotentSendScopePostconditionSchema = z
  .object({
    first: messageIdentitySchema,
    second: messageIdentitySchema,
  })
  .strict()
  .superRefine((value, context) => {
    const { first, second } = value
    if (first.idempotencyKey === null || second.idempotencyKey === null) {
      context.addIssue({
        code: "custom",
        message: "independent keyed sends carry an idempotency key",
        path: ["first", "idempotencyKey"],
      })
      return
    }
    if (first.idempotencyKey !== second.idempotencyKey) {
      context.addIssue({
        code: "custom",
        message: "independent actor scopes reuse the same idempotency key",
        path: ["second", "idempotencyKey"],
      })
    }
    if (first.actorType === second.actorType && first.actorId === second.actorId) {
      context.addIssue({
        code: "custom",
        message: "different actors use the same idempotency key independently",
        path: ["second", "actorId"],
      })
    }
    if (first.messageId === second.messageId) {
      context.addIssue({
        code: "custom",
        message: "a different actor receives its own message id",
        path: ["second", "messageId"],
      })
    }
    if (first.requestId === second.requestId) {
      context.addIssue({
        code: "custom",
        message: "a different actor receives its own request id",
        path: ["second", "requestId"],
      })
    }
  })
export type IdempotentSendScopePostcondition = z.infer<
  typeof idempotentSendScopePostconditionSchema
>

/**
 * Across the message table, actor-to-actor messages deduplicate on the
 * (actor type, actor id, idempotency key) scope: at most one row exists for a
 * given scope. Messages without an idempotency key do not deduplicate.
 */
export const idempotentSendInvariantsSchema = z
  .object({
    messages: z.array(messageIdentitySchema),
  })
  .strict()
  .superRefine((value, context) => {
    const seenMessageIds = new Set<string>()
    const seenScopes = new Set<string>()
    for (const [index, message] of value.messages.entries()) {
      if (seenMessageIds.has(message.messageId)) {
        context.addIssue({
          code: "custom",
          message: "message ids are unique",
          path: ["messages", index, "messageId"],
        })
      }
      seenMessageIds.add(message.messageId)
      if (message.idempotencyKey === null) continue
      const scope = `${message.actorType}\u0000${message.actorId}\u0000${message.idempotencyKey}`
      if (seenScopes.has(scope)) {
        context.addIssue({
          code: "custom",
          message: "at most one message row exists per actor and idempotency key",
          path: ["messages", index, "idempotencyKey"],
        })
      }
      seenScopes.add(scope)
    }
  })
export type IdempotentSendInvariants = z.infer<typeof idempotentSendInvariantsSchema>

/**
 * The outcome of a host transaction that enqueued messages or staged effects.
 */
export const hostTransactionOutcomeSchema = z.enum(["commit", "rollback"])
export type HostTransactionOutcome = z.infer<typeof hostTransactionOutcomeSchema>

/**
 * A rolled back host transaction leaves no message and no effect row behind.
 * A committed host transaction keeps every message and effect it enqueued or
 * staged.
 */
export const hostTransactionPostconditionSchema = z
  .object({
    outcome: hostTransactionOutcomeSchema,
    enqueuedMessageCount: nonNegativeIntegerSchema,
    stagedEffectCount: nonNegativeIntegerSchema,
    remainingMessages: z.array(messageIdentitySchema),
    remainingEffectIds: z.array(identifierSchema),
  })
  .strict()
  .superRefine((value, context) => {
    const messageIds = new Set<string>()
    for (const [index, message] of value.remainingMessages.entries()) {
      if (messageIds.has(message.messageId)) {
        context.addIssue({
          code: "custom",
          message: "remaining messages have unique message ids",
          path: ["remainingMessages", index, "messageId"],
        })
      }
      messageIds.add(message.messageId)
    }
    const effectIds = new Set<string>()
    for (const [index, effectId] of value.remainingEffectIds.entries()) {
      if (effectIds.has(effectId)) {
        context.addIssue({
          code: "custom",
          message: "remaining effect ids are unique",
          path: ["remainingEffectIds", index],
        })
      }
      effectIds.add(effectId)
    }
    if (value.outcome === "rollback") {
      if (value.remainingMessages.length !== 0) {
        context.addIssue({
          code: "custom",
          message: "a rolled back host transaction leaves no message behind",
          path: ["remainingMessages"],
        })
      }
      if (value.remainingEffectIds.length !== 0) {
        context.addIssue({
          code: "custom",
          message: "a rolled back host transaction leaves no effect behind",
          path: ["remainingEffectIds"],
        })
      }
      return
    }
    if (value.remainingMessages.length !== value.enqueuedMessageCount) {
      context.addIssue({
        code: "custom",
        message: "a committed host transaction keeps every message it enqueued",
        path: ["remainingMessages"],
      })
    }
    if (value.remainingEffectIds.length !== value.stagedEffectCount) {
      context.addIssue({
        code: "custom",
        message: "a committed host transaction keeps every effect it staged",
        path: ["remainingEffectIds"],
      })
    }
  })
export type HostTransactionPostcondition = z.infer<typeof hostTransactionPostconditionSchema>
