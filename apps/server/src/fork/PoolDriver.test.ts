import {
  MessageId,
  NodeId,
  PositiveInt,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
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
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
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
  readonly interruptCalls: Array<ProviderAdapter.ProviderAdapterInterruptInput>;
} {
  const openedModelSelections: Array<string> = [];
  const resumedThreads: Array<OrchestrationV2ProviderThread> = [];
  const interruptCalls: Array<ProviderAdapter.ProviderAdapterInterruptInput> = [];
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
        interruptTurn: (interruptInput) =>
          Effect.sync(() => {
            interruptCalls.push(interruptInput);
          }),
        hasPendingBackgroundWorkForThread: () => Effect.succeed(true),
        owesBackgroundWake: () => Effect.succeed(true),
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

  return { instance, openedModelSelections, resumedThreads, interruptCalls };
}

const startTestTurn = (
  session: ProviderAdapter.ProviderAdapterSessionRuntime,
  threadId: ThreadId,
) =>
  Effect.gen(function* () {
    const modelSelection = { instanceId: session.instanceId, model: "gemini-4-neon" };
    const runtimePolicy = {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/tmp",
    } as const;
    const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
    yield* session.startTurn({
      appThread: {} as never,
      threadId,
      runId: RunId.make("run-1"),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId: RunAttemptId.make("attempt-1"),
      rootNodeId: NodeId.make("node-1"),
      providerThread,
      message: {
        messageId: MessageId.make("msg-1"),
        text: "Go",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
      modelSelection,
      runtimePolicy,
    });
  });

describe("PoolDriver", () => {
  it.effect("lifts a cooldown once a later usage reading shows the account has quota again", () =>
    Effect.gen(function* () {
      const registry = yield* PoolRuntimeRegistry.PoolRuntimeRegistry;
      yield* TestClock.setTime(Date.parse("2026-11-24T01:00:00.000Z"));
      const refilled = makeMemberSnapshot("ag_refilled", "Refilled", 0);
      const empty = makeMemberSnapshot("ag_empty", "Empty", 100);
      for (const { instanceId } of [refilled, empty]) {
        yield* registry.recordCooldown({
          memberInstanceId: instanceId,
          family: "gemini",
          resetAtMs: Date.parse("2026-11-24T06:00:00.000Z"),
        });
      }
      const publishReading = Effect.gen(function* () {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        yield* registry.publishSnapshots(
          [refilled, empty].map((snapshot) => ({
            ...snapshot,
            usageLimits: { ...snapshot.usageLimits!, checkedAt },
          })),
        );
        const cooldowns = yield* registry.getCooldowns(yield* Clock.currentTimeMillis);
        return [...cooldowns.keys()];
      });
      // Right after the error, usage may not include the turn that hit the limit yet.
      expect(yield* publishReading).toEqual(["ag_refilled:gemini", "ag_empty:gemini"]);
      yield* TestClock.adjust("5 minutes");
      expect(yield* publishReading).toEqual(["ag_empty:gemini"]);
    }).pipe(Effect.provide(PoolRuntimeRegistry.layerMemory)),
  );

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
          yield* startTestTurn(session, threadId);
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
          expect(failover.threadId).toBe(threadId);
          expect((yield* poolRegistry.getThreadBinding(threadId))?.memberInstanceId).toBe(
            albertSnapshot.instanceId,
          );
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

  it.effect(
    "detects silent quota banners on completed wake turns, stamps notice runId, stops the superseded session, and clears background work",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const poolRegistry = yield* PoolRuntimeRegistry.PoolRuntimeRegistry;
          const laSnapshot = makeMemberSnapshot("ag_la", "LA", 10);
          const mainSnapshot = makeMemberSnapshot("ag_main", "Main", 30);

          const laEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const mainEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const la = makeFakeMemberInstance(laSnapshot, laEvents);
          const main = makeFakeMemberInstance(mainSnapshot, mainEvents);

          const byId = new Map<ProviderInstanceId, ProviderInstance>([
            [laSnapshot.instanceId, la.instance],
            [mainSnapshot.instanceId, main.instance],
          ]);

          yield* poolRegistry.attachHost({
            getInstance: (id) => Effect.succeed(byId.get(id)),
            refreshInstance: () => Effect.void,
          });
          yield* poolRegistry.publishSnapshots([laSnapshot, mainSnapshot]);

          const poolInstanceId = ProviderInstanceId.make("pool_main");
          const pool = yield* PoolDriver.create({
            instanceId: poolInstanceId,
            displayName: "Pool",
            accentColor: undefined,
            environment: [],
            enabled: true,
            config: {
              memberDriver: "antigravity",
              memberInstanceIds: [laSnapshot.instanceId, mainSnapshot.instanceId],
            },
          });

          const threadId = ThreadId.make("thread-wake-quota");
          const runId = RunId.make("run-wake-5");
          const rootNodeId = NodeId.make("node-root-5");
          const session = yield* pool.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-wake"),
            modelSelection: { instanceId: poolInstanceId, model: "gemini-4-neon" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/tmp" },
          });

          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection: { instanceId: poolInstanceId, model: "gemini-4-neon" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/tmp" },
          });
          yield* session.startTurn({
            appThread: {} as never,
            threadId,
            runId,
            runOrdinal: 5,
            providerTurnOrdinal: 2,
            attemptId: RunAttemptId.make("attempt-5"),
            rootNodeId,
            providerThread,
            message: {
              messageId: MessageId.make("msg-5"),
              text: "Background task completed.",
              attachments: [],
              createdBy: "agent",
              creationSource: "provider",
            },
            modelSelection: { instanceId: poolInstanceId, model: "gemini-4-neon" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/tmp" },
          });

          const now = yield* DateTime.now;
          const turnId = ProviderTurnId.make("turn-wake-2");
          // Antigravity emits pending background work, then a silent quota banner, then completes.
          yield* Queue.offer(laEvents, {
            type: "provider_thread.updated",
            driver: laSnapshot.driver,
            providerThread: {
              ...providerThread,
              driver: laSnapshot.driver,
              providerInstanceId: laSnapshot.instanceId,
              pendingBackgroundTasks: [
                {
                  taskId: "sub-1",
                  kind: "subagent",
                  description: "Kitchen Wave 3",
                },
              ],
            },
            pendingBackgroundWork: true,
          });
          yield* Queue.offer(laEvents, {
            type: "turn_item.updated",
            driver: laSnapshot.driver,
            turnItem: {
              id: TurnItemId.make("item-quota-1"),
              threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId: providerThread.id,
              providerTurnId: turnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: PositiveInt.make(4),
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: MessageId.make("m-quota-1"),
              text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h10m15s.\n",
              streaming: false,
            },
          });

          // Drain the first two events and confirm cooldown was recorded immediately on the banner.
          yield* session.events.pipe(Stream.take(2), Stream.runCollect);
          const nowMs = yield* Clock.currentTimeMillis;
          const cooldowns = yield* poolRegistry.getCooldowns(nowMs);
          expect(cooldowns.get(`${laSnapshot.instanceId}:gemini`)).toBeGreaterThan(
            nowMs + 70 * 60_000,
          );

          // Now the wake turn finishes as "completed" without an explicit failure.
          yield* Queue.offer(laEvents, {
            type: "turn.terminal",
            driver: laSnapshot.driver,
            providerThreadId: providerThread.id,
            providerTurnId: turnId,
            runOrdinal: PositiveInt.make(5),
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });

          // Pool emits cleared provider_thread.updated, notice with runId/nodeId, and completed terminal.
          const emitted = yield* session.events.pipe(Stream.take(3), Stream.runCollect);
          expect(emitted[0]?.type).toBe("provider_thread.updated");
          if (emitted[0]?.type === "provider_thread.updated") {
            expect(emitted[0].pendingBackgroundWork).toBe(false);
            expect(emitted[0].providerThread.pendingBackgroundTasks).toEqual([]);
          }
          expect(emitted[1]?.type).toBe("turn_item.updated");
          if (
            emitted[1]?.type === "turn_item.updated" &&
            emitted[1].turnItem.type === "system_notice"
          ) {
            expect(emitted[1].turnItem.runId).toBe(runId);
            expect(emitted[1].turnItem.nodeId).toBe(rootNodeId);
            expect(emitted[1].turnItem.message).toContain("LA reached its usage limit");
            expect(emitted[1].turnItem.message).toContain("Main");
          } else {
            throw new Error("Expected system_notice turn_item.updated");
          }
          expect(emitted[2]?.type).toBe("turn.terminal");
          if (emitted[2]?.type === "turn.terminal") {
            expect(emitted[2].status).toBe("completed");
          }

          const failover = yield* poolRegistry.takeFailover;
          expect((yield* poolRegistry.getThreadBinding(threadId))?.memberInstanceId).toBe(
            mainSnapshot.instanceId,
          );
          yield* failover.sessionStopped;

          // Superseded session was interrupted with requestRuntimeRestart: true and no longer owes wakes.
          expect(la.interruptCalls).toHaveLength(1);
          expect(la.interruptCalls[0]?.requestRuntimeRestart).toBe(true);
          expect(la.interruptCalls[0]?.providerTurnId).toBe(turnId);
          expect(yield* session.hasPendingBackgroundWorkForThread!(providerThread)).toBe(false);
          expect(yield* session.owesBackgroundWake!(providerThread)).toBe(false);
        }).pipe(Effect.provide(PoolRuntimeRegistry.layerMemory)),
      ),
  );

  it.effect(
    "converts silent quota banner to failed usage_limit with earliest reset when all healthy accounts are depleted",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const poolRegistry = yield* PoolRuntimeRegistry.PoolRuntimeRegistry;
          const nowMs = yield* Clock.currentTimeMillis;
          const mainSnapshot = makeMemberSnapshot("ag_main", "Main", 40);
          const albertSnapshot = makeMemberSnapshot(
            "ag_albert",
            "Albert",
            100,
            DateTime.formatIso(DateTime.makeUnsafe(nowMs + 45 * 60_000)),
          );

          const mainEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const albertEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const main = makeFakeMemberInstance(mainSnapshot, mainEvents);
          const albert = makeFakeMemberInstance(albertSnapshot, albertEvents);
          const byId = new Map<ProviderInstanceId, ProviderInstance>([
            [mainSnapshot.instanceId, main.instance],
            [albertSnapshot.instanceId, albert.instance],
          ]);

          yield* poolRegistry.attachHost({
            getInstance: (id) => Effect.succeed(byId.get(id)),
            refreshInstance: () => Effect.void,
          });
          yield* poolRegistry.publishSnapshots([mainSnapshot, albertSnapshot]);

          const poolInstanceId = ProviderInstanceId.make("pool_main");
          const pool = yield* PoolDriver.create({
            instanceId: poolInstanceId,
            displayName: "Pool",
            accentColor: undefined,
            environment: [],
            enabled: true,
            config: {
              memberDriver: "antigravity",
              memberInstanceIds: [mainSnapshot.instanceId, albertSnapshot.instanceId],
            },
          });

          const threadId = ThreadId.make("thread-all-depleted-banner");
          const session = yield* pool.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-dep"),
            modelSelection: { instanceId: poolInstanceId, model: "gemini-4-neon" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/tmp" },
          });

          const now = yield* DateTime.now;
          const turnId = ProviderTurnId.make("turn-dep-1");
          yield* Queue.offer(mainEvents, {
            type: "turn_item.updated",
            driver: mainSnapshot.driver,
            turnItem: {
              id: TurnItemId.make("item-dep-banner"),
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: ProviderThreadId.make("pt-1"),
              providerTurnId: turnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: PositiveInt.make(3),
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: MessageId.make("m-dep"),
              text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 19m16s.\n",
              streaming: false,
            },
          });
          yield* Queue.offer(mainEvents, {
            type: "turn.terminal",
            driver: mainSnapshot.driver,
            providerThreadId: ProviderThreadId.make("pt-1"),
            providerTurnId: turnId,
            runOrdinal: PositiveInt.make(3),
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });

          const emitted = yield* session.events.pipe(Stream.take(2), Stream.runCollect);
          const terminal = emitted[1];
          expect(terminal?.type).toBe("turn.terminal");
          if (terminal?.type === "turn.terminal" && terminal.status === "failed") {
            expect(terminal.failure.class).toBe("usage_limit");
            expect(terminal.failure.resetAt).toBe(
              DateTime.formatIso(DateTime.makeUnsafe(nowMs + (19 * 60 + 16) * 1_000)),
            );
          } else {
            throw new Error("Expected failed usage_limit terminal event");
          }
        }).pipe(Effect.provide(PoolRuntimeRegistry.layerMemory)),
      ),
  );

  it.effect(
    "quarantines Verification Required accounts, fails over to a healthy member, and clears quarantine on fresh usage probe",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const poolRegistry = yield* PoolRuntimeRegistry.PoolRuntimeRegistry;
          const brokenSnapshot = makeMemberSnapshot("ag_broken", "musematten", 0);
          const mainSnapshot = makeMemberSnapshot("ag_main", "Main", 40);

          const brokenEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const mainEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const broken = makeFakeMemberInstance(brokenSnapshot, brokenEvents);
          const main = makeFakeMemberInstance(mainSnapshot, mainEvents);
          const byId = new Map<ProviderInstanceId, ProviderInstance>([
            [brokenSnapshot.instanceId, broken.instance],
            [mainSnapshot.instanceId, main.instance],
          ]);

          yield* poolRegistry.attachHost({
            getInstance: (id) => Effect.succeed(byId.get(id)),
            refreshInstance: () => Effect.void,
          });
          yield* poolRegistry.publishSnapshots([brokenSnapshot, mainSnapshot]);

          const poolInstanceId = ProviderInstanceId.make("pool_main");
          const pool = yield* PoolDriver.create({
            instanceId: poolInstanceId,
            displayName: "Pool",
            accentColor: undefined,
            environment: [],
            enabled: true,
            config: {
              memberDriver: "antigravity",
              memberInstanceIds: [brokenSnapshot.instanceId, mainSnapshot.instanceId],
            },
          });

          const threadId = ThreadId.make("thread-verify-1");
          const session = yield* pool.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-ver"),
            modelSelection: { instanceId: poolInstanceId, model: "gemini-4-neon" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/tmp" },
          });

          // Pool picked musematten first (0% used); musematten fails with VALIDATION_REQUIRED.
          expect(broken.openedModelSelections).toHaveLength(1);
          yield* startTestTurn(session, threadId);
          yield* Queue.offer(brokenEvents, {
            type: "turn.terminal",
            driver: brokenSnapshot.driver,
            providerThreadId: ProviderThreadId.make("pt-1"),
            providerTurnId: ProviderTurnId.make("turn-1"),
            runOrdinal: PositiveInt.make(1),
            failureItemOrdinal: PositiveInt.make(2),
            status: "failed",
            failure: makeProviderFailure({
              class: "permission_error",
              code: "VALIDATION_REQUIRED",
              message: "Verify your Google account, then retry this turn.",
              retryable: false,
            }),
            threadDisposition: "reusable",
          });

          const emitted = yield* session.events.pipe(Stream.take(2), Stream.runCollect);
          expect(emitted[0]?.type).toBe("turn_item.updated");
          if (
            emitted[0]?.type === "turn_item.updated" &&
            emitted[0].turnItem.type === "system_notice"
          ) {
            expect(emitted[0].turnItem.message).toContain(
              "musematten requires account verification",
            );
            expect(emitted[0].turnItem.message).toContain("Main");
          }
          expect(emitted[1]?.type).toBe("turn.terminal");
          if (emitted[1]?.type === "turn.terminal") {
            expect(emitted[1].status).toBe("completed");
          }

          expect((yield* poolRegistry.getThreadBinding(threadId))?.memberInstanceId).toBe(
            mainSnapshot.instanceId,
          );

          // A subsequent new thread skips quarantined musematten and picks Main.
          const nowMs = yield* Clock.currentTimeMillis;
          expect(
            (yield* poolRegistry.getUnhealthyMemberIds(nowMs)).has(brokenSnapshot.instanceId),
          ).toBe(true);
          yield* pool.orchestrationAdapter.openSession({
            threadId: ThreadId.make("thread-verify-2"),
            providerSessionId: ProviderSessionId.make("ps-ver-2"),
            modelSelection: { instanceId: poolInstanceId, model: "gemini-4-neon" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/tmp" },
          });
          expect(main.openedModelSelections).toHaveLength(1);

          // Publishing a fresh successful usage probe after quarantine clears the unhealthy state.
          yield* TestClock.adjust("1 minute");
          const recoveredAt = DateTime.formatIso(yield* DateTime.now);
          yield* poolRegistry.publishSnapshots([
            {
              ...brokenSnapshot,
              usageLimits: {
                checkedAt: recoveredAt,
                windows: brokenSnapshot.usageLimits!.windows,
              },
            },
            mainSnapshot,
          ]);
          const afterMs = yield* Clock.currentTimeMillis;
          expect(
            (yield* poolRegistry.getUnhealthyMemberIds(afterMs)).has(brokenSnapshot.instanceId),
          ).toBe(false);
        }).pipe(Effect.provide(PoolRuntimeRegistry.layerMemory)),
      ),
  );

  it.effect(
    "resets failover depth after a productive turn so long-running threads keep rotating across accounts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const poolRegistry = yield* PoolRuntimeRegistry.PoolRuntimeRegistry;
          const laSnapshot = makeMemberSnapshot("ag_la", "LA", 10);
          const mainSnapshot = makeMemberSnapshot("ag_main", "Main", 30);
          const laEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const mainEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const la = makeFakeMemberInstance(laSnapshot, laEvents);
          const main = makeFakeMemberInstance(mainSnapshot, mainEvents);
          const byId = new Map<ProviderInstanceId, ProviderInstance>([
            [laSnapshot.instanceId, la.instance],
            [mainSnapshot.instanceId, main.instance],
          ]);

          yield* poolRegistry.attachHost({
            getInstance: (id) => Effect.succeed(byId.get(id)),
            refreshInstance: () => Effect.void,
          });
          yield* poolRegistry.publishSnapshots([laSnapshot, mainSnapshot]);

          const poolInstanceId = ProviderInstanceId.make("pool_main");
          const pool = yield* PoolDriver.create({
            instanceId: poolInstanceId,
            displayName: "Pool",
            accentColor: undefined,
            environment: [],
            enabled: true,
            config: {
              memberDriver: "antigravity",
              memberInstanceIds: [laSnapshot.instanceId, mainSnapshot.instanceId],
            },
          });

          const threadId = ThreadId.make("thread-overnight-hop4");
          // Already at maxHops (4) from prior hops.
          yield* poolRegistry.setFailoverDepth(threadId, 4);

          const session = yield* pool.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-long"),
            modelSelection: { instanceId: poolInstanceId, model: "gemini-4-neon" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/tmp" },
          });
          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection: { instanceId: poolInstanceId, model: "gemini-4-neon" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/tmp" },
          });
          yield* session.startTurn({
            appThread: {} as never,
            threadId,
            runId: RunId.make("run-long-1"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-long-1"),
            rootNodeId: NodeId.make("node-long-1"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-long-1"),
              text: "Continue hillclimbing",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId: poolInstanceId, model: "gemini-4-neon" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/tmp" },
          });

          // Turn runs productively for 5 minutes before hitting quota.
          yield* TestClock.adjust("5 minutes");
          yield* Queue.offer(laEvents, {
            type: "turn.terminal",
            driver: laSnapshot.driver,
            providerThreadId: providerThread.id,
            providerTurnId: ProviderTurnId.make("turn-long-1"),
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
          expect(emitted[1]?.type).toBe("turn.terminal");
          if (emitted[1]?.type === "turn.terminal") {
            expect(emitted[1].status).toBe("completed");
          }
          expect((yield* poolRegistry.getThreadBinding(threadId))?.memberInstanceId).toBe(
            mainSnapshot.instanceId,
          );
          expect(yield* poolRegistry.getFailoverDepth(threadId)).toBe(1);
        }).pipe(Effect.provide(PoolRuntimeRegistry.layerMemory)),
      ),
  );
});
