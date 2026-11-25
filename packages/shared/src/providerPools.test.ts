import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderPoolId,
  type ProviderPoolMemberConfig,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  antigravityModelFamily,
  buildVirtualPoolServerProvider,
  computeEffectiveRemainingQuota,
  matchingUsageWindows,
  quotaFamilyKey,
  resolveProjectSelectionEnabled,
  selectPoolMember,
  type ProviderInstanceLoad,
  type SelectPoolMemberInput,
} from "./providerPools.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";
import { collectLimitAccounts, providersWithLimits } from "./usageLimits.ts";

const now = Date.parse("2026-11-24T12:00:00Z");
const checkedAt = "2026-11-24T11:00:00Z";
const reset = "2026-11-25T12:00:00Z";
const poolId = ProviderPoolId.make("balanced");
const id = ProviderInstanceId.make;
const driver = ProviderDriverKind.make;

function window(
  id: string,
  usedPercent = 0,
  extra: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow {
  return { id, usedPercent, kind: "session", label: id, resetsAt: reset, ...extra };
}

function provider(instanceId: string, overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: id(instanceId),
    driver: driver("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [{ slug: "model", name: "Model", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function withWindows(p: ServerProvider, windows: ServerProviderUsageWindow[]): ServerProvider {
  return { ...p, usageLimits: { checkedAt, windows } };
}

const accounts = [provider("a"), provider("b"), provider("c"), provider("d")];
function input(overrides: Partial<SelectPoolMemberInput> = {}): SelectPoolMemberInput {
  return {
    poolId,
    pool: { displayName: "Balanced", members: accounts.map((p) => ({ instanceId: p.instanceId })) },
    requestedModel: "model",
    providers: accounts,
    now,
    ...overrides,
  };
}

function selectMembers(
  members: ProviderPoolMemberConfig[],
  overrides: Partial<SelectPoolMemberInput> = {},
) {
  return selectPoolMember(input({ ...overrides, pool: { displayName: "Balanced", members } }));
}

describe("pool quota windows", () => {
  it.each([
    ["gemini-4-argon", "gemini-argon", ["gemini-argon-session"]],
    ["gemini-pro-orchestrator-argon", "gemini-argon", ["gemini-argon-session"]],
    ["gemini-4-carbon", "gemini-carbon", ["gemini-carbon-weekly"]],
    ["gemini-pro-orchestrator", "gemini", ["gemini-session"]],
    ["gemini-3-pro", "gemini", ["gemini-session"]],
    ["claude-sonnet", "3p", ["3p-session", "claude-session"]],
    ["gpt-test", "3p", ["3p-session", "gpt-session"]],
    ["ag/gemini-4-argon", "gemini-argon", ["gemini-argon-session"]],
  ] as const)("matches %s to %s", (model, family, expected) => {
    const p = withWindows(provider("ag", { driver: driver("antigravity") }), [
      window("gemini-argon-session"),
      window("gemini-carbon-weekly"),
      window("gemini-session"),
      window("3p-session"),
      window("claude-session"),
      window("gpt-session"),
    ]);
    expect(antigravityModelFamily(model)).toBe(family);
    expect(quotaFamilyKey(p.driver, model)).toBe(family);
    expect(matchingUsageWindows(p, now, model).map((w) => w.id)).toEqual(expected);
  });

  it("uses generic Gemini buckets only when the specific family is absent", () => {
    const p = withWindows(provider("ag", { driver: driver("antigravity") }), [
      window("gemini-weekly", 100),
    ]);
    expect(computeEffectiveRemainingQuota(p, now, "gemini-4-argon").exhausted).toBe(true);
    expect(computeEffectiveRemainingQuota(p, now, "gemini-4-carbon").exhausted).toBe(true);
    expect(antigravityModelFamily("fast")).toBeUndefined();
    expect(quotaFamilyKey(driver("codex"), "model")).toBe("*");
  });

  it("takes the weekly bottleneck even with all session quota remaining", () => {
    const p = withWindows(provider("ag", { driver: driver("antigravity") }), [
      window("gemini-argon-session", 0),
      window("gemini-argon-weekly", 100, { kind: "weekly" }),
    ]);
    expect(computeEffectiveRemainingQuota(p, now, "gemini-4-argon")).toEqual({
      remaining: 0,
      exhausted: true,
      bottleneckResetsAt: reset,
      probed: true,
    });
    expect(
      computeEffectiveRemainingQuota(
        withWindows(p, [window("gemini-argon-session", 75)]),
        now,
        "gemini-4-argon",
      ).remaining,
    ).toBe(0.25);
  });

  it("chooses the earliest exhausted reset and otherwise the tightest reset", () => {
    const earlier = "2026-11-24T14:00:00Z";
    const p = withWindows(accounts[0]!, [
      window("session", 100),
      window("weekly", 100, { resetsAt: earlier }),
    ]);
    expect(computeEffectiveRemainingQuota(p, now, "model").bottleneckResetsAt).toBe(earlier);
    expect(
      computeEffectiveRemainingQuota(
        withWindows(p, [window("session", 20), window("weekly", 90, { resetsAt: earlier })]),
        now,
        "model",
      ).bottleneckResetsAt,
    ).toBe(earlier);
  });

  it("respects active windows, model IDs, and backend IDs", () => {
    const p = withWindows(accounts[0]!, [
      window("expired", 100, { resetsAt: "2026-11-24T12:00:00Z" }),
      window("wrong-model", 100, { modelIds: ["other"] }),
      window("wrong-provider", 100, { providerIds: ["other"] }),
      window("matched", 25, { modelIds: ["backend/model"], providerIds: ["backend"] }),
      window("invalid-clock", 50, { resetsAt: "invalid" }),
      window("no-clock", 10, { resetsAt: undefined }),
    ]);
    expect(matchingUsageWindows(p, now, "backend/model").map((w) => w.id)).toEqual([
      "matched",
      "invalid-clock",
      "no-clock",
    ]);
    expect(computeEffectiveRemainingQuota(provider("empty"), now, "model")).toEqual({
      remaining: null,
      exhausted: false,
      bottleneckResetsAt: null,
      probed: false,
    });
  });

  it("ignores Codex individual credits when plan windows exist", () => {
    const p = withWindows(accounts[0]!, [
      window("individual", 100),
      window("primary", 20),
      window("secondary", 40),
    ]);
    expect(computeEffectiveRemainingQuota(p, now, "model").remaining).toBe(0.6);
    expect(
      computeEffectiveRemainingQuota(withWindows(p, [window("individual", 100)]), now, "model")
        .exhausted,
    ).toBe(true);
  });

  it("blocks Cursor auto only when both auto and API allowances are exhausted", () => {
    const p = withWindows(provider("cursor", { driver: driver("cursor") }), [
      window("apiPercentUsed", 100),
      window("autoPercentUsed", 0),
    ]);
    expect(computeEffectiveRemainingQuota(p, now, "auto").exhausted).toBe(false);
    expect(computeEffectiveRemainingQuota(p, now, "named-model").exhausted).toBe(true);
    expect(
      computeEffectiveRemainingQuota(
        withWindows(p, [window("apiPercentUsed", 100), window("autoPercentUsed", 100)]),
        now,
        "composer-1",
      ).exhausted,
    ).toBe(true);
  });

  it("applies OpenCode Go quota only to Go models", () => {
    const p = withWindows(provider("oc", { driver: driver("opencode") }), [
      window("go_weekly", 100),
    ]);
    expect(computeEffectiveRemainingQuota(p, now, "opencode-go/model").exhausted).toBe(true);
    expect(computeEffectiveRemainingQuota(p, now, "other/model").probed).toBe(false);
  });
});

describe("pool selection", () => {
  it("uses lower priority pay-as-you-go only when subscription members are exhausted or cooled", () => {
    const members = [
      { instanceId: id("a") },
      { instanceId: id("b") },
      { instanceId: id("c"), priority: -20 },
    ];
    expect(selectMembers(members)?.instanceId).toBe(id("a"));
    const providers = [
      withWindows(accounts[0]!, [window("primary", 100)]),
      accounts[1]!,
      accounts[2]!,
    ];
    expect(selectMembers(members, { providers })?.instanceId).toBe(id("b"));
    expect(
      selectMembers(members, { providers, cooldownUntil: new Map([["b::*", now + 1]]) })
        ?.instanceId,
    ).toBe(id("c"));
  });

  it("distributes four parallel reservations over four equal accounts", () => {
    const loadByInstance = new Map<ProviderInstanceId, ProviderInstanceLoad>();
    const picked: ProviderInstanceId[] = [];
    for (let n = 0; n < 4; n++) {
      const selection = selectPoolMember(input({ loadByInstance }))!;
      picked.push(selection.instanceId);
      loadByInstance.set(selection.instanceId, {
        busyTurns: 0,
        activeThreads: 0,
        recentReservations: 1,
      });
    }
    expect(picked).toEqual(accounts.map((p) => p.instanceId));
  });

  it("scores headroom, weight, busy runs, and idle attached threads", () => {
    const loadByInstance = new Map([
      [id("a"), { busyTurns: 1, activeThreads: 5, recentReservations: 1 }],
    ]);
    const onlyA = selectMembers([{ instanceId: id("a"), weight: 2 }], {
      loadByInstance,
      providers: [withWindows(accounts[0]!, [window("primary", 50)])],
    });
    expect(onlyA).toMatchObject({ effectiveLoad: 3, remaining: 0.5, score: 0.25 });
    expect(selectPoolMember(input({ loadByInstance }))?.instanceId).toBe(id("b"));
    expect(
      selectMembers([{ instanceId: id("a"), weight: 2 }, { instanceId: id("b") }])?.instanceId,
    ).toBe(id("a"));
    expect(selectPoolMember(input({ loadByInstance, loadPenalty: 0 }))?.instanceId).toBe(id("a"));
  });

  it("treats unreadable quota conservatively and unmetered accounts as full", () => {
    const p = {
      ...accounts[0]!,
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } },
    };
    expect(selectPoolMember(input({ providers: [p, accounts[1]!] }))?.instanceId).toBe(id("b"));
    expect(selectMembers([{ instanceId: id("a") }], { providers: [p] })?.score).toBe(0.5);
  });

  it("keeps a thread on its current member until that member is ineligible", () => {
    const busyA = new Map([[id("a"), { busyTurns: 0, activeThreads: 1, recentReservations: 1 }]]);
    expect(selectPoolMember(input({ loadByInstance: busyA }))?.instanceId).toBe(id("b"));
    expect(
      selectPoolMember(input({ loadByInstance: busyA, preferInstanceId: id("a") }))?.instanceId,
    ).toBe(id("a"));
    expect(
      selectPoolMember(
        input({ preferInstanceId: id("a"), cooldownUntil: new Map([["a::*", now + 1]]) }),
      )?.instanceId,
    ).not.toBe(id("a"));
    expect(
      selectPoolMember(input({ preferInstanceId: id("a"), excludeInstanceIds: new Set([id("a")]) }))
        ?.instanceId,
    ).not.toBe(id("a"));
    expect(selectPoolMember(input({ preferInstanceId: id("outsider") }))?.instanceId).toBe(id("a"));
  });

  it("applies concurrency caps, family and wildcard cooldowns, and failover exclusions", () => {
    const members = [{ instanceId: id("a"), maxConcurrentRuns: 2 }, { instanceId: id("b") }];
    const loadByInstance = new Map([
      [id("a"), { busyTurns: 1, activeThreads: 10, recentReservations: 1 }],
    ]);
    expect(selectMembers(members, { loadByInstance })?.instanceId).toBe(id("b"));
    expect(selectMembers(members, { excludeInstanceIds: new Set([id("a")]) })?.instanceId).toBe(
      id("b"),
    );
    const ag = provider("a", {
      driver: driver("antigravity"),
      models: [{ slug: "gemini-4-argon", name: "Argon", isCustom: false, capabilities: null }],
    });
    expect(
      selectMembers([{ instanceId: id("a") }], {
        providers: [ag],
        requestedModel: "gemini-4-argon",
        cooldownUntil: new Map([["a::gemini-argon", now + 1]]),
      }),
    ).toBeNull();
    expect(
      selectMembers([{ instanceId: id("a") }], {
        providers: [ag],
        requestedModel: "gemini-4-argon",
        cooldownUntil: new Map([
          ["a::gemini-carbon", now + 1],
          ["a::*", now],
        ]),
      }),
    ).not.toBeNull();
  });

  it.each([
    { enabled: false },
    { installed: false },
    { auth: { status: "unauthenticated" as const } },
    { availability: "unavailable" as const },
    { models: [] },
    { isPool: true },
  ])("rejects ineligible concrete providers: %j", (override) => {
    expect(
      selectMembers([{ instanceId: id("a") }], { providers: [provider("a", override)] }),
    ).toBeNull();
  });

  it("honors member/pool enablement and project provider settings", () => {
    expect(selectMembers([{ instanceId: id("a"), enabled: false }])).toBeNull();
    expect(selectPoolMember(input({ pool: { ...input().pool, enabled: false } }))).toBeNull();
    const projectId = ProjectId.make("project");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { a: { driver: driver("codex"), enabled: true } },
      projectSettingsOverrides: { [projectId]: { providerInstances: { a: { enabled: false } } } },
    };
    expect(selectMembers([{ instanceId: id("a") }], { settings, projectId })).toBeNull();
    expect(selectMembers([{ instanceId: id("a") }], { settings })).not.toBeNull();
  });

  it("maps aliases to exact supported concrete slugs", () => {
    const members = [{ instanceId: id("a"), modelAliases: { fast: "model" } }];
    expect(selectMembers(members, { requestedModel: "fast" })?.model).toBe("model");
    expect(selectMembers(members, { requestedModel: "unknown" })).toBeNull();
  });

  it.each(["headroom_and_load", "round_robin", "fill_first"] as const)(
    "uses %s with deterministic member order ties",
    (strategy) => {
      const pool = { ...input().pool, strategy };
      expect(selectPoolMember(input({ pool }))?.instanceId).toBe(id("a"));
      const lastPickedAt = new Map([
        [id("a"), 5],
        [id("b"), 2],
        [id("c"), 3],
        [id("d"), 4],
      ]);
      expect(selectPoolMember(input({ pool, lastPickedAt }))?.instanceId).toBe(
        id(strategy === "fill_first" ? "a" : "b"),
      );
    },
  );
});

describe("virtual pool providers", () => {
  it("merges concrete models and reverse aliases without duplicating usage limits", () => {
    const a = withWindows(
      provider("a", { showInteractionModeToggle: true, supportsConversationRollback: true }),
      [window("primary")],
    );
    const b = provider("b", {
      driver: driver("antigravity"),
      checkedAt: "2026-11-24T11:30:00Z",
      models: [
        { slug: "model", name: "Duplicate", isCustom: false, capabilities: null },
        { slug: "extra", name: "Extra", isCustom: true, capabilities: null },
      ],
    });
    const pool = {
      displayName: "Auto",
      accentColor: "blue",
      members: [
        { instanceId: id("a"), modelAliases: { fast: "model", missing: "absent" } },
        { instanceId: id("b") },
        { instanceId: id("c"), enabled: false },
      ],
    };
    const virtual = buildVirtualPoolServerProvider({
      poolId,
      pool,
      providers: [a, b, accounts[2]!],
    })!;
    expect(virtual).toMatchObject({
      instanceId: id("balanced"),
      isPool: true,
      driver: driver("codex"),
      displayName: "Auto",
      accentColor: "blue",
      badgeLabel: "AUTO",
      enabled: true,
      installed: true,
      status: "ready",
      availability: "available",
      auth: { status: "authenticated" },
      checkedAt: b.checkedAt,
      showInteractionModeToggle: true,
      supportsConversationRollback: true,
    });
    expect(virtual.models.map((m) => m.slug)).toEqual(["model", "fast", "extra"]);
    expect(virtual.models.find((m) => m.slug === "fast")).toEqual({
      ...a.models[0]!,
      slug: "fast",
    });
    expect(virtual.usageLimits).toBeUndefined();
    expect(Object.hasOwn(virtual, "usageLimits")).toBe(false);
    const badVirtual = withWindows(virtual, [window("primary")]);
    expect(providersWithLimits([a, badVirtual])).toEqual([a]);
    const presentations = new Map([
      [
        EnvironmentId.make("env"),
        { entry: { target: { label: "Local" } }, serverConfig: { providers: [badVirtual] } },
      ],
    ]);
    expect(collectLimitAccounts(presentations)).toEqual([]);
  });

  it("uses the first available concrete driver and skips pools with no concrete members", () => {
    const pool = {
      displayName: "Auto",
      members: [{ instanceId: id("a") }, { instanceId: id("b") }],
    };
    const unavailable = provider("a", { availability: "unavailable", status: "error" });
    const ready = provider("b", { driver: driver("antigravity") });
    expect(
      buildVirtualPoolServerProvider({ poolId, pool, providers: [unavailable, ready] })?.driver,
    ).toBe(driver("antigravity"));
    expect(
      buildVirtualPoolServerProvider({ poolId, pool, providers: [unavailable] }),
    ).toMatchObject({ driver: driver("codex"), status: "error", availability: "unavailable" });
    expect(
      buildVirtualPoolServerProvider({ poolId, pool, providers: [unavailable, ready] })
        ?.poolMemberInstanceIds,
    ).toEqual([id("a"), id("b")]);
    expect(
      buildVirtualPoolServerProvider({
        poolId,
        pool: { ...pool, enabled: false },
        providers: [ready],
      }),
    ).toBeNull();
    expect(buildVirtualPoolServerProvider({ poolId, pool, providers: [] })).toBeNull();
    expect(
      buildVirtualPoolServerProvider({
        poolId,
        pool,
        providers: [provider("a", { isPool: true })],
      }),
    ).toBeNull();
  });
});

describe("provider pool settings patches", () => {
  it("replaces and clears pools rather than retaining removed members, aliases, or pools", () => {
    const original = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      providerPools: {
        [poolId]: {
          displayName: "Original",
          members: [{ instanceId: id("a"), modelAliases: { fast: "model" } }],
        },
        [ProviderPoolId.make("other")]: {
          displayName: "Other",
          members: [{ instanceId: id("b") }],
        },
      },
    });
    const updated = applyServerSettingsPatch(original, {
      providerPools: {
        [poolId]: { displayName: "Updated", members: [{ instanceId: id("a") }] },
      },
    });
    expect(updated.providerPools).toEqual({
      balanced: { displayName: "Updated", members: [{ instanceId: id("a") }] },
    });
    expect(applyServerSettingsPatch(updated, { providerPools: {} }).providerPools).toEqual({});
    expect(applyServerSettingsPatch(updated, {}).providerPools).toEqual(updated.providerPools);
  });
});

describe("project enablement for pool selections", () => {
  const project = ProjectId.make("project");
  const settings = (overrides: Record<string, boolean> = {}, poolEnabled = true) => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      a: { driver: driver("codex"), enabled: true },
      b: { driver: driver("codex"), enabled: true },
    },
    providerPools: {
      [poolId]: {
        displayName: "Balanced",
        enabled: poolEnabled,
        members: [{ instanceId: id("a") }, { instanceId: id("b") }],
      },
    },
    projectSettingsOverrides: {
      [project]: {
        providerInstances: Object.fromEntries(
          Object.entries(overrides).map(([key, enabled]) => [key, { enabled }]),
        ),
      },
    },
  });
  const pool = id(poolId);

  it("enables a pool id when any member is enabled for the project", () => {
    expect(resolveProjectSelectionEnabled(settings(), project, pool)).toBe(true);
    expect(resolveProjectSelectionEnabled(settings({ a: false }), project, pool)).toBe(true);
    expect(resolveProjectSelectionEnabled(settings({ a: false, b: false }), project, pool)).toBe(
      false,
    );
    expect(resolveProjectSelectionEnabled(settings({}, false), project, pool)).toBe(false);
  });

  it("keeps the instance rule for concrete ids", () => {
    expect(resolveProjectSelectionEnabled(settings({ a: false }), project, id("a"))).toBe(false);
    expect(resolveProjectSelectionEnabled(settings(), project, id("b"))).toBe(true);
  });
});
