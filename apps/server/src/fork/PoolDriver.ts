import { type NodeId, PositiveInt, type RunId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  antigravityModelFamily,
  type AntigravityWarningBanner,
  classifyAntigravityWarningBanner,
  classifyPoolMemberFailure,
  exhaustedUsageWindow,
  intersectPoolModels,
  intersectPoolRuntimeModes,
  isEligiblePoolMember,
  POOL_DRIVER_KIND,
  type PoolConfig,
  PoolConfigSchema,
  type PoolMemberFailureKind,
  selectPoolMember,
} from "@t3tools/shared/usageLimits";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as PoolRuntimeRegistry from "./PoolRuntimeRegistry.ts";

const FALLBACK_COOLDOWN_MS = 5 * 60_000;
const ACCOUNT_UNHEALTHY_COOLDOWN_MS = 60 * 60_000;
// Turns that ran productively before hitting a limit reset rapid-failover loop depth.
const PRODUCTIVE_TURN_RESET_MS = 2 * 60_000;

const DEFAULT_POOL_CAPABILITIES = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilities.tools,
    supportsMcpTools: true,
  },
  subagents: {
    ...AcpProviderCapabilities.subagents,
    supportsSubagents: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

const decodePoolConfig = Schema.decodeSync(PoolConfigSchema);

export type PoolDriverEnv = never;

function memberDisplayName(
  snapshots: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
): string {
  const snapshot = snapshots.find((entry) => entry.instanceId === instanceId);
  return snapshot?.displayName?.trim() || String(instanceId);
}

function buildPoolSnapshot(input: {
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string | undefined;
  readonly accentColor: string | undefined;
  readonly enabled: boolean;
  readonly continuationGroupKey: string;
  readonly memberIds: ReadonlyArray<ProviderInstanceId>;
  readonly allSnapshots: ReadonlyArray<ServerProvider>;
  readonly checkedAt: string;
}): ServerProvider {
  const byId = new Map(
    input.allSnapshots.map((snapshot) => [snapshot.instanceId, snapshot] as const),
  );
  const members = input.memberIds.flatMap((id) => {
    const found = byId.get(id);
    return found ? [found] : [];
  });
  const eligible = members.filter(isEligiblePoolMember);
  const models = intersectPoolModels(members);
  const supportedRuntimeModes = intersectPoolRuntimeModes(members);
  const installed = members.some((member) => member.installed);
  const authenticatedMembers = members.filter((member) => member.auth.status === "authenticated");
  const readyMembers = eligible.filter(
    (member) => member.status === "ready" || member.models.length > 0,
  );

  let status: ServerProvider["status"];
  let message: string | undefined;
  if (!input.enabled) {
    status = "disabled";
  } else if (input.memberIds.length === 0) {
    status = "warning";
    message = "Add Antigravity accounts to this pool in Provider settings.";
  } else if (members.length === 0) {
    status = "warning";
    message = "Waiting for pooled accounts to load.";
  } else if (readyMembers.length > 0 && models.length > 0) {
    status = "ready";
  } else if (authenticatedMembers.length > 0) {
    status = "warning";
    message =
      models.length === 0
        ? "Waiting for pooled accounts to report shared models."
        : `${readyMembers.length} of ${members.length} accounts ready.`;
  } else {
    status = "warning";
    message = "Sign in to at least one Antigravity account in this pool.";
  }

  return {
    instanceId: input.instanceId,
    driver: POOL_DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
    showInteractionModeToggle: members.some((member) => member.showInteractionModeToggle === true),
    reportsContextWindow: members.some((member) => member.reportsContextWindow === true),
    ...(supportedRuntimeModes ? { supportedRuntimeModes } : {}),
    supportsConversationRollback: members.every(
      (member) => member.supportsConversationRollback !== false,
    ),
    supportsTextGeneration: members.some((member) => member.supportsTextGeneration === true),
    enabled: input.enabled,
    installed,
    version: members.find((member) => member.version !== null)?.version ?? null,
    status,
    auth:
      authenticatedMembers.length > 0
        ? {
            status: "authenticated",
            label: `${authenticatedMembers.length} of ${input.memberIds.length} accounts`,
          }
        : { status: "unauthenticated" },
    checkedAt:
      members.reduce<string | null>(
        (latest, member) =>
          latest === null || member.checkedAt > latest ? member.checkedAt : latest,
        null,
      ) ?? input.checkedAt,
    ...(message ? { message } : {}),
    models,
    slashCommands: [],
    skills: [],
  };
}

function resolveMemberResetMs(
  memberSnapshot: ServerProvider | undefined,
  model: string,
  failureResetAt: string | null | undefined,
  nowMs: number,
): number {
  const candidates: number[] = [];
  if (failureResetAt) {
    const parsed = Date.parse(failureResetAt);
    if (Number.isFinite(parsed) && parsed > nowMs) candidates.push(parsed);
  }
  const exhausted = exhaustedUsageWindow(memberSnapshot, nowMs, model);
  if (exhausted?.resetsAt) {
    const parsed = Date.parse(exhausted.resetsAt);
    if (Number.isFinite(parsed) && parsed > nowMs) candidates.push(parsed);
  }
  return candidates.length > 0 ? Math.max(...candidates) : nowMs + FALLBACK_COOLDOWN_MS;
}

export const PoolDriver: ProviderDriver<PoolConfig, PoolDriverEnv> = {
  driverKind: POOL_DRIVER_KIND,
  metadata: {
    displayName: "Pool",
    supportsMultipleInstances: true,
    hasDefaultInstance: false,
  },
  configSchema: PoolConfigSchema,
  defaultConfig: () => decodePoolConfig({}),
  create: Effect.fn("PoolDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    enabled,
    config,
  }) {
    const maybePoolRegistry = yield* Effect.serviceOption(PoolRuntimeRegistry.PoolRuntimeRegistry);
    const poolRegistry = Option.isSome(maybePoolRegistry)
      ? maybePoolRegistry.value
      : yield* PoolRuntimeRegistry.makeMemoryPoolRuntimeRegistry();
    const memberIds = [...new Set(config.memberInstanceIds)];
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: POOL_DRIVER_KIND,
      instanceId,
    });

    const readMemberSnapshots = poolRegistry.getSnapshots.pipe(
      Effect.map((allSnapshots) => {
        const byId = new Map(allSnapshots.map((s) => [s.instanceId, s] as const));
        return memberIds.flatMap((id) => {
          const found = byId.get(id);
          return found ? [found] : [];
        });
      }),
    );

    const computeSnapshot = (allSnapshots: ReadonlyArray<ServerProvider>) =>
      DateTime.now.pipe(
        Effect.map((now) =>
          buildPoolSnapshot({
            instanceId,
            displayName,
            accentColor,
            enabled,
            continuationGroupKey: continuationIdentity.continuationKey,
            memberIds,
            allSnapshots,
            checkedAt: DateTime.formatIso(now),
          }),
        ),
      );

    const getSnapshot = poolRegistry.getSnapshots.pipe(Effect.flatMap(computeSnapshot));
    const streamChanges = poolRegistry.streamSnapshots.pipe(
      Stream.mapEffect(computeSnapshot),
      Stream.changesWith((left, right) => {
        const { checkedAt: _a, ...restA } = left;
        const { checkedAt: _b, ...restB } = right;
        return Equal.equals(restA, restB);
      }),
    );
    const refresh = Effect.gen(function* () {
      yield* Effect.forEach(memberIds, (memberId) => poolRegistry.refreshMemberInstance(memberId), {
        concurrency: "unbounded",
        discard: true,
      });
      return yield* getSnapshot;
    });

    const maintenance = makeManualOnlyProviderMaintenanceCapabilities({
      provider: POOL_DRIVER_KIND,
      packageName: null,
    });

    const resolveMemberForModel = Effect.fn("PoolDriver.resolveMemberForModel")(function* (
      model: string | undefined,
      stickyMemberId?: ProviderInstanceId,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;
      const memberSnapshots = yield* readMemberSnapshots;
      const cooldowns = yield* poolRegistry.getCooldowns(nowMs);
      const unhealthyMemberIds = yield* poolRegistry.getUnhealthyMemberIds(nowMs);
      const selectionInput = {
        model,
        now: nowMs,
        cooldowns,
        unhealthyMemberIds,
        activeSessionCounts: yield* poolRegistry.getActiveSessionCounts,
      };
      const selection = selectPoolMember({ ...selectionInput, members: memberSnapshots });
      if (stickyMemberId && memberIds.includes(stickyMemberId)) {
        const stickyInstance = yield* poolRegistry.getMemberInstance(stickyMemberId);
        const stickySnapshots = memberSnapshots.filter(
          ({ instanceId }) => instanceId === stickyMemberId,
        );
        const sticky = selectPoolMember({ ...selectionInput, members: stickySnapshots });
        // Moving costs the thread its native history, so leave only a member known to fail; one
        // whose status has not loaded yet may be fine.
        const canRun =
          stickySnapshots.length === 0 || (sticky.selected !== null && !sticky.allDepleted);
        const othersCanRun = selection.selected !== null && !selection.allDepleted;
        if (stickyInstance?.enabled && (canRun || !othersCanRun)) {
          return { memberId: stickyMemberId, memberInstance: stickyInstance };
        }
      }
      const candidateId = selection.selected?.instanceId ?? memberIds[0];
      if (!candidateId) return undefined;
      const memberInstance = yield* poolRegistry.getMemberInstance(candidateId);
      if (!memberInstance) return undefined;
      return { memberId: candidateId, memberInstance };
    });

    const rewriteModelSelectionToMember = (
      selection: ModelSelection,
      memberId: ProviderInstanceId,
    ): ModelSelection => ({
      ...selection,
      instanceId: memberId,
    });

    const rewriteProviderThreadForMember = (
      thread: OrchestrationV2ProviderThread,
      memberInstance: ProviderInstance,
    ): OrchestrationV2ProviderThread => ({
      ...thread,
      driver: memberInstance.driverKind,
      providerInstanceId: memberInstance.instanceId,
      ...(thread.nativeThreadRef === null
        ? {}
        : {
            nativeThreadRef: {
              ...thread.nativeThreadRef,
              driver: memberInstance.driverKind,
            },
          }),
    });

    const rewriteProviderThreadForPool = (
      thread: OrchestrationV2ProviderThread,
      memberId: ProviderInstanceId,
      model: string,
    ): OrchestrationV2ProviderThread => ({
      ...thread,
      driver: POOL_DRIVER_KIND,
      providerInstanceId: instanceId,
      ...(thread.nativeThreadRef === null
        ? {}
        : {
            nativeThreadRef: {
              ...thread.nativeThreadRef,
              driver: POOL_DRIVER_KIND,
            },
          }),
      // Carries the bound member instance so the web composer icon reflects the active account.
      nativeMetadata: {
        ...thread.nativeMetadata,
        modelSelection: { instanceId: memberId, model },
      },
    });

    const orchestrationAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
      instanceId,
      driver: POOL_DRIVER_KIND,
      getCapabilities: Effect.fn("PoolAdapter.getCapabilities")(function* () {
        for (const memberId of memberIds) {
          const member = yield* poolRegistry.getMemberInstance(memberId);
          if (!member) continue;
          const caps = yield* member.orchestrationAdapter.getCapabilities().pipe(Effect.option);
          if (Option.isSome(caps)) return caps.value;
        }
        return DEFAULT_POOL_CAPABILITIES;
      }),
      planSelectionTransition: (input) =>
        Effect.succeed(
          input.current.model !== input.target.model &&
            !input.sessionCapabilities.sessions.supportsModelSwitchInSession
            ? {
                type: "reject" as const,
                reason: "The active session does not expose a model-switch capability.",
              }
            : { type: "apply_on_next_turn" as const },
        ),
      openSession: Effect.fn("PoolAdapter.openSession")(function* (openInput) {
        const poolBinding = poolRegistry
          .getThreadBinding(openInput.threadId)
          .pipe(
            Effect.map((binding) => (binding?.poolInstanceId === instanceId ? binding : undefined)),
          );
        const resolved = yield* poolRegistry.withSelectionLock(
          Effect.gen(function* () {
            const binding = yield* poolBinding;
            const choice = yield* resolveMemberForModel(
              openInput.modelSelection.model,
              binding?.memberInstanceId,
            );
            if (!choice) return undefined;
            yield* poolRegistry.trackActiveSession(choice.memberId);
            return {
              ...choice,
              needsFreshNativeThread:
                binding !== undefined &&
                (binding.needsFreshNativeThread === true ||
                  binding.memberInstanceId !== choice.memberId),
            };
          }),
        );
        if (!resolved) {
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: POOL_DRIVER_KIND,
            providerSessionId: openInput.providerSessionId,
            cause: new Error(
              "This pool has no available Antigravity accounts. Add and sign in to at least one account in Provider settings.",
            ),
          });
        }
        const { memberId, memberInstance } = resolved;
        let needsFreshNativeThread = resolved.needsFreshNativeThread;
        yield* poolRegistry.setThreadBinding({
          threadId: openInput.threadId,
          poolInstanceId: instanceId,
          memberInstanceId: memberId,
          needsFreshNativeThread,
        });

        const { initialNativeThreadId, ...sessionInput } = openInput;
        const memberSession = yield* memberInstance.orchestrationAdapter.openSession({
          ...sessionInput,
          ...(initialNativeThreadId === undefined ||
          (needsFreshNativeThread && openInput.requireExistingSession !== true)
            ? {}
            : { initialNativeThreadId }),
          modelSelection: rewriteModelSelectionToMember(openInput.modelSelection, memberId),
          ...(openInput.resumeFromSession
            ? {
                resumeFromSession: {
                  ...openInput.resumeFromSession,
                  driver: memberInstance.driverKind,
                  providerInstanceId: memberId,
                },
              }
            : {}),
        });

        let currentModel = openInput.modelSelection.model;
        let activeTurnContext: {
          readonly runId: RunId;
          readonly rootNodeId: NodeId;
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly startedAtMs: number;
        } | null = null;
        let lastPoolProviderThread: OrchestrationV2ProviderThread | null = null;
        let lastProviderThreadHadPendingWork = false;
        let failedOver = false;
        let completedCleanTurn = false;
        const turnWarningByTurnId = new Map<string, AntigravityWarningBanner>();
        const turnLatestOrdinalByTurnId = new Map<string, number>();
        const maxHops = Math.max(memberIds.length, 4);

        const recordMemberFailureState = Effect.fn("PoolAdapter.recordMemberFailureState")(
          function* (
            kind: PoolMemberFailureKind,
            options: {
              readonly resetAtIso: string | null | undefined;
              readonly nowMs: number;
            },
          ): Effect.fn.Return<{
            readonly allSnapshots: ReadonlyArray<ServerProvider>;
            readonly resetAtMs: number | null;
          }> {
            const allSnapshots = yield* poolRegistry.getSnapshots;
            const memberSnapshot = allSnapshots.find((s) => s.instanceId === memberId);
            if (kind === "usage_limit") {
              const family = antigravityModelFamily(currentModel) ?? "all";
              const resetAtMs = resolveMemberResetMs(
                memberSnapshot,
                currentModel,
                options.resetAtIso,
                options.nowMs,
              );
              yield* poolRegistry.recordCooldown({
                memberInstanceId: memberId,
                family,
                resetAtMs,
              });
              yield* poolRegistry.refreshMemberInstance(memberId).pipe(Effect.forkDetach);
              return { allSnapshots, resetAtMs };
            }
            yield* poolRegistry.recordUnhealthyMember({
              memberInstanceId: memberId,
              untilMs: options.nowMs + ACCOUNT_UNHEALTHY_COOLDOWN_MS,
              observedUsageCheckedAt: memberSnapshot?.usageLimits?.checkedAt,
            });
            yield* poolRegistry.refreshMemberInstance(memberId).pipe(Effect.forkDetach);
            return { allSnapshots, resetAtMs: null };
          },
        );

        const wrapEvent = Effect.fn("PoolAdapter.wrapEvent")(function* (
          event: ProviderAdapter.ProviderAdapterEvent,
        ): Effect.fn.Return<ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>> {
          switch (event.type) {
            case "provider_session.updated":
              return [
                {
                  ...event,
                  driver: POOL_DRIVER_KIND,
                  providerSession: {
                    ...event.providerSession,
                    driver: POOL_DRIVER_KIND,
                    providerInstanceId: instanceId,
                  },
                },
              ];
            case "provider_thread.updated": {
              const rewritten = rewriteProviderThreadForPool(
                event.providerThread,
                memberId,
                currentModel,
              );
              if (failedOver) {
                lastPoolProviderThread = { ...rewritten, pendingBackgroundTasks: [] };
                lastProviderThreadHadPendingWork = false;
                return [
                  {
                    ...event,
                    driver: POOL_DRIVER_KIND,
                    providerThread: lastPoolProviderThread,
                    pendingBackgroundWork: false,
                  },
                ];
              }
              lastPoolProviderThread = rewritten;
              lastProviderThreadHadPendingWork =
                event.pendingBackgroundWork === true ||
                (rewritten.pendingBackgroundTasks?.length ?? 0) > 0;
              return [
                {
                  ...event,
                  driver: POOL_DRIVER_KIND,
                  providerThread: rewritten,
                },
              ];
            }
            case "thread_model_selection.updated":
              return [
                {
                  ...event,
                  driver: POOL_DRIVER_KIND,
                  instanceId,
                },
              ];
            case "app_thread.created":
              return [
                {
                  ...event,
                  driver: POOL_DRIVER_KIND,
                  appThread: {
                    ...event.appThread,
                    providerInstanceId: instanceId,
                    modelSelection: {
                      ...event.appThread.modelSelection,
                      instanceId,
                    },
                  },
                },
              ];
            case "subagent.updated":
              return [
                {
                  ...event,
                  driver: POOL_DRIVER_KIND,
                  subagent: {
                    ...event.subagent,
                    driver: POOL_DRIVER_KIND,
                    providerInstanceId: instanceId,
                    ...(event.subagent.modelSelection === undefined
                      ? {}
                      : {
                          modelSelection: {
                            ...event.subagent.modelSelection,
                            instanceId,
                          },
                        }),
                  },
                },
              ];
            case "turn_item.updated": {
              if (
                event.turnItem.threadId === openInput.threadId &&
                event.turnItem.providerTurnId !== null
              ) {
                const turnKey = String(event.turnItem.providerTurnId);
                turnLatestOrdinalByTurnId.set(
                  turnKey,
                  Math.max(turnLatestOrdinalByTurnId.get(turnKey) ?? 0, event.turnItem.ordinal),
                );
                if (event.turnItem.type === "assistant_message") {
                  const trimmed = event.turnItem.text.trim();
                  if (trimmed.length > 0) {
                    const nowMs = yield* Clock.currentTimeMillis;
                    const banner = classifyAntigravityWarningBanner(event.turnItem.text, nowMs);
                    if (banner !== null) {
                      const previous = turnWarningByTurnId.get(turnKey);
                      turnWarningByTurnId.set(turnKey, banner);
                      if (
                        !event.turnItem.streaming &&
                        (previous?.kind !== banner.kind ||
                          (banner.kind === "usage_limit" &&
                            previous.kind === "usage_limit" &&
                            banner.resetAtMs !== previous.resetAtMs))
                      ) {
                        yield* recordMemberFailureState(banner.kind, {
                          resetAtIso:
                            banner.kind === "usage_limit" && banner.resetAtMs !== null
                              ? DateTime.formatIso(DateTime.makeUnsafe(banner.resetAtMs))
                              : null,
                          nowMs,
                        });
                      }
                    } else if (!trimmed.startsWith("⚠")) {
                      turnWarningByTurnId.delete(turnKey);
                    }
                  }
                }
              }
              return [
                {
                  ...event,
                  driver: POOL_DRIVER_KIND,
                  ...(event.turnItem.type === "subagent"
                    ? {
                        turnItem: {
                          ...event.turnItem,
                          driver: POOL_DRIVER_KIND,
                          providerInstanceId: instanceId,
                        },
                      }
                    : {}),
                },
              ];
            }
            case "turn.terminal": {
              const turnKey = String(event.providerTurnId);
              const trailingBanner = turnWarningByTurnId.get(turnKey) ?? null;
              turnWarningByTurnId.delete(turnKey);
              const lastObservedOrdinal = turnLatestOrdinalByTurnId.get(turnKey) ?? 0;
              turnLatestOrdinalByTurnId.delete(turnKey);

              let failureKind: PoolMemberFailureKind | null = null;
              let effectiveFailure: OrchestrationV2ProviderFailure | null = null;
              let effectiveFailureItemOrdinal = PositiveInt.make(
                Math.max(1, lastObservedOrdinal + 1),
              );

              if (event.status === "failed") {
                effectiveFailureItemOrdinal = event.failureItemOrdinal;
                const classified = classifyPoolMemberFailure(event.failure);
                if (classified !== null) {
                  failureKind = classified;
                  effectiveFailure = event.failure;
                } else if (trailingBanner !== null) {
                  failureKind = trailingBanner.kind;
                  effectiveFailure =
                    trailingBanner.kind === "usage_limit"
                      ? makeProviderFailure({
                          class: "usage_limit",
                          message: trailingBanner.message,
                          code: "QUOTA_EXHAUSTED",
                          retryable: true,
                          resetAt:
                            trailingBanner.resetAtMs !== null
                              ? DateTime.formatIso(DateTime.makeUnsafe(trailingBanner.resetAtMs))
                              : null,
                        })
                      : makeProviderFailure({
                          class: "permission_error",
                          message: trailingBanner.message,
                          code: "VALIDATION_REQUIRED",
                          retryable: false,
                        });
                }
              } else if (event.status === "completed" && trailingBanner !== null) {
                failureKind = trailingBanner.kind;
                effectiveFailure =
                  trailingBanner.kind === "usage_limit"
                    ? makeProviderFailure({
                        class: "usage_limit",
                        message: trailingBanner.message,
                        code: "QUOTA_EXHAUSTED",
                        retryable: true,
                        resetAt:
                          trailingBanner.resetAtMs !== null
                            ? DateTime.formatIso(DateTime.makeUnsafe(trailingBanner.resetAtMs))
                            : null,
                      })
                    : makeProviderFailure({
                        class: "permission_error",
                        message: trailingBanner.message,
                        code: "VALIDATION_REQUIRED",
                        retryable: false,
                      });
              }

              if (failureKind === null || effectiveFailure === null) {
                if (event.status === "completed") {
                  completedCleanTurn = true;
                  yield* poolRegistry.clearUnhealthyMember(memberId);
                }
                return [{ ...event, driver: POOL_DRIVER_KIND }];
              }

              const nowMs = yield* Clock.currentTimeMillis;
              const { allSnapshots, resetAtMs } = yield* recordMemberFailureState(failureKind, {
                resetAtIso: effectiveFailure.resetAt ?? null,
                nowMs,
              });

              const memberSnapshots = yield* readMemberSnapshots;
              const cooldowns = yield* poolRegistry.getCooldowns(nowMs);
              const unhealthyMemberIds = yield* poolRegistry.getUnhealthyMemberIds(nowMs);
              const activeSessionCounts = yield* poolRegistry.getActiveSessionCounts;
              const rawChainDepth = yield* poolRegistry.getFailoverDepth(openInput.threadId);
              const turnWasProductive =
                completedCleanTurn ||
                (activeTurnContext !== null &&
                  nowMs - activeTurnContext.startedAtMs >= PRODUCTIVE_TURN_RESET_MS);
              const chainDepth = turnWasProductive ? 0 : rawChainDepth;

              const nextChoice = selectPoolMember({
                members: memberSnapshots,
                model: currentModel,
                now: nowMs,
                cooldowns,
                unhealthyMemberIds,
                excludeInstanceIds: new Set([memberId]),
                activeSessionCounts,
              });

              const failedLabel = memberDisplayName(allSnapshots, memberId);

              const turnContext = activeTurnContext;
              // Queued before this turn ends, so a parent keeps waiting for a subagent that moves.
              if (
                turnContext !== null &&
                nextChoice.selected !== null &&
                !nextChoice.allDepleted &&
                chainDepth < maxHops &&
                (yield* poolRegistry.continueThread(openInput.threadId, turnContext.runId))
              ) {
                const targetLabel = memberDisplayName(allSnapshots, nextChoice.selected.instanceId);
                failedOver = true;
                // Move the thread before this turn ends: a finished subagent can start the next
                // turn at once, and it must already open on the new account.
                yield* poolRegistry.setThreadBinding({
                  threadId: openInput.threadId,
                  poolInstanceId: instanceId,
                  memberInstanceId: nextChoice.selected.instanceId,
                  needsFreshNativeThread: true,
                });
                yield* poolRegistry.setFailoverDepth(openInput.threadId, chainDepth + 1);
                // Stop the superseded member session so lingering native subagents and wake loops
                // cannot restart turns on the depleted account.
                yield* memberSession
                  .interruptTurn({
                    providerThread: rewriteProviderThreadForMember(
                      turnContext.providerThread,
                      memberInstance,
                    ),
                    providerTurnId: event.providerTurnId,
                    requestRuntimeRestart: true,
                  })
                  .pipe(
                    Effect.timeoutOption("5 seconds"),
                    Effect.ignoreCause,
                    Effect.forkDetach({ startImmediately: true }),
                  );
                const now = yield* DateTime.now;
                const noticeId = IdAllocator.derive.turnItemFromProviderItem({
                  driver: POOL_DRIVER_KIND,
                  nativeItemId: `pool-failover:${event.providerTurnId}:${event.runOrdinal}:${nextChoice.selected.instanceId}`,
                });
                const noticeMessage =
                  failureKind === "account_unhealthy"
                    ? `${failedLabel} requires account verification. Continuing with ${targetLabel}.`
                    : `${failedLabel} reached its usage limit. Continuing with ${targetLabel}.`;
                const noticeEvent: ProviderAdapter.ProviderAdapterEvent = {
                  type: "turn_item.updated",
                  driver: POOL_DRIVER_KIND,
                  turnItem: {
                    id: noticeId,
                    threadId: openInput.threadId,
                    runId: turnContext.runId,
                    nodeId: turnContext.rootNodeId,
                    providerThreadId: event.providerThreadId,
                    providerTurnId: event.providerTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: effectiveFailureItemOrdinal,
                    status: "completed",
                    title: "Switched pool account",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    type: "system_notice",
                    level: "info",
                    message: noticeMessage,
                  },
                };
                const clearedProviderThreadEvent: ProviderAdapter.ProviderAdapterEvent | null =
                  lastPoolProviderThread !== null && lastProviderThreadHadPendingWork
                    ? {
                        type: "provider_thread.updated",
                        driver: POOL_DRIVER_KIND,
                        providerThread: {
                          ...lastPoolProviderThread,
                          pendingBackgroundTasks: [],
                        },
                        pendingBackgroundWork: false,
                      }
                    : null;
                lastProviderThreadHadPendingWork = false;
                const completedTerminal: ProviderAdapter.ProviderAdapterEvent = {
                  type: "turn.terminal",
                  driver: POOL_DRIVER_KIND,
                  providerThreadId: event.providerThreadId,
                  providerTurnId: event.providerTurnId,
                  runOrdinal: event.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                  ...(event.retainedRuntimeRequestIds === undefined
                    ? {}
                    : { retainedRuntimeRequestIds: event.retainedRuntimeRequestIds }),
                };
                return clearedProviderThreadEvent === null
                  ? [noticeEvent, completedTerminal]
                  : [clearedProviderThreadEvent, noticeEvent, completedTerminal];
              }

              // Evaluate remaining healthy accounts across the whole pool.
              const allEvaluation = selectPoolMember({
                members: memberSnapshots,
                model: currentModel,
                now: nowMs,
                cooldowns,
                unhealthyMemberIds,
              });
              if (failureKind === "usage_limit") {
                const earliestResetAt =
                  allEvaluation.earliestResetAt ??
                  effectiveFailure.resetAt ??
                  (resetAtMs !== null ? DateTime.formatIso(DateTime.makeUnsafe(resetAtMs)) : null);
                const failedTerminal: ProviderAdapter.ProviderAdapterEvent = {
                  type: "turn.terminal",
                  driver: POOL_DRIVER_KIND,
                  providerThreadId: event.providerThreadId,
                  providerTurnId: event.providerTurnId,
                  runOrdinal: event.runOrdinal,
                  failureItemOrdinal: effectiveFailureItemOrdinal,
                  status: "failed",
                  failure: {
                    ...effectiveFailure,
                    class: "usage_limit",
                    resetAt: earliestResetAt,
                  },
                  threadDisposition: event.threadDisposition,
                  ...(event.retainedRuntimeRequestIds === undefined
                    ? {}
                    : { retainedRuntimeRequestIds: event.retainedRuntimeRequestIds }),
                };
                return [failedTerminal];
              }

              // Account-level verification/auth failure with no healthy non-depleted member:
              // if healthy members exist and are merely waiting on quota reset, surface usage_limit
              // on their earliest reset so auto-continue wakes on a healthy account.
              if (allEvaluation.allDepleted && allEvaluation.earliestResetAt) {
                const failedTerminal: ProviderAdapter.ProviderAdapterEvent = {
                  type: "turn.terminal",
                  driver: POOL_DRIVER_KIND,
                  providerThreadId: event.providerThreadId,
                  providerTurnId: event.providerTurnId,
                  runOrdinal: event.runOrdinal,
                  failureItemOrdinal: effectiveFailureItemOrdinal,
                  status: "failed",
                  failure: makeProviderFailure({
                    class: "usage_limit",
                    message: `${failedLabel} requires account verification, and the other pooled accounts have reached their usage limits.`,
                    code: "QUOTA_EXHAUSTED",
                    retryable: true,
                    resetAt: allEvaluation.earliestResetAt,
                  }),
                  threadDisposition: event.threadDisposition,
                  ...(event.retainedRuntimeRequestIds === undefined
                    ? {}
                    : { retainedRuntimeRequestIds: event.retainedRuntimeRequestIds }),
                };
                return [failedTerminal];
              }

              const unhealthyTerminal: ProviderAdapter.ProviderAdapterEvent = {
                type: "turn.terminal",
                driver: POOL_DRIVER_KIND,
                providerThreadId: event.providerThreadId,
                providerTurnId: event.providerTurnId,
                runOrdinal: event.runOrdinal,
                failureItemOrdinal: effectiveFailureItemOrdinal,
                status: "failed",
                failure: effectiveFailure,
                threadDisposition: event.threadDisposition,
                ...(event.retainedRuntimeRequestIds === undefined
                  ? {}
                  : { retainedRuntimeRequestIds: event.retainedRuntimeRequestIds }),
              };
              return [unhealthyTerminal];
            }
            default:
              return [{ ...event, driver: POOL_DRIVER_KIND }];
          }
        });

        const wrappedSession: ProviderAdapter.ProviderAdapterSessionRuntime = {
          ...memberSession,
          instanceId,
          driver: POOL_DRIVER_KIND,
          // Member session quota/429 errors belong to one account, not the whole pool; keep
          // DelegateLaunches from blocking retries on other pool accounts or model families.
          isUsageLoginCurrent: () => false,
          providerSession: {
            ...memberSession.providerSession,
            driver: POOL_DRIVER_KIND,
            providerInstanceId: instanceId,
          },
          events: memberSession.events.pipe(
            Stream.mapEffect(wrapEvent),
            Stream.flatMap(Stream.fromIterable),
          ),
          ...(memberSession.subscribeEvents
            ? {
                subscribeEvents: (accept) =>
                  memberSession.subscribeEvents!(accept).pipe(
                    Effect.map((sub) => ({
                      ...sub,
                      events: sub.events.pipe(
                        Stream.mapEffect(wrapEvent),
                        Stream.flatMap(Stream.fromIterable),
                      ),
                    })),
                  ),
              }
            : {}),
          // Reopens the session for the thread's next turn when that belongs on another account.
          programReplaced: poolBinding.pipe(
            Effect.flatMap((binding) =>
              resolveMemberForModel(currentModel, binding?.memberInstanceId ?? memberId),
            ),
            Effect.map((choice) => choice !== undefined && choice.memberId !== memberId),
          ),
          ...(memberSession.hasPendingBackgroundWork
            ? {
                hasPendingBackgroundWork: Effect.suspend(() =>
                  failedOver ? Effect.succeed(false) : memberSession.hasPendingBackgroundWork!,
                ),
              }
            : {}),
          ...(memberSession.hasPendingBackgroundWorkForThread
            ? {
                hasPendingBackgroundWorkForThread: (providerThread, options) =>
                  failedOver
                    ? Effect.succeed(false)
                    : memberSession.hasPendingBackgroundWorkForThread!(
                        rewriteProviderThreadForMember(providerThread, memberInstance),
                        options,
                      ),
              }
            : {}),
          ...(memberSession.owesBackgroundWake
            ? {
                owesBackgroundWake: (providerThread) =>
                  failedOver
                    ? Effect.succeed(false)
                    : memberSession.owesBackgroundWake!(
                        rewriteProviderThreadForMember(providerThread, memberInstance),
                      ),
              }
            : {}),
          ...(memberSession.getModelContextWindow
            ? {
                getModelContextWindow: (selection, cwd) =>
                  memberSession.getModelContextWindow!(
                    rewriteModelSelectionToMember(selection, memberId),
                    cwd,
                  ),
              }
            : {}),
          ...(memberSession.canReuseContextUsage
            ? {
                canReuseContextUsage: (previous, next) =>
                  memberSession.canReuseContextUsage!(
                    rewriteModelSelectionToMember(previous, memberId),
                    rewriteModelSelectionToMember(next, memberId),
                  ),
              }
            : {}),
          ...(memberSession.nativeTurnKept
            ? {
                nativeTurnKept: (input) =>
                  memberSession.nativeTurnKept!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                  }),
              }
            : {}),
          ...(memberSession.normalizeThreadLoadModelSelection
            ? {
                normalizeThreadLoadModelSelection: (selection) => ({
                  ...memberSession.normalizeThreadLoadModelSelection!(
                    rewriteModelSelectionToMember(selection, memberId),
                  ),
                  instanceId,
                }),
              }
            : {}),
          ensureThread: (input) => {
            currentModel = input.modelSelection.model;
            return memberSession
              .ensureThread({
                ...input,
                modelSelection: rewriteModelSelectionToMember(input.modelSelection, memberId),
                ...(input.existingProviderThread
                  ? {
                      existingProviderThread: rewriteProviderThreadForMember(
                        input.existingProviderThread,
                        memberInstance,
                      ),
                    }
                  : {}),
              })
              .pipe(
                Effect.tap(() => {
                  if (!needsFreshNativeThread) return Effect.void;
                  needsFreshNativeThread = false;
                  return poolRegistry.setThreadBinding({
                    threadId: openInput.threadId,
                    poolInstanceId: instanceId,
                    memberInstanceId: memberId,
                  });
                }),
                Effect.map((thread) =>
                  rewriteProviderThreadForPool(thread, memberId, currentModel),
                ),
              );
          },
          resumeThread: (input) => {
            if (input.modelSelection) currentModel = input.modelSelection.model;
            // Failing the resume makes turn start open a fresh session with the thread's history.
            if (needsFreshNativeThread) {
              return Effect.fail(
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: POOL_DRIVER_KIND,
                  providerSessionId: openInput.providerSessionId,
                  providerThreadId: input.providerThread.id,
                  cause: "The native conversation belongs to another pooled account.",
                }),
              );
            }
            return memberSession
              .resumeThread({
                ...input,
                providerThread: rewriteProviderThreadForMember(
                  input.providerThread,
                  memberInstance,
                ),
                ...(input.modelSelection
                  ? {
                      modelSelection: rewriteModelSelectionToMember(input.modelSelection, memberId),
                    }
                  : {}),
              })
              .pipe(
                Effect.map((thread) =>
                  rewriteProviderThreadForPool(thread, memberId, currentModel),
                ),
              );
          },
          ...(memberSession.injectHistory
            ? {
                injectHistory: (input) =>
                  memberSession.injectHistory!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                  }),
              }
            : {}),
          ...(memberSession.endRestartLoad
            ? {
                endRestartLoad: (input) =>
                  memberSession.endRestartLoad!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                  }),
              }
            : {}),
          ...(memberSession.retryRestartLoad
            ? {
                retryRestartLoad: (input) =>
                  memberSession.retryRestartLoad!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                  }),
              }
            : {}),
          startTurn: Effect.fn("PoolAdapter.startTurn")(function* (input) {
            currentModel = input.modelSelection.model;
            if (input.message.creationSource !== "provider") {
              failedOver = false;
            }
            activeTurnContext = {
              runId: input.runId,
              rootNodeId: input.rootNodeId,
              providerThread: input.providerThread,
              startedAtMs: yield* Clock.currentTimeMillis,
            };
            return yield* memberSession.startTurn({
              ...input,
              providerThread: rewriteProviderThreadForMember(input.providerThread, memberInstance),
              modelSelection: rewriteModelSelectionToMember(input.modelSelection, memberId),
            });
          }),
          ...(memberSession.resumeTurn
            ? {
                resumeTurn: Effect.fn("PoolAdapter.resumeTurn")(function* (input) {
                  currentModel = input.modelSelection.model;
                  activeTurnContext = {
                    runId: input.runId,
                    rootNodeId: input.rootNodeId,
                    providerThread: input.providerThread,
                    startedAtMs: yield* Clock.currentTimeMillis,
                  };
                  return yield* memberSession.resumeTurn!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                    modelSelection: rewriteModelSelectionToMember(input.modelSelection, memberId),
                  });
                }),
              }
            : {}),
          ...(memberSession.prepareCompaction
            ? {
                prepareCompaction: (input) =>
                  memberSession.prepareCompaction!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                    modelSelection: rewriteModelSelectionToMember(input.modelSelection, memberId),
                  }),
              }
            : {}),
          ...(memberSession.applyPreparedCompaction
            ? {
                applyPreparedCompaction: (input) =>
                  memberSession.applyPreparedCompaction!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                    modelSelection: rewriteModelSelectionToMember(input.modelSelection, memberId),
                  }).pipe(
                    Effect.map((thread) =>
                      thread === null
                        ? null
                        : rewriteProviderThreadForPool(thread, memberId, currentModel),
                    ),
                  ),
              }
            : {}),
          ...(memberSession.compactThread
            ? {
                compactThread: (input) => {
                  currentModel = input.modelSelection.model;
                  return memberSession.compactThread!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                    modelSelection: rewriteModelSelectionToMember(input.modelSelection, memberId),
                  });
                },
              }
            : {}),
          steerTurn: (input) => {
            if (input.modelSelection) currentModel = input.modelSelection.model;
            return memberSession.steerTurn({
              ...input,
              providerThread: rewriteProviderThreadForMember(input.providerThread, memberInstance),
              ...(input.modelSelection
                ? {
                    modelSelection: rewriteModelSelectionToMember(input.modelSelection, memberId),
                  }
                : {}),
            });
          },
          ...(memberSession.applyModelSelection
            ? {
                applyModelSelection: (input) => {
                  currentModel = input.modelSelection.model;
                  return memberSession.applyModelSelection!({
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                    modelSelection: rewriteModelSelectionToMember(input.modelSelection, memberId),
                  });
                },
              }
            : {}),
          ...(memberSession.applyThreadTitle
            ? {
                applyThreadTitle: (input) =>
                  memberSession.applyThreadTitle!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                  }),
              }
            : {}),
          ...(memberSession.stopTask
            ? {
                stopTask: (input) =>
                  memberSession.stopTask!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                  }),
              }
            : {}),
          ...(memberSession.awaitBackgroundTasks
            ? {
                awaitBackgroundTasks: (input) =>
                  memberSession.awaitBackgroundTasks!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                  }),
              }
            : {}),
          interruptTurn: (input) =>
            memberSession.interruptTurn({
              ...input,
              providerThread: rewriteProviderThreadForMember(input.providerThread, memberInstance),
            }),
          ...(memberSession.stopSubagent
            ? {
                stopSubagent: (input) =>
                  memberSession.stopSubagent!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                  }),
              }
            : {}),
          ...(memberSession.unloadThread
            ? {
                unloadThread: (input) =>
                  memberSession.unloadThread!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                  }),
              }
            : {}),
          ...(memberSession.isThreadArchived
            ? {
                isThreadArchived: (providerThread) =>
                  memberSession.isThreadArchived!(
                    rewriteProviderThreadForMember(providerThread, memberInstance),
                  ),
              }
            : {}),
          respondToRuntimeRequest: (input) => memberSession.respondToRuntimeRequest(input),
          readThreadSnapshot: (input) =>
            memberSession
              .readThreadSnapshot({
                ...input,
                providerThread: rewriteProviderThreadForMember(
                  input.providerThread,
                  memberInstance,
                ),
              })
              .pipe(
                Effect.map((snapshot) => ({
                  ...snapshot,
                  providerThread: rewriteProviderThreadForPool(
                    snapshot.providerThread,
                    memberId,
                    currentModel,
                  ),
                })),
              ),
          ...(memberSession.uploadFeedback
            ? {
                uploadFeedback: (input) =>
                  memberSession.uploadFeedback!({
                    ...input,
                    providerThread: rewriteProviderThreadForMember(
                      input.providerThread,
                      memberInstance,
                    ),
                  }),
              }
            : {}),
          ...(memberSession.mcpApps
            ? {
                mcpApps: {
                  listTools: (input) =>
                    memberSession.mcpApps!.listTools({
                      ...input,
                      providerThread: rewriteProviderThreadForMember(
                        input.providerThread,
                        memberInstance,
                      ),
                    }),
                  callTool: (input) =>
                    memberSession.mcpApps!.callTool({
                      ...input,
                      providerThread: rewriteProviderThreadForMember(
                        input.providerThread,
                        memberInstance,
                      ),
                    }),
                  readResource: (input) =>
                    memberSession.mcpApps!.readResource({
                      ...input,
                      providerThread: rewriteProviderThreadForMember(
                        input.providerThread,
                        memberInstance,
                      ),
                    }),
                },
              }
            : {}),
          ...(memberSession.mcpSignIn
            ? {
                mcpSignIn: {
                  start: (input) =>
                    memberSession.mcpSignIn!.start({
                      ...input,
                      providerThread: rewriteProviderThreadForMember(
                        input.providerThread,
                        memberInstance,
                      ),
                    }),
                  complete: (input) =>
                    memberSession.mcpSignIn!.complete({
                      ...input,
                      providerThread: rewriteProviderThreadForMember(
                        input.providerThread,
                        memberInstance,
                      ),
                    }),
                  ...(memberSession.mcpSignIn.reconnect
                    ? {
                        reconnect: (input) =>
                          memberSession.mcpSignIn!.reconnect!({
                            ...input,
                            providerThread: rewriteProviderThreadForMember(
                              input.providerThread,
                              memberInstance,
                            ),
                          }),
                      }
                    : {}),
                },
              }
            : {}),
          rollbackThread: (input) =>
            memberSession
              .rollbackThread({
                ...input,
                providerThread: rewriteProviderThreadForMember(
                  input.providerThread,
                  memberInstance,
                ),
              })
              .pipe(
                Effect.map((snapshot) => ({
                  ...snapshot,
                  providerThread: rewriteProviderThreadForPool(
                    snapshot.providerThread,
                    memberId,
                    currentModel,
                  ),
                })),
              ),
          forkThread: (input) =>
            memberSession
              .forkThread({
                ...input,
                sourceProviderThread: rewriteProviderThreadForMember(
                  input.sourceProviderThread,
                  memberInstance,
                ),
                ...(input.modelSelection
                  ? {
                      modelSelection: rewriteModelSelectionToMember(input.modelSelection, memberId),
                    }
                  : {}),
              })
              .pipe(
                Effect.map((thread) =>
                  rewriteProviderThreadForPool(thread, memberId, currentModel),
                ),
              ),
        };
        return wrappedSession;
      }),
    };

    const delegateTextGeneration = <I extends { modelSelection: ModelSelection }, O>(
      operation: string,
      invoke: (textGen: ProviderTextGeneration, input: I) => Effect.Effect<O, TextGenerationError>,
    ) =>
      Effect.fn(`PoolDriver.${operation}`)(function* (input: I) {
        const resolved = yield* resolveMemberForModel(input.modelSelection.model);
        if (!resolved) {
          return yield* new TextGenerationError({
            operation,
            detail: "Pool has no available member accounts.",
          });
        }
        return yield* invoke(resolved.memberInstance.textGeneration, {
          ...input,
          modelSelection: rewriteModelSelectionToMember(input.modelSelection, resolved.memberId),
        });
      });

    const textGeneration: ProviderTextGeneration = {
      generateTranscriptionPostProcessing: delegateTextGeneration(
        "generateTranscriptionPostProcessing",
        (tg, input) => tg.generateTranscriptionPostProcessing(input),
      ),
      generateCommitMessage: delegateTextGeneration("generateCommitMessage", (tg, input) =>
        tg.generateCommitMessage(input),
      ),
      generatePrContent: delegateTextGeneration("generatePrContent", (tg, input) =>
        tg.generatePrContent(input),
      ),
      generateBranchName: delegateTextGeneration("generateBranchName", (tg, input) =>
        tg.generateBranchName(input),
      ),
      generateThreadTitle: delegateTextGeneration("generateThreadTitle", (tg, input) =>
        tg.generateThreadTitle(input),
      ),
      generateReviewGuide: delegateTextGeneration("generateReviewGuide", (tg, input) =>
        tg.generateReviewGuide(input),
      ),
    };

    return {
      instanceId,
      driverKind: POOL_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: {
        resolveMaintenance: () => Effect.succeed(maintenance),
        getSnapshot,
        refresh,
        streamChanges,
        applyUsageLimits: () => Effect.void,
      },
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
