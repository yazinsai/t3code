import {
  ProviderPoolId,
  resolveProviderPoolEnabled,
  type EnvironmentId,
  type ProviderPoolConfig,
  type ProviderPoolConfigMap,
  type ProviderPoolMemberConfig,
  type ProviderPoolStrategy,
  type ServerProvider,
} from "@t3tools/contracts";
import { part, plural, T, useGT, Var } from "gt-react";
import { useState } from "react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow, SettingsSection } from "./settingsLayout";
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

const EMPTY_POOL: ProviderPoolConfig = {
  displayName: "",
  strategy: "headroom_and_load",
  stickySession: true,
  autoFailoverOnLimit: true,
  members: [],
};

function MemberQuota({ provider }: { readonly provider: ServerProvider | undefined }) {
  const { remainingPercent, exhausted } = summarizeMemberQuota(
    provider,
    Date.parse(useNowMinute()),
  );
  return (
    <span
      className={cn(
        "font-mono tabular-nums",
        exhausted
          ? "text-destructive"
          : remainingPercent !== null && remainingPercent < 20
            ? "text-warning-foreground"
            : "text-muted-foreground",
      )}
    >
      {/* oxlint-disable-next-line t3code/no-em-dash-copy -- Requested status glyph for unmetered accounts, not punctuation in copy. */}
      {remainingPercent === null ? "\u2014" : `${Math.floor(remainingPercent)}%`}
    </span>
  );
}

export function ProviderPoolsSection({
  environmentId,
  readOnly,
  pools,
  providers,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
  readonly pools: ProviderPoolConfigMap;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [editing, setEditing] = useState<{ id?: ProviderPoolId; pool: ProviderPoolConfig } | null>(
    null,
  );
  const [deleting, setDeleting] = useState<ProviderPoolId | null>(null);
  const presets = readOnly ? [] : suggestDriverPoolPresets(providers, pools);
  const byId = new Map(
    providers
      .filter((provider) => !provider.isPool)
      .map((provider) => [provider.instanceId, provider]),
  );
  const persist = (next: ProviderPoolConfigMap) => updateSettings({ providerPools: next });
  const strategyLabels: Record<ProviderPoolStrategy, string> = {
    headroom_and_load: gt`Headroom & load`,
    round_robin: gt`Round robin`,
    fill_first: gt`Fill first`,
  };
  return (
    <SettingsSection
      title={gt`Provider Pools`}
      headerAction={
        !readOnly ? (
          <Button size="xs" variant="outline" onClick={() => setEditing({ pool: EMPTY_POOL })}>
            <T>Add pool</T>
          </Button>
        ) : null
      }
    >
      <SettingsRow
        title={gt`Automatic account balancing`}
        description={gt`Automatically balance threads across multiple accounts by available quota and active load, with automatic mid-thread failover on usage limits.`}
      >
        {presets.length > 0 ? (
          <div className="flex flex-wrap gap-2 py-2">
            {presets.map(({ poolId, driverName, pool }) => (
              <Button
                key={poolId}
                size="xs"
                variant="outline"
                onClick={() => persist(upsertProviderPool(pools, poolId, pool))}
              >
                {gt`+ Auto-pool ${{ driver: driverName }} (${plural(
                  { count: pool.members.length },
                  {
                    one: part`${{ count: pool.members.length }} account`,
                    other: part`${{ count: pool.members.length }} accounts`,
                  },
                )})`}
              </Button>
            ))}
          </div>
        ) : null}
      </SettingsRow>
      {Object.entries(pools).map(([id, pool]) => {
        const poolId = ProviderPoolId.make(id);
        return (
          <SettingsRow
            key={poolId}
            title={pool.displayName}
            status={
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded bg-muted px-2 py-0.5 text-xs">
                    {strategyLabels[pool.strategy ?? "headroom_and_load"]}
                  </span>
                  {pool.autoFailoverOnLimit !== false ? (
                    <span>
                      <T>Auto-failover</T>
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-2">
                  {pool.members.map((member) => {
                    const provider = byId.get(member.instanceId);
                    return (
                      <span
                        key={member.instanceId}
                        className={cn(
                          "inline-flex items-center gap-1 rounded border border-border/60 px-2 py-0.5",
                          member.enabled === false && "opacity-50",
                        )}
                      >
                        {provider?.displayName ?? member.instanceId}
                        {member.priority ? (
                          <span className="text-muted-foreground">{`p${member.priority}`}</span>
                        ) : null}
                        <MemberQuota provider={provider} />
                      </span>
                    );
                  })}
                </div>
              </div>
            }
            control={
              <>
                <Switch
                  checked={resolveProviderPoolEnabled(pool)}
                  disabled={readOnly}
                  aria-label={gt`Enable ${{ name: pool.displayName }}`}
                  onCheckedChange={() => persist(toggleProviderPoolEnabled(pools, poolId))}
                />
                {!readOnly ? (
                  <>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => setEditing({ id: poolId, pool })}
                    >
                      <T>Edit</T>
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => setDeleting(poolId)}>
                      <T>Delete</T>
                    </Button>
                  </>
                ) : null}
              </>
            }
          >
            {!readOnly && editing?.id === poolId ? (
              <PoolEditor
                key={poolId}
                pool={editing.pool}
                providers={providers}
                onCancel={() => setEditing(null)}
                onSave={(next) => {
                  persist(upsertProviderPool(pools, poolId, next));
                  setEditing(null);
                }}
              />
            ) : null}
          </SettingsRow>
        );
      })}
      {!readOnly && editing && editing.id === undefined ? (
        <div className="p-3 sm:p-4">
          <PoolEditor
            key="new"
            pool={editing.pool}
            providers={providers}
            onCancel={() => setEditing(null)}
            onSave={(next) => {
              const id = derivePoolId(
                next.displayName,
                new Set([
                  ...Object.keys(pools),
                  ...providers.map((provider) => provider.instanceId),
                ]),
              );
              persist(upsertProviderPool(pools, id, next));
              setEditing(null);
            }}
          />
        </div>
      ) : null}
      <AlertDialog
        open={deleting !== null && !readOnly}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Delete <Var>{deleting ? (pools[deleting]?.displayName ?? deleting) : ""}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>The pool is removed. Its provider accounts remain available individually.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                if (deleting && !readOnly) persist(removeProviderPool(pools, deleting));
                setDeleting(null);
              }}
            >
              <T>Delete pool</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}

function PoolEditor({
  pool,
  providers,
  onSave,
  onCancel,
}: {
  readonly pool: ProviderPoolConfig;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onSave: (pool: ProviderPoolConfig) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(pool);
  const [aliases, setAliases] = useState(() =>
    Object.fromEntries(
      pool.members.map((member) => [
        member.instanceId,
        formatModelAliasesText(member.modelAliases),
      ]),
    ),
  );
  const concrete = providers.filter((provider) => !provider.isPool);
  const available = concrete.filter(
    (provider) => !draft.members.some((member) => member.instanceId === provider.instanceId),
  );
  const patchMember = (index: number, patch: Partial<ProviderPoolMemberConfig>) =>
    setDraft((current) => ({
      ...current,
      members: current.members.map((member, i) => (i === index ? { ...member, ...patch } : member)),
    }));
  const valid =
    draft.displayName.trim().length > 0 &&
    draft.members.length > 0 &&
    draft.members.every(
      (member) =>
        Number.isInteger(member.priority ?? 0) &&
        Number.isFinite(member.weight ?? 1) &&
        (member.weight ?? 1) > 0 &&
        (member.maxConcurrentRuns == null ||
          (Number.isInteger(member.maxConcurrentRuns) && member.maxConcurrentRuns > 0)),
    );
  return (
    <div className="space-y-3 py-3">
      <SettingsGroup>
        <SettingsRow
          title={gt`Display name`}
          control={
            <Input
              size="compact"
              value={draft.displayName}
              aria-label={gt`Display name`}
              onChange={(event) => setDraft({ ...draft, displayName: event.target.value })}
            />
          }
        />
        <SettingsRow
          title={gt`Strategy`}
          control={
            <Select
              value={draft.strategy ?? "headroom_and_load"}
              onValueChange={(strategy: ProviderPoolStrategy | null) => {
                if (strategy) setDraft({ ...draft, strategy });
              }}
            >
              <SelectTrigger size="compact" aria-label={gt`Strategy`}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="headroom_and_load">
                  <T>Headroom & load</T>
                </SelectItem>
                <SelectItem value="round_robin">
                  <T>Round robin</T>
                </SelectItem>
                <SelectItem value="fill_first">
                  <T>Fill first</T>
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
        <SettingsRow
          title={gt`Accent color`}
          control={
            <Input
              size="compact"
              value={draft.accentColor ?? ""}
              placeholder="#5b87bf"
              aria-label={gt`Accent color`}
              onChange={(event) => setDraft({ ...draft, accentColor: event.target.value })}
            />
          }
        />
        <SettingsRow
          title={gt`Sticky session`}
          control={
            <Switch
              checked={draft.stickySession !== false}
              aria-label={gt`Sticky session`}
              onCheckedChange={(stickySession) => setDraft({ ...draft, stickySession })}
            />
          }
        />
        <SettingsRow
          title={gt`Auto-failover on limit`}
          control={
            <Switch
              checked={draft.autoFailoverOnLimit !== false}
              aria-label={gt`Auto-failover on limit`}
              onCheckedChange={(autoFailoverOnLimit) => setDraft({ ...draft, autoFailoverOnLimit })}
            />
          }
        />
      </SettingsGroup>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium">
          <T>Members</T>
        </h4>
        {available.length > 0 ? (
          <Select
            value={null}
            onValueChange={(instanceId) => {
              const provider = available.find((provider) => provider.instanceId === instanceId);
              if (provider)
                setDraft({
                  ...draft,
                  members: [
                    ...draft.members,
                    { instanceId: provider.instanceId, priority: 0, weight: 1 },
                  ],
                });
            }}
          >
            <SelectTrigger size="compact" aria-label={gt`Add member`}>
              <SelectValue placeholder={gt`Add member`} />
            </SelectTrigger>
            <SelectPopup>
              {available.map((provider) => (
                <SelectItem key={provider.instanceId} value={provider.instanceId}>
                  {provider.displayName ?? provider.instanceId}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
      </div>
      {draft.members.map((member, index) => {
        const provider = concrete.find((provider) => provider.instanceId === member.instanceId);
        return (
          <SettingsGroup key={member.instanceId}>
            <SettingsRow
              title={provider?.displayName ?? member.instanceId}
              description={provider?.driver}
              status={<MemberQuota provider={provider} />}
              control={
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    setDraft({ ...draft, members: draft.members.filter((_, i) => i !== index) })
                  }
                >
                  <T>Remove</T>
                </Button>
              }
            >
              <div className="grid grid-cols-1 gap-3 py-3 sm:grid-cols-3">
                <label className="space-y-1 text-xs text-muted-foreground">
                  <span>
                    <T>Priority</T>
                  </span>
                  <Input
                    size="compact"
                    type="number"
                    step={1}
                    value={member.priority ?? 0}
                    placeholder={gt`0 (higher wins, e.g. -20 overflow)`}
                    title={gt`0 (higher wins, e.g. -20 overflow)`}
                    onChange={(event) =>
                      patchMember(index, { priority: Number(event.target.value) })
                    }
                  />
                </label>
                <label className="space-y-1 text-xs text-muted-foreground">
                  <span>
                    <T>Weight</T>
                  </span>
                  <Input
                    size="compact"
                    type="number"
                    min={0.01}
                    step="any"
                    value={member.weight ?? 1}
                    onChange={(event) => patchMember(index, { weight: Number(event.target.value) })}
                  />
                </label>
                <label className="space-y-1 text-xs text-muted-foreground">
                  <span>
                    <T>Max runs</T>
                  </span>
                  <Input
                    size="compact"
                    type="number"
                    min={1}
                    step={1}
                    value={member.maxConcurrentRuns ?? ""}
                    placeholder={gt`Unlimited`}
                    onChange={(event) =>
                      patchMember(index, {
                        maxConcurrentRuns:
                          event.target.value === "" ? null : Number(event.target.value),
                      })
                    }
                  />
                </label>
              </div>
              <label className="block space-y-1 pb-3 text-xs text-muted-foreground">
                <span>
                  <T>Model aliases</T>
                </span>
                <Textarea
                  rows={2}
                  value={aliases[member.instanceId] ?? ""}
                  placeholder="gpt-6.1-sol=my-azure-deployment"
                  onChange={(event) =>
                    setAliases({ ...aliases, [member.instanceId]: event.target.value })
                  }
                />
              </label>
            </SettingsRow>
          </SettingsGroup>
        );
      })}
      <div className="flex items-center justify-end gap-2">
        {!valid ? (
          <span className="mr-auto text-xs text-muted-foreground">
            <T>Enter a name, add a member, and use valid numbers.</T>
          </span>
        ) : null}
        <Button size="xs" variant="ghost" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button
          size="xs"
          disabled={!valid}
          onClick={() => {
            const { accentColor, ...config } = draft;
            onSave({
              ...config,
              displayName: draft.displayName.trim(),
              ...(accentColor?.trim() ? { accentColor: accentColor.trim() } : {}),
              members: draft.members.map((member) => {
                const { modelAliases: _previousAliases, ...config } = member;
                const modelAliases = parseModelAliasesText(aliases[member.instanceId] ?? "");
                return { ...config, ...(modelAliases ? { modelAliases } : {}) };
              }),
            });
          }}
        >
          <T>Save</T>
        </Button>
      </div>
    </div>
  );
}
