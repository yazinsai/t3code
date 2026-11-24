import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const ProviderPoolId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
).pipe(Schema.brand("ProviderPoolId"));
export type ProviderPoolId = typeof ProviderPoolId.Type;

export const ProviderPoolStrategy = Schema.Literals([
  "headroom_and_load",
  "round_robin",
  "fill_first",
]);
export type ProviderPoolStrategy = typeof ProviderPoolStrategy.Type;

export const ProviderPoolMemberConfig = Schema.Struct({
  instanceId: ProviderInstanceId,
  enabled: Schema.optionalKey(Schema.Boolean),
  priority: Schema.optionalKey(Schema.Int),
  weight: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  maxConcurrentRuns: Schema.optionalKey(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
  modelAliases: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString)),
});
export type ProviderPoolMemberConfig = typeof ProviderPoolMemberConfig.Type;

export const ProviderPoolConfig = Schema.Struct({
  displayName: TrimmedNonEmptyString,
  accentColor: Schema.optionalKey(TrimmedNonEmptyString),
  enabled: Schema.optionalKey(Schema.Boolean),
  strategy: Schema.optionalKey(ProviderPoolStrategy),
  stickySession: Schema.optionalKey(Schema.Boolean),
  autoFailoverOnLimit: Schema.optionalKey(Schema.Boolean),
  members: Schema.Array(ProviderPoolMemberConfig),
});
export type ProviderPoolConfig = typeof ProviderPoolConfig.Type;

export const ProviderPoolConfigMap = Schema.Record(ProviderPoolId, ProviderPoolConfig);
export type ProviderPoolConfigMap = typeof ProviderPoolConfigMap.Type;

export const resolveProviderPoolEnabled = (pool: Pick<ProviderPoolConfig, "enabled">): boolean =>
  pool.enabled !== false;
