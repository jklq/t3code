// oxlint-disable t3code/no-mock-soup-in-tests -- Fork unit tests stub orchestration and provider services to exercise PoolCoordinator in isolation
import { it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { POOL_DRIVER_KIND } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PoolCoordinator from "./PoolCoordinator.ts";
import * as PoolRuntimeRegistry from "./PoolRuntimeRegistry.ts";

function makeMemberSnapshot(
  id: string,
  displayName: string,
  usedPercent: number,
  resetsAt?: string,
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("antigravity"),
    displayName,
    enabled: true,
    installed: true,
    version: "1.5.0",
    status: "ready",
    auth: { status: "authenticated", email: `${id}@example.com` },
    checkedAt: "2026-11-24T01:00:00.000Z",
    models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-11-24T01:00:00.000Z",
      windows: [
        {
          id: "gemini-5h",
          label: "Gemini · 5-hour",
          kind: "session",
          usedPercent,
          windowDurationMins: 300,
          ...(resetsAt ? { resetsAt } : {}),
        },
      ],
    },
  };
}

describe("PoolCoordinator", () => {
  it.effect("classifies subagent threads", () =>
    Effect.gen(function* () {
      const poolInstanceId = ProviderInstanceId.make("pool_main");
      const albertId = ProviderInstanceId.make("ag_albert");
      const subagentThreadId = ThreadId.make("thread-subagent-child");
      const rootThreadId = ThreadId.make("thread-root-parent");
      const projectId = ProjectId.make("project-1");

      const makeThread = (
        id: ThreadId,
        relationshipToParent: "subagent" | null,
      ): OrchestrationV2AppThread =>
        ({
          id,
          projectId,
          title: "Subagent work",
          providerInstanceId: poolInstanceId,
          modelSelection: {
            instanceId: poolInstanceId,
            model: "gemini-4-neon",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          worktreePath: null,
          branch: null,
          lineage: {
            parentThreadId: relationshipToParent ? rootThreadId : null,
            relationshipToParent,
            rootThreadId,
          },
        }) as unknown as OrchestrationV2AppThread;

      const threads = new Map<ThreadId, OrchestrationV2AppThread>([
        [subagentThreadId, makeThread(subagentThreadId, "subagent")],
        [rootThreadId, makeThread(rootThreadId, null)],
      ]);

      const poolRegistryLayer = PoolRuntimeRegistry.layerMemory;
      const testLayer = Layer.mergeAll(
        poolRegistryLayer,
        PoolCoordinator.layerLimitRecovery.pipe(
          Layer.provide(
            Layer.mergeAll(
              poolRegistryLayer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: (id) => Effect.succeed(threads.get(id)!),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({}),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  providerInstances: {
                    [poolInstanceId]: {
                      driver: POOL_DRIVER_KIND,
                      displayName: "Pool",
                      enabled: true,
                      config: {
                        memberDriver: "antigravity",
                        memberInstanceIds: [albertId],
                      },
                    },
                  },
                } as never),
              }),
            ),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const poolRegistry = yield* PoolRuntimeRegistry.PoolRuntimeRegistry;

        expect(yield* poolRegistry.isSubagentThread(subagentThreadId)).toBe(true);
        expect(yield* poolRegistry.isSubagentThread(rootThreadId)).toBe(false);
      }).pipe(Effect.provide(testLayer));
    }),
  );

  it.effect(
    "repairs persisted pool provider threads whose nativeThreadRef.driver still names antigravity",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const insertRow = (input: {
          readonly id: string;
          readonly driver: string;
          readonly instanceId: string;
          readonly nativeRefDriver: string | null;
        }) =>
          sql`
            INSERT INTO orchestration_v2_projection_provider_threads (
              provider_thread_id,
              thread_id,
              owner_node_id,
              provider,
              provider_session_id,
              status,
              first_run_ordinal,
              last_run_ordinal,
              updated_at,
              payload_json,
              driver,
              provider_instance_id
            ) VALUES (
              ${input.id},
              ${`thread-${input.id}`},
              NULL,
              ${input.driver},
              ${`session-${input.id}`},
              'idle',
              1,
              1,
              '2026-12-07T00:00:00.000Z',
              ${JSON.stringify({
                id: input.id,
                driver: input.driver,
                providerInstanceId: input.instanceId,
                nativeThreadRef:
                  input.nativeRefDriver === null
                    ? null
                    : {
                        driver: input.nativeRefDriver,
                        nativeId: `native-${input.id}`,
                        strength: "strong",
                      },
              })},
              ${input.driver},
              ${input.instanceId}
            )
          `;

        yield* insertRow({
          id: "pt-pool-legacy",
          driver: "pool",
          instanceId: "pool",
          nativeRefDriver: "antigravity",
        });
        yield* insertRow({
          id: "pt-pool-null",
          driver: "pool",
          instanceId: "pool",
          nativeRefDriver: null,
        });
        yield* insertRow({
          id: "pt-ag-regular",
          driver: "antigravity",
          instanceId: "antigravity_1",
          nativeRefDriver: "antigravity",
        });

        const bridgeLayer = PoolCoordinator.layerBridge.pipe(
          Layer.provide(
            Layer.mergeAll(
              PoolRuntimeRegistry.layerMemory,
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                getInstance: () => Effect.undefined,
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([]),
                streamChanges: Stream.empty,
                refreshInstance: () => Effect.succeed([]),
              }),
            ),
          ),
        );
        yield* Layer.build(bridgeLayer).pipe(Effect.scoped);

        const rows = yield* sql<{
          readonly provider_thread_id: string;
          readonly ref_driver: string | null;
        }>`
          SELECT
            provider_thread_id,
            json_extract(payload_json, '$.nativeThreadRef.driver') AS ref_driver
          FROM orchestration_v2_projection_provider_threads
          ORDER BY provider_thread_id
        `;

        expect(rows).toEqual([
          { provider_thread_id: "pt-ag-regular", ref_driver: "antigravity" },
          { provider_thread_id: "pt-pool-legacy", ref_driver: "pool" },
          { provider_thread_id: "pt-pool-null", ref_driver: null },
        ]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("continues a failed-over thread in place once its old session stopped", () =>
    Effect.gen(function* () {
      const poolInstanceId = ProviderInstanceId.make("pool_main");
      const laId = ProviderInstanceId.make("ag_la");
      const albertId = ProviderInstanceId.make("ag_albert");
      const threadId = ThreadId.make("thread-source");
      const runId = RunId.make("run-wake");
      const thread = {
        id: threadId,
        providerInstanceId: poolInstanceId,
        modelSelection: { instanceId: poolInstanceId, model: "gemini-4-neon" },
        archivedAt: null,
        deletedAt: null,
      } as unknown as OrchestrationV2AppThread;
      const wake = {
        role: "user",
        text: "Delegated task finished: FOUND_A",
        attachments: [],
        delegatedCompletion: { parentRunId: RunId.make("run-0"), generation: 1, taskIds: [] },
      } as unknown as OrchestrationV2ConversationMessage;

      const order: Array<string> = [];
      const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
      const poolRegistryLayer = PoolRuntimeRegistry.layerMemory;
      const testLayer = Layer.mergeAll(
        poolRegistryLayer,
        PoolCoordinator.layerLimitRecovery.pipe(
          Layer.provide(
            Layer.mergeAll(
              poolRegistryLayer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: () => Effect.succeed(thread),
                getThreadRecords: () => Effect.succeed({ thread, messages: [wake] } as never),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                dispatch: (command) =>
                  Effect.sync(() => order.push("continue")).pipe(
                    Effect.andThen(Queue.offer(dispatched, command)),
                    Effect.as({} as never),
                  ),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  providerInstances: {
                    [poolInstanceId]: {
                      driver: POOL_DRIVER_KIND,
                      displayName: "Pool",
                      enabled: true,
                      config: {
                        memberDriver: "antigravity",
                        memberInstanceIds: [albertId, laId],
                      },
                    },
                  },
                } as never),
              }),
            ),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const poolRegistry = yield* PoolRuntimeRegistry.PoolRuntimeRegistry;
        const recovery = yield* PoolCoordinator.PoolLimitRecovery;
        yield* poolRegistry.enqueueFailover({
          threadId,
          runId,
          sessionStopped: Effect.sync(() => {
            order.push("stopped");
          }),
        });
        const command = yield* Queue.take(dispatched);
        expect(order).toEqual(["stopped", "continue"]);
        expect(command).toMatchObject({
          type: "message.dispatch",
          threadId,
          text: "Continue where you left off.\n\nDelegated task finished: FOUND_A",
        });

        // At a quota reset the thread stays on its account, unless that one still cannot run it.
        yield* poolRegistry.publishSnapshots([
          makeMemberSnapshot(albertId, "Albert", 80),
          makeMemberSnapshot(laId, "LA", 10),
        ]);
        const bind = poolRegistry.setThreadBinding({
          threadId,
          poolInstanceId,
          memberInstanceId: albertId,
        });
        const bound = poolRegistry.getThreadBinding(threadId);
        yield* bind;
        yield* recovery.prepareResume(threadId);
        expect(yield* bound).toMatchObject({ memberInstanceId: albertId });
        yield* poolRegistry.recordUnhealthyMember({
          memberInstanceId: albertId,
          untilMs: Date.parse("2099-01-01T00:00:00.000Z"),
        });
        yield* recovery.prepareResume(threadId);
        expect(yield* bound).toMatchObject({
          memberInstanceId: laId,
          needsFreshNativeThread: true,
        });
      }).pipe(Effect.provide(testLayer));
    }),
  );
});
