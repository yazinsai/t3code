import { CommandId, MessageId, type RunId } from "@t3tools/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderPoolRouter from "./ProviderPoolRouter.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const router = yield* ProviderPoolRouter.ProviderPoolRouter;
    const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const processed = new Set<RunId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        Effect.gen(function* () {
          if (event.type === "run.updated" && event.payload.status === "completed") {
            yield* router.notifyTurnCompleted(event.payload.providerInstanceId);
            return;
          }
          if (
            !(event.type === "run.updated" && event.payload.status === "failed") &&
            !(
              event.type === "turn-item.updated" &&
              event.payload.type === "error" &&
              event.payload.status === "failed" &&
              event.payload.failure?.class === "usage_limit"
            )
          )
            return;
          const { thread, runs, turnItems, runtimeRequests } = yield* projections.getThreadRecords(
            event.threadId,
            ["runs", "turnItems", "runtimeRequests"],
          );
          const run = latestExecutedRun(runs);
          const failure = latestRootProviderFailure(run, turnItems);
          if (
            thread.archivedAt !== null ||
            thread.deletedAt !== null ||
            thread.settledOverride === "settled" ||
            runtimeRequests.some((request) => request.status === "pending") ||
            run?.status !== "failed" ||
            failure?.class !== "usage_limit"
          )
            return;
          const driver = Option.isSome(registry)
            ? (yield* registry.value.getProviders).find(
                (provider) => provider.instanceId === run.providerInstanceId,
              )?.driver
            : undefined;
          yield* router.recordUsageLimit({
            instanceId: run.providerInstanceId,
            driver,
            model: run.modelSelection.model,
            resetAt: failure.resetAt,
          });
          if (thread.originPoolId == null || processed.has(run.id)) return;
          processed.add(run.id);
          const next = yield* router.planFailover({
            threadId: thread.id,
            originPoolId: thread.originPoolId,
            failedInstanceId: run.providerInstanceId,
            failedModelSelection: run.modelSelection,
            projectId: thread.projectId,
            resetAt: failure.resetAt,
          });
          if (next === null) return;
          const identity = `pool-failover:${thread.id}:${run.id}:${next.nextModelSelection.instanceId}`;
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(identity),
            messageId: MessageId.make(identity),
            threadId: thread.id,
            modelSelection: next.nextModelSelection,
            usageLimitContinuationOfRunId: run.id,
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* Effect.logInfo("orchestration-v2.pool-failover.dispatched", {
            threadId: thread.id,
            runId: run.id,
            poolId: next.poolId,
            instanceId: next.nextModelSelection.instanceId,
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.pool-failover.failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ),
    );
  }),
);
