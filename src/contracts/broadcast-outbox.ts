import { z } from "zod"

/**
 * Development-only checked contract for the broadcast outbox delivery seam in
 * the JS runtime: `Repository.claimBroadcast()`, `completeBroadcast()`, and
 * `failBroadcast()` in `src/repository.ts` plus the runtime broadcast worker.
 * A Ruby implementation of the same seam can mirror these preconditions,
 * postconditions and invariants.
 */

const identifierSchema = z.string().min(1)

const nonNegativeIntegerSchema = z.number().int().min(0)

const positiveIntegerSchema = z.number().int().min(1)

const timestampSchema = z.number().int().min(0)

const positiveIntegerTextSchema = z
  .string()
  .regex(/^[1-9]\d*$/, "text is not a positive integer revision")

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
)

type JsonTextResult = { ok: true; value: unknown } | { ok: false }

function parseJsonText(text: string, context: z.RefinementCtx): JsonTextResult {
  try {
    const value: unknown = JSON.parse(text)
    return { ok: true, value }
  } catch {
    context.addIssue({ code: "custom", message: "text is not valid JSON", path: [] })
    return { ok: false }
  }
}

function isUniqueStringArray(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.length > 0) &&
    new Set(value).size === value.length
  )
}

const jsonTextSchema = z.string().superRefine((text, context) => {
  parseJsonText(text, context)
})

const jsonObjectTextSchema = z.string().superRefine((text, context) => {
  const parsed = parseJsonText(text, context)
  if (!parsed.ok) return
  const value = parsed.value
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    context.addIssue({ code: "custom", message: "text is not a JSON object", path: [] })
  }
})

const jsonStringArrayTextSchema = z.string().superRefine((text, context) => {
  const parsed = parseJsonText(text, context)
  if (!parsed.ok) return
  if (!isUniqueStringArray(parsed.value)) {
    context.addIssue({
      code: "custom",
      message: "text is not a JSON array of unique observable names",
      path: [],
    })
  }
})

function parsedJsonText(text: string): JsonValue {
  return JSON.parse(text) as JsonValue
}

function writeCanonicalJson(parts: string[], value: JsonValue): void {
  if (value === null) {
    parts.push("null")
    return
  }
  if (typeof value !== "object") {
    parts.push(JSON.stringify(value) as string)
    return
  }
  if (Array.isArray(value)) {
    parts.push("[")
    for (const [index, item] of value.entries()) {
      if (index > 0) parts.push(",")
      writeCanonicalJson(parts, item)
    }
    parts.push("]")
    return
  }
  const entries = Object.entries(value as Record<string, JsonValue>).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )
  parts.push("{")
  entries.forEach(([key, item], index) => {
    if (index > 0) parts.push(",")
    parts.push(JSON.stringify(key))
    parts.push(":")
    writeCanonicalJson(parts, item)
  })
  parts.push("}")
}

function canonicalJson(value: JsonValue): string {
  const parts: string[] = []
  writeCanonicalJson(parts, value)
  return parts.join("")
}

function jsonValueMatchesText(value: JsonValue, text: string): boolean {
  return canonicalJson(value) === canonicalJson(parsedJsonText(text))
}

function jsonTextsMatch(left: string, right: string): boolean {
  return jsonValueMatchesText(parsedJsonText(left), right)
}

/**
 * The lifecycle state of a row in the broadcasts outbox table.
 *
 * Pending broadcasts are eligible to be claimed. Processing broadcasts belong
 * to one claimant. Delivered and dead broadcasts are terminal.
 */
export const broadcastStatusSchema = z.enum(["pending", "processing", "delivered", "dead"])

export type BroadcastStatus = z.infer<typeof broadcastStatusSchema>

/**
 * A normalized view of one row in the broadcasts outbox table.
 *
 * `stateRevision` is the sequence of the committed message that staged the
 * broadcast. `failedAtMilliseconds` records the most recent failed delivery
 * attempt and stays set after completion and after a manual retry revives a
 * dead row.
 */
export const broadcastRecordSchema = z
  .object({
    id: identifierSchema,
    messageId: identifierSchema,
    instanceId: identifierSchema,
    actorType: identifierSchema,
    actorId: identifierSchema,
    stateRevision: positiveIntegerSchema,
    observablesJson: jsonObjectTextSchema,
    invalidationsJson: jsonStringArrayTextSchema,
    status: broadcastStatusSchema,
    attemptCount: nonNegativeIntegerSchema,
    availableAtMilliseconds: timestampSchema,
    failedAtMilliseconds: timestampSchema.nullable(),
    claimedBy: identifierSchema.nullable(),
    errorJson: jsonTextSchema.nullable(),
  })
  .strict()
  .superRefine((broadcast, context) => {
    if (broadcast.status === "processing" && broadcast.claimedBy === null) {
      context.addIssue({
        code: "custom",
        message: "a processing broadcast names its claimant",
        path: ["claimedBy"],
      })
    }
    if (broadcast.status !== "processing" && broadcast.claimedBy !== null) {
      context.addIssue({
        code: "custom",
        message: "only a processing broadcast keeps a claimant",
        path: ["claimedBy"],
      })
    }
    if (broadcast.status !== "pending" && broadcast.attemptCount === 0) {
      context.addIssue({
        code: "custom",
        message: "a claimed, delivered or dead broadcast counts at least one attempt",
        path: ["attemptCount"],
      })
    }
    if (broadcast.status === "dead" && broadcast.errorJson === null) {
      context.addIssue({
        code: "custom",
        message: "a dead broadcast records the error that killed it",
        path: ["errorJson"],
      })
    }
    if (broadcast.status === "dead" && broadcast.failedAtMilliseconds === null) {
      context.addIssue({
        code: "custom",
        message: "a dead broadcast records when its last delivery failed",
        path: ["failedAtMilliseconds"],
      })
    }
    if (broadcast.status === "delivered" && broadcast.errorJson !== null) {
      context.addIssue({
        code: "custom",
        message: "a delivered broadcast clears its error",
        path: ["errorJson"],
      })
    }
  })

export type BroadcastRecord = z.infer<typeof broadcastRecordSchema>

/**
 * The identity and commit outcome of a message whose turn may have staged a
 * broadcast projection.
 */
export const broadcastMessageFactSchema = z
  .object({
    messageId: identifierSchema,
    instanceId: identifierSchema,
    actorType: identifierSchema,
    actorId: identifierSchema,
    sequence: positiveIntegerSchema,
    operation: identifierSchema,
    committed: z.boolean(),
  })
  .strict()

export type BroadcastMessageFact = z.infer<typeof broadcastMessageFactSchema>

/**
 * The observable projection a committed turn must persist for its broadcast.
 */
export const broadcastProjectionExpectationSchema = z
  .object({
    messageId: identifierSchema,
    instanceId: identifierSchema,
    actorType: identifierSchema,
    actorId: identifierSchema,
    stateRevision: positiveIntegerSchema,
    observablesJson: jsonObjectTextSchema,
    invalidationsJson: jsonStringArrayTextSchema,
  })
  .strict()

export type BroadcastProjectionExpectation = z.infer<typeof broadcastProjectionExpectationSchema>

/**
 * The ways a turn that stages a broadcast can finish: commit, raise, reject,
 * or lose its activation fence before it can commit.
 */
export const broadcastStagingOutcomeSchema = z.enum(["commit", "raise", "reject", "lose-fence"])

export type BroadcastStagingOutcome = z.infer<typeof broadcastStagingOutcomeSchema>

/**
 * A committed turn persists exactly the observable projection it staged as a
 * fresh pending broadcast; a turn that raises, rejects or loses its fence
 * persists none.
 */
export const broadcastStagingPostconditionSchema = z
  .object({
    message: broadcastMessageFactSchema,
    outcome: broadcastStagingOutcomeSchema,
    expected: z.array(broadcastProjectionExpectationSchema),
    persisted: z.array(broadcastRecordSchema),
  })
  .strict()
  .superRefine((value, context) => {
    const { message, outcome, expected, persisted } = value
    const expectedMessageIds = new Set<string>()
    for (const [index, expectation] of expected.entries()) {
      if (expectedMessageIds.has(expectation.messageId)) {
        context.addIssue({
          code: "custom",
          message: "a turn stages at most one expected broadcast projection",
          path: ["expected", index, "messageId"],
        })
      }
      expectedMessageIds.add(expectation.messageId)
      if (
        expectation.messageId !== message.messageId ||
        expectation.instanceId !== message.instanceId ||
        expectation.actorType !== message.actorType ||
        expectation.actorId !== message.actorId ||
        expectation.stateRevision !== message.sequence
      ) {
        context.addIssue({
          code: "custom",
          message: "an expected broadcast projection belongs to the staged turn at its revision",
          path: ["expected", index],
        })
      }
    }
    const persistedIds = new Set<string>()
    for (const [index, record] of persisted.entries()) {
      if (persistedIds.has(record.id)) {
        context.addIssue({
          code: "custom",
          message: "persisted broadcasts have unique ids",
          path: ["persisted", index, "id"],
        })
      }
      persistedIds.add(record.id)
    }
    if (outcome === "commit") {
      if (!message.committed) {
        context.addIssue({
          code: "custom",
          message: "a committed outcome requires a committed turn",
          path: ["message", "committed"],
        })
      }
      if (persisted.length !== expected.length) {
        context.addIssue({
          code: "custom",
          message: "a committed turn persists exactly the broadcasts it staged",
          path: ["persisted"],
        })
      } else {
        for (const [index, expectation] of expected.entries()) {
          const record = persisted[index]
          if (
            !record ||
            expectation.messageId !== record.messageId ||
            expectation.instanceId !== record.instanceId ||
            expectation.actorType !== record.actorType ||
            expectation.actorId !== record.actorId ||
            expectation.stateRevision !== record.stateRevision ||
            !jsonTextsMatch(expectation.observablesJson, record.observablesJson) ||
            !jsonTextsMatch(expectation.invalidationsJson, record.invalidationsJson)
          ) {
            context.addIssue({
              code: "custom",
              message: "a committed turn persists the observable projection it staged",
              path: ["persisted", index],
            })
          }
        }
      }
      for (const [index, record] of persisted.entries()) {
        if (record.messageId !== message.messageId) {
          context.addIssue({
            code: "custom",
            message: "a persisted broadcast belongs to the staged turn",
            path: ["persisted", index, "messageId"],
          })
        }
        if (
          record.status !== "pending" ||
          record.attemptCount !== 0 ||
          record.claimedBy !== null ||
          record.errorJson !== null ||
          record.failedAtMilliseconds !== null
        ) {
          context.addIssue({
            code: "custom",
            message:
              "a staged broadcast starts pending, unclaimed, unattempted, error-free and without a recorded failure",
            path: ["persisted", index],
          })
        }
      }
    } else {
      if (message.committed) {
        context.addIssue({
          code: "custom",
          message: "an uncommitted outcome requires a turn that did not commit",
          path: ["outcome"],
        })
      }
      if (expected.length !== 0) {
        context.addIssue({
          code: "custom",
          message: "an uncommitted turn stages no expected broadcast projection",
          path: ["expected"],
        })
      }
      if (persisted.length !== 0) {
        context.addIssue({
          code: "custom",
          message: "an uncommitted turn persists no broadcast",
          path: ["persisted"],
        })
      }
    }
  })

export type BroadcastStagingPostcondition = z.infer<typeof broadcastStagingPostconditionSchema>

/**
 * Every persisted broadcast belongs to a committed message at that message's
 * state revision, and an instance revision stages at most one broadcast.
 */
export const broadcastStagingInvariantSchema = z
  .object({
    messages: z.array(broadcastMessageFactSchema),
    broadcasts: z.array(broadcastRecordSchema),
  })
  .strict()
  .superRefine((value, context) => {
    const { messages, broadcasts } = value
    const messagesById = new Map<string, BroadcastMessageFact>()
    for (const [index, message] of messages.entries()) {
      if (messagesById.has(message.messageId)) {
        context.addIssue({
          code: "custom",
          message: "message facts have unique message ids",
          path: ["messages", index, "messageId"],
        })
      }
      messagesById.set(message.messageId, message)
    }
    const broadcastIds = new Set<string>()
    const broadcastMessageIds = new Set<string>()
    const revisionKeys = new Set<string>()
    for (const [index, broadcast] of broadcasts.entries()) {
      if (broadcastIds.has(broadcast.id)) {
        context.addIssue({
          code: "custom",
          message: "broadcasts have unique ids",
          path: ["broadcasts", index, "id"],
        })
      }
      broadcastIds.add(broadcast.id)
      if (broadcastMessageIds.has(broadcast.messageId)) {
        context.addIssue({
          code: "custom",
          message: "a turn stages at most one broadcast",
          path: ["broadcasts", index, "messageId"],
        })
      }
      broadcastMessageIds.add(broadcast.messageId)
      const revisionKey = `${broadcast.instanceId}\u0000${broadcast.stateRevision}`
      if (revisionKeys.has(revisionKey)) {
        context.addIssue({
          code: "custom",
          message: "an instance revision stages at most one broadcast",
          path: ["broadcasts", index],
        })
      }
      revisionKeys.add(revisionKey)
      const message = messagesById.get(broadcast.messageId)
      if (!message) {
        context.addIssue({
          code: "custom",
          message: "a broadcast belongs to a recorded message",
          path: ["broadcasts", index, "messageId"],
        })
        continue
      }
      if (!message.committed) {
        context.addIssue({
          code: "custom",
          message: "only a committed turn leaves a broadcast",
          path: ["broadcasts", index],
        })
      }
      if (
        broadcast.instanceId !== message.instanceId ||
        broadcast.actorType !== message.actorType ||
        broadcast.actorId !== message.actorId ||
        broadcast.stateRevision !== message.sequence
      ) {
        context.addIssue({
          code: "custom",
          message: "a broadcast belongs to its committed turn at the turn's state revision",
          path: ["broadcasts", index],
        })
      }
    }
  })

export type BroadcastStagingInvariant = z.infer<typeof broadcastStagingInvariantSchema>

/**
 * Whether a claim picked up a pending broadcast or replaced a stale processing
 * claim left by a process that is no longer alive.
 */
export const broadcastClaimSourceSchema = z.enum(["pending", "stale-processing"])

export type BroadcastClaimSource = z.infer<typeof broadcastClaimSourceSchema>

/**
 * The observed process facts of the claimant a stale-processing claim
 * replaces: its identity, shutdown state and last heartbeat.
 */
export const broadcastClaimantProcessSchema = z
  .object({
    processId: identifierSchema,
    shutdownState: z.enum(["running", "draining", "stopped"]),
    heartbeatAtMilliseconds: timestampSchema,
  })
  .strict()

export type BroadcastClaimantProcess = z.infer<typeof broadcastClaimantProcessSchema>

function claimPreservesBroadcast(previous: BroadcastRecord, claimed: BroadcastRecord): boolean {
  return (
    previous.id === claimed.id &&
    previous.messageId === claimed.messageId &&
    previous.instanceId === claimed.instanceId &&
    previous.actorType === claimed.actorType &&
    previous.actorId === claimed.actorId &&
    previous.stateRevision === claimed.stateRevision &&
    previous.observablesJson === claimed.observablesJson &&
    previous.invalidationsJson === claimed.invalidationsJson &&
    previous.availableAtMilliseconds === claimed.availableAtMilliseconds &&
    previous.failedAtMilliseconds === claimed.failedAtMilliseconds &&
    previous.errorJson === claimed.errorJson
  )
}

/**
 * A claim makes an available pending or stale processing broadcast processing
 * under the claiming process, counts one attempt, and preserves the broadcast
 * payload, availability, error and failure time. A pending claim requires the
 * row to be available now; a stale claim replaces another process's claim only
 * after that process is no longer alive, as shown by a missing process row or
 * its shutdown state and last heartbeat against the alive threshold.
 * Claims respect per-instance ordering: an earlier pending or processing
 * revision of the same instance blocks the claim.
 */
export const broadcastClaimPreconditionSchema = z
  .object({
    broadcasts: z.array(broadcastRecordSchema),
    claimed: broadcastRecordSchema,
    processId: identifierSchema,
    claimedFrom: broadcastClaimSourceSchema,
    nowMilliseconds: timestampSchema,
    previousOwner: broadcastClaimantProcessSchema.nullable(),
    processAliveThresholdMilliseconds: positiveIntegerSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const {
      broadcasts,
      claimed,
      processId,
      claimedFrom,
      nowMilliseconds,
      previousOwner,
      processAliveThresholdMilliseconds,
    } = value
    const seenIds = new Set<string>()
    for (const [index, broadcast] of broadcasts.entries()) {
      if (seenIds.has(broadcast.id)) {
        context.addIssue({
          code: "custom",
          message: "the observed broadcasts have unique ids",
          path: ["broadcasts", index, "id"],
        })
      }
      seenIds.add(broadcast.id)
    }
    const previous = broadcasts.find((broadcast) => broadcast.id === claimed.id)
    if (!previous) {
      context.addIssue({
        code: "custom",
        message: "the claimed broadcast existed before the claim",
        path: ["claimed", "id"],
      })
      return
    }
    if (claimed.status !== "processing") {
      context.addIssue({
        code: "custom",
        message: "a claim leaves the broadcast processing",
        path: ["claimed", "status"],
      })
    }
    if (claimed.claimedBy !== processId) {
      context.addIssue({
        code: "custom",
        message: "the claiming process owns the claimed broadcast",
        path: ["claimed", "claimedBy"],
      })
    }
    if (!claimPreservesBroadcast(previous, claimed)) {
      context.addIssue({
        code: "custom",
        message: "a claim keeps the broadcast identity, projection, availability and error",
        path: ["claimed"],
      })
    }
    if (claimed.attemptCount !== previous.attemptCount + 1) {
      context.addIssue({
        code: "custom",
        message: "a claim counts one more attempt",
        path: ["claimed", "attemptCount"],
      })
    }
    if (claimedFrom === "pending") {
      if (previous.status !== "pending") {
        context.addIssue({
          code: "custom",
          message: "a pending-source claim starts from a pending broadcast",
          path: ["claimedFrom"],
        })
      }
      if (previous.availableAtMilliseconds > nowMilliseconds) {
        context.addIssue({
          code: "custom",
          message: "a pending broadcast is claimed only once available",
          path: ["nowMilliseconds"],
        })
      }
      if (previousOwner !== null) {
        context.addIssue({
          code: "custom",
          message: "a pending-source claim replaces no previous claimant process",
          path: ["previousOwner"],
        })
      }
    } else {
      if (previous.status !== "processing") {
        context.addIssue({
          code: "custom",
          message: "a stale-processing claim replaces a processing broadcast",
          path: ["claimedFrom"],
        })
      }
      if (previous.claimedBy === processId) {
        context.addIssue({
          code: "custom",
          message: "a stale-processing claim replaces another process's claim",
          path: ["claimedFrom"],
        })
      }
      if (previousOwner !== null) {
        if (previousOwner.processId !== previous.claimedBy) {
          context.addIssue({
            code: "custom",
            message: "the previous owner facts belong to the replaced claimant",
            path: ["previousOwner", "processId"],
          })
        }
        const staleAt = nowMilliseconds - processAliveThresholdMilliseconds
        if (
          previousOwner.shutdownState === "running" &&
          previousOwner.heartbeatAtMilliseconds > staleAt
        ) {
          context.addIssue({
            code: "custom",
            message:
              "a stale-processing claim replaces only a claim whose process is no longer alive",
            path: ["previousOwner"],
          })
        }
      }
    }
    for (const [index, broadcast] of broadcasts.entries()) {
      if (broadcast.instanceId !== claimed.instanceId || broadcast.id === claimed.id) continue
      if (
        broadcast.stateRevision < claimed.stateRevision &&
        (broadcast.status === "pending" || broadcast.status === "processing")
      ) {
        context.addIssue({
          code: "custom",
          message:
            "a broadcast is claimed only after every earlier pending or processing revision of its instance settled",
          path: ["broadcasts", index],
        })
      }
    }
  })

export type BroadcastClaimPrecondition = z.infer<typeof broadcastClaimPreconditionSchema>

/**
 * A takeover replaces an abandoned claim with a new process and one more
 * attempt without changing the broadcast identity, projection, availability,
 * error or failure time.
 */
export const broadcastTakeoverPostconditionSchema = z
  .object({
    crashed: broadcastRecordSchema,
    takeover: broadcastRecordSchema,
    crashedProcessId: identifierSchema,
    takeoverProcessId: identifierSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const { crashed, takeover, crashedProcessId, takeoverProcessId } = value
    if (crashed.status !== "processing") {
      context.addIssue({
        code: "custom",
        message: "a takeover takes over a processing broadcast",
        path: ["crashed", "status"],
      })
    }
    if (crashed.claimedBy !== crashedProcessId) {
      context.addIssue({
        code: "custom",
        message: "the crashed process held the previous claim",
        path: ["crashed", "claimedBy"],
      })
    }
    if (takeover.status !== "processing") {
      context.addIssue({
        code: "custom",
        message: "a takeover leaves the broadcast processing",
        path: ["takeover", "status"],
      })
    }
    if (takeover.claimedBy !== takeoverProcessId) {
      context.addIssue({
        code: "custom",
        message: "the takeover process holds the new claim",
        path: ["takeover", "claimedBy"],
      })
    }
    if (crashedProcessId === takeoverProcessId) {
      context.addIssue({
        code: "custom",
        message: "a takeover replaces a different process's claim",
        path: ["takeoverProcessId"],
      })
    }
    if (!claimPreservesBroadcast(crashed, takeover)) {
      context.addIssue({
        code: "custom",
        message: "a takeover keeps the broadcast identity, projection, availability and error",
        path: ["takeover"],
      })
    }
    if (takeover.attemptCount !== crashed.attemptCount + 1) {
      context.addIssue({
        code: "custom",
        message: "a takeover counts one more attempt",
        path: ["takeover", "attemptCount"],
      })
    }
  })

export type BroadcastTakeoverPostcondition = z.infer<typeof broadcastTakeoverPostconditionSchema>

/**
 * The result of one delivery attempt: delivered, pending again after a
 * failure below the attempt limit, or dead once the attempt count reaches
 * `maxAttempts`.
 */
export const broadcastDeliveryOutcomeSchema = z.enum(["delivered", "pending", "dead"])

export type BroadcastDeliveryOutcome = z.infer<typeof broadcastDeliveryOutcomeSchema>

function deliveryIdentityMatches(before: BroadcastRecord, after: BroadcastRecord): boolean {
  return (
    before.id === after.id &&
    before.messageId === after.messageId &&
    before.instanceId === after.instanceId &&
    before.actorType === after.actorType &&
    before.actorId === after.actorId &&
    before.stateRevision === after.stateRevision &&
    before.observablesJson === after.observablesJson &&
    before.invalidationsJson === after.invalidationsJson &&
    before.attemptCount === after.attemptCount
  )
}

/**
 * The outcome rules for one delivery attempt by the claiming process.
 *
 * A successful delivery clears the error and claimant while preserving the
 * last failure time. A failed attempt below the attempt limit returns the row
 * to pending with availability `now + retryDelayMilliseconds`; an attempt at
 * or beyond the limit turns it dead. Both record the error and failure time.
 */
export const broadcastDeliveryPostconditionSchema = z
  .object({
    before: broadcastRecordSchema,
    after: broadcastRecordSchema,
    outcome: broadcastDeliveryOutcomeSchema,
    processId: identifierSchema,
    maxAttempts: positiveIntegerSchema,
    retryDelayMilliseconds: nonNegativeIntegerSchema,
    nowMilliseconds: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const { before, after, outcome, processId, maxAttempts, retryDelayMilliseconds } = value
    if (before.status !== "processing" || before.claimedBy !== processId) {
      context.addIssue({
        code: "custom",
        message: "only the claiming process delivers a processing broadcast",
        path: ["before"],
      })
    }
    if (!deliveryIdentityMatches(before, after)) {
      context.addIssue({
        code: "custom",
        message: "delivery keeps the broadcast identity, projection and attempt count",
        path: ["after"],
      })
    }
    if (after.status !== outcome) {
      context.addIssue({
        code: "custom",
        message: "the broadcast ends the reported delivery outcome",
        path: ["after", "status"],
      })
    }
    if (after.claimedBy !== null) {
      context.addIssue({
        code: "custom",
        message: "a delivery attempt releases its claimant",
        path: ["after", "claimedBy"],
      })
    }
    if (outcome === "delivered") {
      if (after.errorJson !== null) {
        context.addIssue({
          code: "custom",
          message: "a delivered broadcast clears its error",
          path: ["after", "errorJson"],
        })
      }
      if (after.availableAtMilliseconds !== before.availableAtMilliseconds) {
        context.addIssue({
          code: "custom",
          message: "a delivered broadcast keeps its availability",
          path: ["after", "availableAtMilliseconds"],
        })
      }
      if (after.failedAtMilliseconds !== before.failedAtMilliseconds) {
        context.addIssue({
          code: "custom",
          message: "a delivered broadcast keeps the last recorded failure time",
          path: ["after", "failedAtMilliseconds"],
        })
      }
    } else if (outcome === "pending") {
      if (before.attemptCount >= maxAttempts) {
        context.addIssue({
          code: "custom",
          message: "a failed broadcast retries only while attempts remain below maxAttempts",
          path: ["before", "attemptCount"],
        })
      }
      if (after.errorJson === null) {
        context.addIssue({
          code: "custom",
          message: "a failed broadcast records the delivery error",
          path: ["after", "errorJson"],
        })
      }
      if (after.availableAtMilliseconds !== value.nowMilliseconds + retryDelayMilliseconds) {
        context.addIssue({
          code: "custom",
          message: "a retried broadcast becomes available after the retry delay",
          path: ["after", "availableAtMilliseconds"],
        })
      }
      if (after.failedAtMilliseconds !== value.nowMilliseconds) {
        context.addIssue({
          code: "custom",
          message: "a failed delivery records the failure time",
          path: ["after", "failedAtMilliseconds"],
        })
      }
    } else {
      if (before.attemptCount < maxAttempts) {
        context.addIssue({
          code: "custom",
          message: "a broadcast turns dead only at or beyond maxAttempts",
          path: ["before", "attemptCount"],
        })
      }
      if (after.errorJson === null) {
        context.addIssue({
          code: "custom",
          message: "a dead broadcast records the delivery error",
          path: ["after", "errorJson"],
        })
      }
      if (after.availableAtMilliseconds !== before.availableAtMilliseconds) {
        context.addIssue({
          code: "custom",
          message: "a dead broadcast keeps its availability",
          path: ["after", "availableAtMilliseconds"],
        })
      }
      if (after.failedAtMilliseconds !== value.nowMilliseconds) {
        context.addIssue({
          code: "custom",
          message: "a failed delivery records the failure time",
          path: ["after", "failedAtMilliseconds"],
        })
      }
    }
  })

export type BroadcastDeliveryPostcondition = z.infer<typeof broadcastDeliveryPostconditionSchema>

/**
 * The realtime event published when a broadcast revision is delivered, with
 * the revision as text and the persisted observable projection and
 * invalidations.
 */
export const broadcastDeliveryEventSchema = z
  .object({
    actorType: identifierSchema,
    actorId: identifierSchema,
    instanceId: identifierSchema,
    revision: positiveIntegerTextSchema,
    observables: z.record(z.string(), jsonValueSchema),
    invalidations: z.array(identifierSchema).superRefine((values, context) => {
      if (new Set(values).size !== values.length) {
        context.addIssue({
          code: "custom",
          message: "invalidations are unique observable names",
          path: [],
        })
      }
    }),
  })
  .strict()

export type BroadcastDeliveryEvent = z.infer<typeof broadcastDeliveryEventSchema>

/**
 * Delivery invariants across a run: each event matches a staged revision's
 * projection and every delivered or dead broadcast reached the receiver at
 * least once.
 */
export const broadcastDeliveryInvariantSchema = z
  .object({
    broadcasts: z.array(broadcastRecordSchema),
    events: z.array(broadcastDeliveryEventSchema),
  })
  .strict()
  .superRefine((value, context) => {
    const { broadcasts, events } = value
    const seenIds = new Set<string>()
    for (const [index, broadcast] of broadcasts.entries()) {
      if (seenIds.has(broadcast.id)) {
        context.addIssue({
          code: "custom",
          message: "broadcasts have unique ids",
          path: ["broadcasts", index, "id"],
        })
      }
      seenIds.add(broadcast.id)
    }
    const deliveriesByBroadcast = new Map<string, number>()
    for (const [index, event] of events.entries()) {
      const revision = Number(event.revision)
      const record = broadcasts.find(
        (broadcast) =>
          broadcast.actorType === event.actorType &&
          broadcast.actorId === event.actorId &&
          broadcast.instanceId === event.instanceId &&
          broadcast.stateRevision === revision,
      )
      if (!record) {
        context.addIssue({
          code: "custom",
          message: "a delivered event belongs to a staged broadcast revision",
          path: ["events", index],
        })
        continue
      }
      if (
        !jsonValueMatchesText(event.observables, record.observablesJson) ||
        !jsonValueMatchesText(event.invalidations, record.invalidationsJson)
      ) {
        context.addIssue({
          code: "custom",
          message: "a delivered event carries the persisted observable projection for its revision",
          path: ["events", index],
        })
      }
      deliveriesByBroadcast.set(record.id, (deliveriesByBroadcast.get(record.id) ?? 0) + 1)
    }
    for (const [index, record] of broadcasts.entries()) {
      if (
        (record.status === "delivered" || record.status === "dead") &&
        (deliveriesByBroadcast.get(record.id) ?? 0) === 0
      ) {
        context.addIssue({
          code: "custom",
          message: "a delivered or dead broadcast reached the receiver at least once",
          path: ["broadcasts", index],
        })
      }
    }
  })

export type BroadcastDeliveryInvariant = z.infer<typeof broadcastDeliveryInvariantSchema>

/**
 * A claimant that lost ownership tries to complete or fail a processing
 * broadcast that another process now owns.
 */
export const broadcastStaleClaimantPreconditionSchema = z
  .object({
    broadcast: broadcastRecordSchema,
    staleClaimantId: identifierSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.broadcast.status !== "processing") {
      context.addIssue({
        code: "custom",
        message: "a stale claimant fences a processing broadcast",
        path: ["broadcast", "status"],
      })
    }
    if (value.broadcast.claimedBy === value.staleClaimantId) {
      context.addIssue({
        code: "custom",
        message: "a stale claimant no longer owns the broadcast",
        path: ["staleClaimantId"],
      })
    }
  })

export type BroadcastStaleClaimantPrecondition = z.infer<
  typeof broadcastStaleClaimantPreconditionSchema
>

function recordsEqual(left: BroadcastRecord, right: BroadcastRecord): boolean {
  return (
    left.id === right.id &&
    left.messageId === right.messageId &&
    left.instanceId === right.instanceId &&
    left.actorType === right.actorType &&
    left.actorId === right.actorId &&
    left.stateRevision === right.stateRevision &&
    left.observablesJson === right.observablesJson &&
    left.invalidationsJson === right.invalidationsJson &&
    left.status === right.status &&
    left.attemptCount === right.attemptCount &&
    left.availableAtMilliseconds === right.availableAtMilliseconds &&
    left.failedAtMilliseconds === right.failedAtMilliseconds &&
    left.claimedBy === right.claimedBy &&
    left.errorJson === right.errorJson
  )
}

/**
 * A refused stale claimant's completion or failure leaves the broadcast row
 * unchanged.
 */
export const staleBroadcastClaimantPostconditionSchema = z
  .object({
    before: broadcastRecordSchema,
    after: broadcastRecordSchema,
    staleClaimantId: identifierSchema,
    refusedOperations: z.array(z.enum(["complete", "fail"])).min(1),
  })
  .strict()
  .superRefine((value, context) => {
    const { before, after, staleClaimantId } = value
    if (before.status !== "processing") {
      context.addIssue({
        code: "custom",
        message: "a stale claimant fences a processing broadcast",
        path: ["before", "status"],
      })
    }
    if (before.claimedBy === staleClaimantId) {
      context.addIssue({
        code: "custom",
        message: "a stale claimant no longer owns the broadcast",
        path: ["staleClaimantId"],
      })
    }
    if (!recordsEqual(before, after)) {
      context.addIssue({
        code: "custom",
        message: "a refused stale claimant leaves the broadcast row unchanged",
        path: ["after"],
      })
    }
  })

export type StaleBroadcastClaimantPostcondition = z.infer<
  typeof staleBroadcastClaimantPostconditionSchema
>

/**
 * Manual retry of a dead broadcast returns it to pending with a fresh attempt
 * count and availability now, preserving identity, projection, error and the
 * recorded failure time.
 */
export const broadcastDeadLetterRetryPostconditionSchema = z
  .object({
    dead: broadcastRecordSchema,
    retried: broadcastRecordSchema,
    nowMilliseconds: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const { dead, retried, nowMilliseconds } = value
    if (dead.status !== "dead") {
      context.addIssue({
        code: "custom",
        message: "manual retry starts from a dead broadcast",
        path: ["dead", "status"],
      })
    }
    if (
      retried.id !== dead.id ||
      retried.messageId !== dead.messageId ||
      retried.instanceId !== dead.instanceId ||
      retried.actorType !== dead.actorType ||
      retried.actorId !== dead.actorId ||
      retried.stateRevision !== dead.stateRevision ||
      retried.observablesJson !== dead.observablesJson ||
      retried.invalidationsJson !== dead.invalidationsJson ||
      retried.failedAtMilliseconds !== dead.failedAtMilliseconds ||
      retried.errorJson !== dead.errorJson
    ) {
      context.addIssue({
        code: "custom",
        message:
          "a manual retry keeps the broadcast identity, projection, error and recorded failure time",
        path: ["retried"],
      })
    }
    if (retried.status !== "pending") {
      context.addIssue({
        code: "custom",
        message: "a retried broadcast returns to pending",
        path: ["retried", "status"],
      })
    }
    if (retried.attemptCount !== 0) {
      context.addIssue({
        code: "custom",
        message: "a retried broadcast restarts its attempt count",
        path: ["retried", "attemptCount"],
      })
    }
    if (retried.claimedBy !== null) {
      context.addIssue({
        code: "custom",
        message: "a retried broadcast is unclaimed",
        path: ["retried", "claimedBy"],
      })
    }
    if (retried.availableAtMilliseconds !== nowMilliseconds) {
      context.addIssue({
        code: "custom",
        message: "a retried broadcast becomes available now",
        path: ["retried", "availableAtMilliseconds"],
      })
    }
  })

export type BroadcastDeadLetterRetryPostcondition = z.infer<
  typeof broadcastDeadLetterRetryPostconditionSchema
>

/**
 * Retrying a broadcast that is not dead leaves it unchanged and reports its
 * current status.
 */
export const broadcastNonDeadRetryPostconditionSchema = z
  .object({
    before: broadcastRecordSchema,
    after: broadcastRecordSchema,
    returnedStatus: broadcastStatusSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const { before, after, returnedStatus } = value
    if (before.status === "dead") {
      context.addIssue({
        code: "custom",
        message: "a non-dead retry does not start from a dead broadcast",
        path: ["before", "status"],
      })
    }
    if (!recordsEqual(before, after)) {
      context.addIssue({
        code: "custom",
        message: "retrying a non-dead broadcast leaves it unchanged",
        path: ["after"],
      })
    }
    if (returnedStatus !== before.status) {
      context.addIssue({
        code: "custom",
        message: "retrying a non-dead broadcast reports its unchanged status",
        path: ["returnedStatus"],
      })
    }
  })

export type BroadcastNonDeadRetryPostcondition = z.infer<
  typeof broadcastNonDeadRetryPostconditionSchema
>
