import {
  NodeId,
  PositiveInt,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { POOL_DRIVER_KIND } from "@t3tools/shared/usageLimits";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import { PoolDriver } from "./PoolDriver.ts";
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
    models: [
      { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isCustom: false, capabilities: null },
    ],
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

function makeFakeMemberInstance(
  snapshot: ServerProvider,
  eventQueue: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>,
): {
  readonly instance: ProviderInstance;
  readonly openedModelSelections: Array<string>;
  readonly resumedThreads: Array<OrchestrationV2ProviderThread>;
} {
  const openedModelSelections: Array<string> = [];
  const resumedThreads: Array<OrchestrationV2ProviderThread> = [];
  const driver = snapshot.driver;
  const instanceId = snapshot.instanceId;
  const now = DateTime.makeUnsafe("2026-11-24T01:00:00.000Z");

  const providerSession: OrchestrationV2ProviderSession = {
    id: ProviderSessionId.make("sess-1"),
    driver,
    providerInstanceId: instanceId,
    status: "ready",
    cwd: "/tmp",
    model: "gemini-4-neon",
    capabilities: AcpProviderCapabilities,
    extensionStatuses: [],
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };

  const makeThread = (threadId: ThreadId): OrchestrationV2ProviderThread => ({
    id: ProviderThreadId.make("pt-1"),
    driver,
    providerInstanceId: instanceId,
    providerSessionId: providerSession.id,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver,
      nativeId: `native-${threadId}`,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: null,
    nativeMetadata: null,
    goal: null,
    createdAt: now,
    updatedAt: now,
  });

  const orchestrationAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(AcpProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) => {
      openedModelSelections.push(
        `${input.modelSelection.instanceId}:${input.modelSelection.model}`,
      );
      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId,
        driver,
        providerSessionId: input.providerSessionId,
        providerSession: { ...providerSession, id: input.providerSessionId },
        events: Stream.fromQueue(eventQueue),
        ensureThread: (ensureInput) => Effect.succeed(makeThread(ensureInput.threadId)),
        resumeThread: (resumeInput) => {
          resumedThreads.push(resumeInput.providerThread);
          return Effect.succeed(resumeInput.providerThread);
        },
        startTurn: () => Effect.void,
        steerTurn: () => Effect.void,
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.void,
        readThreadSnapshot: (readInput) =>
          Effect.succeed({
            providerThread: readInput.providerThread,
            messages: [],
            runtimeRequests: [],
          }),
        rollbackThread: (rollbackInput) =>
          Effect.succeed({
            providerThread: rollbackInput.providerThread,
            messages: [],
            runtimeRequests: [],
          }),
        forkThread: (forkInput) => Effect.succeed(forkInput.sourceProviderThread),
      };
      return Effect.succeed(runtime);
    },
  };

  const instance: ProviderInstance = {
    instanceId,
    driverKind: driver,
    continuationIdentity: {
      driverKind: driver,
      continuationKey: `${driver}:instance:${instanceId}`,
    },
    displayName: snapshot.displayName,
    accentColor: snapshot.accentColor,
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({ provider: driver, packageName: null }),
        ),
      getSnapshot: Effect.succeed(snapshot),
      refresh: Effect.succeed(snapshot),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter,
    textGeneration: {
      generateTranscriptionPostProcessing: () => Effect.die("unused"),
      generateCommitMessage: () => Effect.die("unused"),
      generatePrContent: () => Effect.die("unused"),
      generateBranchName: () => Effect.die("unused"),
      generateThreadTitle: () => Effect.die("unused"),
      generateReviewGuide: () => Effect.die("unused"),
    },
  };

  return { instance, openedModelSelections, resumedThreads };
}

describe("PoolDriver", () => {
  it.effect(
    "picks the least-limited member, stamps nativeMetadata, and fails over automatically when another member is available",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const poolRegistry = yield* PoolRuntimeRegistry.PoolRuntimeRegistry;
          const albertSnapshot = makeMemberSnapshot("ag_albert", "Albert", 70);
          const laSnapshot = makeMemberSnapshot("ag_la", "LA", 10);

          const albertEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const laEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const albert = makeFakeMemberInstance(albertSnapshot, albertEvents);
          const la = makeFakeMemberInstance(laSnapshot, laEvents);

          const byId = new Map<ProviderInstanceId, ProviderInstance>([
            [albertSnapshot.instanceId, albert.instance],
            [laSnapshot.instanceId, la.instance],
          ]);

          yield* poolRegistry.attachHost({
            getInstance: (id) => Effect.succeed(byId.get(id)),
            refreshInstance: () => Effect.void,
          });
          yield* poolRegistry.publishSnapshots([albertSnapshot, laSnapshot]);

          const pool = yield* PoolDriver.create({
            instanceId: ProviderInstanceId.make("pool_main"),
            displayName: "Pool",
            accentColor: undefined,
            environment: [],
            enabled: true,
            config: {
              memberDriver: "antigravity",
              memberInstanceIds: [albertSnapshot.instanceId, laSnapshot.instanceId],
            },
          });

          const snap = yield* pool.snapshot.getSnapshot;
          expect(snap.driver).toBe(POOL_DRIVER_KIND);
          expect(snap.status).toBe("ready");
          expect(snap.usageLimits).toBeUndefined();
          expect(snap.models.map((m) => m.slug)).toEqual(["gemini-4-neon", "claude-sonnet-4-6"]);

          const threadId = ThreadId.make("thread-1");
          const session = yield* pool.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-1"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("pool_main"),
              model: "gemini-4-neon",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp",
            },
          });

          // LA had 10% used vs Albert's 70%, so LA is chosen and receives its own instanceId.
          expect(la.openedModelSelections).toEqual(["ag_la:gemini-4-neon"]);
          expect(albert.openedModelSelections).toEqual([]);

          const ensured = yield* session.ensureThread({
            threadId,
            modelSelection: {
              instanceId: ProviderInstanceId.make("pool_main"),
              model: "gemini-4-neon",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp",
            },
          });
          expect(ensured.driver).toBe(POOL_DRIVER_KIND);
          expect(ensured.providerInstanceId).toBe(ProviderInstanceId.make("pool_main"));
          expect(ensured.nativeThreadRef).toEqual({
            driver: POOL_DRIVER_KIND,
            nativeId: `native-${threadId}`,
            strength: "strong",
          });
          expect(ensured.nativeMetadata?.modelSelection?.instanceId).toBe(laSnapshot.instanceId);

          // Continuing the thread translates nativeThreadRef.driver back to the member driver
          // on the way in and back to pool on the way out, matching ProviderSessionManager's
          // expectedDriver check.
          const resumed = yield* session.resumeThread({
            providerThread: ensured,
            modelSelection: {
              instanceId: ProviderInstanceId.make("pool_main"),
              model: "gemini-4-neon",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp",
            },
          });
          expect(la.resumedThreads[0]?.driver).toBe(laSnapshot.driver);
          expect(la.resumedThreads[0]?.nativeThreadRef?.driver).toBe(laSnapshot.driver);
          expect(resumed.driver).toBe(POOL_DRIVER_KIND);
          expect(resumed.nativeThreadRef?.driver).toBe(POOL_DRIVER_KIND);

          // Emitted provider_thread.updated events also rewrite nativeThreadRef.driver to pool.
          yield* Queue.offer(laEvents, {
            type: "provider_thread.updated",
            driver: laSnapshot.driver,
            providerThread: {
              ...ensured,
              driver: laSnapshot.driver,
              providerInstanceId: laSnapshot.instanceId,
              nativeThreadRef: {
                driver: laSnapshot.driver,
                nativeId: `native-${threadId}`,
                strength: "strong",
              },
            },
          });
          const threadUpdated = yield* session.events.pipe(Stream.take(1), Stream.runCollect);
          expect(threadUpdated[0]?.type).toBe("provider_thread.updated");
          if (threadUpdated[0]?.type === "provider_thread.updated") {
            expect(threadUpdated[0].providerThread.driver).toBe(POOL_DRIVER_KIND);
            expect(threadUpdated[0].providerThread.nativeThreadRef?.driver).toBe(POOL_DRIVER_KIND);
          }

          // Simulate LA hitting usage_limit while Albert is still available.
          yield* Queue.offer(laEvents, {
            type: "turn.terminal",
            driver: ProviderDriverKind.make("antigravity"),
            providerThreadId: ProviderThreadId.make("pt-1"),
            providerTurnId: ProviderTurnId.make("turn-1"),
            runOrdinal: PositiveInt.make(1),
            failureItemOrdinal: PositiveInt.make(1),
            status: "failed",
            failure: makeProviderFailure({
              class: "usage_limit",
              message: "Quota exhausted",
              resetAt: "2099-01-01T05:00:00.000Z",
            }),
            threadDisposition: "reusable",
          });

          const emitted = yield* session.events.pipe(Stream.take(2), Stream.runCollect);
          expect(emitted).toHaveLength(2);
          expect(emitted[0]?.type).toBe("turn_item.updated");
          expect(emitted[1]?.type).toBe("turn.terminal");
          // No usage_limit error emitted on T1 so "auto continue on reset" banner does not appear.
          if (emitted[1]?.type === "turn.terminal") {
            expect(emitted[1].status).toBe("completed");
          }

          const failover = yield* poolRegistry.takeFailover;
          expect(failover.sourceThreadId).toBe(threadId);
          expect(failover.targetMemberInstanceId).toBe(albertSnapshot.instanceId);
        }).pipe(Effect.provide(PoolRuntimeRegistry.layerMemory)),
      ),
  );

  it.effect(
    "surfaces usage_limit with the earliest reset across all accounts when the entire pool is depleted",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const poolRegistry = yield* PoolRuntimeRegistry.PoolRuntimeRegistry;
          const albertReset = "2099-01-01T01:30:00.000Z";
          const laReset = "2099-01-01T04:00:00.000Z";
          const albertSnapshot = makeMemberSnapshot("ag_albert", "Albert", 100, albertReset);
          const laSnapshot = makeMemberSnapshot("ag_la", "LA", 50, laReset);

          const albertEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const laEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const albert = makeFakeMemberInstance(albertSnapshot, albertEvents);
          const la = makeFakeMemberInstance(laSnapshot, laEvents);

          const byId = new Map<ProviderInstanceId, ProviderInstance>([
            [albertSnapshot.instanceId, albert.instance],
            [laSnapshot.instanceId, la.instance],
          ]);

          yield* poolRegistry.attachHost({
            getInstance: (id) => Effect.succeed(byId.get(id)),
            refreshInstance: () => Effect.void,
          });
          yield* poolRegistry.publishSnapshots([albertSnapshot, laSnapshot]);

          const pool = yield* PoolDriver.create({
            instanceId: ProviderInstanceId.make("pool_main"),
            displayName: "Pool",
            accentColor: undefined,
            environment: [],
            enabled: true,
            config: {
              memberDriver: "antigravity",
              memberInstanceIds: [albertSnapshot.instanceId, laSnapshot.instanceId],
            },
          });

          const session = yield* pool.orchestrationAdapter.openSession({
            threadId: ThreadId.make("thread-2"),
            providerSessionId: ProviderSessionId.make("ps-2"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("pool_main"),
              model: "gemini-4-neon",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp",
            },
          });

          // LA was the only non-depleted account; now LA hits usage_limit resetting at 04:00,
          // while Albert resets sooner at 01:30.
          yield* Queue.offer(laEvents, {
            type: "turn.terminal",
            driver: ProviderDriverKind.make("antigravity"),
            providerThreadId: ProviderThreadId.make("pt-1"),
            providerTurnId: ProviderTurnId.make("turn-1"),
            runOrdinal: PositiveInt.make(1),
            failureItemOrdinal: PositiveInt.make(1),
            status: "failed",
            failure: makeProviderFailure({
              class: "usage_limit",
              message: "Quota exhausted",
              resetAt: laReset,
            }),
            threadDisposition: "reusable",
          });

          const emitted = yield* session.events.pipe(Stream.take(1), Stream.runCollect);
          expect(emitted).toHaveLength(1);
          const terminal = emitted[0];
          expect(terminal?.type).toBe("turn.terminal");
          if (terminal?.type === "turn.terminal" && terminal.status === "failed") {
            expect(terminal.failure.class).toBe("usage_limit");
            expect(terminal.failure.resetAt).toBe(albertReset);
          } else {
            throw new Error("Expected failed usage_limit terminal event");
          }
        }).pipe(Effect.provide(PoolRuntimeRegistry.layerMemory)),
      ),
  );

  it.effect(
    "spreads concurrent sessions across comfortable accounts, rewrites subagent events, and fails subagent usage limits honestly",
    () =>
      Effect.gen(function* () {
        const poolRegistry = yield* PoolRuntimeRegistry.PoolRuntimeRegistry;
        const albertSnapshot = makeMemberSnapshot("ag_albert", "Albert", 30);
        const laSnapshot = makeMemberSnapshot("ag_la", "LA", 10);

        const albertEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const laEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const albert = makeFakeMemberInstance(albertSnapshot, albertEvents);
        const la = makeFakeMemberInstance(laSnapshot, laEvents);

        const byId = new Map<ProviderInstanceId, ProviderInstance>([
          [albertSnapshot.instanceId, albert.instance],
          [laSnapshot.instanceId, la.instance],
        ]);

        const subagentThreadId = ThreadId.make("thread-subagent-1");
        yield* poolRegistry.attachHost({
          getInstance: (id) => Effect.succeed(byId.get(id)),
          refreshInstance: () => Effect.void,
        });
        yield* poolRegistry.attachSubagentClassifier((id) =>
          Effect.succeed(id === subagentThreadId),
        );
        yield* poolRegistry.publishSnapshots([albertSnapshot, laSnapshot]);

        const poolInstanceId = ProviderInstanceId.make("pool_main");
        const pool = yield* PoolDriver.create({
          instanceId: poolInstanceId,
          displayName: "Pool",
          accentColor: undefined,
          environment: [],
          enabled: true,
          config: {
            memberDriver: "antigravity",
            memberInstanceIds: [albertSnapshot.instanceId, laSnapshot.instanceId],
          },
        });

        const open = (threadId: ThreadId, sessionId: string) =>
          pool.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(sessionId),
            modelSelection: {
              instanceId: poolInstanceId,
              model: "gemini-4-neon",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp",
            },
          });

        // 1. Two concurrent sessions spread across LA then Albert, and closing scopes releases counts.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const [s1, s2] = yield* Effect.all(
              [
                open(subagentThreadId, "ps-sub-1"),
                open(ThreadId.make("thread-subagent-2"), "ps-sub-2"),
              ],
              { concurrency: "unbounded" },
            );
            expect(la.openedModelSelections).toHaveLength(1);
            expect(albert.openedModelSelections).toHaveLength(1);

            const counts = yield* poolRegistry.getActiveSessionCounts;
            expect(counts.get(laSnapshot.instanceId)).toBe(1);
            expect(counts.get(albertSnapshot.instanceId)).toBe(1);

            // 2. Native subagent events rewrite driver and providerInstanceId to the pool.
            const now = DateTime.makeUnsafe("2026-11-24T01:00:00.000Z");
            const subagentNodeId = NodeId.make("node-sub-1");
            const activeEvents =
              (yield* poolRegistry.getThreadBinding(subagentThreadId))?.memberInstanceId ===
              laSnapshot.instanceId
                ? laEvents
                : albertEvents;
            const activeSession = s1;
            expect(activeSession.isUsageLoginCurrent?.()).toBe(false);
            void s2;

            yield* Queue.offer(activeEvents, {
              type: "subagent.updated",
              driver: laSnapshot.driver,
              subagent: {
                id: subagentNodeId,
                threadId: subagentThreadId,
                runId: null,
                parentNodeId: NodeId.make("node-root"),
                origin: "provider_native",
                createdBy: "agent",
                driver: laSnapshot.driver,
                providerInstanceId: laSnapshot.instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Inspect code",
                title: "Research",
                model: "gemini-4-neon",
                modelSelection: {
                  instanceId: laSnapshot.instanceId,
                  model: "gemini-4-neon",
                },
                status: "running",
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            });
            yield* Queue.offer(activeEvents, {
              type: "turn_item.updated",
              driver: laSnapshot.driver,
              turnItem: {
                id: TurnItemId.make("item-sub-1"),
                threadId: subagentThreadId,
                runId: null,
                nodeId: subagentNodeId,
                providerThreadId: ProviderThreadId.make("pt-1"),
                providerTurnId: ProviderTurnId.make("turn-1"),
                nativeItemRef: null,
                parentItemId: null,
                ordinal: PositiveInt.make(1),
                status: "running",
                title: "Research",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "subagent",
                subagentId: subagentNodeId,
                origin: "provider_native",
                driver: laSnapshot.driver,
                providerInstanceId: laSnapshot.instanceId,
                childThreadId: null,
                prompt: "Inspect code",
                result: null,
              },
            });

            const projected = yield* activeSession.events.pipe(Stream.take(2), Stream.runCollect);
            expect(projected[0]?.type).toBe("subagent.updated");
            if (projected[0]?.type === "subagent.updated") {
              expect(projected[0].driver).toBe(POOL_DRIVER_KIND);
              expect(projected[0].subagent.driver).toBe(POOL_DRIVER_KIND);
              expect(projected[0].subagent.providerInstanceId).toBe(poolInstanceId);
              expect(projected[0].subagent.modelSelection?.instanceId).toBe(poolInstanceId);
            }
            expect(projected[1]?.type).toBe("turn_item.updated");
            if (
              projected[1]?.type === "turn_item.updated" &&
              projected[1].turnItem.type === "subagent"
            ) {
              expect(projected[1].driver).toBe(POOL_DRIVER_KIND);
              expect(projected[1].turnItem.driver).toBe(POOL_DRIVER_KIND);
              expect(projected[1].turnItem.providerInstanceId).toBe(poolInstanceId);
            }

            // 3. Subagent usage_limit records cooldown and fails honestly without detached failover.
            yield* Queue.offer(activeEvents, {
              type: "turn.terminal",
              driver: laSnapshot.driver,
              providerThreadId: ProviderThreadId.make("pt-1"),
              providerTurnId: ProviderTurnId.make("turn-1"),
              runOrdinal: PositiveInt.make(1),
              failureItemOrdinal: PositiveInt.make(1),
              status: "failed",
              failure: makeProviderFailure({
                class: "usage_limit",
                message: "Quota exhausted",
                resetAt: "2099-01-01T05:00:00.000Z",
              }),
              threadDisposition: "reusable",
            });

            const terminal = (yield* activeSession.events.pipe(
              Stream.take(1),
              Stream.runCollect,
            ))[0];
            expect(terminal?.type).toBe("turn.terminal");
            if (terminal?.type === "turn.terminal") {
              expect(terminal.status).toBe("failed");
              if (terminal.status === "failed") {
                expect(terminal.failure.class).toBe("usage_limit");
              }
            }
          }),
        );

        // After scope closes, active session counts return to 0 and a retry thread avoids the cooled-down member.
        const countsAfterClose = yield* poolRegistry.getActiveSessionCounts;
        expect(countsAfterClose.size).toBe(0);

        const failedMemberId = (yield* poolRegistry.getThreadBinding(subagentThreadId))
          ?.memberInstanceId;
        const retryThreadId = ThreadId.make("thread-subagent-retry");
        yield* Effect.scoped(open(retryThreadId, "ps-sub-retry"));
        const retryBinding = yield* poolRegistry.getThreadBinding(retryThreadId);
        expect(retryBinding?.memberInstanceId).toBeDefined();
        expect(retryBinding?.memberInstanceId).not.toBe(failedMemberId);
      }).pipe(Effect.provide(PoolRuntimeRegistry.layerMemory)),
  );
});
