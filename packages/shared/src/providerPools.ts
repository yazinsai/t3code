import {
  ProviderInstanceId,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  resolveProviderPoolEnabled,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderPoolConfig,
  type ProviderPoolId,
  type ProviderPoolMemberConfig,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderUsageWindow,
  type ServerSettings,
} from "@t3tools/contracts";

export function antigravityModelFamily(
  model: string,
): "gemini-argon" | "gemini-carbon" | "gemini" | "3p" | undefined {
  const base = model.slice(model.lastIndexOf("/") + 1);
  if (base.startsWith("gemini-")) {
    if (base.includes("argon")) return "gemini-argon";
    if (base.includes("carbon")) return "gemini-carbon";
    return "gemini";
  }
  if (/^(claude|gpt)-/.test(base)) return "3p";
  return undefined;
}

export function quotaFamilyKey(driver: ProviderDriverKind, model: string): string {
  return driver === "antigravity" ? (antigravityModelFamily(model) ?? "*") : "*";
}

export function matchingUsageWindows(
  provider: ServerProvider,
  now: number,
  model: string,
): ReadonlyArray<ServerProviderUsageWindow> {
  const reported = provider.usageLimits?.windows ?? [];
  const windows = reported.filter(
    (window) =>
      (!window.resetsAt ||
        !Number.isFinite(Date.parse(window.resetsAt)) ||
        Date.parse(window.resetsAt) > now) &&
      (window.modelIds === undefined || window.modelIds.includes(model)) &&
      (window.providerIds === undefined || window.providerIds.includes(model.split("/")[0] ?? "")),
  );
  switch (provider.driver) {
    case "antigravity": {
      const family = antigravityModelFamily(model);
      const base = model.slice(model.lastIndexOf("/") + 1);
      const specialized = reported.some((window) => window.id.startsWith(`${family}-`));
      return windows.filter((window) => {
        const id = window.id;
        if (family === undefined) return true;
        if (family === "3p") {
          return (
            id.startsWith("3p-") ||
            (base.startsWith("claude-") && id.startsWith("claude-")) ||
            (base.startsWith("gpt-") && id.startsWith("gpt-"))
          );
        }
        if (family !== "gemini" && specialized) return id.startsWith(`${family}-`);
        return (
          id.startsWith("gemini-") &&
          !id.startsWith("gemini-argon-") &&
          !id.startsWith("gemini-carbon-")
        );
      });
    }
    case "codex": {
      const hasPlan = reported.some(
        (window) => window.id === "primary" || window.id === "secondary",
      );
      return windows.filter((window) => window.id !== "individual" || !hasPlan);
    }
    case "cursor": {
      const api = windows.find((window) => window.id === "apiPercentUsed");
      if (!/^(auto|default|grok|composer)/.test(model)) return api ? [api] : [];
      const auto = windows.find((window) => window.id === "autoPercentUsed");
      // Auto can spend either allowance; only exhausting both blocks it.
      if (!api || !auto) return [];
      return [api.usedPercent < auto.usedPercent ? api : auto];
    }
    case "opencode":
      return windows.filter(
        (window) => !window.id.startsWith("go_") || model.startsWith("opencode-go/"),
      );
    default:
      return windows;
  }
}

export function computeEffectiveRemainingQuota(
  provider: ServerProvider,
  now: number,
  model: string,
) {
  const windows = matchingUsageWindows(provider, now, model);
  if (windows.length === 0) {
    return { remaining: null, exhausted: false, bottleneckResetsAt: null, probed: false } as const;
  }
  const remainingOf = (window: ServerProviderUsageWindow) =>
    Math.max(0, Math.min(1, 1 - (window.usedPercent ?? 0) / 100));
  const remaining = Math.min(...windows.map(remainingOf));
  const exhausted = remaining <= 0;
  const tightest = windows.find((window) => remainingOf(window) === remaining)!;
  const exhaustedResets = windows
    .filter(
      (window) =>
        remainingOf(window) <= 0 && window.resetsAt && Number.isFinite(Date.parse(window.resetsAt)),
    )
    .sort((a, b) => Date.parse(a.resetsAt!) - Date.parse(b.resetsAt!));
  return {
    remaining,
    exhausted,
    bottleneckResetsAt: (exhausted ? exhaustedResets[0]?.resetsAt : tightest.resetsAt) ?? null,
    probed: true,
  } as const;
}

/**
 * Project enablement for a selection that may name a pool. A pool id is not a provider instance,
 * so it counts as enabled when the pool is enabled and any enabled member is enabled for the project.
 */
export function resolveProjectSelectionEnabled(
  settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "providerPools"
  >,
  projectId: ProjectId | null,
  instanceId: ProviderInstanceId,
): boolean {
  const pool = Object.hasOwn(settings.providerPools ?? {}, instanceId)
    ? settings.providerPools?.[instanceId as unknown as ProviderPoolId]
    : undefined;
  if (pool === undefined || Object.hasOwn(settings.providerInstances, instanceId)) {
    return resolveProjectProviderInstanceEnabled(settings, projectId, instanceId);
  }
  return (
    resolveProviderPoolEnabled(pool) &&
    pool.members.some(
      (member) =>
        member.enabled !== false &&
        resolveProjectProviderInstanceEnabled(settings, projectId, member.instanceId),
    )
  );
}

export function resolvePoolMemberModel(
  member: ProviderPoolMemberConfig,
  requestedModel: string,
): string {
  return member.modelAliases?.[requestedModel] ?? requestedModel;
}

function memberSupportsModel(provider: ServerProvider, model: string): boolean {
  return provider.models.some((entry) => entry.slug === model);
}

export interface ProviderInstanceLoad {
  readonly busyTurns: number;
  readonly activeThreads: number;
  readonly recentReservations: number;
}

export interface SelectPoolMemberInput {
  readonly poolId: ProviderPoolId;
  readonly pool: ProviderPoolConfig;
  readonly requestedModel: string;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  readonly projectId?: ProjectId | null;
  readonly loadByInstance?: ReadonlyMap<ProviderInstanceId, ProviderInstanceLoad>;
  readonly cooldownUntil?: ReadonlyMap<string, number>;
  readonly lastPickedAt?: ReadonlyMap<ProviderInstanceId, number>;
  readonly excludeInstanceIds?: ReadonlySet<ProviderInstanceId>;
  readonly loadPenalty?: number;
  /** The member a thread is already on. Kept while eligible, since switching forces a context handoff. */
  readonly preferInstanceId?: ProviderInstanceId | null;
}

export interface PoolSelectionResult {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly priority: number;
  readonly score: number;
  readonly remaining: number | null;
  readonly effectiveLoad: number;
}

export function selectPoolMember(input: SelectPoolMemberInput): PoolSelectionResult | null {
  if (!resolveProviderPoolEnabled(input.pool)) return null;
  const providers = new Map(
    input.providers
      .filter((provider) => !provider.isPool)
      .map((provider) => [provider.instanceId, provider]),
  );
  const candidates: PoolSelectionResult[] = [];
  for (const member of input.pool.members) {
    if (member.enabled === false || input.excludeInstanceIds?.has(member.instanceId)) continue;
    const provider = providers.get(member.instanceId);
    if (
      !provider ||
      !provider.enabled ||
      !provider.installed ||
      provider.auth.status === "unauthenticated" ||
      !isProviderAvailable(provider)
    )
      continue;
    if (
      input.settings &&
      !resolveProjectProviderInstanceEnabled(
        input.settings,
        input.projectId ?? null,
        member.instanceId,
      )
    )
      continue;
    const model = resolvePoolMemberModel(member, input.requestedModel);
    if (!memberSupportsModel(provider, model)) continue;
    const family = quotaFamilyKey(provider.driver, model);
    if (
      (input.cooldownUntil?.get(`${member.instanceId}::${family}`) ?? 0) > input.now ||
      (input.cooldownUntil?.get(`${member.instanceId}::*`) ?? 0) > input.now
    )
      continue;
    const quota = computeEffectiveRemainingQuota(provider, input.now, model);
    if (quota.exhausted) continue;
    const load = input.loadByInstance?.get(member.instanceId) ?? {
      busyTurns: 0,
      activeThreads: 0,
      recentReservations: 0,
    };
    const running = load.busyTurns + load.recentReservations;
    if (member.maxConcurrentRuns != null && running >= member.maxConcurrentRuns) continue;
    const effectiveLoad = running + 0.25 * Math.max(0, load.activeThreads - load.busyTurns);
    const headroom = quota.remaining ?? (provider.usageLimits?.unavailable ? 0.5 : 1);
    candidates.push({
      instanceId: member.instanceId,
      model,
      priority: member.priority ?? 0,
      score: ((member.weight ?? 1) * headroom) / (1 + (input.loadPenalty ?? 1) * effectiveLoad),
      remaining: quota.remaining,
      effectiveLoad,
    });
  }
  const current = candidates.find((candidate) => candidate.instanceId === input.preferInstanceId);
  if (current) return current;
  const priority = Math.max(...candidates.map((candidate) => candidate.priority));
  const tier = candidates.filter((candidate) => candidate.priority === priority);
  const strategy = input.pool.strategy ?? "headroom_and_load";
  let picked: PoolSelectionResult | null = null;
  for (const candidate of tier) {
    if (!picked) {
      picked = candidate;
      continue;
    }
    if (strategy === "fill_first") break;
    const scoreDelta = candidate.score - picked.score;
    const earlier =
      (input.lastPickedAt?.get(candidate.instanceId) ?? 0) <
      (input.lastPickedAt?.get(picked.instanceId) ?? 0);
    if (
      strategy === "round_robin"
        ? earlier
        : scoreDelta > 1e-9 || (Math.abs(scoreDelta) <= 1e-9 && earlier)
    )
      picked = candidate;
  }
  return picked;
}

export interface BuildVirtualPoolServerProviderInput {
  readonly poolId: ProviderPoolId;
  readonly pool: ProviderPoolConfig;
  readonly providers: readonly ServerProvider[];
}

export function buildVirtualPoolServerProvider(
  input: BuildVirtualPoolServerProviderInput,
): ServerProvider | null {
  const { pool, poolId, providers } = input;
  if (!resolveProviderPoolEnabled(pool)) return null;
  const configured = pool.members.flatMap((member) => {
    const provider = providers.find(
      (provider) => provider.instanceId === member.instanceId && !provider.isPool,
    );
    return provider ? [{ member, provider }] : [];
  });
  const enabled = configured.filter(
    ({ member, provider }) => member.enabled !== false && provider.enabled,
  );
  const available = enabled.filter(
    ({ provider }) =>
      provider.installed &&
      provider.auth.status !== "unauthenticated" &&
      isProviderAvailable(provider),
  );
  const primary = available[0]?.provider ?? configured[0]?.provider;
  if (!primary) return null;
  const models = new Map<string, ServerProviderModel>();
  for (const { member, provider } of enabled) {
    for (const model of provider.models) if (!models.has(model.slug)) models.set(model.slug, model);
    for (const [alias, target] of Object.entries(member.modelAliases ?? {})) {
      const model = provider.models.find((model) => model.slug === target);
      if (model && !models.has(alias)) models.set(alias, { ...model, slug: alias });
    }
  }
  const checkedAt = configured.reduce(
    (latest, { provider }) =>
      Date.parse(provider.checkedAt) > Date.parse(latest) ? provider.checkedAt : latest,
    primary.checkedAt,
  );
  return {
    instanceId: ProviderInstanceId.make(poolId),
    isPool: true,
    poolMemberInstanceIds: enabled.map(({ provider }) => provider.instanceId),
    driver: primary.driver,
    displayName: pool.displayName,
    accentColor: pool.accentColor,
    badgeLabel: "AUTO",
    enabled: resolveProviderPoolEnabled(pool),
    installed: enabled.some(({ provider }) => provider.installed),
    version: null,
    status:
      available.length > 0
        ? "ready"
        : enabled.some(({ provider }) => provider.status === "warning")
          ? "warning"
          : enabled.length === 0
            ? "disabled"
            : "error",
    availability: available.length > 0 ? "available" : "unavailable",
    auth: {
      status: enabled.some(({ provider }) => provider.auth.status === "authenticated")
        ? "authenticated"
        : "unknown",
    },
    models: [...models.values()],
    checkedAt,
    slashCommands: primary.slashCommands,
    skills: primary.skills,
    showInteractionModeToggle: primary.showInteractionModeToggle,
    reportsContextWindow: primary.reportsContextWindow,
    supportedRuntimeModes: primary.supportedRuntimeModes,
    supportsConversationRollback: primary.supportsConversationRollback,
  };
}
