// oxlint-disable t3code/no-mock-soup-in-tests -- Fork unit tests stub orchestration and provider services to exercise PoolCoordinator in isolation
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { POOL_DRIVER_KIND } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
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
  it.effect(
    "launches a continuation thread for immediate failover and reset-time pool recovery",
    () =>
      Effect.gen(function* () {
        const poolInstanceId = ProviderInstanceId.make("pool_main");
        const albertId = ProviderInstanceId.make("ag_albert");
        const laId = ProviderInstanceId.make("ag_la");
        const sourceThreadId = ThreadId.make("thread-source-1");
        const projectId = ProjectId.make("project-1");

        const sourceThread = {
          id: sourceThreadId,
          projectId,
          title: "Ship Pool Provider",
          providerInstanceId: poolInstanceId,
          modelSelection: {
            instanceId: poolInstanceId,
            model: "gemini-4-neon",
            options: { effort: "high" },
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          worktreePath: "/tmp/wt-pool",
          branch: "feat/pool",
        } as unknown as OrchestrationV2AppThread;

        const launched = yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();
        const disarmed = yield* Queue.unbounded<ThreadId>();

        const poolRegistryLayer = PoolRuntimeRegistry.layerMemory;
        const testLayer = Layer.mergeAll(
          poolRegistryLayer,
          PoolCoordinator.layerLimitRecovery.pipe(
            Layer.provide(
              Layer.mergeAll(
                poolRegistryLayer,
                IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThread: () => Effect.succeed(sourceThread),
                }),
                Layer.mock(Orchestrator.OrchestratorV2)({
                  autoArmLimitRecovery: (input) =>
                    Queue.offer(disarmed, input.threadId).pipe(Effect.as({} as never)),
                }),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: (input) => Queue.offer(launched, input).pipe(Effect.as({} as never)),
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

          yield* poolRegistry.publishSnapshots([
            makeMemberSnapshot(albertId, "Albert", 80),
            makeMemberSnapshot(laId, "LA", 10),
          ]);

          // 1. Immediate failover queue launches a new thread bound to LA with exact continuation prompt.
          yield* poolRegistry.enqueueFailover({
            sourceThreadId,
            poolInstanceId,
            targetMemberInstanceId: laId,
            failedMemberLabel: "Albert",
            targetMemberLabel: "LA",
            runOrdinal: 1,
            chainDepth: 1,
          });
          const failoverLaunch = yield* Queue.take(launched);
          expect(failoverLaunch.initialMessage?.text).toBe(`Continue thread id ${sourceThreadId}`);
          expect(failoverLaunch.modelSelection).toEqual(sourceThread.modelSelection);
          expect(failoverLaunch.workspaceStrategy).toEqual({
            type: "existing_worktree",
            worktreePath: "/tmp/wt-pool",
            branch: "feat/pool",
          });
          const failoverThreadId = failoverLaunch.threadId;
          expect(failoverThreadId).toBeDefined();
          const binding = yield* poolRegistry.getThreadBinding(failoverThreadId!);
          expect(binding?.memberInstanceId).toBe(laId);
          expect(yield* poolRegistry.getFailoverDepth(failoverThreadId!)).toBe(1);

          // 2. Reset-time recovery opens a new thread on the least-limited member and disarms the source thread.
          const handled = yield* recovery.tryRecoverPoolThread({
            threadId: sourceThreadId,
            runId: RunId.make("run-1"),
            resetAt: "2099-01-01T02:00:00.000Z",
          });
          expect(handled).toBe(true);

          const recoveryLaunch = yield* Queue.take(launched);
          expect(recoveryLaunch.initialMessage?.text).toBe(`Continue thread id ${sourceThreadId}`);
          expect(recoveryLaunch.threadId).toBeDefined();
          const recoveryBinding = yield* poolRegistry.getThreadBinding(recoveryLaunch.threadId!);
          expect(recoveryBinding?.memberInstanceId).toBe(laId);
          expect(yield* Queue.take(disarmed)).toBe(sourceThreadId);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect("classifies subagent threads and declines top-level limit recovery for them", () =>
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
      const launched = yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();

      const poolRegistryLayer = PoolRuntimeRegistry.layerMemory;
      const testLayer = Layer.mergeAll(
        poolRegistryLayer,
        PoolCoordinator.layerLimitRecovery.pipe(
          Layer.provide(
            Layer.mergeAll(
              poolRegistryLayer,
              IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: (id) => Effect.succeed(threads.get(id)!),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                autoArmLimitRecovery: () => Effect.succeed({} as never),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (input) => Queue.offer(launched, input).pipe(Effect.as({} as never)),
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
        const recovery = yield* PoolCoordinator.PoolLimitRecovery;

        expect(yield* poolRegistry.isSubagentThread(subagentThreadId)).toBe(true);
        expect(yield* poolRegistry.isSubagentThread(rootThreadId)).toBe(false);

        const handled = yield* recovery.tryRecoverPoolThread({
          threadId: subagentThreadId,
          runId: RunId.make("run-sub-1"),
          resetAt: "2099-01-01T02:00:00.000Z",
        });
        expect(handled).toBe(false);
        expect(yield* Queue.size(launched)).toBe(0);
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

  it.effect(
    "awaits beforeLaunch before starting a failover continuation and skips unhealthy members during reset recovery",
    () =>
      Effect.gen(function* () {
        const poolInstanceId = ProviderInstanceId.make("pool_main");
        const brokenId = ProviderInstanceId.make("ag_broken");
        const laId = ProviderInstanceId.make("ag_la");
        const sourceThreadId = ThreadId.make("thread-source-ordered");
        const projectId = ProjectId.make("project-1");

        const sourceThread = {
          id: sourceThreadId,
          projectId,
          title: "Hillclimb",
          providerInstanceId: poolInstanceId,
          modelSelection: { instanceId: poolInstanceId, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: "default",
          worktreePath: null,
          branch: "main",
        } as unknown as OrchestrationV2AppThread;

        const order: Array<string> = [];
        const launched = yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();

        const poolRegistryLayer = PoolRuntimeRegistry.layerMemory;
        const testLayer = Layer.mergeAll(
          poolRegistryLayer,
          PoolCoordinator.layerLimitRecovery.pipe(
            Layer.provide(
              Layer.mergeAll(
                poolRegistryLayer,
                IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThread: () => Effect.succeed(sourceThread),
                }),
                Layer.mock(Orchestrator.OrchestratorV2)({
                  autoArmLimitRecovery: () => Effect.succeed({} as never),
                }),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: (input) =>
                    Effect.sync(() => {
                      order.push("launch");
                    }).pipe(Effect.andThen(Queue.offer(launched, input)), Effect.as({} as never)),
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
                          memberInstanceIds: [brokenId, laId],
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

          yield* poolRegistry.publishSnapshots([
            makeMemberSnapshot(brokenId, "musematten", 0),
            makeMemberSnapshot(laId, "LA", 30),
          ]);
          yield* poolRegistry.recordUnhealthyMember({
            memberInstanceId: brokenId,
            untilMs: Date.parse("2099-01-01T00:00:00.000Z"),
          });

          yield* poolRegistry.enqueueFailover({
            sourceThreadId,
            poolInstanceId,
            targetMemberInstanceId: laId,
            failedMemberLabel: "musematten",
            targetMemberLabel: "LA",
            runOrdinal: 1,
            chainDepth: 1,
            beforeLaunch: Effect.sync(() => {
              order.push("stop-source");
            }),
          });
          yield* Queue.take(launched);
          expect(order).toEqual(["stop-source", "launch"]);

          const handled = yield* recovery.tryRecoverPoolThread({
            threadId: sourceThreadId,
            runId: RunId.make("run-1"),
            resetAt: "2099-01-01T02:00:00.000Z",
          });
          expect(handled).toBe(true);
          const recoveryLaunch = yield* Queue.take(launched);
          const binding = yield* poolRegistry.getThreadBinding(recoveryLaunch.threadId!);
          expect(binding?.memberInstanceId).toBe(laId);
        }).pipe(Effect.provide(testLayer));
      }),
  );
});
