import type { SolidObjectsConfiguration } from "../configuration.js"
import type { EffectContext, JsonObject, JsonValue, Logger } from "../types.js"
import type { DurableObjectsBackend } from "./protocol.js"

export type EffectHandler = (
  argumentsValue: JsonObject,
  context: EffectContext,
) => JsonValue | void | Promise<JsonValue | void>

export type CloudflareConfiguration = Pick<
  SolidObjectsConfiguration,
  | "authorizeMessage"
  | "authorizeQuery"
  | "authorizeDestroy"
  | "authorizeSubscription"
  | "authorizeAdministration"
  | "instrumentation"
  | "logger"
  | "maxAttempts"
  | "maxMailboxLength"
  | "maxPayloadBytes"
  | "maxStateBytes"
  | "maxResultBytes"
  | "maxMessagesPerActivationPass"
  | "maxActivationDurationMilliseconds"
  | "retryDelayMilliseconds"
  | "messageRetentionMilliseconds"
  | "pruneBatchSize"
  | "retainedIdempotencyKeys"
  | "retainedIdempotencyKeysBytes"
> & {
  backend: DurableObjectsBackend
  effects?: Readonly<Record<string, EffectHandler>>
}

export function buildCloudflareSettings(configuration: CloudflareConfiguration) {
  const settings = {
    ...configuration,
    authorizeMessage: configuration.authorizeMessage ?? (() => false),
    authorizeQuery: configuration.authorizeQuery ?? (() => false),
    authorizeDestroy: configuration.authorizeDestroy ?? (() => false),
    authorizeSubscription: configuration.authorizeSubscription ?? (() => false),
    authorizeAdministration: configuration.authorizeAdministration ?? (() => false),
    effects: configuration.effects ?? {},
    logger: configuration.logger ?? consoleLogger,
    maxAttempts: configuration.maxAttempts ?? 5,
    maxMailboxLength: configuration.maxMailboxLength ?? 10_000,
    maxPayloadBytes: configuration.maxPayloadBytes ?? 1_048_576,
    maxStateBytes: configuration.maxStateBytes ?? 1_048_576,
    maxResultBytes: configuration.maxResultBytes ?? 1_048_576,
    maxMessagesPerActivationPass: configuration.maxMessagesPerActivationPass ?? 50,
    maxActivationDurationMilliseconds: configuration.maxActivationDurationMilliseconds ?? 5_000,
    retryDelayMilliseconds:
      configuration.retryDelayMilliseconds ??
      ((attempt: number) => Math.min(2 ** (attempt - 1), 60) * 1_000),
    messageRetentionMilliseconds: configuration.messageRetentionMilliseconds ?? 30 * 86_400_000,
    pruneBatchSize: configuration.pruneBatchSize ?? 1_000,
    retainedIdempotencyKeys: configuration.retainedIdempotencyKeys ?? 64,
    retainedIdempotencyKeysBytes: configuration.retainedIdempotencyKeysBytes ?? 16_384,
  }
  for (const name of [
    "maxAttempts",
    "maxMailboxLength",
    "maxPayloadBytes",
    "maxStateBytes",
    "maxResultBytes",
    "maxMessagesPerActivationPass",
    "maxActivationDurationMilliseconds",
    "messageRetentionMilliseconds",
    "pruneBatchSize",
    "retainedIdempotencyKeys",
    "retainedIdempotencyKeysBytes",
  ] as const) {
    if (!Number.isSafeInteger(settings[name]) || settings[name] <= 0) {
      throw new TypeError(`${name} must be a positive safe integer`)
    }
  }
  if (typeof settings.retryDelayMilliseconds !== "function") {
    throw new TypeError("retryDelayMilliseconds must be a function")
  }
  return settings
}

export type CloudflareSettings = ReturnType<typeof buildCloudflareSettings>

export const consoleLogger: Logger = {
  debug: (entry) => console.debug(entry),
  info: (entry) => console.info(entry),
  warn: (entry) => console.warn(entry),
  error: (entry) => console.error(entry),
}
