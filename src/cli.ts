import "./platform/node.js"
import { statSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { initializeAgentsFile } from "./init.js"
import type { QuietReconciliationOptions } from "./reconciliation.js"
import { SolidObjectsRuntime } from "./runtime.js"
import type { MessageReference } from "./reference.js"
import type { RetentionTarget } from "./retention.js"
import type { JsonObject } from "./types.js"
import { VERSION } from "./version.js"

export interface CliRunOptions {
  signal?: AbortSignal
  write?: (value: string) => void
  loadRuntime?: (path: string) => Promise<SolidObjectsRuntime>
  closeRuntime?: boolean
  cwd?: string
}

const COMMANDS = new Set([
  "quickstart",
  "init",
  "start",
  "dashboard",
  "doctor",
  "status",
  "inspect",
  "snapshot",
  "send",
  "invoke",
  "outcome",
  "cleanup",
  "pause-instance",
  "resume-instance",
  "destroy-instance",
  "dead-letters",
  "retry-dead-letter",
  "reminders",
  "resume-reminder",
  "redrives",
  "start-redrive",
  "cancel-redrive",
  "audit-events",
  "reconciliation",
  "prune",
])

const administrationContext = Object.freeze({ source: "cli" })

const DEFAULT_DASHBOARD_PORT = 4777

export async function runCli(
  argumentsValue: readonly string[],
  options: CliRunOptions = {},
): Promise<number> {
  const [command, ...commandArguments] = argumentsValue
  if (!command || command === "help" || command === "--help" || command === "-h") {
    options.write?.(help()) ?? process.stdout.write(help())
    return 0
  }
  if (command === "--version" || command === "-v") {
    const write = options.write ?? ((value: string) => process.stdout.write(value))
    write(`${VERSION}\n`)
    return 0
  }
  if (!COMMANDS.has(command)) throw new TypeError(`unknown command ${JSON.stringify(command)}`)

  const parsed = parseArguments(commandArguments)
  const write = options.write ?? ((value: string) => process.stdout.write(value))
  if (command === "quickstart") {
    assertOptions(parsed, { command, flags: ["json", "yes"] })
    assertNoPositionals(parsed, command)
    const module = (await import(
      new URL("./examples/sqlite-quickstart.js", import.meta.url).href
    )) as {
      runQuickstart(options: {
        signal?: AbortSignal
        write: (value: string) => void
        format: "report" | "json"
        confirm?: () => boolean
      }): Promise<void>
    }
    await module.runQuickstart({
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(parsed.flags.has("yes") ? { confirm: () => true } : {}),
      write,
      format: parsed.flags.has("json") ? "json" : "report",
    })
    return 0
  }
  if (command === "init") {
    assertOptions(parsed, { command })
    assertNoPositionals(parsed, command)
    write(await initializeAgentsFile(options.cwd ?? process.cwd()))
    return 0
  }
  const configurationPath = stringOption(parsed, "config") ?? "solid-objects.config.js"
  const loadRuntime = options.loadRuntime ?? loadRuntimeModule
  const runtime = await loadRuntime(configurationPath)
  await runtime.install()

  try {
    if (command === "start") {
      assertOptions(parsed, { command })
      assertNoPositionals(parsed, command)
      await runtime.run(options.signal ?? new AbortController().signal)
      return 0
    }
    if (command === "dashboard") {
      assertOptions(parsed, { command, options: ["port"] })
      assertNoPositionals(parsed, command)
      const portValue = stringOption(parsed, "port")
      const port = portValue === undefined ? DEFAULT_DASHBOARD_PORT : dashboardPort(portValue)
      const { serveDashboard } = await import("./cli-dashboard.js")
      await serveDashboard({
        runtime,
        port,
        authorizationContext: administrationContext,
        signal: options.signal ?? new AbortController().signal,
        write,
      })
      return 0
    }
    if (command === "doctor") {
      assertOptions(parsed, { command, flags: ["skip-round-trip"] })
      assertNoPositionals(parsed, command)
      const report = await runtime.doctor.run({
        roundTrip: parsed.flags.has("skip-round-trip") ? "skip" : "run",
      })
      writeJson(write, report)
      return report.healthy ? 0 : 1
    }
    if (command === "status") {
      assertOptions(parsed, { command })
      assertNoPositionals(parsed, command)
      writeJson(write, await runtime.processes.all({ authorizationContext: administrationContext }))
      return 0
    }
    if (command === "inspect") {
      assertOptions(parsed, { command, options: ["limit"] })
      const [actorType, actorId, ...extra] = parsed.positionals
      if (!actorType || !actorId || extra.length > 0) {
        throw new TypeError("inspect requires exactly two arguments")
      }
      const limit = stringOption(parsed, "limit")
      // diagnostics reads only actorType and actorId from the reference.
      const diagnostics = await runtime.diagnostics({ actorType, actorId } as never, {
        authorizationContext: administrationContext,
        ...(limit === undefined ? {} : { limit: Number(limit) }),
      })
      writeJson(write, diagnostics)
      return 0
    }
    if (command === "snapshot") {
      assertOptions(parsed, { command })
      const [actorType, actorId, ...extra] = parsed.positionals
      if (!actorType || !actorId || extra.length > 0) {
        throw new TypeError("snapshot requires exactly two arguments")
      }
      // snapshot reads only actorType and actorId from the reference.
      writeJson(
        write,
        await runtime.snapshot({ actorType, actorId } as never, {
          authorizationContext: administrationContext,
        }),
      )
      return 0
    }
    if (command === "send" || command === "invoke") {
      assertOptions(parsed, { command, options: ["args", "idempotency-key"] })
      const [actorType, actorId, operation, ...extra] = parsed.positionals
      if (!actorType || !actorId || !operation || extra.length > 0) {
        throw new TypeError(`${command} requires exactly three arguments`)
      }
      const argumentsValue = jsonObjectOption(parsed, "args")
      const idempotencyKey = stringOption(parsed, "idempotency-key")
      const invocationOptions = {
        authorizationContext: administrationContext,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }
      if (command === "send") {
        // sendMessage and messageStatus read only actorType and actorId from the reference.
        const message = await runtime.sendMessage({
          reference: { actorType, actorId } as never,
          operation,
          argumentsValue,
          options: invocationOptions,
        })
        writeJson(write, {
          messageId: message.id,
          actorType: message.actorType,
          actorId: message.actorId,
          operation,
          status: await message.status({ authorizationContext: administrationContext }),
        })
        return 0
      }
      // invoke reads only actorType and actorId from the reference.
      const result: unknown = await runtime.invoke({
        reference: { actorType, actorId } as never,
        operation,
        argumentsValue,
        options: invocationOptions,
      })
      writeJson(write, {
        actorType,
        actorId,
        operation,
        result: result === undefined ? null : result,
      })
      return 0
    }
    if (command === "outcome") {
      assertOptions(parsed, { command, options: ["idempotency-key"] })
      const idempotencyKey = stringOption(parsed, "idempotency-key")
      let found: MessageReference | undefined
      if (idempotencyKey === undefined) {
        const messageId = requiredPositional(parsed, command)
        const message = await runtime.repository.findMessage(messageId)
        if (!message) throw new Error("message not found")
        found = await runtime.findBy({
          requestId: message.request_id,
          authorizationContext: administrationContext,
        })
      } else {
        const [actorType, actorId, ...extra] = parsed.positionals
        if (!actorType || !actorId || extra.length > 0) {
          throw new TypeError("outcome with --idempotency-key requires ACTOR_TYPE ACTOR_ID")
        }
        // findBy reads only actorType and actorId from the reference.
        found = await runtime.findBy({
          reference: { actorType, actorId } as never,
          idempotencyKey,
          authorizationContext: administrationContext,
        })
      }
      if (!found) throw new Error("message not found")
      const outcome = await found.outcome({ authorizationContext: administrationContext })
      writeJson(write, {
        messageId: found.id,
        actorType: found.actorType,
        actorId: found.actorId,
        status: outcome.status,
        result: outcome.result === undefined ? null : outcome.result,
        error: outcome.error === undefined ? null : outcome.error,
        rejection: outcome.rejection === undefined ? null : outcome.rejection,
        attempts: outcome.attempts,
      })
      return 0
    }
    if (command === "cleanup") {
      assertOptions(parsed, { command })
      assertNoPositionals(parsed, command)
      writeJson(
        write,
        await runtime.processes.cleanup({ authorizationContext: administrationContext }),
      )
      return 0
    }
    if (command === "pause-instance" || command === "resume-instance") {
      assertOptions(parsed, { command })
      const [actorType, actorId, ...extra] = parsed.positionals
      if (!actorType || !actorId || extra.length > 0) {
        throw new TypeError(`${command} requires exactly two arguments`)
      }
      const result =
        command === "pause-instance"
          ? await runtime.administration.pause({
              actorType,
              actorId,
              authorizationContext: administrationContext,
            })
          : await runtime.administration.resume({
              actorType,
              actorId,
              authorizationContext: administrationContext,
            })
      writeJson(write, result)
      return 0
    }
    if (command === "destroy-instance") {
      assertOptions(parsed, { command, flags: ["execute"] })
      const [actorType, actorId, ...extra] = parsed.positionals
      if (!actorType || !actorId || extra.length > 0) {
        throw new TypeError("destroy-instance requires exactly two arguments")
      }
      if (!parsed.flags.has("execute")) {
        const instances = await runtime.reconciliation.instancesFor({
          actorType,
          actorIds: [actorId],
          authorizationContext: administrationContext,
        })
        writeJson(write, {
          actorType,
          actorId,
          mode: "preview",
          exists: Object.hasOwn(instances, actorId),
        })
        return 0
      }
      // destroy reads only actorType and actorId from the reference.
      const destroyed = await runtime.destroy({ actorType, actorId } as never, {
        authorizationContext: administrationContext,
      })
      writeJson(write, { actorType, actorId, mode: "execute", destroyed })
      return 0
    }
    if (command === "dead-letters") {
      assertOptions(parsed, { command, options: ["actor-type", "actor-id", "kind"] })
      assertNoPositionals(parsed, command)
      const kind = stringOption(parsed, "kind")
      const actorType = stringOption(parsed, "actor-type")
      const actorId = stringOption(parsed, "actor-id")
      if (kind !== undefined) {
        if (kind !== "effects" && kind !== "broadcasts") {
          throw new TypeError("dead-letter kind must be effects or broadcasts")
        }
        const scope =
          kind === "effects" ? runtime.deadLetters.effects : runtime.deadLetters.broadcasts
        writeJson(
          write,
          await scope.all({
            authorizationContext: administrationContext,
            ...(actorType === undefined ? {} : { actorType }),
            ...(actorId === undefined ? {} : { actorId }),
          }),
        )
        return 0
      }
      writeJson(
        write,
        await runtime.deadLetters.all({
          authorizationContext: administrationContext,
          ...(actorType === undefined ? {} : { actorType }),
          ...(actorId === undefined ? {} : { actorId }),
        }),
      )
      return 0
    }
    if (command === "retry-dead-letter") {
      assertOptions(parsed, { command, options: ["kind"] })
      const id = requiredPositional(parsed, command)
      const kind = stringOption(parsed, "kind")
      if (kind === undefined) {
        const message = await runtime.deadLetters.retry(id, {
          authorizationContext: administrationContext,
        })
        writeJson(write, { messageId: message.id, requestId: message.requestId })
        return 0
      }
      if (kind !== "effects" && kind !== "broadcasts") {
        throw new TypeError("retry-dead-letter kind must be effects or broadcasts")
      }
      const scope =
        kind === "effects" ? runtime.deadLetters.effects : runtime.deadLetters.broadcasts
      writeJson(write, await scope.retry(id, { authorizationContext: administrationContext }))
      return 0
    }
    if (command === "reminders") {
      assertOptions(parsed, { command, options: ["actor-type", "actor-id", "status"] })
      assertNoPositionals(parsed, command)
      const actorType = stringOption(parsed, "actor-type")
      const actorId = stringOption(parsed, "actor-id")
      const status = stringOption(parsed, "status")
      const page = await runtime.reminders.all({
        authorizationContext: administrationContext,
        ...(actorType === undefined ? {} : { actorType }),
        ...(actorId === undefined ? {} : { actorId }),
        ...(status === undefined ? {} : { status: reminderStatus(status) }),
      })
      writeJson(write, page)
      return 0
    }
    if (command === "resume-reminder") {
      assertOptions(parsed, { command, options: ["run-at"] })
      const id = requiredPositional(parsed, command)
      const runAt = stringOption(parsed, "run-at")
      const reminder = await runtime.reminders.resume(id, {
        authorizationContext: administrationContext,
        ...(runAt === undefined ? {} : { runAt: dateOption(runAt, "run-at") }),
      })
      writeJson(write, reminder)
      return 0
    }
    if (command === "redrives") {
      assertOptions(parsed, { command, options: ["status"] })
      assertNoPositionals(parsed, command)
      const status = stringOption(parsed, "status")
      writeJson(
        write,
        await runtime.redrives.all({
          authorizationContext: administrationContext,
          ...(status === undefined ? {} : { status: redriveStatus(status) }),
        }),
      )
      return 0
    }
    if (command === "start-redrive") {
      assertOptions(parsed, { command, options: ["actor-type", "failed-after", "limit"] })
      const kind = requiredPositional(parsed, command)
      if (kind !== "effects" && kind !== "broadcasts") {
        throw new TypeError("redrive kind must be effects or broadcasts")
      }
      const actorType = stringOption(parsed, "actor-type")
      const failedAfter = stringOption(parsed, "failed-after")
      const limit = stringOption(parsed, "limit")
      const scope =
        kind === "effects" ? runtime.deadLetters.effects : runtime.deadLetters.broadcasts
      const result = await scope.redrive({
        authorizationContext: administrationContext,
        ...(actorType === undefined ? {} : { actorType }),
        ...(failedAfter === undefined
          ? {}
          : { failedAfter: dateOption(failedAfter, "failed-after") }),
        ...(limit === undefined ? {} : { limit: Number(limit) }),
      })
      const { cancel, ...task } = result
      writeJson(write, task)
      return 0
    }
    if (command === "cancel-redrive") {
      assertOptions(parsed, { command })
      const id = requiredPositional(parsed, command)
      writeJson(
        write,
        await runtime.redrives.cancel(id, { authorizationContext: administrationContext }),
      )
      return 0
    }

    if (command === "audit-events") {
      assertOptions(parsed, { command, options: ["action", "kind", "subject-id", "limit"] })
      assertNoPositionals(parsed, command)
      const action = stringOption(parsed, "action")
      const kind = stringOption(parsed, "kind")
      const subjectId = stringOption(parsed, "subject-id")
      const limit = stringOption(parsed, "limit")
      writeJson(
        write,
        await runtime.administrationEvents.all({
          authorizationContext: administrationContext,
          ...(action === undefined ? {} : { action }),
          ...(kind === undefined ? {} : { kind }),
          ...(subjectId === undefined ? {} : { subjectId }),
          ...(limit === undefined ? {} : { limit: Number(limit) }),
        }),
      )
      return 0
    }

    if (command === "reconciliation") {
      const view = reconciliationView(parsed.positionals[0])
      const viewArguments = parsed.positionals.slice(1)
      if (view === "outcomes") {
        assertOptions(parsed, { command })
        if (viewArguments.length === 0) {
          throw new TypeError("reconciliation outcomes requires at least one message ID")
        }
        writeJson(
          write,
          await runtime.reconciliation.outcomesFor({
            authorizationContext: administrationContext,
            messageIds: viewArguments,
          }),
        )
        return 0
      }
      if (view === "instances") {
        assertOptions(parsed, { command })
        const [actorType, ...actorIds] = viewArguments
        if (actorType === undefined) {
          throw new TypeError("reconciliation instances requires an actor type")
        }
        if (actorIds.length === 0) {
          throw new TypeError("reconciliation instances requires at least one actor ID")
        }
        writeJson(
          write,
          await runtime.reconciliation.instancesFor({
            authorizationContext: administrationContext,
            actorType,
            actorIds,
          }),
        )
        return 0
      }
      const cursor = stringOption(parsed, "cursor")
      const limit = stringOption(parsed, "limit")
      if (view === "orphaned") {
        assertOptions(parsed, { command, options: ["cursor", "limit"] })
        const [actorType, ...ownerIds] = viewArguments
        if (actorType === undefined) {
          throw new TypeError("reconciliation orphaned requires an actor type")
        }
        writeJson(
          write,
          await runtime.reconciliation.orphaned({
            authorizationContext: administrationContext,
            actorType,
            ownerIds,
            ...(cursor === undefined ? {} : { cursor }),
            ...(limit === undefined ? {} : { limit: Number(limit) }),
          }),
        )
        return 0
      }
      const actorType = stringOption(parsed, "actor-type")
      const pageOptions = {
        authorizationContext: administrationContext,
        ...(actorType === undefined ? {} : { actorType }),
        ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit: Number(limit) }),
      }
      if (view === "active" || view === "paused") {
        assertOptions(parsed, { command, options: ["actor-type", "cursor", "limit"] })
        if (viewArguments.length > 0) {
          throw new TypeError(`reconciliation ${view} does not accept positional arguments`)
        }
        writeJson(
          write,
          await (view === "active"
            ? runtime.reconciliation.active(pageOptions)
            : runtime.reconciliation.paused(pageOptions)),
        )
        return 0
      }
      assertOptions(parsed, {
        command,
        options: ["quiet-for-ms", "actor-type", "cursor", "limit"],
      })
      if (viewArguments.length > 0) {
        throw new TypeError("reconciliation quiet does not accept positional arguments")
      }
      const quietForMilliseconds = stringOption(parsed, "quiet-for-ms")
      writeJson(
        write,
        await runtime.reconciliation.withoutPendingWork({
          ...pageOptions,
          ...(quietForMilliseconds === undefined
            ? {}
            : { quietForMilliseconds: Number(quietForMilliseconds) }),
        } as QuietReconciliationOptions),
      )
      return 0
    }

    assertOptions(parsed, { command, flags: ["execute"] })
    const target = retentionTarget(requiredPositional(parsed, command))
    const result = parsed.flags.has("execute")
      ? await runtime.retention.prune({
          target,
          authorizationContext: administrationContext,
        })
      : await runtime.retention.preview({
          target,
          authorizationContext: administrationContext,
        })
    writeJson(write, {
      target: result.target,
      mode: parsed.flags.has("execute") ? "execute" : "preview",
      count: result.count,
    })
    return 0
  } finally {
    if (options.closeRuntime !== false) await runtime.close()
  }
}

interface ParsedArguments {
  readonly positionals: string[]
  readonly flags: Set<string>
  readonly options: Map<string, string>
}

const booleanFlags = new Set(["execute", "skip-round-trip", "json", "yes"])

function parseArguments(argumentsValue: readonly string[]): ParsedArguments {
  const positionals: string[] = []
  const flags = new Set<string>()
  const options = new Map<string, string>()
  for (let index = 0; index < argumentsValue.length; index += 1) {
    const argument = argumentsValue[index]
    if (!argument) continue
    if (argument === "--") {
      positionals.push(...argumentsValue.slice(index + 1).filter((value) => value !== ""))
      break
    }
    if (!argument.startsWith("--") && argument !== "-c") {
      positionals.push(argument)
      continue
    }
    const equalsIndex = argument.startsWith("--") ? argument.indexOf("=") : -1
    if (equalsIndex > 2) {
      const name = argument.slice(2, equalsIndex)
      if (booleanFlags.has(name)) throw new TypeError(`--${name} does not take a value`)
      const value = argument.slice(equalsIndex + 1)
      if (!value) throw new TypeError(`--${name} requires a value`)
      options.set(name, value)
      continue
    }
    const name = argument === "-c" ? "config" : argument.slice(2)
    if (booleanFlags.has(name)) {
      flags.add(name)
      continue
    }
    const value = argumentsValue[index + 1]
    if (!value || value.startsWith("-")) throw new TypeError(`--${name} requires a value`)
    options.set(name, value)
    index += 1
  }
  return { positionals, flags, options }
}

async function loadRuntimeModule(path: string): Promise<SolidObjectsRuntime> {
  const resolvedPath = resolve(path)
  if (!configurationFileExists(resolvedPath)) {
    throw new Error(
      `configuration file ${resolvedPath} does not exist; ` +
        `run solid-objects init or create solid-objects.config.js that exports a SolidObjectsRuntime as default or runtime, ` +
        `or pass --config PATH`,
    )
  }
  const module = (await import(pathToFileURL(resolvedPath).href)) as Record<string, unknown>
  let runtime = module.default ?? module.runtime
  if (typeof runtime === "function") runtime = await runtime()
  if (!(runtime instanceof SolidObjectsRuntime)) {
    throw new TypeError(`${path} must export a SolidObjectsRuntime as default or runtime`)
  }
  return runtime
}

function configurationFileExists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false
    throw error
  }
}

function stringOption(argumentsValue: ParsedArguments, name: string): string | undefined {
  return argumentsValue.options.get(name)
}

function requiredPositional(argumentsValue: ParsedArguments, command: string): string {
  const [value, ...extra] = argumentsValue.positionals
  if (!value || extra.length > 0) throw new TypeError(`${command} requires exactly one argument`)
  return value
}

function assertNoPositionals(argumentsValue: ParsedArguments, command: string): void {
  if (argumentsValue.positionals.length > 0) {
    throw new TypeError(`${command} does not accept positional arguments`)
  }
}

function assertOptions(
  argumentsValue: ParsedArguments,
  allowed: { command: string; options?: readonly string[]; flags?: readonly string[] },
): void {
  const optionNames = new Set(["config", ...(allowed.options ?? [])])
  const flagNames = new Set(allowed.flags ?? [])
  const unknownOption = [...argumentsValue.options.keys()].find((name) => !optionNames.has(name))
  if (unknownOption) throw new TypeError(`${allowed.command} does not accept --${unknownOption}`)
  const unknownFlag = [...argumentsValue.flags].find((name) => !flagNames.has(name))
  if (unknownFlag) throw new TypeError(`${allowed.command} does not accept --${unknownFlag}`)
}

function jsonObjectOption(argumentsValue: ParsedArguments, name: string): JsonObject {
  const value = stringOption(argumentsValue, name)
  if (value === undefined) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new TypeError(`--${name} must be valid JSON`)
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TypeError(`--${name} must be a JSON object`)
  }
  return parsed as JsonObject
}

function retentionTarget(value: string): RetentionTarget {
  if (value === "messages" || value === "instances" || value === "processes") return value
  throw new TypeError(`unknown retention target ${JSON.stringify(value)}`)
}

function dashboardPort(value: string): number {
  if (!/^\d+$/.test(value)) throw new TypeError("--port must be an integer from 0 to 65535")
  const port = Number(value)
  if (!Number.isSafeInteger(port) || port > 65535) {
    throw new TypeError("--port must be an integer from 0 to 65535")
  }
  return port
}

function reconciliationView(
  value: string | undefined,
): "active" | "paused" | "quiet" | "orphaned" | "outcomes" | "instances" {
  if (
    value === "active" ||
    value === "paused" ||
    value === "quiet" ||
    value === "orphaned" ||
    value === "outcomes" ||
    value === "instances"
  ) {
    return value
  }
  throw new TypeError(
    "reconciliation view must be active, paused, quiet, orphaned, outcomes, or instances",
  )
}

function reminderStatus(value: string): "scheduled" | "paused" | "completed" {
  if (value === "scheduled" || value === "paused" || value === "completed") return value
  throw new TypeError(`unknown reminder status ${JSON.stringify(value)}`)
}

function redriveStatus(value: string): "running" | "completed" | "cancelled" {
  if (value === "running" || value === "completed" || value === "cancelled") return value
  throw new TypeError("redrive status must be running, completed, or cancelled")
}

const isoDatePattern =
  /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/

function dateOption(value: string, name: string): Date {
  const match = isoDatePattern.exec(value)
  const date = match ? new Date(value) : undefined
  if (!match || !date || !Number.isFinite(date.getTime())) {
    throw new TypeError(`--${name} must be an ISO date`)
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const calendar = new Date(0)
  calendar.setUTCFullYear(year, month - 1, day)
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day
  ) {
    throw new TypeError(`--${name} must be an ISO date`)
  }
  return date
}

function writeJson(write: (value: string) => void, value: unknown): void {
  write(
    `${JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? String(item) : item), 2)}\n`,
  )
}

function help(): string {
  return `Usage: solid-objects <command> [options]

Commands:
  quickstart [--json] [--yes]
  init
  start
  dashboard [--port N]
  doctor [--skip-round-trip]
  status
  inspect ACTOR_TYPE ACTOR_ID [--limit N]
  snapshot ACTOR_TYPE ACTOR_ID
  send ACTOR_TYPE ACTOR_ID OPERATION [--args JSON_OBJECT] [--idempotency-key KEY]
  invoke ACTOR_TYPE ACTOR_ID OPERATION [--args JSON_OBJECT] [--idempotency-key KEY]
  outcome MESSAGE_ID
  outcome ACTOR_TYPE ACTOR_ID --idempotency-key KEY
  cleanup
  pause-instance ACTOR_TYPE ACTOR_ID
  resume-instance ACTOR_TYPE ACTOR_ID
  destroy-instance ACTOR_TYPE ACTOR_ID [--execute]
  dead-letters [--actor-type TYPE] [--actor-id ID]
  dead-letters --kind effects|broadcasts [--actor-type TYPE] [--actor-id ID]
  retry-dead-letter ID [--kind effects|broadcasts]
  reminders [--actor-type TYPE] [--actor-id ID] [--status STATUS]
  resume-reminder ID [--run-at ISO_DATE]
  redrives [--status STATUS]
  start-redrive effects|broadcasts [--actor-type TYPE] [--failed-after ISO_DATE] [--limit N]
  cancel-redrive ID
  audit-events [--action ACTION] [--kind KIND] [--subject-id ID] [--limit N]
  reconciliation active [--actor-type TYPE] [--cursor CURSOR] [--limit N]
  reconciliation paused [--actor-type TYPE] [--cursor CURSOR] [--limit N]
  reconciliation quiet --quiet-for-ms MS [--actor-type TYPE] [--cursor CURSOR] [--limit N]
  reconciliation orphaned ACTOR_TYPE [OWNER_ID ...] [--cursor CURSOR] [--limit N]
  reconciliation outcomes MESSAGE_ID [MESSAGE_ID ...]
  reconciliation instances ACTOR_TYPE ACTOR_ID [ACTOR_ID ...]
  prune messages|instances|processes [--execute]

Options:
  --version, -v      Print the installed solid-objects version
  --config, -c PATH  Application module (default: solid-objects.config.js)
  --option=value     Option form for a value that starts with -
  --                 Treat all following arguments as positional
`
}
