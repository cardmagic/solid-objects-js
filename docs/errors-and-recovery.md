# Errors and recovery

All library errors extend `SolidObjectsError`. Ordinary validation failures may
also use `TypeError`. Catch the narrow class whose recovery you can perform;
do not parse error messages.

## Caller-facing control flow

| Error                   | Meaning                                                                                                                              | Recovery                                                                                                                                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Rejected`              | Actor domain refusal. The turn rolled back and will not retry.                                                                       | Inspect `code`, frozen `details`, and `messageId`; correct the request or present the refusal.                                                                                                                                                       |
| `Unauthorized`          | The relevant deny-by-default policy refused the operation.                                                                           | Reauthenticate or change the application policy; actor IDs are not credentials.                                                                                                                                                                      |
| `SyncEnqueueTimeout`    | The enqueue transaction did not commit before the call deadline.                                                                     | It is safe to retry with an idempotency key; no durable message exists from this attempt.                                                                                                                                                            |
| `SyncTimeout`           | Enqueue committed but result waiting expired.                                                                                        | Retain `messageReference`, inspect `details.waitingOn`, and call `wait()` again later.                                                                                                                                                               |
| `EnqueueOutcomeUnknown` | RPC acceptance on the Cloudflare backend is ambiguous. The actor may or may not have accepted the message.                           | Call `lookupMessage()` with `actorType`, `actorId`, and `requestId` from `details` to recover the message. Read [guarantees and recovery](cloudflare.md#guarantees-and-recovery) for the authorization and for a lookup that finds no message.       |
| `ActorSetupFailed`      | State migration, hydration, or `onActivate()` failed on the Cloudflare backend. The operation did not start and used no attempt.     | Read `name` and `message` from `setupError`, then deploy a corrected actor. The actor tries the stored message again every 30 seconds. Do not send the operation again without the same idempotency key.                                             |
| `MessageFailed`         | The durable operation failed permanently.                                                                                            | Correlate `messageId`, inspect persisted `details`, then inspect or retry its dead letter under administration authorization.                                                                                                                        |
| `ActorDestroyed`        | An authorized waiter lost the actor incarnation it was waiting on.                                                                   | Decide whether the new incarnation should receive a new operation.                                                                                                                                                                                   |
| `IdempotencyConflict`   | One actor reused a key for different arguments, operation, or delivery mode.                                                         | Reuse a key only for the identical request.                                                                                                                                                                                                          |
| `MessagePruned`         | `reference.findBy({ idempotencyKey })` found a key that the actor remembers from a finished turn, but retention removed its message. | The stored result is gone. `findBy` returns `undefined`, not this error, for a key that no caller ever sent. A send with the same key applies the operation again. Read [the idempotency window](guides/inbox-redispatch.md#the-idempotency-window). |
| `MailboxFull`           | One actor reached `maxMailboxLength`.                                                                                                | Apply admission control or wait for existing work; do not blindly increase the cap.                                                                                                                                                                  |
| `PayloadTooLarge`       | Arguments, state, result, snapshot getter, effect result, or personalized payload exceeded its configured limit.                     | Reduce the JSON value or deliberately raise the corresponding limit.                                                                                                                                                                                 |
| `SyncInsideTransaction` | A committed call, message wait, async send, or driver call was invoked inside this adapter's transaction or connection callback.     | Finish the transaction or connection callback first or stage actor-owned work through a commit action.                                                                                                                                               |

`SyncInsideTransaction` rejects async `reference.send(...)` and
`reference.send.with(...)` awaited inside a `database.transaction(...)` or
`database.connection(...)` callback on the SQLite, sqlite-wasm, shared
sqlite-wasm, PostgreSQL, and MySQL adapters before the send stores a message.
In browser hosts the transaction-callback guard does not apply, because the
adapter yields before entering the callback. Inside a `database.connection()`
callback the turn-scoped context is restored as soon as the callback returns a
promise: `message.wait()` rejects only before the callback's first `await`,
while direct calls and async sends reach their check after an `await` and get
no guard (see [Browser async context](api.md#browser-async-context)).
The same error rejects the manual worker methods (`runOnce()`,
`runUntilIdle()`, `run(signal)`, and `stop()` on `runtime.worker()`,
`runtime.effectWorker()`, `runtime.broadcastWorker()`, and
`runtime.reminderScheduler()`) and the test helper's `drain()` and
`runDueReminders()` inside either callback. The browser-host limits above
apply to these driver calls too.

`this.reject()` accepts any code that matches `[A-Za-z_][A-Za-z0-9_]*`.
camelCase is valid. An invalid code throws the non-retryable
`InvalidRejectionCode`. The operation then fails on its first attempt, and a
synchronous caller receives `MessageFailed`. It does not wait through retry
backoff.

`MessageReference.status()`, `result()`, and `wait()` reauthorize the stored
operation. `result()` returns `undefined` while work is nonterminal, returns the
committed result when complete, and raises `Rejected` or `MessageFailed` for a
terminal refusal or failure. `wait()` blocks until the same terminal outcomes
or its deadline. A reference does not keep the authorization context of the
original send. Supply the context to each of these methods, so that the runtime
can reauthorize the stored operation.

`ActorSetupFailed` is not a terminal outcome. On the Cloudflare backend, a
direct call, `result()`, and `wait()` throw it while the message waits for the
next try. After setup succeeds, `wait()` on the same reference returns the
result. `setupError` there is a JSON object with `name` and `message`, not an
`Error` instance. Import `ActorSetupFailed` from `solid-objects/core`.

Only the first waiting message of the actor reports `ActorSetupFailed`. For a
later message, a direct call or `wait()` throws `SyncTimeout`, and `result()`
returns `undefined`.

The shared SQL runtime does not throw `ActorSetupFailed` to a caller. A direct
call or `wait()` can claim the turn that fails. It then throws the setup error
itself, such as `StateMigrationError`. That turn can belong to a different
actor. When a background worker claims the turn, the caller can receive
`SyncTimeout` instead.

Both backends send the `solid_objects.activation.failed` event through
instrumentation. Read `actorType`, `actorId`, and `attributes.errorName` from
the event to find the actor to correct.

## Definition and programming errors

These errors normally require a code or deployment correction:

- `InvalidActor`: invalid actor type, state version, migration declaration,
  member name, payload declaration, or duplicate registration.
- `InvalidRejectionCode`: `reject()` received a code outside the supported
  identifier grammar. It is terminal because retrying cannot change actor code.
- `UnknownActorType`, `UnknownOperation`, `UnknownEffect`, and
  `UnknownCommitAction`: deployed registration does not match durable work or
  code attempted an undeclared operation.
- `StateMigrationError`: migration path is missing or failed, or stored state
  is newer than the process code.
- `ActorCallCycle`: actor code tried to make a synchronous actor call, use a
  reference's `send`, or destroy an actor. Stage delivery with `this.sendTo()`.
- `QueryMutatedState`: a field/getter query, snapshot, observable, or payload
  projection changed state or staged durable work.
- `ScheduleWithoutOperation`: a turn called `schedule()` and then called no
  operation on the result, so the call stored no reminder.
- `ApplicationWriteForbidden`: actor-owned code attempted a write through
  `guardApplicationDatabase()` outside the fenced commit-action connection.
- `InvalidPayload`, `InvalidPayloadBroadcast`, and
  `UnknownPayloadBroadcast`: a value or requested personalized projection did
  not satisfy the JSON and declaration contract.
- `UnsupportedDatabase`: an adapter reports a database family the runtime does
  not support.
- `UnsupportedCapability`: code used a facility that the Cloudflare backend does
  not support, such as one that requires the shared SQL runtime. It extends
  `NonRetryableError`. Read the capability boundaries in
  [Cloudflare Durable Objects](cloudflare.md) to select a supported facility.

`NonRetryableError` is also the application extension point for an unexpected
failure that retry cannot resolve:

```typescript
import { NonRetryableError } from "solid-objects"

class InvalidWorkflowDefinition extends NonRetryableError {}
```

Throwing it from an operation rolls back the turn and dead-letters immediately.
Prefer `this.reject()` for expected domain decisions because it preserves a
stable public code and does not classify the operation as failed.

## Lease, database, and administration errors

- `LostActivation` means the worker no longer owns the commit fence. The
  runtime discards the stale result; application code should not suppress it.
- `DatabaseDeadlineExceeded` is the adapter-level deadline used to construct
  synchronous timeout behavior.
- `UnknownDeadLetter` and `UnknownReminder` mean an authorized administration
  lookup found no record.
- `UnknownInstance` means `runtime.administration.pause()` or `.resume()`
  named an actor type and actor ID that has no instance, including a destroyed
  instance. Check the identity; neither call creates an instance.
- `ReminderNotPaused` means only a completed reminder remains; schedule it
  again through its actor instead of resuming it.
- `SingleOwnerConflict` means a `singleOwner` runtime found another live
  process row at start. Its `processes` list names each row and the time at
  which the row becomes stale. Stop the other process, or wait until that time,
  and start again.

## Realtime and component errors

Realtime protocol validation uses `TypeError` for malformed subscription or
browser envelopes. Server delivery failures are isolated to the session and
reported through instrumentation; one connection cannot fail durable
broadcast processing for the others.

`solid-objects/core` also exports four classes that this package never throws.
Do not write recovery code for them. Handle the failure that each entry names:

- `InvalidStreamToken`: this package has no stream tokens. The
  `authorizeSubscription` policy authorizes each subscription. On the shared SQL
  runtime, `session.receive()` rejects a refused subscription with
  `Unauthorized`. The Cloudflare session host closes the WebSocket with code
  1008 instead. Reauthenticate the connection or change the policy.
- `InvalidComponentToken`: this package has no component tokens. Your refresh
  endpoint authenticates the browser and reauthorizes each component.
  `SolidObjectsComponentRegistry` passes an error from your `refresh` function
  to `onError`. Correct the request or the endpoint policy.
- `UnknownComponent`: the registry passes a `TypeError` to `onError` when a
  refresh result names a target that the request did not include. Return results
  only for the targets in `request.components`.
- `UnknownComponentDependency`: `register()` throws a `TypeError` when `observes`
  is empty or contains an empty name. The registry does not compare the names
  with the actor. A wrong name causes no error and starts no refresh. Make each
  name match a key that `observables()` returns.

Read [the component refresh registry](browser-protocol.md#component-refresh-registry)
for the refresh contract.

## Retry ownership

An ordinary thrown error is retryable until `maxAttempts`. Each failure rolls
back state and staged work and preserves strict ordering, so later messages do
not pass the poison message. After terminal failure, the dead letter records
the arguments, attempts, and error. `runtime.deadLetters.retry(id)` creates one
linked replacement message; repeating the call returns the same replacement.

Effects are different: they execute outside the actor transaction and are at
least once. Deduplicate external work with the stable `EffectContext.id`.
Success and failure callback operations receive the originally staged
`arguments` for actor-state correlation. A retryable failure with a future
schedule is correctly idle for the present pass, so `runtime.testing.drain()`
does not advance retry backoff. Use a `NonRetryableError` when a test must reach
the exhausted failure callback immediately.
