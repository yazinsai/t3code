import {
  PROVIDER_DISPLAY_NAMES,
  ProviderPoolId,
  resolveProviderPoolEnabled,
  type ProviderPoolConfig,
  type ProviderPoolConfigMap,
  type ServerProvider,
} from "@t3tools/contracts";

export function derivePoolId(name: string, existingIds: ReadonlySet<string>): ProviderPoolId {
  const slug =
    name
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^[_-]+|[_-]+$/g, "") || "auto";
  const base = `pool_${slug}`.slice(0, 64);
  let candidate = base;
  for (let suffix = 2; existingIds.has(candidate); suffix++) {
    const ending = `_${suffix}`;
    candidate = `${base.slice(0, 64 - ending.length)}${ending}`;
  }
  return ProviderPoolId.make(candidate);
}

export function suggestDriverPoolPresets(
  providers: ReadonlyArray<ServerProvider>,
  existingPools: ProviderPoolConfigMap,
) {
  const existingIds = new Set([
    ...Object.keys(existingPools),
    ...providers.map((p) => p.instanceId),
  ]);
  const groups = new Map<ServerProvider["driver"], ServerProvider[]>();
  for (const provider of providers) {
    if (provider.isPool || !provider.enabled) continue;
    const group = groups.get(provider.driver) ?? [];
    group.push(provider);
    groups.set(provider.driver, group);
  }
  return [...groups].flatMap(([driver, members]) => {
    if (
      members.length < 2 ||
      Object.values(existingPools).some((pool) =>
        members.every((provider) =>
          pool.members.some((member) => member.instanceId === provider.instanceId),
        ),
      )
    )
      return [];
    const driverName = PROVIDER_DISPLAY_NAMES[driver] ?? driver;
    const pool: ProviderPoolConfig = {
      displayName: `${driverName} (Auto)`,
      enabled: true,
      strategy: "headroom_and_load",
      stickySession: true,
      autoFailoverOnLimit: true,
      members: members.map((provider) => ({
        instanceId: provider.instanceId,
        priority: 0,
        weight: 1,
      })),
    };
    const poolId = derivePoolId(pool.displayName, existingIds);
    existingIds.add(poolId);
    return [{ poolId, driverName, pool }];
  });
}

export function summarizeMemberQuota(
  provider: ServerProvider | undefined,
  now: number,
): {
  remainingPercent: number | null;
  exhausted: boolean;
} {
  const windows = (provider?.usageLimits?.windows ?? []).filter(
    (window) =>
      !window.resetsAt ||
      !Number.isFinite(Date.parse(window.resetsAt)) ||
      Date.parse(window.resetsAt) > now,
  );
  if (windows.length === 0) return { remainingPercent: null, exhausted: false };
  const remainingPercent = Math.min(
    ...windows.map((window) => Math.max(0, Math.min(100, 100 - window.usedPercent))),
  );
  return { remainingPercent, exhausted: remainingPercent <= 0 };
}

export function formatModelAliasesText(aliases?: Readonly<Record<string, string>>): string {
  return Object.entries(aliases ?? {})
    .map(([alias, target]) => `${alias}=${target}`)
    .join("\n");
}

export function parseModelAliasesText(text: string): Record<string, string> | undefined {
  const entries = text.split(/\r?\n/).flatMap((line) => {
    const separator = line.indexOf("=");
    if (separator < 0) return [];
    const alias = line.slice(0, separator).trim();
    const target = line.slice(separator + 1).trim();
    return alias && target ? [[alias, target]] : [];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function upsertProviderPool(
  pools: ProviderPoolConfigMap,
  id: ProviderPoolId,
  pool: ProviderPoolConfig,
): ProviderPoolConfigMap {
  return { ...pools, [id]: pool };
}

export function removeProviderPool(
  pools: ProviderPoolConfigMap,
  id: ProviderPoolId,
): ProviderPoolConfigMap {
  return Object.fromEntries(Object.entries(pools).filter(([key]) => key !== id));
}

export function toggleProviderPoolEnabled(
  pools: ProviderPoolConfigMap,
  id: ProviderPoolId,
): ProviderPoolConfigMap {
  const pool = pools[id];
  return pool
    ? upsertProviderPool(pools, id, { ...pool, enabled: !resolveProviderPoolEnabled(pool) })
    : pools;
}
