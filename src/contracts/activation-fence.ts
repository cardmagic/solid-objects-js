import { z } from "zod"

/**
 * Activation lease fencing contract.
 *
 * A worker claims an actor instance by taking an activation lease in the
 * `instances` row: an owner process, a fresh activation token, a generation that
 * never decreases, and an expiry. While that lease is live, only its holder may
 * claim a message for the instance and then commit, reject, fail, renew or
 * release that turn. Every one of those operations is fenced by the owner,
 * token and generation it was issued against, so a worker whose lease expired
 * and was taken over can no longer write to the instance.
 *
 * These Zod schemas are the executable statement of the contract shared by the
 * repository and the runtime. They describe the states, preconditions and
 * postconditions the property tests in
 * `test/contracts/activation-fence.property.test.ts` check against the real
 * repository.
 */

const identifierSchema = z.string().min(1)
const timestampSchema = z.number().int().nonnegative()
const revisionSchema = z.number().int().nonnegative()
const positiveIntegerSchema = z.number().int().positive()
const persistedRowsSchema = z.array(z.record(z.string(), z.unknown()))

/** The lease a worker holds for one instance. */
export const activationLeaseSchema = z
  .object({
    instanceId: identifierSchema,
    processId: identifierSchema,
    activationToken: identifierSchema,
    activationGeneration: z.bigint().positive(),
  })
  .strict()

export type ActivationLease = z.infer<typeof activationLeaseSchema>

/**
 * The activation columns of one `instances` row. The row is either fully
 * released (all three lease columns are `NULL`) or records exactly one owner,
 * token, expiry and generation. Generation 0 means "never activated".
 */
export const activationFenceSchema = z
  .object({
    instanceId: identifierSchema,
    activationOwnerId: identifierSchema.nullable(),
    activationToken: identifierSchema.nullable(),
    activationExpiresAtMilliseconds: timestampSchema.nullable(),
    activationGeneration: z.bigint().nonnegative(),
  })
  .strict()
  .superRefine((fence, context) => {
    const leaseColumns = [
      fence.activationOwnerId,
      fence.activationToken,
      fence.activationExpiresAtMilliseconds,
    ]
    const setColumns = leaseColumns.filter((value) => value !== null).length
    if (setColumns !== 0 && setColumns !== 3) {
      context.addIssue({
        code: "custom",
        message:
          "an activation fence is either fully released or names owner, token and expiry together",
        path: ["activationOwnerId"],
      })
    }
    if (fence.activationGeneration === 0n && setColumns !== 0) {
      context.addIssue({
        code: "custom",
        message: "generation 0 cannot hold a live activation lease",
        path: ["activationGeneration"],
      })
    }
  })

export type ActivationFence = z.infer<typeof activationFenceSchema>

/** A claimed message row. Its fence must match the instance fence. */
export const activationClaimSchema = z
  .object({
    messageId: identifierSchema,
    instanceId: identifierSchema,
    sequence: positiveIntegerSchema,
    processId: identifierSchema,
    activationToken: identifierSchema,
    activationGeneration: z.bigint().positive(),
    claimedAtMilliseconds: timestampSchema,
  })
  .strict()

export type ActivationClaim = z.infer<typeof activationClaimSchema>

/**
 * Precondition for a fresh (unleased) claim against one instance. The fence
 * must be released, or its current lease must already have expired at
 * `nowMilliseconds`. A live lease cannot be taken over.
 */
export const freshClaimPreconditionSchema = z
  .object({
    fence: activationFenceSchema,
    nowMilliseconds: timestampSchema,
  })
  .strict()
  .superRefine(({ fence, nowMilliseconds }, context) => {
    if (
      fence.activationOwnerId !== null &&
      fence.activationExpiresAtMilliseconds !== null &&
      fence.activationExpiresAtMilliseconds > nowMilliseconds
    ) {
      context.addIssue({
        code: "custom",
        message: "a fresh claim requires a released fence or an expired lease",
        path: ["fence", "activationExpiresAtMilliseconds"],
      })
    }
  })

/**
 * Postcondition of a successful fresh claim. The generation increases by
 * exactly one, the token is brand new, and the new lease runs for the full
 * lease duration from the claim time.
 */
export const freshClaimPostconditionSchema = z
  .object({
    before: activationFenceSchema,
    after: activationFenceSchema,
    lease: activationLeaseSchema,
    leaseDurationMilliseconds: positiveIntegerSchema,
    claimedAtMilliseconds: timestampSchema,
  })
  .strict()
  .superRefine(
    ({ before, after, lease, leaseDurationMilliseconds, claimedAtMilliseconds }, context) => {
      const mismatch = (message: string, path: string[]): void => {
        context.addIssue({ code: "custom", message, path })
      }
      if (before.instanceId !== lease.instanceId || after.instanceId !== lease.instanceId) {
        mismatch("a claim postcondition and its lease name the same instance", [
          "lease",
          "instanceId",
        ])
      }
      if (after.activationGeneration !== before.activationGeneration + 1n) {
        mismatch("a fresh claim increments the generation by exactly one", [
          "after",
          "activationGeneration",
        ])
      }
      if (after.activationGeneration !== lease.activationGeneration) {
        mismatch("the returned lease carries the new generation", ["lease", "activationGeneration"])
      }
      if (after.activationOwnerId !== lease.processId) {
        mismatch("the returned lease names the new owner", ["lease", "processId"])
      }
      if (after.activationToken !== lease.activationToken) {
        mismatch("the returned lease carries the fence token", ["lease", "activationToken"])
      }
      if (before.activationToken === lease.activationToken) {
        mismatch("a fresh claim mints a token that was not on the previous fence", [
          "lease",
          "activationToken",
        ])
      }
      if (
        after.activationExpiresAtMilliseconds !==
        claimedAtMilliseconds + leaseDurationMilliseconds
      ) {
        mismatch("a fresh claim sets the expiry to the claim time plus the lease duration", [
          "after",
          "activationExpiresAtMilliseconds",
        ])
      }
    },
  )

/**
 * Precondition for exiting a claimed turn (commit, reject, fail or renew).
 * The worker must hold the current fence with the same owner, token and
 * generation, the lease must not be expired, and the message claim must still
 * belong to that fence.
 *
 * `releaseFailedTurnSetup` shares the owner/token/generation and claim match
 * requirements with this schema; it also tolerates cleaning up an expired but
 * untaken-over lease, because no other worker can have written through it.
 * Pass `tolerateExpiredLease: true` for that setup-release path only.
 */
export const turnExitPreconditionSchema = z
  .object({
    lease: activationLeaseSchema,
    messageId: identifierSchema,
    claim: activationClaimSchema,
    fence: activationFenceSchema,
    nowMilliseconds: timestampSchema,
    tolerateExpiredLease: z.boolean().default(false),
  })
  .strict()
  .superRefine(
    ({ lease, messageId, claim, fence, nowMilliseconds, tolerateExpiredLease }, context) => {
      const mismatch = (message: string, path: (string | number)[]): void => {
        context.addIssue({ code: "custom", message, path })
      }
      if (
        fence.instanceId !== lease.instanceId ||
        fence.activationOwnerId !== lease.processId ||
        fence.activationToken !== lease.activationToken ||
        fence.activationGeneration !== lease.activationGeneration
      ) {
        mismatch("the fence must name the same owner, token and generation as the lease", ["fence"])
      }
      if (
        !tolerateExpiredLease &&
        (fence.activationExpiresAtMilliseconds === null ||
          fence.activationExpiresAtMilliseconds <= nowMilliseconds)
      ) {
        mismatch("a turn exit requires an unexpired lease", ["nowMilliseconds"])
      }
      if (
        claim.messageId !== messageId ||
        claim.instanceId !== lease.instanceId ||
        claim.processId !== lease.processId ||
        claim.activationToken !== lease.activationToken ||
        claim.activationGeneration !== lease.activationGeneration
      ) {
        mismatch("the message claim must match the lease", ["claim"])
      }
    },
  )

/**
 * Precondition for renewing an activation lease (`renewActivation`). The fence
 * must still carry the lease's owner, token and generation, and the lease must
 * not be expired at `nowMilliseconds`.
 */
export const leaseRenewalPreconditionSchema = z
  .object({
    lease: activationLeaseSchema,
    fence: activationFenceSchema,
    nowMilliseconds: timestampSchema,
  })
  .strict()
  .superRefine(({ lease, fence, nowMilliseconds }, context) => {
    const mismatch = (message: string, path: (string | number)[]): void => {
      context.addIssue({ code: "custom", message, path })
    }
    if (
      fence.instanceId !== lease.instanceId ||
      fence.activationOwnerId !== lease.processId ||
      fence.activationToken !== lease.activationToken ||
      fence.activationGeneration !== lease.activationGeneration
    ) {
      mismatch("the fence must name the same owner, token and generation as the lease", ["fence"])
    }
    if (
      fence.activationExpiresAtMilliseconds === null ||
      fence.activationExpiresAtMilliseconds <= nowMilliseconds
    ) {
      mismatch("renewing a lease requires an unexpired lease", ["nowMilliseconds"])
    }
  })

/**
 * Precondition for clearing an activation lease with `releaseActivation`. The
 * fence must match the lease and no message claim may remain for the instance;
 * a lease with a claimed message is left untouched instead of being cleared.
 */
export const leaseReleasePreconditionSchema = z
  .object({
    lease: activationLeaseSchema,
    fence: activationFenceSchema,
    hasClaim: z.boolean(),
  })
  .strict()
  .superRefine(({ lease, fence, hasClaim }, context) => {
    const mismatch = (message: string, path: (string | number)[]): void => {
      context.addIssue({ code: "custom", message, path })
    }
    if (
      fence.instanceId !== lease.instanceId ||
      fence.activationOwnerId !== lease.processId ||
      fence.activationToken !== lease.activationToken ||
      fence.activationGeneration !== lease.activationGeneration
    ) {
      mismatch("the fence must name the same owner, token and generation as the lease", ["fence"])
    }
    if (hasClaim) {
      mismatch("a lease with a claimed message cannot be cleared until the turn exits", [
        "hasClaim",
      ])
    }
  })

/** Postcondition of a successful turn renewal. */
export const renewalPostconditionSchema = z
  .object({
    lease: activationLeaseSchema,
    before: activationFenceSchema,
    after: activationFenceSchema,
    renewedAtMilliseconds: timestampSchema,
    leaseDurationMilliseconds: positiveIntegerSchema,
  })
  .strict()
  .superRefine(
    ({ lease, before, after, renewedAtMilliseconds, leaseDurationMilliseconds }, context) => {
      const mismatch = (message: string, path: string[]): void => {
        context.addIssue({ code: "custom", message, path })
      }
      if (
        before.instanceId !== lease.instanceId ||
        before.activationOwnerId !== lease.processId ||
        before.activationToken !== lease.activationToken ||
        before.activationGeneration !== lease.activationGeneration
      ) {
        mismatch("a renewal starts from the fence matching the lease", ["before"])
      }
      if (
        after.instanceId !== lease.instanceId ||
        after.activationOwnerId !== lease.processId ||
        after.activationToken !== lease.activationToken ||
        after.activationGeneration !== lease.activationGeneration
      ) {
        mismatch("a renewal keeps the owner, token and generation unchanged", ["after"])
      }
      if (after.activationGeneration !== before.activationGeneration) {
        mismatch("a renewal never changes the generation", ["after", "activationGeneration"])
      }
      if (
        after.activationExpiresAtMilliseconds !==
        renewedAtMilliseconds + leaseDurationMilliseconds
      ) {
        mismatch("a renewal sets the expiry to the renewal time plus the lease duration", [
          "after",
          "activationExpiresAtMilliseconds",
        ])
      }
      if (
        before.activationExpiresAtMilliseconds === null ||
        after.activationExpiresAtMilliseconds === null ||
        after.activationExpiresAtMilliseconds < before.activationExpiresAtMilliseconds
      ) {
        mismatch("a renewal never shortens the lease", ["after", "activationExpiresAtMilliseconds"])
      }
    },
  )

export const commitOutcomeSchema = z.enum(["complete", "reject", "dead", "retry"])
export type CommitOutcome = z.infer<typeof commitOutcomeSchema>

/**
 * Postcondition of a successful turn exit. Every exit removes the claim row.
 * A completion advances the state revision to the message sequence and may
 * change state; a rejection, dead letter and retry leave state untouched. A
 * retry puts the message back in ready; the other exits are terminal.
 */
export const commitPostconditionSchema = z
  .object({
    claim: activationClaimSchema,
    outcome: commitOutcomeSchema,
    stateBefore: z.string(),
    stateAfter: z.string(),
    stateVersionBefore: revisionSchema,
    stateVersionAfter: revisionSchema,
    stateRevisionBefore: revisionSchema,
    stateRevisionAfter: revisionSchema,
    claimRemoved: z.boolean(),
    backInReady: z.boolean(),
    terminal: z.boolean(),
  })
  .strict()
  .superRefine((value, context) => {
    const mismatch = (message: string, path: string[]): void => {
      context.addIssue({ code: "custom", message, path })
    }
    if (!value.claimRemoved) {
      mismatch("a committed exit removes the claimed message", ["claimRemoved"])
    }
    if (value.outcome === "complete") {
      if (value.stateRevisionAfter !== value.claim.sequence) {
        mismatch("a completion sets the state revision to the completed message sequence", [
          "stateRevisionAfter",
        ])
      }
      if (value.stateVersionAfter < value.stateVersionBefore) {
        mismatch("a completion does not lower the state version", ["stateVersionAfter"])
      }
      if (!value.terminal || value.backInReady) {
        mismatch("a completion is terminal and never returns the message to ready", ["terminal"])
      }
      return
    }
    if (
      value.stateAfter !== value.stateBefore ||
      value.stateVersionAfter !== value.stateVersionBefore ||
      value.stateRevisionAfter !== value.stateRevisionBefore
    ) {
      mismatch(
        "a rejection, dead letter or retry leaves state, state version and state revision untouched",
        ["stateAfter"],
      )
    }
    if (value.backInReady !== (value.outcome === "retry")) {
      mismatch("only a retry puts the message back in ready", ["backInReady"])
    }
    if (value.terminal === (value.outcome === "retry")) {
      mismatch("a dead letter and rejection are terminal; a retry is not", ["terminal"])
    }
  })

/**
 * Postcondition of releasing an activation lease. A release either clears the
 * fence it matches or leaves the fence entirely untouched. It never changes the
 * generation, and it never clears another holder's lease.
 */
export const activationReleasePostconditionSchema = z
  .object({
    lease: activationLeaseSchema,
    before: activationFenceSchema,
    after: activationFenceSchema,
  })
  .strict()
  .superRefine(({ lease, before, after }, context) => {
    const mismatch = (message: string, path: string[]): void => {
      context.addIssue({ code: "custom", message, path })
    }
    if (before.instanceId !== lease.instanceId || after.instanceId !== lease.instanceId) {
      mismatch("a release names the lease's own instance before and after", ["after", "instanceId"])
    }
    if (after.activationGeneration !== before.activationGeneration) {
      mismatch("releasing an activation never changes the generation", [
        "after",
        "activationGeneration",
      ])
    }
    const cleared =
      after.activationOwnerId === null &&
      after.activationToken === null &&
      after.activationExpiresAtMilliseconds === null
    const unchanged =
      after.instanceId === before.instanceId &&
      after.activationOwnerId === before.activationOwnerId &&
      after.activationToken === before.activationToken &&
      after.activationExpiresAtMilliseconds === before.activationExpiresAtMilliseconds &&
      after.activationGeneration === before.activationGeneration
    if (!cleared && !unchanged) {
      mismatch("a release either clears the fence or leaves it untouched", ["after"])
    }
    if (
      cleared &&
      before.activationOwnerId !== null &&
      (before.activationOwnerId !== lease.processId ||
        before.activationToken !== lease.activationToken ||
        before.activationGeneration !== lease.activationGeneration)
    ) {
      mismatch("only the current lease holder may clear the fence", ["lease"])
    }
    if (cleared && lease.instanceId !== before.instanceId) {
      mismatch("a lease only releases its own instance", ["lease", "instanceId"])
    }
  })

/** A message row's completion facts, as observed in a fenced-exit snapshot. */
export const messageCompletionSchema = z
  .object({
    messageId: identifierSchema,
    sequence: positiveIntegerSchema,
    result: z.string().nullable(),
    rejection: z.string().nullable(),
    error: z.string().nullable(),
    completedAtMilliseconds: timestampSchema.nullable(),
  })
  .strict()

/**
 * Postcondition of a successful completion with intents. In one transaction it
 * writes the instance state, version and revision, records the completion
 * result, removes the claim, and persists every requested effect, reminder,
 * broadcast and outbound message. If any write fails, the whole transaction
 * rolls back (checked separately with a failing commit).
 */
export const commitWritePostconditionSchema = z
  .object({
    claim: activationClaimSchema,
    expectedState: z.string(),
    expectedStateVersion: revisionSchema,
    expectedResult: z.string(),
    stateBefore: z.string(),
    stateAfter: z.string(),
    stateVersionBefore: revisionSchema,
    stateVersionAfter: revisionSchema,
    stateRevisionBefore: revisionSchema,
    stateRevisionAfter: revisionSchema,
    completion: messageCompletionSchema,
    claimRemoved: z.boolean(),
    effects: persistedRowsSchema,
    reminders: persistedRowsSchema,
    broadcasts: persistedRowsSchema,
    outboundMessages: persistedRowsSchema,
    expectedCounts: z
      .object({
        effects: z.number().int().nonnegative(),
        reminders: z.number().int().nonnegative(),
        broadcasts: z.number().int().nonnegative(),
        outboundMessages: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict()
  .superRefine((value, context) => {
    const mismatch = (message: string, path: (string | number)[]): void => {
      context.addIssue({ code: "custom", message, path })
    }
    if (value.stateAfter !== value.expectedState) {
      mismatch("a completion writes the requested instance state", ["stateAfter"])
    }
    if (value.stateVersionAfter !== value.expectedStateVersion) {
      mismatch("a completion writes the requested state version", ["stateVersionAfter"])
    }
    if (value.stateRevisionAfter !== value.claim.sequence) {
      mismatch("a completion sets the state revision to the completed message sequence", [
        "stateRevisionAfter",
      ])
    }
    if (!value.claimRemoved) {
      mismatch("a completion removes the claimed message", ["claimRemoved"])
    }
    if (
      value.completion.messageId !== value.claim.messageId ||
      value.completion.sequence !== value.claim.sequence ||
      value.completion.result !== value.expectedResult ||
      value.completion.rejection !== null ||
      value.completion.error !== null ||
      value.completion.completedAtMilliseconds === null
    ) {
      mismatch("a completion records the result and completion time on the message", ["completion"])
    }
    if (value.effects.length !== value.expectedCounts.effects) {
      mismatch("a completion persists every requested effect", ["effects"])
    }
    if (value.effects.some((row) => row.instance_id !== value.claim.instanceId)) {
      mismatch("every effect belongs to the completing instance", ["effects"])
    }
    if (value.reminders.length !== value.expectedCounts.reminders) {
      mismatch("a completion persists every requested reminder", ["reminders"])
    }
    if (value.reminders.some((row) => row.instance_id !== value.claim.instanceId)) {
      mismatch("every reminder belongs to the completing instance", ["reminders"])
    }
    if (value.broadcasts.length !== value.expectedCounts.broadcasts) {
      mismatch("a completion persists every requested broadcast", ["broadcasts"])
    }
    if (
      value.broadcasts.some(
        (row) =>
          row.instance_id !== value.claim.instanceId || row.message_id !== value.claim.messageId,
      )
    ) {
      mismatch("every broadcast belongs to the completing message", ["broadcasts"])
    }
    if (value.outboundMessages.length !== value.expectedCounts.outboundMessages) {
      mismatch("a completion persists every requested outbound message", ["outboundMessages"])
    }
  })

/**
 * Everything a refused (stale) turn exit must leave unchanged: instance state
 * and revision, the activation fence, claimed and ready membership, message
 * completion fields, and the serialized effects, reminders and broadcasts rows.
 */
export const fencedExitSnapshotSchema = z
  .object({
    state: z.string(),
    stateVersion: revisionSchema,
    stateRevision: revisionSchema,
    fence: activationFenceSchema,
    claims: z.array(activationClaimSchema),
    readyMessages: z.array(
      z
        .object({
          messageId: identifierSchema,
          sequence: positiveIntegerSchema,
        })
        .strict(),
    ),
    messageCompletions: z.array(messageCompletionSchema),
    effectRows: z.string(),
    reminderRows: z.string(),
    broadcastRows: z.string(),
  })
  .strict()

export type FencedExitSnapshot = z.infer<typeof fencedExitSnapshotSchema>

/** Postcondition of a stale turn exit: the whole snapshot is identical. */
export const staleExitPostconditionSchema = z
  .object({
    before: fencedExitSnapshotSchema,
    after: fencedExitSnapshotSchema,
  })
  .strict()
  .superRefine(({ before, after }, context) => {
    const serialize = (snapshot: FencedExitSnapshot): string =>
      JSON.stringify(snapshot, (_key, value: unknown) =>
        typeof value === "bigint" ? `${value.toString()}n` : value,
      )
    if (serialize(before) !== serialize(after)) {
      context.addIssue({
        code: "custom",
        message:
          "a refused turn exit must leave state, completion, effects, reminders and broadcasts unchanged",
        path: ["after"],
      })
    }
  })

export const readyMessageMembershipSchema = z
  .object({
    messageId: identifierSchema,
    instanceId: identifierSchema,
    sequence: positiveIntegerSchema,
  })
  .strict()

/**
 * Whole-database invariants for activation fencing and message membership:
 *
 * - each instance has at most one fence and at most one claimed message;
 * - a fresh claim increments the generation by exactly one and generations
 *   never decrease across claim, renew, release, stop and cleanup;
 * - every claim matches its instance fence (owner, token and generation);
 * - a claim may not overtake an earlier ready message of the same instance;
 * - ready and claimed message sets are disjoint and each message appears at
 *   most once in either;
 * - every message is either ready, claimed or terminal, never lost and never
 *   both ready and claimed; only completed messages may be dead letters.
 */
export const activationInvariantsSchema = z
  .object({
    fences: z.array(activationFenceSchema),
    claims: z.array(activationClaimSchema),
    readyMessages: z.array(readyMessageMembershipSchema),
    messages: z.array(
      z
        .object({
          messageId: identifierSchema,
          instanceId: identifierSchema,
          sequence: positiveIntegerSchema,
          completedAtMilliseconds: timestampSchema.nullable(),
          deadLettered: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict()
  .superRefine(({ fences, claims, readyMessages, messages }, context) => {
    const mismatch = (message: string, path: (string | number)[]): void => {
      context.addIssue({ code: "custom", message, path })
    }
    const fenceByInstance = new Map<string, ActivationFence>()
    for (const [index, fence] of fences.entries()) {
      if (fenceByInstance.has(fence.instanceId)) {
        mismatch("each instance has at most one activation fence", ["fences", index])
      }
      fenceByInstance.set(fence.instanceId, fence)
    }
    const messageById = new Map<string, (typeof messages)[number]>()
    for (const [index, message] of messages.entries()) {
      if (messageById.has(message.messageId)) {
        mismatch("each message appears once in the message accounting", ["messages", index])
      }
      messageById.set(message.messageId, message)
    }
    const readyById = new Map<string, (typeof readyMessages)[number]>()
    for (const [index, ready] of readyMessages.entries()) {
      if (readyById.has(ready.messageId)) {
        mismatch("a message is ready at most once", ["readyMessages", index])
      }
      readyById.set(ready.messageId, ready)
      const message = messageById.get(ready.messageId)
      if (
        !message ||
        message.instanceId !== ready.instanceId ||
        message.sequence !== ready.sequence
      ) {
        mismatch("a ready row names an existing message of the same instance and sequence", [
          "readyMessages",
          index,
        ])
      }
    }
    const claimedById = new Map<string, ActivationClaim>()
    const claimedInstanceIds = new Set<string>()
    for (const [index, claim] of claims.entries()) {
      if (claimedById.has(claim.messageId)) {
        mismatch("a message is claimed at most once", ["claims", index])
      }
      claimedById.set(claim.messageId, claim)
      if (claimedInstanceIds.has(claim.instanceId)) {
        mismatch("an instance has at most one claimed message", ["claims", index])
      }
      claimedInstanceIds.add(claim.instanceId)
      if (readyById.has(claim.messageId)) {
        mismatch("a message cannot be both ready and claimed", ["claims", index])
      }
      const message = messageById.get(claim.messageId)
      if (
        !message ||
        message.instanceId !== claim.instanceId ||
        message.sequence !== claim.sequence
      ) {
        mismatch("a claim names an existing message of the same instance and sequence", [
          "claims",
          index,
        ])
      }
      const fence = fenceByInstance.get(claim.instanceId)
      if (
        !fence ||
        fence.activationOwnerId !== claim.processId ||
        fence.activationToken !== claim.activationToken ||
        fence.activationGeneration !== claim.activationGeneration
      ) {
        mismatch("a claim must match the current activation fence", ["claims", index])
      }
      for (const [readyIndex, ready] of readyMessages.entries()) {
        if (ready.instanceId === claim.instanceId && ready.sequence < claim.sequence) {
          mismatch("a claim may not overtake an earlier ready message of the same instance", [
            "claims",
            index,
            "sequence",
          ])
          void readyIndex
        }
      }
    }
    for (const [index, message] of messages.entries()) {
      const terminal = message.completedAtMilliseconds !== null
      const ready = readyById.has(message.messageId)
      const claimed = claimedById.has(message.messageId)
      if (terminal && (ready || claimed)) {
        mismatch("a completed message is neither ready nor claimed", ["messages", index])
      }
      if (!terminal && ready === claimed) {
        mismatch("a pending message is either ready or claimed, exactly one", ["messages", index])
      }
      if (message.deadLettered && !terminal) {
        mismatch("only a completed message may be dead-lettered", ["messages", index])
      }
    }
  })
