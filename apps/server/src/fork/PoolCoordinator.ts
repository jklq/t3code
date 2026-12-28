import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { POOL_DRIVER_KIND } from "@t3tools/shared/usageLimits";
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
import * as PoolRuntimeRegistry from "./PoolRuntimeRegistry.ts";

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

/** Lets the pool queue a failed turn's continuation in the same thread. */
export const layerContinuation: Layer.Layer<
  never,
  never,
  ProjectionStore.ProjectionStoreV2 | Orchestrator.OrchestratorV2
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const poolRegistry = yield* Effect.serviceOption(PoolRuntimeRegistry.PoolRuntimeRegistry);
    if (Option.isNone(poolRegistry)) return;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* poolRegistry.value.attachContinuation((threadId, runId) =>
      Effect.gen(function* () {
        const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
          messageRunIds: [runId],
          messageRoles: ["user"],
        });
        yield* orchestrator.dispatch(failoverContinuation({ threadId, runId, messages }));
        return true;
      }).pipe(
        // The turn's end waits for this, so a stuck dispatch must not hold it.
        Effect.timeout("10 seconds"),
        Effect.catchCause((cause) =>
          Effect.logWarning("fork.pool.continue-failed", { threadId, cause }).pipe(
            Effect.as(false),
          ),
        ),
      ),
    );
  }),
);
