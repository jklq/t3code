// oxlint-disable t3code/no-mock-soup-in-tests -- Fork unit tests stub orchestration and provider services to exercise PoolCoordinator in isolation
import { it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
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
import * as PoolCoordinator from "./PoolCoordinator.ts";
import * as PoolRuntimeRegistry from "./PoolRuntimeRegistry.ts";

describe("PoolCoordinator", () => {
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

  it.effect("queues a failed turn's continuation with the reports only that turn received", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-source");
      const runId = RunId.make("run-wake");
      const wake = {
        role: "user",
        text: "Delegated task finished: FOUND_A",
        attachments: [],
        delegatedCompletion: { parentRunId: RunId.make("run-0"), generation: 1, taskIds: [] },
      } as unknown as OrchestrationV2ConversationMessage;
      const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
      const layerRegistry = PoolRuntimeRegistry.layerMemory;
      yield* Effect.gen(function* () {
        const registry = yield* PoolRuntimeRegistry.PoolRuntimeRegistry;
        expect(yield* registry.continueThread(threadId, runId)).toBe(true);
        expect(yield* Queue.take(dispatched)).toMatchObject({
          type: "message.dispatch",
          threadId,
          text: "Continue where you left off.\n\nDelegated task finished: FOUND_A",
          dispatchMode: { type: "queue_after_active" },
        });
      }).pipe(
        Effect.provide(
          PoolCoordinator.layerContinuation.pipe(
            Layer.provideMerge(layerRegistry),
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadRecords: () => Effect.succeed({ messages: [wake] } as never),
                }),
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
                }),
              ),
            ),
          ),
        ),
      );
    }),
  );
});
