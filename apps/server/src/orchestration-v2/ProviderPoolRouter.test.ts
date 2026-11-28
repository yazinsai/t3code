import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as EventSink from "./EventSink.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  CommandId,
  EventId,
  MessageId,
  TurnItemId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderPoolId,
  resolveProjectProviderInstanceEnabled,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2DomainEvent,
  type ProviderPoolConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderPoolFailoverWorker from "./ProviderPoolFailoverWorker.ts";
import * as ProviderPoolRouter from "./ProviderPoolRouter.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const poolId = ProviderPoolId.make("balanced");
const threadId = ThreadId.make("thread-pool");
const model = "claude-sonnet";
const now = Date.parse("2026-11-24T12:00:00Z");
const selection: ModelSelection = { instanceId: ProviderInstanceId.make(poolId), model };
function provider(id: string, usedPercent = 0): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    auth: { status: "authenticated" },
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    slashCommands: [],
    skills: [],
    models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
    usageLimits: {
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      windows: [
        {
          id: "3p-session",
          kind: "session",
          label: "Session",
          usedPercent,
          resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + 3600_000)),
        },
      ],
    },
  };
}
const accounts = [provider("a"), provider("b"), provider("c"), provider("d")];
const defaultPool: ProviderPoolConfig = {
  displayName: "Balanced",
  members: accounts.map(({ instanceId }) => ({ instanceId })),
};
function dependencies(
  input: {
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly pool?: ProviderPoolConfig;
    readonly loads?: ReadonlyMap<
      ProviderInstanceId,
      { readonly busyTurns: number; readonly activeThreads: number }
    >;
    readonly refreshInstance?: ProviderRegistry.ProviderRegistry["Service"]["refreshInstance"];
  } = {},
) {
  const providers = input.providers ?? accounts;
  return Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
      refreshInstance: input.refreshInstance ?? (() => Effect.succeed(providers)),
    }),
    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
      getInstanceLoadSnapshot: Effect.succeed(input.loads ?? new Map()),
    }),
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: Object.fromEntries(
          providers.map((provider) => [
            provider.instanceId,
            { driver: provider.driver, enabled: true },
          ]),
        ),
        providerPools: { [poolId]: input.pool ?? defaultPool },
      }),
    }),
  );
}
function routerLayer(input: Parameters<typeof dependencies>[0] = {}) {
  return ProviderPoolRouter.layer.pipe(Layer.provide(dependencies(input)));
}
const resolve = Effect.flatMap(ProviderPoolRouter.ProviderPoolRouter, (router) =>
  router.resolveSelection({ modelSelection: selection }),
);

describe("ProviderPoolRouter", () => {
  it.effect("spreads four concurrent resolutions across four equal accounts", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const results = yield* Effect.all([resolve, resolve, resolve, resolve], {
        concurrency: "unbounded",
      });
      assert.equal(new Set(results.map((result) => result.modelSelection.instanceId)).size, 4);
      assert.isTrue(results.every((result) => result.originPoolId === poolId));
    }).pipe(Effect.provide(routerLayer())),
  );

  it.effect("weighs live busy turns against quota headroom", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      assert.equal((yield* resolve).modelSelection.instanceId, accounts[1]!.instanceId);
    }).pipe(
      Effect.provide(
        routerLayer({
          providers: [provider("a", 10), provider("b", 30)],
          loads: new Map([[accounts[0]!.instanceId, { busyTurns: 2, activeThreads: 2 }]]),
        }),
      ),
    ),
  );

  it.effect("uses the lower priority overflow tier only after subscriptions exhaust or cool", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const router = yield* ProviderPoolRouter.ProviderPoolRouter;
      const first = yield* resolve;
      assert.equal(first.modelSelection.instanceId, accounts[1]!.instanceId);
      yield* router.recordUsageLimit({
        instanceId: accounts[1]!.instanceId,
        driver: ProviderDriverKind.make("antigravity"),
        model,
      });
      assert.equal((yield* resolve).modelSelection.instanceId, accounts[2]!.instanceId);
    }).pipe(
      Effect.provide(
        routerLayer({
          providers: [provider("a", 100), provider("b", 50), provider("c")],
          pool: {
            displayName: "Subscription first",
            members: [
              { instanceId: accounts[0]!.instanceId, priority: 10 },
              { instanceId: accounts[1]!.instanceId, priority: 10 },
              { instanceId: accounts[2]!.instanceId, priority: 0 },
            ],
          },
        }),
      ),
    ),
  );

  it.effect("fails over to healthy accounts and terminates after every account fails", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const router = yield* ProviderPoolRouter.ProviderPoolRouter;
      let failed = (yield* resolve).modelSelection;
      const tried = new Set([failed.instanceId]);
      for (let i = 0; i < 3; i++) {
        const next = yield* router.planFailover({
          threadId,
          originPoolId: poolId,
          failedInstanceId: failed.instanceId,
          failedModelSelection: failed,
        });
        assert.isNotNull(next);
        if (next === null) return;
        assert.isFalse(tried.has(next.nextModelSelection.instanceId));
        failed = next.nextModelSelection;
        tried.add(failed.instanceId);
      }
      assert.isNull(
        yield* router.planFailover({
          threadId,
          originPoolId: poolId,
          failedInstanceId: failed.instanceId,
          failedModelSelection: failed,
        }),
      );
      yield* TestClock.adjust("6 minutes");
      assert.isNull(
        yield* router.planFailover({
          threadId,
          originPoolId: poolId,
          failedInstanceId: failed.instanceId,
          failedModelSelection: failed,
        }),
      );
    }).pipe(Effect.provide(routerLayer())),
  );

  it.effect("reverses failed-member aliases before mapping the next account", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const router = yield* ProviderPoolRouter.ProviderPoolRouter;
      const next = yield* router.planFailover({
        threadId,
        originPoolId: poolId,
        failedInstanceId: accounts[0]!.instanceId,
        failedModelSelection: { instanceId: accounts[0]!.instanceId, model },
      });
      assert.equal(next?.nextModelSelection.model, "other-model");
    }).pipe(
      Effect.provide(
        routerLayer({
          providers: [
            accounts[0]!,
            {
              ...accounts[1]!,
              models: [{ slug: "other-model", name: "Other", isCustom: false, capabilities: null }],
            },
          ],
          pool: {
            displayName: "Aliases",
            members: [
              { instanceId: accounts[0]!.instanceId, modelAliases: { portable: model } },
              { instanceId: accounts[1]!.instanceId, modelAliases: { portable: "other-model" } },
            ],
          },
        }),
      ),
    ),
  );

  it.effect("expires cooldowns and burst reservations", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const router = yield* ProviderPoolRouter.ProviderPoolRouter;
      yield* router.recordUsageLimit({ instanceId: accounts[0]!.instanceId, resetAt: "invalid" });
      assert.equal((yield* resolve).modelSelection.instanceId, accounts[1]!.instanceId);
      yield* TestClock.adjust("5 minutes");
      assert.equal((yield* resolve).modelSelection.instanceId, accounts[0]!.instanceId);
    }).pipe(
      Effect.provide(
        routerLayer({
          providers: accounts.slice(0, 2),
          pool: { displayName: "Two", members: defaultPool.members.slice(0, 2) },
        }),
      ),
    ),
  );

  it.effect("keeps concrete instance selection and gracefully falls back when quota exhausts", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const router = yield* ProviderPoolRouter.ProviderPoolRouter;
      assert.deepEqual(
        yield* router.resolveSelection({
          modelSelection: { instanceId: accounts[0]!.instanceId, model },
        }),
        { modelSelection: { instanceId: accounts[0]!.instanceId, model } },
      );
      assert.equal((yield* resolve).modelSelection.instanceId, accounts[0]!.instanceId);
    }).pipe(Effect.provide(routerLayer({ providers: [provider("a", 100)] }))),
  );

  it.effect("debounces completed-turn refreshes per concrete instance", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const refreshed = yield* Queue.unbounded<ProviderInstanceId>();
      const layer = routerLayer({
        refreshInstance: (id) => Queue.offer(refreshed, id).pipe(Effect.as(accounts)),
      });
      yield* Effect.gen(function* () {
        const router = yield* ProviderPoolRouter.ProviderPoolRouter;
        yield* router.notifyTurnCompleted(accounts[0]!.instanceId);
        yield* router.notifyTurnCompleted(accounts[0]!.instanceId);
        assert.equal(yield* Queue.take(refreshed), accounts[0]!.instanceId);
        assert.equal(yield* Queue.size(refreshed), 0);
        yield* TestClock.adjust("60 seconds");
        yield* router.notifyTurnCompleted(accounts[0]!.instanceId);
        assert.equal(yield* Queue.take(refreshed), accounts[0]!.instanceId);
        yield* router.notifyTurnCompleted(accounts[1]!.instanceId);
        assert.equal(yield* Queue.take(refreshed), accounts[1]!.instanceId);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("caps a reported cooldown at twenty-four hours", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const router = yield* ProviderPoolRouter.ProviderPoolRouter;
      yield* router.recordUsageLimit({
        instanceId: accounts[0]!.instanceId,
        resetAt: DateTime.formatIso(DateTime.makeUnsafe(now + 48 * 3600_000)),
      });
      assert.equal((yield* resolve).modelSelection.instanceId, accounts[1]!.instanceId);
      yield* TestClock.adjust("24 hours");
      assert.equal((yield* resolve).modelSelection.instanceId, accounts[0]!.instanceId);
    }).pipe(
      Effect.provide(
        routerLayer({
          providers: accounts.slice(0, 2),
          pool: { ...defaultPool, strategy: "fill_first" },
        }),
      ),
    ),
  );

  it.effect("keeps a concrete instance when its ID collides with a configured pool", () =>
    Effect.gen(function* () {
      const router = yield* ProviderPoolRouter.ProviderPoolRouter;
      const concrete = { instanceId: ProviderInstanceId.make(poolId), model };
      assert.deepEqual(yield* router.resolveSelection({ modelSelection: concrete }), {
        modelSelection: concrete,
      });
    }).pipe(Effect.provide(routerLayer({ providers: [provider(poolId)] }))),
  );

  it("projects virtual pools and prevents collisions with concrete instances", () => {
    assert.equal(
      ProviderPoolRouter.withVirtualPoolProviders(accounts, {
        providerPools: { [poolId]: defaultPool },
      }).at(-1)?.isPool,
      true,
    );
    assert.equal(
      ProviderPoolRouter.withVirtualPoolProviders([provider(poolId)], {
        providerPools: { [poolId]: defaultPool },
      }).length,
      1,
    );
    assert.equal(
      ProviderPoolRouter.withVirtualPoolProviders(accounts, {
        providerPools: { [poolId]: { ...defaultPool, enabled: false } },
      }).length,
      accounts.length,
    );
  });
});

it.effect(
  "ProviderPoolFailoverWorker dispatches one continuation for a failed usage-limit run",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const timestamp = yield* DateTime.now;
      const runId = RunId.make("limited-run");
      const nodeId = NodeId.make("root-node");
      const failedSelection: ModelSelection = { instanceId: accounts[0]!.instanceId, model };
      const run = {
        id: runId,
        threadId,
        rootNodeId: nodeId,
        providerInstanceId: accounts[0]!.instanceId,
        modelSelection: failedSelection,
        status: "failed" as const,
        ordinal: 1,
        requestedAt: timestamp,
        startedAt: timestamp,
        completedAt: timestamp,
      };
      const item = {
        id: "limit-item",
        runId,
        nodeId,
        type: "error" as const,
        status: "failed" as const,
        updatedAt: timestamp,
        failure: {
          class: "usage_limit" as const,
          message: "Limit reached",
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(now + 3600_000)),
        },
      };
      const thread = {
        id: threadId,
        projectId: ProjectId.make("project-pool"),
        originPoolId: poolId,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
      };
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const commands = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
      const reads = yield* Queue.unbounded<void>();
      const realRouter = routerLayer();
      const layer = ProviderPoolFailoverWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            realRouter,
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadRecords: () =>
                Queue.offer(reads, undefined).pipe(
                  Effect.as({
                    thread,
                    runs: [run],
                    turnItems: [item],
                    runtimeRequests: [],
                  } as never),
                ),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Queue.offer(commands, command).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        yield* Queue.offer(events, { type: "run.updated", threadId, payload: run } as never);
        const command = yield* Queue.take(commands);
        assert.equal(command.type, "message.dispatch");
        if (command.type !== "message.dispatch") return;
        assert.equal(command.usageLimitContinuationOfRunId, runId);
        assert.equal(command.modelSelection?.instanceId, accounts[1]!.instanceId);
        assert.equal(command.text, "Continue where you left off.");
        yield* Queue.take(reads);
        yield* Queue.offer(events, { type: "turn-item.updated", threadId, payload: item } as never);
        yield* Queue.take(reads);
        yield* Effect.yieldNow;
        assert.equal(yield* Queue.size(commands), 0);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("Orchestrator preserves pool origin and immediately switches a snoozed limited run", () =>
  Effect.gen(function* () {
    const providers = accounts
      .slice(0, 2)
      .map((account) => ({ ...account, driver: ProviderDriverKind.make("codex") }));
    const adapters = Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      getMetadata: (instanceId) =>
        Effect.succeed({
          driver: ProviderDriverKind.make("codex"),
          continuationKey: instanceId,
          enabled: true,
          capabilities: CodexProviderCapabilitiesV2,
        }),
      list: () => Effect.succeed(providers.map((provider) => provider.instanceId)),
      get: (instanceId) =>
        Effect.succeed({
          instanceId,
          driver: ProviderDriverKind.make("codex"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        } as never),
    });
    const layer = ProviderReplayHarness.layerWithRegistry(
      { name: "provider-pool-immediate-failover" },
      adapters,
      { runEffectWorker: false },
    ).pipe(Layer.provide(routerLayer({ providers })));
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const modelSelection: ModelSelection = { instanceId: providers[0]!.instanceId, model };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("pool-integration-create"),
        threadId,
        projectId: ProjectId.make("pool-integration-project"),
        title: "Pool failover",
        modelSelection,
        originPoolId: poolId,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
        initialMessage: {
          messageId: MessageId.make("pool-integration-message"),
          text: "Start work",
          attachments: [],
        },
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projection.thread.originPoolId, poolId);
      const run = projection.runs[0]!;
      const timestamp = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(timestamp, { hours: 1 }));
      yield* events.write({
        events: [
          {
            id: EventId.make("pool-integration-failed"),
            type: "run.updated",
            threadId,
            occurredAt: timestamp,
            payload: { ...run, status: "failed", completedAt: timestamp },
          },
          {
            id: EventId.make("pool-integration-limit"),
            type: "turn-item.updated",
            threadId,
            occurredAt: timestamp,
            payload: {
              id: TurnItemId.make("pool-integration-limit"),
              type: "error",
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Usage limit",
              startedAt: timestamp,
              completedAt: timestamp,
              updatedAt: timestamp,
              failure: {
                class: "usage_limit",
                message: "Limit reached",
                code: null,
                retryable: null,
                resetAt,
              },
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("pool-integration-snooze"),
        threadId,
        limitRecovery: { runId: run.id, resetAt, autoResume: false, snooze: true },
      });
      const identity = `pool-failover:${threadId}:${run.id}:${providers[1]!.instanceId}`;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(identity),
        messageId: MessageId.make(identity),
        threadId,
        modelSelection: { ...modelSelection, instanceId: providers[1]!.instanceId },
        usageLimitContinuationOfRunId: run.id,
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      });
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(after.runs, 2);
      assert.equal(after.runs[1]?.providerInstanceId, providers[1]!.instanceId);
      assert.equal(after.runs[1]?.usageLimitContinuationOfRunId, run.id);
      assert.equal(after.thread.originPoolId, poolId);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("Orchestrator keeps pool origin when a follow-up resends the thread's account", () =>
  Effect.gen(function* () {
    const providers = accounts
      .slice(0, 2)
      .map((account) => ({ ...account, driver: ProviderDriverKind.make("codex") }));
    const adapters = Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      getMetadata: (instanceId) =>
        Effect.succeed({
          driver: ProviderDriverKind.make("codex"),
          continuationKey: instanceId,
          enabled: true,
          capabilities: CodexProviderCapabilitiesV2,
        }),
      list: () => Effect.succeed(providers.map((provider) => provider.instanceId)),
      get: (instanceId) =>
        Effect.succeed({
          instanceId,
          driver: ProviderDriverKind.make("codex"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        } as never),
    });
    const layer = ProviderReplayHarness.layerWithRegistry(
      { name: "provider-pool-follow-up-origin" },
      adapters,
      { runEffectWorker: false },
    ).pipe(Layer.provide(routerLayer({ providers })));
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const current: ModelSelection = { instanceId: providers[0]!.instanceId, model };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("pool-follow-up-create"),
        threadId,
        projectId: ProjectId.make("pool-follow-up-project"),
        title: "Pool follow-up",
        modelSelection: current,
        originPoolId: poolId,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "mobile",
      });
      const followUp = (id: string, modelSelection: ModelSelection) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          threadId,
          modelSelection,
          text: "Keep going",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "mobile",
        });
      // Clients resend the thread's current account with every message; that is not a pin.
      yield* followUp("pool-follow-up-same", current);
      assert.equal((yield* orchestrator.getThreadProjection(threadId)).thread.originPoolId, poolId);
      yield* followUp("pool-follow-up-pin", { ...current, instanceId: providers[1]!.instanceId });
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.originPoolId);
    }).pipe(Effect.provide(layer));
  }),
);

describe("withVirtualPoolSettings (mobile compatibility shim)", () => {
  it("projects enabled virtual pools into client-facing providerInstances without mutating source settings", () => {
    const disabledPoolId = ProviderPoolId.make("disabled_pool");
    const baseSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerPools: {
        [poolId]: {
          displayName: "Antigravity (Auto)",
          accentColor: "#3b82f6",
          enabled: true,
          members: [{ instanceId: ProviderInstanceId.make("acct1") }],
        },
        [disabledPoolId]: {
          displayName: "Paused Pool",
          enabled: false,
          members: [{ instanceId: ProviderInstanceId.make("acct1") }],
        },
      },
    };
    const concrete = [provider("acct1")];
    const projected = ProviderPoolRouter.withVirtualPoolSettings(baseSettings, concrete);
    const poolInstanceId = ProviderInstanceId.make(poolId);
    const disabledInstanceId = ProviderInstanceId.make(disabledPoolId);

    assert.isUndefined(baseSettings.providerInstances[poolInstanceId]);
    assert.deepEqual(projected.providerInstances[poolInstanceId], {
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity (Auto)",
      accentColor: "#3b82f6",
      enabled: true,
    });
    assert.isUndefined(projected.providerInstances[disabledInstanceId]);
    assert.isTrue(
      resolveProjectProviderInstanceEnabled(projected, ProjectId.make("proj-1"), poolInstanceId),
    );
    assert.isFalse(
      resolveProjectProviderInstanceEnabled(
        projected,
        ProjectId.make("proj-1"),
        disabledInstanceId,
      ),
    );
  });
});

describe("delegationPoolSelection", () => {
  const id = ProviderInstanceId.make;
  const pool = (instanceId: string, driver: string, slug: string) =>
    ({
      ...provider(instanceId),
      isPool: true,
      driver: ProviderDriverKind.make(driver),
      models: [{ slug, name: slug, isCustom: false, capabilities: null }],
    }) as ServerProvider;
  const agPool = pool("ag-auto", "antigravity", "gemini-pro");
  const claudePool = pool("claude-auto", "claudeAgent", "claude-opus");
  const base = {
    parentSelection: { instanceId: id("claude-2"), model: "claude-opus" },
    parentDriver: ProviderDriverKind.make("claudeAgent"),
    parentOriginPoolId: ProviderPoolId.make("claude-auto"),
    usablePools: [claudePool, agPool],
  };

  it("routes driver-only and untargeted children through pools", () => {
    const select = ProviderPoolRouter.delegationPoolSelection;
    assert.deepStrictEqual(
      select({ ...base, target: { driverKind: ProviderDriverKind.make("antigravity") } }),
      { instanceId: id("ag-auto"), model: "gemini-pro" },
    );
    assert.deepStrictEqual(select({ ...base, target: undefined }), {
      instanceId: id("claude-auto"),
      model: "claude-opus",
    });
    assert.deepStrictEqual(
      select({ ...base, target: { driverKind: ProviderDriverKind.make("claudeAgent") } }),
      { instanceId: id("claude-auto"), model: "claude-opus" },
    );
    assert.deepStrictEqual(
      select({ ...base, target: { providerInstanceId: id("ag-auto"), model: "gemini-flash" } }),
      { instanceId: id("ag-auto"), model: "gemini-flash" },
    );
  });

  it("keeps pinned accounts and skips threads with no usable pool", () => {
    const select = ProviderPoolRouter.delegationPoolSelection;
    assert.deepStrictEqual(select({ ...base, target: { providerInstanceId: id("ag-3") } }), {
      instanceId: id("ag-3"),
      model: "claude-opus",
    });
    assert.strictEqual(select({ ...base, parentOriginPoolId: null, target: undefined }), undefined);
    assert.strictEqual(
      select({
        ...base,
        usablePools: [claudePool],
        target: { driverKind: ProviderDriverKind.make("antigravity") },
      }),
      undefined,
    );
  });
});
