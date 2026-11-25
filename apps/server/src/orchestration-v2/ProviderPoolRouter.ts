import {
  ProviderPoolId,
  resolveProviderPoolEnabled,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import {
  buildVirtualPoolServerProvider,
  quotaFamilyKey,
  resolvePoolMemberModel,
  selectPoolMember,
  type ProviderInstanceLoad,
} from "@t3tools/shared/providerPools";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

export function withVirtualPoolProviders(
  providers: ReadonlyArray<ServerProvider>,
  settings: Pick<ServerSettings, "providerPools">,
): ReadonlyArray<ServerProvider> {
  const concrete = providers.filter((provider) => !provider.isPool);
  return [
    ...concrete,
    ...Object.entries(settings.providerPools ?? {}).flatMap(([id, pool]) => {
      if (concrete.some((provider) => provider.instanceId === id)) return [];
      const provider = buildVirtualPoolServerProvider({
        poolId: ProviderPoolId.make(id),
        pool,
        providers: concrete,
      });
      return provider === null ? [] : [provider];
    }),
  ];
}

export function withVirtualPoolSettings(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
): ServerSettings {
  const virtualPools = withVirtualPoolProviders(providers, settings).filter(
    (provider) =>
      provider.isPool === true &&
      provider.enabled &&
      !Object.hasOwn(settings.providerInstances, provider.instanceId),
  );
  if (virtualPools.length === 0) return settings;
  const providerInstances = { ...settings.providerInstances };
  for (const pool of virtualPools) {
    providerInstances[pool.instanceId] = {
      driver: pool.driver,
      ...(pool.displayName ? { displayName: pool.displayName } : {}),
      ...(pool.accentColor ? { accentColor: pool.accentColor } : {}),
      enabled: true,
    };
  }
  return { ...settings, providerInstances };
}

export function poolHasOrchestrationMember(
  provider: ServerProvider,
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings,
  capableInstanceIds: ReadonlySet<ProviderInstanceId>,
  projectId: ProjectId | null,
): boolean {
  if (!provider.isPool) return false;
  const pool = settings.providerPools?.[ProviderPoolId.make(provider.instanceId)];
  return (
    pool !== undefined &&
    resolveProviderPoolEnabled(pool) &&
    pool.members.some(
      (member) =>
        member.enabled !== false &&
        capableInstanceIds.has(member.instanceId) &&
        providers.some(
          (concrete) =>
            !concrete.isPool && concrete.instanceId === member.instanceId && concrete.enabled,
        ) &&
        resolveProjectProviderInstanceEnabled(settings, projectId, member.instanceId),
    )
  );
}

/**
 * The pool a delegated task routes through. An explicit instance id is kept as is (a pool id
 * routes; an account id pins). A driver-only target uses the parent's pool, else the first usable
 * pool for that driver. No instance or driver inherits the parent's pool.
 */
export function delegationPoolSelection(input: {
  readonly target:
    | {
        readonly providerInstanceId?: ProviderInstanceId | undefined;
        readonly driverKind?: ProviderDriverKind | undefined;
        readonly model?: string | undefined;
      }
    | undefined;
  readonly parentSelection: ModelSelection;
  readonly parentDriver: ProviderDriverKind | undefined;
  readonly parentOriginPoolId: ProviderPoolId | null | undefined;
  /** Virtual pool providers that can run a child for this caller. */
  readonly usablePools: ReadonlyArray<ServerProvider>;
}): ModelSelection | undefined {
  const { target, usablePools } = input;
  const parentPool = usablePools.find(
    (pool) => (pool.instanceId as string) === input.parentOriginPoolId,
  );
  const pool =
    target?.providerInstanceId !== undefined
      ? undefined
      : target?.driverKind !== undefined
        ? parentPool?.driver === target.driverKind
          ? parentPool
          : usablePools.find((pool) => pool.driver === target.driverKind)
        : parentPool;
  const instanceId = target?.providerInstanceId ?? pool?.instanceId;
  if (instanceId === undefined) return undefined;
  const driver = pool?.driver ?? usablePools.find((p) => p.instanceId === instanceId)?.driver;
  const model =
    target?.model ??
    (driver === undefined || driver === input.parentDriver
      ? input.parentSelection.model
      : (usablePools.find((p) => p.instanceId === instanceId)?.models[0]?.slug ??
        input.parentSelection.model));
  return { instanceId, model };
}

export class DelegatedPoolOrigin extends Context.Reference<ProviderPoolId | undefined>(
  "t3/orchestration-v2/DelegatedPoolOrigin",
  { defaultValue: () => undefined },
) {}

type SelectionInput = {
  readonly modelSelection: ModelSelection;
  readonly projectId?: ProjectId | null | undefined;
  readonly excludeInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly preferInstanceId?: ProviderInstanceId | null | undefined;
};
type LimitInput = {
  readonly instanceId: ProviderInstanceId;
  readonly driver?: ProviderDriverKind | undefined;
  readonly model?: string | undefined;
  readonly resetAt?: string | null | undefined;
};
type FailoverInput = {
  readonly threadId: ThreadId;
  readonly originPoolId: ProviderPoolId;
  readonly failedInstanceId: ProviderInstanceId;
  readonly failedModelSelection: ModelSelection;
  readonly projectId?: ProjectId | null | undefined;
  readonly resetAt?: string | null | undefined;
};

export class ProviderPoolRouter extends Context.Service<
  ProviderPoolRouter,
  {
    readonly withVirtualPoolProviders: typeof withVirtualPoolProviders;
    readonly resolveSelection: (input: SelectionInput) => Effect.Effect<{
      readonly modelSelection: ModelSelection;
      readonly originPoolId?: ProviderPoolId;
    }>;
    readonly recordUsageLimit: (input: LimitInput) => Effect.Effect<void>;
    readonly planFailover: (input: FailoverInput) => Effect.Effect<{
      readonly nextModelSelection: ModelSelection;
      readonly poolId: ProviderPoolId;
    } | null>;
    readonly notifyTurnCompleted: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ProviderPoolRouter") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const recentReservations = yield* Ref.make(new Map<ProviderInstanceId, ReadonlyArray<number>>());
  const cooldowns = yield* Ref.make(new Map<string, number>());
  const lastPickedAt = yield* Ref.make(new Map<ProviderInstanceId, number>());
  const failoverHistory = yield* Ref.make(
    new Map<
      ThreadId,
      { readonly tried: ReadonlySet<ProviderInstanceId>; readonly updatedAt: number }
    >(),
  );
  const lastPostTurnRefreshAt = yield* Ref.make(new Map<ProviderInstanceId, number>());
  const refresh = (instanceId: ProviderInstanceId) =>
    registry
      .refreshInstance(instanceId)
      .pipe(Effect.ignoreCause, Effect.forkIn(scope), Effect.asVoid);

  const snapshot = Effect.gen(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
    const providers = yield* registry.getProviders;
    const live = yield* sessions.getInstanceLoadSnapshot;
    const reservations = yield* Ref.updateAndGet(
      recentReservations,
      (current) =>
        new Map(
          [...current].flatMap(([id, timestamps]) => {
            const retained = timestamps.filter((timestamp) => timestamp > now - 15_000);
            return retained.length === 0 ? [] : [[id, retained] as const];
          }),
        ),
    );
    const loadByInstance = new Map<ProviderInstanceId, ProviderInstanceLoad>();
    for (const provider of providers)
      loadByInstance.set(provider.instanceId, {
        busyTurns: 0,
        activeThreads: 0,
        ...live.get(provider.instanceId),
        recentReservations: reservations.get(provider.instanceId)?.length ?? 0,
      });
    const cooldownUntil = yield* Ref.updateAndGet(
      cooldowns,
      (current) => new Map([...current].filter(([, expiry]) => expiry > now)),
    );
    return {
      now,
      settings,
      providers,
      loadByInstance,
      cooldownUntil,
      lastPickedAt: yield* Ref.get(lastPickedAt),
    };
  });
  const reserve = Effect.fn("ProviderPoolRouter.reserve")(function* (
    instanceId: ProviderInstanceId,
    now: number,
  ) {
    yield* Ref.update(recentReservations, (current) =>
      new Map(current).set(instanceId, [...(current.get(instanceId) ?? []), now]),
    );
    yield* Ref.update(lastPickedAt, (current) => new Map(current).set(instanceId, now));
  });
  const resolveSelection = Effect.fn("ProviderPoolRouter.resolveSelection")(function* (
    input: SelectionInput,
  ) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
        const id = input.modelSelection.instanceId;
        const pool = Object.entries(settings.providerPools ?? {}).find(
          ([poolId]) => poolId === id,
        )?.[1];
        if (
          !pool ||
          !resolveProviderPoolEnabled(pool) ||
          (yield* registry.getProviders).some(
            (provider) => !provider.isPool && provider.instanceId === id,
          )
        )
          return { modelSelection: input.modelSelection };
        const state = yield* snapshot;
        const poolId = ProviderPoolId.make(id);
        const picked = selectPoolMember({
          ...state,
          poolId,
          pool,
          requestedModel: input.modelSelection.model,
          projectId: input.projectId ?? null,
          ...(input.excludeInstanceIds === undefined
            ? {}
            : { excludeInstanceIds: input.excludeInstanceIds }),
          preferInstanceId: input.preferInstanceId ?? null,
        });
        if (picked) {
          yield* reserve(picked.instanceId, state.now);
          return {
            modelSelection: {
              ...input.modelSelection,
              instanceId: picked.instanceId,
              model: picked.model,
            },
            originPoolId: poolId,
          };
        }
        const enabled = pool.members.flatMap((member) => {
          const provider = state.providers.find(
            (provider) =>
              !provider.isPool && provider.instanceId === member.instanceId && provider.enabled,
          );
          return member.enabled !== false &&
            provider &&
            !input.excludeInstanceIds?.has(member.instanceId) &&
            resolveProjectProviderInstanceEnabled(
              settings,
              input.projectId ?? null,
              member.instanceId,
            )
            ? [
                {
                  member,
                  provider,
                  model: resolvePoolMemberModel(member, input.modelSelection.model),
                },
              ]
            : [];
        });
        const fallback =
          enabled.find(({ provider, model }) =>
            provider.models.some((entry) => entry.slug === model),
          ) ?? enabled[0];
        return {
          modelSelection: fallback
            ? {
                ...input.modelSelection,
                instanceId: fallback.member.instanceId,
                model: fallback.model,
              }
            : input.modelSelection,
          originPoolId: poolId,
        };
      }),
    );
  });
  const recordUsageLimit = Effect.fn("ProviderPoolRouter.recordUsageLimit")(function* (
    input: LimitInput,
  ) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const parsed = input.resetAt ? Date.parse(input.resetAt) : NaN;
    const expiry =
      Number.isFinite(parsed) && parsed > now
        ? Math.min(parsed, now + 24 * 60 * 60_000)
        : now + 5 * 60_000;
    const family = input.driver && input.model ? quotaFamilyKey(input.driver, input.model) : "*";
    yield* Ref.update(cooldowns, (current) =>
      new Map(current).set(`${input.instanceId}::${family}`, expiry),
    );
    yield* refresh(input.instanceId);
  });
  const planFailover = Effect.fn("ProviderPoolRouter.planFailover")(function* (
    input: FailoverInput,
  ) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* snapshot;
        const pool = state.settings.providerPools?.[input.originPoolId];
        if (!pool || !resolveProviderPoolEnabled(pool) || pool.autoFailoverOnLimit === false)
          return null;
        const driver = state.providers.find(
          (provider) => provider.instanceId === input.failedInstanceId,
        )?.driver;
        yield* recordUsageLimit({
          instanceId: input.failedInstanceId,
          driver,
          model: input.failedModelSelection.model,
          resetAt: input.resetAt,
        });
        const history = yield* Ref.updateAndGet(
          failoverHistory,
          (current) =>
            new Map([...current].filter(([, entry]) => entry.updatedAt > state.now - 10 * 60_000)),
        );
        const tried = new Set([
          ...(history.get(input.threadId)?.tried ?? []),
          input.failedInstanceId,
        ]);
        const failedMember = pool.members.find(
          (member) => member.instanceId === input.failedInstanceId,
        );
        const requestedModel =
          Object.entries(failedMember?.modelAliases ?? {}).find(
            ([, target]) => target === input.failedModelSelection.model,
          )?.[0] ?? input.failedModelSelection.model;
        const picked = selectPoolMember({
          ...state,
          cooldownUntil: yield* Ref.get(cooldowns),
          poolId: input.originPoolId,
          pool,
          requestedModel,
          projectId: input.projectId ?? null,
          excludeInstanceIds: tried,
        });
        yield* Ref.update(failoverHistory, (current) =>
          new Map(current).set(input.threadId, { tried, updatedAt: state.now }),
        );
        if (!picked) return null;
        yield* reserve(picked.instanceId, state.now);
        return {
          nextModelSelection: {
            ...input.failedModelSelection,
            instanceId: picked.instanceId,
            model: picked.model,
          },
          poolId: input.originPoolId,
        };
      }),
    );
  });
  const notifyTurnCompleted = Effect.fn("ProviderPoolRouter.notifyTurnCompleted")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const shouldRefresh = yield* Ref.modify(lastPostTurnRefreshAt, (current) =>
      (current.get(instanceId) ?? -Infinity) > now - 60_000
        ? ([false, current] as const)
        : ([true, new Map(current).set(instanceId, now)] as const),
    );
    if (shouldRefresh) yield* refresh(instanceId);
  });
  return ProviderPoolRouter.of({
    withVirtualPoolProviders,
    resolveSelection,
    recordUsageLimit,
    planFailover,
    notifyTurnCompleted,
  });
});

export const layer = Layer.effect(ProviderPoolRouter, make);
const layerNoop = Layer.succeed(ProviderPoolRouter, {
  withVirtualPoolProviders,
  resolveSelection: Effect.fn("ProviderPoolRouter.resolveSelection")((input: SelectionInput) =>
    Effect.succeed({ modelSelection: input.modelSelection }),
  ),
  recordUsageLimit: Effect.fn("ProviderPoolRouter.recordUsageLimit")(() => Effect.void),
  planFailover: Effect.fn("ProviderPoolRouter.planFailover")(() => Effect.succeed(null)),
  notifyTurnCompleted: Effect.fn("ProviderPoolRouter.notifyTurnCompleted")(() => Effect.void),
});

export const layerOptional = Layer.unwrap(
  Effect.gen(function* () {
    const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const settings = yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService);
    if (Option.isNone(registry) || Option.isNone(settings)) return layerNoop;
    return layer.pipe(
      Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, registry.value)),
      Layer.provide(Layer.succeed(ServerSettingsService.ServerSettingsService, settings.value)),
    );
  }),
);
