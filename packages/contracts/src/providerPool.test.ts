import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { ProviderPoolConfig, ProviderPoolId } from "./providerPool.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  ServerSettings,
  ServerSettingsPatch,
  requiredScopesForServerSettingsPatch,
} from "./settings.ts";
import { AuthProvidersManageScope } from "./auth.ts";

const decodeServerSettings = Schema.decodeSync(ServerSettings);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeSync(ServerSettingsPatch);
const decodeProviderPoolId = Schema.decodeSync(ProviderPoolId);
const decodeProviderPoolConfig = Schema.decodeSync(ProviderPoolConfig);

const pool = { displayName: "Balanced", members: [{ instanceId: "account" }] };

describe("provider pool contracts", () => {
  it("defaults old settings to no pools and round-trips pool settings and patches", () => {
    expect(decodeServerSettings({}).providerPools).toEqual({});
    expect(DEFAULT_SERVER_SETTINGS.providerPools).toEqual({});
    expect(DEFAULT_UNIFIED_SETTINGS.providerPools).toEqual({});
    const patch = decodeServerSettingsPatch({
      providerPools: { balanced: pool },
    });
    expect(patch.providerPools).toEqual({ balanced: pool });
    const settings = decodeServerSettings({ providerPools: { balanced: pool } });
    expect(encodeServerSettings(settings).providerPools).toEqual({ balanced: pool });
    expect(requiredScopesForServerSettingsPatch(patch)).toEqual([AuthProvidersManageScope]);
  });

  it.each(["1bad", "bad.dot", "a".repeat(65)])("rejects invalid pool ID %s", (slug) => {
    expect(() => decodeProviderPoolId(slug)).toThrow();
  });

  it.each([
    { weight: 0 },
    { weight: -1 },
    { weight: Infinity },
    { priority: 0.5 },
    { maxConcurrentRuns: 0 },
    { maxConcurrentRuns: 0.5 },
    { modelAliases: { fast: " " } },
  ])("validates pool member constraints: %j", (extra) => {
    expect(() =>
      decodeProviderPoolConfig({
        ...pool,
        members: [{ instanceId: "account", ...extra }],
      }),
    ).toThrow();
  });
});
