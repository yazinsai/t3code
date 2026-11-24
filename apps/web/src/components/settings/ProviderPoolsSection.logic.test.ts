import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderPoolId,
  type ProviderPoolConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { providerInstanceEntriesFor } from "../../providerInstances";
import {
  derivePoolId,
  formatModelAliasesText,
  parseModelAliasesText,
  removeProviderPool,
  suggestDriverPoolPresets,
  summarizeMemberQuota,
  toggleProviderPoolEnabled,
  upsertProviderPool,
} from "./ProviderPoolsSection.logic";

function provider(id: string, extra: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: id,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...extra,
  };
}
const id = ProviderPoolId.make("pool_auto");
const pool: ProviderPoolConfig = {
  displayName: "Auto",
  members: [{ instanceId: ProviderInstanceId.make("reem") }],
};

describe("provider pool settings logic", () => {
  it("slugifies names and avoids both pool and instance collisions within 64 characters", () => {
    expect(derivePoolId("  Antigravity (Auto)  ", new Set())).toBe("pool_antigravity_auto");
    expect(derivePoolId("Élan / 123", new Set())).toBe("pool_elan_123");
    expect(derivePoolId("💫", new Set())).toBe("pool_auto");
    expect(derivePoolId("Auto", new Set(["pool_auto", "pool_auto_2"]))).toBe("pool_auto_3");
    const long = derivePoolId("a".repeat(100), new Set());
    const collision = derivePoolId("a".repeat(100), new Set([long]));
    expect(long).toHaveLength(64);
    expect(collision).toHaveLength(64);
    expect(collision).toMatch(/^[a-zA-Z][a-zA-Z0-9_-]*_2$/);
  });

  it("suggests all enabled concrete accounts for uncovered drivers with collision-safe ids", () => {
    const providers = [
      provider("reem"),
      provider("reyam"),
      provider("disabled", { enabled: false }),
      provider("virtual", { isPool: true }),
      provider("codex", { driver: ProviderDriverKind.make("codex") }),
      provider("pool_antigravity_auto", { enabled: false }),
    ];
    const presets = suggestDriverPoolPresets(providers, {});
    expect(presets).toHaveLength(1);
    expect(presets[0]?.poolId).toBe("pool_antigravity_auto_2");
    expect(presets[0]?.pool).toEqual({
      displayName: "Antigravity (Auto)",
      enabled: true,
      strategy: "headroom_and_load",
      stickySession: true,
      autoFailoverOnLimit: true,
      members: [
        { instanceId: "reem", priority: 0, weight: 1 },
        { instanceId: "reyam", priority: 0, weight: 1 },
      ],
    });
    expect(
      suggestDriverPoolPresets(providers, {
        [id]: {
          ...pool,
          members: [
            { instanceId: ProviderInstanceId.make("reem") },
            { instanceId: ProviderInstanceId.make("reyam") },
          ],
        },
      }),
    ).toEqual([]);
    expect(suggestDriverPoolPresets(providers, { [id]: pool })).toHaveLength(1);
  });

  it("uses the tightest active quota including an exhausted weekly allowance", () => {
    const snapshot = provider("reem", {
      usageLimits: {
        checkedAt: "2026-01-01T00:00:00Z",
        windows: [
          { id: "3p-session", kind: "session", label: "5h", usedPercent: 0 },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 100,
            resetsAt: "2026-01-02T00:00:00Z",
          },
        ],
      },
    });
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(summarizeMemberQuota(snapshot, now)).toEqual({ remainingPercent: 0, exhausted: true });
    expect(summarizeMemberQuota(snapshot, Date.parse("2026-01-02T00:00:00Z"))).toEqual({
      remainingPercent: 100,
      exhausted: false,
    });
    expect(summarizeMemberQuota(provider("azure"), now)).toEqual({
      remainingPercent: null,
      exhausted: false,
    });
    expect(summarizeMemberQuota(undefined, now)).toEqual({
      remainingPercent: null,
      exhausted: false,
    });
    expect(
      summarizeMemberQuota(
        provider("reem", {
          usageLimits: {
            checkedAt: "2026-01-01T00:00:00Z",
            windows: [
              { id: "session", kind: "session", label: "5h", usedPercent: 16, resetsAt: "invalid" },
            ],
          },
        }),
        now,
      ),
    ).toEqual({ remainingPercent: 84, exhausted: false });
  });

  it("round-trips aliases, ignores invalid lines, and safely preserves arbitrary keys", () => {
    const aliases = { "gpt-6.1-sol": "azure-deployment", claude: "claude-sonnet" };
    expect(parseModelAliasesText(formatModelAliasesText(aliases))).toEqual(aliases);
    expect(
      parseModelAliasesText("\n bad\n=missing\nempty=\n gpt = old \r\n gpt = new \n x=a=b"),
    ).toEqual({ gpt: "new", x: "a=b" });
    expect(parseModelAliasesText("__proto__=deployment")).toHaveProperty("__proto__", "deployment");
    expect(parseModelAliasesText("invalid\n")).toBeUndefined();
    expect(formatModelAliasesText()).toBe("");
  });

  it("updates, toggles, and removes pools immutably", () => {
    const initial = Object.freeze({ [id]: Object.freeze(pool) });
    const disabled = toggleProviderPoolEnabled(initial, id);
    expect(disabled[id]?.enabled).toBe(false);
    expect(initial[id]?.enabled).toBeUndefined();
    expect(toggleProviderPoolEnabled(disabled, id)[id]?.enabled).toBe(true);
    expect(
      upsertProviderPool(initial, id, { ...pool, displayName: "Changed" })[id]?.displayName,
    ).toBe("Changed");
    expect(removeProviderPool(initial, id)).toEqual({});
    expect(initial[id]).toBe(pool);
    expect(toggleProviderPoolEnabled(initial, ProviderPoolId.make("missing"))).toBe(initial);
  });

  it("keeps pools enabled independently of concrete settings and sorts them first within a driver", () => {
    const entries = providerInstanceEntriesFor(
      [
        provider("antigravity"),
        provider("reem"),
        provider("pool_auto", { isPool: true }),
        provider("pool_disabled", { isPool: true, enabled: false }),
      ],
      { providerInstances: {}, projectSettingsOverrides: {} },
      null,
    );
    expect(entries.map((entry) => entry.instanceId)).toEqual([
      "pool_auto",
      "pool_disabled",
      "antigravity",
      "reem",
    ]);
    expect(entries[0]?.enabled).toBe(true);
    expect(entries[1]?.enabled).toBe(false);
  });
});
