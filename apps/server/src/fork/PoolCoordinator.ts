import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { parsePoolConfig, POOL_DRIVER_KIND, selectPoolMember } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PoolRuntimeRegistry from "./PoolRuntimeRegistry.ts";

export class PoolLimitRecovery extends Context.Service<
  PoolLimitRecovery,
  {
    /**
     * Called before a thread resumes at its quota reset: keeps the thread on its account when that
     * account has quota again, and otherwise moves it to the best member. No-op for other threads.
     */
    readonly prepareResume: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/fork/PoolCoordinator/PoolLimitRecovery") {}

/**
 * Repairs legacy pool provider threads whose persisted `nativeThreadRef.driver` still names the
 * underlying member driver (e.g. "antigravity"), which ProviderSessionManager rejects as a
 * different provider integration when opening the session for a continuation turn.
 */
export const repairPoolProviderThreadRefs = Effect.fn(
  "PoolCoordinator.repairPoolProviderThreadRefs",
)(function* () {
  const maybeSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(maybeSql)) return;
  const sql = maybeSql.value;
  yield* sql`
      UPDATE orchestration_v2_projection_provider_threads
      SET payload_json = json_set(payload_json, '$.nativeThreadRef.driver', ${POOL_DRIVER_KIND})
      WHERE driver = ${POOL_DRIVER_KIND}
        AND CASE
          WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.nativeThreadRef.driver') IS NOT NULL
            AND json_extract(payload_json, '$.nativeThreadRef.driver') != ${POOL_DRIVER_KIND}
          ELSE 0
        END
    `.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) =>
      Effect.logWarning("fork.pool.repair-native-thread-ref-failed", { cause }),
    ),
  );
});

/** Bridges ProviderInstanceRegistry + ProviderRegistry into PoolRuntimeRegistry. */
export const layerBridge: Layer.Layer<
  never,
  never,
  | PoolRuntimeRegistry.PoolRuntimeRegistry
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ProviderRegistry.ProviderRegistry
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const poolRegistry = yield* PoolRuntimeRegistry.PoolRuntimeRegistry;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const providers = yield* ProviderRegistry.ProviderRegistry;

    yield* repairPoolProviderThreadRefs();

    yield* poolRegistry.attachHost({
      getInstance: (id) => instances.getInstance(id),
      refreshInstance: (id) => providers.refreshInstance(id).pipe(Effect.asVoid, Effect.ignore),
    });

    const initial = yield* providers.getProviders;
    yield* poolRegistry.publishSnapshots(initial);

    yield* forkParked(
      Stream.runForEach(providers.streamChanges, (snapshots) =>
        poolRegistry.publishSnapshots(snapshots),
      ),
    );
  }),
);

/**
 * Continues the turn an account could not finish. Finished subagents reach a turn as hidden
 * messages that a history handoff leaves out, so the turn's own ones travel with it.
 */
export const failoverContinuation = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
}): OrchestrationV2Command => ({
  type: "message.dispatch",
  commandId: CommandId.make(`pool-failover:${input.runId}`),
  messageId: MessageId.make(`pool-failover:${input.runId}`),
  threadId: input.threadId,
  text: [
    "Continue where you left off.",
    ...input.messages.flatMap(({ delegatedCompletion, notification, text }) =>
      delegatedCompletion === undefined && notification === undefined ? [] : [text],
    ),
  ].join("\n\n"),
  notification: {
    source: { kind: "system" },
    outcome: "updated",
    summary: "Continuing on another account",
  },
  attachments: input.messages.flatMap(({ attachments }) => attachments),
  dispatchMode: { type: "queue_after_active" },
  createdBy: "agent",
  creationSource: "server",
});

/** Continues threads in place after a pool failover and picks the account for reset-time resumes. */
export const layerLimitRecovery: Layer.Layer<
  PoolLimitRecovery,
  never,
  | ProjectionStore.ProjectionStoreV2
  | Orchestrator.OrchestratorV2
  | ServerSettings.ServerSettingsService
> = Layer.effect(
  PoolLimitRecovery,
  Effect.gen(function* () {
    const maybePoolRegistry = yield* Effect.serviceOption(PoolRuntimeRegistry.PoolRuntimeRegistry);
    if (Option.isNone(maybePoolRegistry)) {
      return PoolLimitRecovery.of({
        prepareResume: Effect.fn("PoolLimitRecovery.prepareResume")(() => Effect.void),
      });
    }
    const poolRegistry = maybePoolRegistry.value;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const settings = yield* ServerSettings.ServerSettingsService;

    yield* poolRegistry.attachSubagentClassifier((threadId) =>
      projections.getThread(threadId).pipe(
        Effect.map((thread) => thread.lineage?.relationshipToParent === "subagent"),
        Effect.orElseSucceed(() => false),
      ),
    );

    yield* forkParked(
      Effect.forever(
        Effect.gen(function* () {
          const { threadId, runId, sessionStopped } = yield* poolRegistry.takeFailover;
          yield* Effect.gen(function* () {
            yield* sessionStopped.pipe(Effect.timeoutOption("5 seconds"), Effect.ignoreCause);
            const thread = yield* projections.getThread(threadId);
            if (thread.archivedAt !== null || thread.deletedAt !== null) return;
            const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
              messageRunIds: [runId],
              messageRoles: ["user"],
            });
            yield* orchestrator.dispatch(failoverContinuation({ threadId, runId, messages }));
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("fork.pool.failover-continue-failed", { threadId, cause }),
            ),
          );
        }),
      ),
    );

    return PoolLimitRecovery.of({
      prepareResume: Effect.fn("PoolLimitRecovery.prepareResume")(function* (threadId) {
        const thread = yield* projections
          .getThread(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (thread === null || currentSettings === null) return;
        const poolInstanceId = thread.providerInstanceId;
        const instanceConfig = currentSettings.providerInstances[poolInstanceId];
        if (instanceConfig?.driver !== POOL_DRIVER_KIND) return;

        const { memberInstanceIds } = parsePoolConfig(instanceConfig.config);
        const nowMs = yield* Clock.currentTimeMillis;
        const snapshots = yield* poolRegistry.getSnapshots;
        const selectionInput = {
          model: thread.modelSelection.model,
          now: nowMs,
          cooldowns: yield* poolRegistry.getCooldowns(nowMs),
          unhealthyMemberIds: yield* poolRegistry.getUnhealthyMemberIds(nowMs),
          activeSessionCounts: yield* poolRegistry.getActiveSessionCounts,
        };
        const select = (ids: ReadonlyArray<ProviderInstanceId>) =>
          selectPoolMember({
            ...selectionInput,
            members: snapshots.filter((snapshot) => ids.includes(snapshot.instanceId)),
          });
        const boundMemberId = (yield* poolRegistry.getThreadBinding(threadId))?.memberInstanceId;
        if (boundMemberId !== undefined && memberInstanceIds.includes(boundMemberId)) {
          const bound = select([boundMemberId]);
          if (bound.selected !== null && !bound.allDepleted) return;
        }
        const target = select(memberInstanceIds).selected?.instanceId;
        if (target === undefined || target === boundMemberId) return;
        yield* poolRegistry.setThreadBinding({
          threadId,
          poolInstanceId,
          memberInstanceId: target,
          needsFreshNativeThread: true,
        });
      }),
    });
  }),
);
