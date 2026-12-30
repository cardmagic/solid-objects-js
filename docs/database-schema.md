# Database schema

`runtime.install()` creates the tables on this page in your SQL database. It
also adds the columns, constraints, and indexes of later schema versions to an
older install. This page has one section for each table. Each section says what
the table is for, what a row means, and what constrains or indexes it.

`test/database-schema-reference.test.ts` installs the schema and compares it
with this page. The test fails when a table or a column is on one side only.

## Table names

Each table name on this page is a base name. The runtime puts the
`tableNamePrefix` setting before it. The default prefix is `solid_objects_`, so
the `instances` table is `solid_objects_instances` in the database. The index
names on this page get the same prefix. So does the `reminders_missed_policy`
constraint, which the PostgreSQL and MySQL upgrade adds. The other constraints
have no name in the installer, so the database names them.

```typescript
configure({ database, tableNamePrefix: "billing_actors_" })
// installs billing_actors_instances, billing_actors_messages, and the others
```

## Column values

- A column name that ends in `_at_ms` holds a time in epoch milliseconds. A
  column name that ends in `_ms` without `_at` holds a duration in milliseconds.
- Actor state, arguments, results, rejections, errors, and the other
  structured values are JSON text.
- A flag such as `instances.paused` is an integer, `0` or `1`.
- PostgreSQL and MySQL store integer columns as `BIGINT`. The exception is
  `effects.position`, which is `INTEGER`.
- MySQL stores `state`, `arguments`, `result`, `rejection`, `error`,
  `observables`, `metadata`, `invalidations`, and `completed_idempotency_keys`
  as `LONGTEXT`. It stores the other text columns as `VARCHAR(255)`. This
  includes the JSON `filters` columns.
- SQLite tables are `STRICT`, and MySQL tables use InnoDB.

## Ownership

`instances` has one row for each actor. Eight tables are actor-owned. Each of
their rows has an `instance_id` with a foreign key to `instances(id)` and
`ON DELETE CASCADE`. When the database deletes an instance row, it also deletes
the rows of that actor in these tables:

- `messages`
- `ready_messages`
- `claimed_messages`
- `reminders`
- `effects`
- `broadcasts`
- `dead_letters`
- `effect_recoveries`

Four tables are not actor-owned. They have no foreign key to `instances`, and
the deletion of an instance does not delete their rows:

- `schema_migrations`
- `processes`
- `administration_events`
- `redrives`

Other foreign keys:

- `ready_messages`, `claimed_messages`, `effects`, `broadcasts`, and
  `dead_letters` also cascade from `messages(id)` through `message_id`.
- `claimed_messages` also cascades from `processes(id)` through `process_id`.
- `instances.activation_owner_id` references `processes(id)` with
  `ON DELETE SET NULL`.
- `dead_letters.retried_message_id` references `messages(id)` with
  `ON DELETE SET NULL`.

The SQLite adapter turns on `PRAGMA foreign_keys`, so SQLite enforces these
keys too.

## Tables

### `schema_migrations`

One row for each schema version that `runtime.install()` applied. The installer
reads this table first. It stops with an error when a row has a different
`schema_identity`, or a version that is newer than the runtime.

| Column            | Meaning                                                    |
| ----------------- | ---------------------------------------------------------- |
| `version`         | The schema version number. The primary key.                |
| `schema_identity` | The schema family of the runtime that applied the version. |
| `installed_at_ms` | The database time when the version was applied.            |

### `processes`

One row for each runtime process role that claims work or holds an actor. A
worker, an effect worker, a broadcast worker, a reminder scheduler, and a
doctor round trip each register a row and update its heartbeat.

| Column                     | Meaning                                                                    |
| -------------------------- | -------------------------------------------------------------------------- |
| `id`                       | The process id. The primary key.                                           |
| `kind`                     | The role, for example `worker`, `effect_worker`, or `reminder_scheduler`.  |
| `started_at_ms`            | The time the process registered.                                           |
| `heartbeat_at_ms`          | The last heartbeat. Other processes use it to find a stale owner.          |
| `stopped_at_ms`            | The time the process stopped. Null while it runs.                          |
| `shutdown_state`           | `running`, `draining`, or `stopped`. A check constraint allows only these. |
| `hostname`                 | The host name of the process.                                              |
| `host_process_id`          | The operating system process id.                                           |
| `metadata`                 | JSON with the Solid Objects version and the Node.js version.               |
| `shutdown_requested_at_ms` | The time a drain was requested. Null when no drain was requested.          |

### `instances`

One row for each actor. The pair `(actor_type, actor_id)` is unique. The
`instances_retention` index on `(actor_type, updated_at_ms, id)` serves
instance retention.

| Column                       | Meaning                                                                            |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| `id`                         | The instance id. The primary key. Actor-owned tables refer to it as `instance_id`. |
| `actor_type`                 | The `actorType` of the actor class.                                                |
| `actor_id`                   | The actor id.                                                                      |
| `state`                      | The committed actor state, as JSON.                                                |
| `state_version`              | The `stateVersion` of the class that wrote `state`. It must be greater than 0.     |
| `state_revision`             | The mailbox sequence of the last committed turn. It is 0 before the first commit.  |
| `next_message_sequence`      | The sequence the next message gets. It starts at 1.                                |
| `activation_owner_id`        | The process that holds the activation. Null when no process holds it.              |
| `activation_token`           | The token of the current activation.                                               |
| `activation_expires_at_ms`   | The time the activation lease ends.                                                |
| `activation_generation`      | A counter that increases with each new activation. It starts at 0.                 |
| `paused`                     | `1` when an operator paused the actor, else `0`. Workers skip its messages.        |
| `created_at_ms`              | The time the instance was created.                                                 |
| `updated_at_ms`              | The time of the last change to the row.                                            |
| `completed_idempotency_keys` | JSON list of the idempotency keys of recent finished turns. See the note below.    |

`completed_idempotency_keys` is null until the actor finishes a turn for a
message that has an idempotency key. Each entry holds the `key`, the
`operation`, and the original `arguments`. The runtime keeps the newest entries
and drops the oldest when the list is larger than `retainedIdempotencyKeys` or
`retainedIdempotencyKeysBytes`. `reference.findBy({ idempotencyKey })` reads
the list after message retention removed the message. It throws
`MessagePruned` for a key in the list when the caller can read the remembered
operation. Otherwise it returns `undefined`. Enqueue does not read the list. Schema version
13 added the column, so rows from an older install start with null.

### `messages`

One row for each message to an actor. A row stays after the turn finishes and
holds the outcome until message retention removes it.

Constraints and indexes:

- `(instance_id, sequence)` is unique. The sequence orders the mailbox of one
  actor.
- `(actor_type, actor_id, request_id)` is unique.
- The unique index `messages_idempotency` covers
  `(actor_type, actor_id, idempotency_key)`.
- The unique index `messages_request_id` covers `request_id`.

| Column            | Meaning                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `id`              | The message id. The primary key.                                                         |
| `request_id`      | The request id that the runtime generated for the message.                               |
| `instance_id`     | The actor that gets the message.                                                         |
| `actor_type`      | The actor type, copied from the instance.                                                |
| `actor_id`        | The actor id, copied from the instance.                                                  |
| `sequence`        | The position in the mailbox of the actor. It must be greater than 0.                     |
| `operation`       | The actor operation to run.                                                              |
| `delivery_mode`   | `async` when the caller does not wait, `sync` when it waits, `internal` for the runtime. |
| `arguments`       | The operation arguments, as JSON.                                                        |
| `result`          | The result of a completed turn, as JSON.                                                 |
| `rejection`       | The rejection of a rejected turn, as JSON.                                               |
| `error`           | The last error of a failed attempt, as JSON.                                             |
| `attempt_count`   | The number of attempts. It starts at 0.                                                  |
| `max_attempts`    | The attempt limit. It must be greater than 0.                                            |
| `completed_at_ms` | The time the message completed, was rejected, or became dead. Null before that.          |
| `created_at_ms`   | The time the message was created.                                                        |
| `updated_at_ms`   | The time of the last change to the row.                                                  |
| `idempotency_key` | The idempotency key of the message. Null when the caller gave no idempotency key.        |

The runtime makes `internal` messages itself, for example for a reminder or an
effect callback.

Schema version 3 added `idempotency_key`. The upgrade copied `request_id` into
it for the rows that existed then.

### `ready_messages`

One row for each message that waits for a worker. A worker that claims the
message deletes this row and adds a `claimed_messages` row. A retry puts the row
back with a later `available_at_ms`. The `ready_poll` index on
`(available_at_ms, instance_id, sequence)` serves the worker poll.

| Column            | Meaning                                           |
| ----------------- | ------------------------------------------------- |
| `message_id`      | The message. The primary key.                     |
| `instance_id`     | The actor of the message.                         |
| `sequence`        | The mailbox sequence, copied from the message.    |
| `available_at_ms` | The earliest time a worker can claim the message. |

### `claimed_messages`

One row for each message that a worker claimed and runs now. The row goes away
when the turn finishes, or when the message goes back to `ready_messages` for a
retry. The row also goes away when its process row is deleted. The unique
index `claimed_instance` on `(instance_id)` allows one claimed message per
actor at a time; schema version 16 added it. An older database that has two
claimed messages for one instance fails the upgrade with an error that names
up to 20 duplicate instances and leaves every claim row in place. To resolve
duplicates, an operator keeps one claim per instance, deletes the extra claim
rows, and moves those messages back to `ready_messages` or finishes them,
because a message whose claim row is deleted without being requeued has
neither a ready nor a claimed membership. The upgrade also fails, without
recording version 16, when an index named `claimed_instance` already exists
but is not a unique index on `(instance_id)`. Stop processes that run an older
runtime before the first `runtime.install()` upgrades the database, because an
older runtime rejects a newer schema version.

| Column                  | Meaning                                                            |
| ----------------------- | ------------------------------------------------------------------ |
| `message_id`            | The message. The primary key.                                      |
| `instance_id`           | The actor of the message.                                          |
| `sequence`              | The mailbox sequence, copied from the message.                     |
| `process_id`            | The worker process that claimed the message.                       |
| `activation_token`      | The activation token of the claim.                                 |
| `activation_generation` | The activation generation of the claim. It must be greater than 0. |
| `claimed_at_ms`         | The time of the claim.                                             |

### `reminders`

One row for each reminder of an actor. The pair `(instance_id, operation)` is
unique, so an actor has at most one reminder with a given name. The
`reminders_due` index on `(status, run_at_ms, id)` serves the reminder
scheduler.

| Column              | Meaning                                                                              |
| ------------------- | ------------------------------------------------------------------------------------ |
| `id`                | The reminder id. The primary key.                                                    |
| `instance_id`       | The actor that owns the reminder.                                                    |
| `operation`         | The reminder name. For a keyed reminder, the name includes the key.                  |
| `run_at_ms`         | The time of the next occurrence.                                                     |
| `arguments`         | The arguments of the operation, as JSON.                                             |
| `interval_ms`       | The period of a recurring reminder. Null for a reminder that runs once.              |
| `missed_policy`     | `latest`, `all`, or `skip`. See the note below.                                      |
| `occurrence`        | The number of occurrences that made a message. It starts at 0.                       |
| `status`            | `scheduled`, `paused`, or `completed`. A check constraint allows only these.         |
| `claimed_by`        | The scheduler process that holds the reminder now. Null when no process holds it.    |
| `claimed_at_ms`     | The time of that claim.                                                              |
| `error`             | The last error of the reminder.                                                      |
| `last_run_at_ms`    | The time the scheduler last made a message for the reminder. Null before the first.  |
| `message_operation` | The operation to run. Null on older rows, where `operation` is the operation to run. |

A check constraint allows only `latest`, `all`, and `skip` in `missed_policy`.
The value comes from the `missed` option of `schedule()`, and `latest` is the
default. For a recurring reminder that the scheduler reaches late:

- `latest` makes one message and moves `run_at_ms` to the first time after now.
- `all` makes one message for each missed occurrence, one interval at a time.
- `skip` makes no message when the scheduler is late by one interval or more.
  It moves `run_at_ms` to the first time after now and does not change
  `last_run_at_ms`.

The message of an occurrence has the idempotency key
`reminder:<id>:<occurrence>`. Schema version 15 added `skip` and
`last_run_at_ms`. On SQLite, the upgrade builds the table again with the new
check. On PostgreSQL and MySQL, it adds the column and replaces the check with
the constraint `reminders_missed_policy`.

### `effects`

One row for each effect that a committed turn emitted. An effect worker claims
the row and runs the effect handler. The `effects_poll` index on
`(status, available_at_ms, id)` serves the effect worker poll.

| Column              | Meaning                                                                 |
| ------------------- | ----------------------------------------------------------------------- |
| `id`                | The effect id. The primary key.                                         |
| `message_id`        | The message whose turn emitted the effect.                              |
| `instance_id`       | The actor that emitted the effect.                                      |
| `name`              | The effect handler name.                                                |
| `arguments`         | The effect arguments, as JSON.                                          |
| `success_operation` | The actor operation that gets the result. Null when there is none.      |
| `failure_operation` | The actor operation that gets the failure. Null when there is none.     |
| `status`            | `pending`, `processing`, `completed`, or `dead`.                        |
| `attempt_count`     | The number of attempts. It starts at 0.                                 |
| `max_attempts`      | The attempt limit.                                                      |
| `available_at_ms`   | The earliest time of the next attempt.                                  |
| `claimed_by`        | The effect worker process that holds the effect now.                    |
| `result`            | The handler result, as JSON.                                            |
| `error`             | The last error, as JSON.                                                |
| `failed_at_ms`      | The time the effect last became dead. Null until it first becomes dead. |
| `position`          | The order of the effect in the turn that emitted it. It starts at 0.    |

A dead-letter retry or a redrive puts a dead effect back to `pending` and does
not clear `failed_at_ms`. Use `status`, not `failed_at_ms`, to find dead
effects.

### `broadcasts`

One row for each realtime broadcast that a committed turn made. A broadcast
worker delivers it to subscribers. The `broadcasts_poll` index on
`(status, available_at_ms, id)` serves the broadcast worker poll. The
`broadcasts_instance_revision` index on `(instance_id, state_revision, status)`
finds the broadcasts of one actor in revision order.

| Column            | Meaning                                                           |
| ----------------- | ----------------------------------------------------------------- |
| `id`              | The broadcast id. The primary key.                                |
| `message_id`      | The message whose turn made the broadcast.                        |
| `instance_id`     | The actor of the broadcast.                                       |
| `actor_type`      | The actor type, copied from the instance.                         |
| `actor_id`        | The actor id, copied from the instance.                           |
| `state_revision`  | The state revision that the broadcast carries.                    |
| `observables`     | A JSON object of observable names and their values.               |
| `status`          | `pending`, `processing`, `delivered`, or `dead`.                  |
| `attempt_count`   | The number of attempts. It starts at 0.                           |
| `available_at_ms` | The earliest time of the next attempt.                            |
| `claimed_by`      | The broadcast worker process that holds the broadcast now.        |
| `error`           | The last error, as JSON.                                          |
| `invalidations`   | A JSON list of observable names that subscribers must read again. |
| `failed_at_ms`    | The time of the last failed attempt. Null until an attempt fails. |

The broadcast worker sets `failed_at_ms` on each failed attempt, also when the
broadcast goes back to `pending` for a retry. A dead-letter retry or a redrive
does not clear it. Use `status`, not `failed_at_ms`, to find dead broadcasts.

### `dead_letters`

One row for each message that became dead. A message becomes dead when it used
all its attempts, or when its turn failed with an error that the runtime does
not retry. `message_id` is unique, so a message has at most one dead letter. The `dead_letters_retried_message` index
covers `retried_message_id`.

| Column               | Meaning                                                             |
| -------------------- | ------------------------------------------------------------------- |
| `id`                 | The dead-letter id. The primary key.                                |
| `message_id`         | The message that failed.                                            |
| `instance_id`        | The actor of the message.                                           |
| `attempts`           | The number of attempts. It must be greater than 0.                  |
| `error`              | The last error, as JSON.                                            |
| `created_at_ms`      | The time the message became dead.                                   |
| `retried_message_id` | The new message that a dead-letter retry made. Null before a retry. |

### `effect_recoveries`

One row for each effect that has a recovery binding. The row holds the
operations that check and recover an effect whose worker became stale. See
[Effect recovery coordination](effect-recovery.md). The
`effect_recoveries_instance` index covers `instance_id`.

| Column                | Meaning                                                                                |
| --------------------- | -------------------------------------------------------------------------------------- |
| `effect_id`           | The effect id in `effects`. The primary key. No foreign key enforces it.               |
| `instance_id`         | The actor that emitted the effect.                                                     |
| `recovery_operation`  | The actor operation that recovers the effect. Null when there is none.                 |
| `status_operation`    | The actor operation that checks the effect status. Null when there is none.            |
| `recovery_timeout_ms` | A stale-owner timeout for this effect only. Null, or greater than 0.                   |
| `retired_at_ms`       | The time recovery retired the effect. Null for an effect that recovery did not retire. |

### `administration_events`

One row for each dead-letter retry, each redrive transition, each reminder
resume that moves a paused reminder to `scheduled`, and each instance pause or
resume that changes the instance. The runtime writes the row in the same
transaction as the change. Other administration calls, such as
`runtime.deadLetters.all()`, `runtime.redrives.find()`, or a resume of an
already scheduled reminder, write no row. This table is not a full history of
administration access. The `admin_events_occurred` index on
`(occurred_at_ms, id)` serves reads in time order. See
[Operations](operations.md).

The `action` column has one of these values:

- `dead_letter.retry`: an operator retried a dead message, effect, or
  broadcast. A repeated retry of the same dead letter writes another row.
- `redrive.start`: an operator started a redrive task.
- `redrive.cancel`: an operator cancelled a running redrive task.
- `redrive.finish`: the redrive poll closed the task, because no rows were left
  to move or the task reached its `move_limit`.
- `reminder.resume`: an operator resumed a paused reminder, moving it back to
  `scheduled`. A resume of a reminder that is already scheduled writes no row.
- `instance.pause`: an operator paused an instance. A pause of an instance that
  is already paused writes no row.
- `instance.resume`: an operator resumed a paused instance. A resume of an
  instance that is not paused writes no row.

| Column           | Meaning                                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `id`             | The event id. The primary key.                                                                                          |
| `action`         | The action. See the list above.                                                                                         |
| `kind`           | `message`, `effect`, `broadcast`, `reminder`, or `instance`. A redrive has `effect` or `broadcast`.                     |
| `subject_id`     | The dead-letter id, the effect id, the broadcast id, the redrive task id, the reminder id, or the instance id.          |
| `filters`        | The redrive filters, as JSON. Null for `dead_letter.retry`, `reminder.resume`, `instance.pause`, and `instance.resume`. |
| `actor`          | The identity from `administrationIdentity`. See the note below.                                                         |
| `occurred_at_ms` | The time of the action.                                                                                                 |

For `dead_letter.retry`, `redrive.start`, `reminder.resume`, `instance.pause`,
and `instance.resume`, `actor` is the identity of the caller. For
`redrive.cancel` and `redrive.finish`, `actor` is the identity that started the
task, copied from `redrives.actor`. `actor` is null when
`administrationIdentity` gives no identity.

### `redrives`

One row for each redrive task. A redrive moves the dead effects or dead
broadcasts of one scope back to work. `active_scope` is unique, so a scope has
at most one running task. The `redrives_poll` index on
`(status, started_at_ms, id)` serves the redrive poll. See
[Operations](operations.md).

| Column           | Meaning                                                                       |
| ---------------- | ----------------------------------------------------------------------------- |
| `id`             | The task id. The primary key.                                                 |
| `kind`           | `effect` or `broadcast`.                                                      |
| `filters`        | The filters of the task, as JSON.                                             |
| `status`         | `running`, `completed`, or `cancelled`. A check constraint allows only these. |
| `active_scope`   | The scope of a running task. Null after the task finishes.                    |
| `moved`          | The number of rows the task moved. It starts at 0.                            |
| `move_limit`     | The largest number of rows the task can move. Null, or greater than 0.        |
| `actor`          | The identity that started the task.                                           |
| `started_at_ms`  | The time the task started.                                                    |
| `finished_at_ms` | The time the task finished. Null while it runs.                               |
