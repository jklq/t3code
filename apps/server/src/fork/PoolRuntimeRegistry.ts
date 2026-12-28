import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  type AntigravityModelFamily,
  poolCooldownKey,
  usageDisprovesPoolCooldown,
} from "@t3tools/shared/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";

export interface PoolThreadBinding {
  readonly poolInstanceId: ProviderInstanceId;
  readonly memberInstanceId: ProviderInstanceId;
  readonly updatedAt: string;
  /** The thread's native conversation lives on another account, so this one must start fresh. */
  readonly needsFreshNativeThread?: true;
}

/** Asks for the turn a member could not finish to continue in the same thread. */
export interface PoolFailoverRequest {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  /** Settles once the superseded member session has stopped. */
  readonly sessionStopped: Effect.Effect<void>;
}

interface UnhealthyMemberEntry {
  readonly untilMs: number;
  readonly quarantinedAtMs: number;
  readonly observedUsageCheckedAt?: string;
}

interface PersistedPoolState {
  readonly threadBindings: Record<string, PoolThreadBinding>;
  readonly cooldowns: Record<string, number>;
  /** When each cooldown's latest quota error arrived. */
  readonly cooldownsRecordedAt: Record<string, number>;
  readonly failoverDepths: Record<string, number>;
  readonly unhealthyMembers: Record<string, UnhealthyMemberEntry>;
}

const EMPTY_STATE: PersistedPoolState = {
  threadBindings: {},
  cooldowns: {},
  cooldownsRecordedAt: {},
  failoverDepths: {},
  unhealthyMembers: {},
};

const PersistedPoolStateSchema = Schema.Struct({
  threadBindings: Schema.Record(
    Schema.String,
    Schema.Struct({
      poolInstanceId: Schema.String,
      memberInstanceId: Schema.String,
      updatedAt: Schema.String,
      needsFreshNativeThread: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  cooldowns: Schema.Record(Schema.String, Schema.Number),
  cooldownsRecordedAt: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  failoverDepths: Schema.Record(Schema.String, Schema.Number),
  unhealthyMembers: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        untilMs: Schema.Number,
        quarantinedAtMs: Schema.Number,
        observedUsageCheckedAt: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});
const decodePersistedState = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedPoolStateSchema),
);

const MAX_PERSISTED_BINDINGS = 512;
// Usage read sooner than this after a quota error may not include it yet.
const COOLDOWN_USAGE_LAG_MS = 5 * 60_000;

function pruneState(state: PersistedPoolState, nowMs: number): PersistedPoolState {
  const cooldowns: Record<string, number> = {};
  const cooldownsRecordedAt: Record<string, number> = {};
  for (const [key, until] of Object.entries(state.cooldowns)) {
    if (Number.isFinite(until) && until > nowMs) {
      cooldowns[key] = until;
      cooldownsRecordedAt[key] = state.cooldownsRecordedAt[key] ?? 0;
    }
  }
  const entries = Object.entries(state.threadBindings);
  const kept =
    entries.length <= MAX_PERSISTED_BINDINGS
      ? entries
      : entries
          .toSorted(([, a], [, b]) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, MAX_PERSISTED_BINDINGS);
  const keptIds = new Set(kept.map(([id]) => id));
  const failoverDepths: Record<string, number> = {};
  for (const [id, depth] of Object.entries(state.failoverDepths)) {
    if (keptIds.has(id) && depth > 0) failoverDepths[id] = depth;
  }
  const unhealthyMembers: Record<string, UnhealthyMemberEntry> = {};
  for (const [id, entry] of Object.entries(state.unhealthyMembers)) {
    if (Number.isFinite(entry.untilMs) && entry.untilMs > nowMs) {
      unhealthyMembers[id] = entry;
    }
  }
  return {
    threadBindings: Object.fromEntries(kept),
    cooldowns,
    cooldownsRecordedAt,
    failoverDepths,
    unhealthyMembers,
  };
}

export interface PoolRuntimeRegistryHost {
  readonly getInstance: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderInstance | undefined>;
  readonly refreshInstance: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
}

export interface PoolRuntimeRegistryShape {
  readonly attachHost: (host: PoolRuntimeRegistryHost) => Effect.Effect<void>;
  readonly attachSubagentClassifier: (
    isSubagentThread: (threadId: ThreadId) => Effect.Effect<boolean>,
  ) => Effect.Effect<void>;
  readonly isSubagentThread: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly publishSnapshots: (snapshots: ReadonlyArray<ServerProvider>) => Effect.Effect<void>;
  readonly getSnapshots: Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly streamSnapshots: Stream.Stream<ReadonlyArray<ServerProvider>>;
  readonly getMemberInstance: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderInstance | undefined>;
  readonly refreshMemberInstance: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
  readonly getActiveSessionCounts: Effect.Effect<ReadonlyMap<ProviderInstanceId, number>>;
  readonly trackActiveSession: (
    memberInstanceId: ProviderInstanceId,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly withSelectionLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly getThreadBinding: (threadId: ThreadId) => Effect.Effect<PoolThreadBinding | undefined>;
  readonly setThreadBinding: (input: {
    readonly threadId: ThreadId;
    readonly poolInstanceId: ProviderInstanceId;
    readonly memberInstanceId: ProviderInstanceId;
    readonly needsFreshNativeThread?: boolean;
  }) => Effect.Effect<void>;
  readonly getFailoverDepth: (threadId: ThreadId) => Effect.Effect<number>;
  readonly setFailoverDepth: (threadId: ThreadId, depth: number) => Effect.Effect<void>;
  readonly getCooldowns: (nowMs: number) => Effect.Effect<ReadonlyMap<string, number>>;
  readonly recordCooldown: (input: {
    readonly memberInstanceId: ProviderInstanceId;
    readonly family: AntigravityModelFamily | "all";
    readonly resetAtMs: number;
  }) => Effect.Effect<void>;
  readonly getUnhealthyMemberIds: (nowMs: number) => Effect.Effect<ReadonlySet<ProviderInstanceId>>;
  readonly recordUnhealthyMember: (input: {
    readonly memberInstanceId: ProviderInstanceId;
    readonly untilMs: number;
    readonly observedUsageCheckedAt?: string | undefined;
  }) => Effect.Effect<void>;
  readonly clearUnhealthyMember: (memberInstanceId: ProviderInstanceId) => Effect.Effect<void>;
  readonly enqueueFailover: (request: PoolFailoverRequest) => Effect.Effect<void>;
  readonly takeFailover: Effect.Effect<PoolFailoverRequest>;
}

export class PoolRuntimeRegistry extends Context.Service<
  PoolRuntimeRegistry,
  PoolRuntimeRegistryShape
>()("t3/fork/PoolRuntimeRegistry") {}

const makeRegistryFromState = Effect.fn("PoolRuntimeRegistry.make")(function* (
  initialState: PersistedPoolState,
  persist: (next: PersistedPoolState) => Effect.Effect<void>,
) {
  const snapshotsRef = yield* SubscriptionRef.make<ReadonlyArray<ServerProvider>>([]);
  const hostRef = yield* Ref.make<PoolRuntimeRegistryHost | null>(null);
  const subagentClassifierRef = yield* Ref.make<
    ((threadId: ThreadId) => Effect.Effect<boolean>) | null
  >(null);
  const activeSessionsRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, number>>(new Map());
  const selectionLock = yield* Semaphore.make(1);
  const failoverQueue = yield* Queue.unbounded<PoolFailoverRequest>();
  const stateRef = yield* Ref.make<PersistedPoolState>(initialState);

  const updateState = Effect.fn("PoolRuntimeRegistry.updateState")(function* (
    fn: (current: PersistedPoolState, nowMs: number) => PersistedPoolState,
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const next = yield* Ref.updateAndGet(stateRef, (current) =>
      pruneState(fn(current, nowMs), nowMs),
    );
    yield* persist(next);
  });

  return PoolRuntimeRegistry.of({
    attachHost: Effect.fn("PoolRuntimeRegistry.attachHost")((host: PoolRuntimeRegistryHost) =>
      Ref.set(hostRef, host),
    ),
    attachSubagentClassifier: Effect.fn("PoolRuntimeRegistry.attachSubagentClassifier")(
      (classifier: (threadId: ThreadId) => Effect.Effect<boolean>) =>
        Ref.set(subagentClassifierRef, classifier),
    ),
    isSubagentThread: Effect.fn("PoolRuntimeRegistry.isSubagentThread")(function* (
      threadId: ThreadId,
    ) {
      const classifier = yield* Ref.get(subagentClassifierRef);
      if (classifier === null) return false;
      return yield* classifier(threadId).pipe(Effect.orElseSucceed(() => false));
    }),
    publishSnapshots: Effect.fn("PoolRuntimeRegistry.publishSnapshots")(function* (
      snapshots: ReadonlyArray<ServerProvider>,
    ) {
      yield* SubscriptionRef.set(snapshotsRef, snapshots);
      const current = yield* Ref.get(stateRef);
      const disproved = Object.keys(current.cooldowns).filter((key) =>
        snapshots.some(
          (snapshot) =>
            key.startsWith(`${snapshot.instanceId}:`) &&
            Date.parse(snapshot.usageLimits?.checkedAt ?? "") >=
              (current.cooldownsRecordedAt[key] ?? 0) + COOLDOWN_USAGE_LAG_MS &&
            usageDisprovesPoolCooldown(snapshot, key),
        ),
      );
      if (disproved.length > 0) {
        yield* updateState((state) => ({
          ...state,
          cooldowns: Object.fromEntries(
            Object.entries(state.cooldowns).filter(([key]) => !disproved.includes(key)),
          ),
        }));
      }
      if (Object.keys(current.unhealthyMembers).length === 0) return;
      const recoveredIds: string[] = [];
      for (const snapshot of snapshots) {
        const entry = current.unhealthyMembers[snapshot.instanceId];
        if (entry === undefined) continue;
        const limits = snapshot.usageLimits;
        if (!limits || limits.unavailable || limits.windows.length === 0) continue;
        const checkedAtMs = Date.parse(limits.checkedAt);
        if (
          Number.isFinite(checkedAtMs) &&
          checkedAtMs > entry.quarantinedAtMs &&
          (entry.observedUsageCheckedAt === undefined ||
            limits.checkedAt !== entry.observedUsageCheckedAt)
        ) {
          recoveredIds.push(snapshot.instanceId);
        }
      }
      if (recoveredIds.length === 0) return;
      yield* updateState((state) => {
        const nextUnhealthy = { ...state.unhealthyMembers };
        for (const id of recoveredIds) delete nextUnhealthy[id];
        return { ...state, unhealthyMembers: nextUnhealthy };
      });
    }),
    getSnapshots: SubscriptionRef.get(snapshotsRef),
    streamSnapshots: SubscriptionRef.changes(snapshotsRef),
    getMemberInstance: Effect.fn("PoolRuntimeRegistry.getMemberInstance")(function* (
      instanceId: ProviderInstanceId,
    ) {
      const host = yield* Ref.get(hostRef);
      if (host === null) return undefined;
      return yield* host.getInstance(instanceId);
    }),
    refreshMemberInstance: Effect.fn("PoolRuntimeRegistry.refreshMemberInstance")(function* (
      instanceId: ProviderInstanceId,
    ) {
      const host = yield* Ref.get(hostRef);
      if (host === null) return;
      yield* host.refreshInstance(instanceId);
    }),
    getActiveSessionCounts: Ref.get(activeSessionsRef),
    trackActiveSession: Effect.fn("PoolRuntimeRegistry.trackActiveSession")(function* (
      memberInstanceId: ProviderInstanceId,
    ) {
      yield* Effect.acquireRelease(
        Ref.update(activeSessionsRef, (current) => {
          const next = new Map(current);
          next.set(memberInstanceId, (next.get(memberInstanceId) ?? 0) + 1);
          return next;
        }),
        () =>
          Ref.update(activeSessionsRef, (current) => {
            const count = (current.get(memberInstanceId) ?? 0) - 1;
            const next = new Map(current);
            if (count <= 0) {
              next.delete(memberInstanceId);
            } else {
              next.set(memberInstanceId, count);
            }
            return next;
          }),
      );
    }),
    withSelectionLock: Effect.fn("PoolRuntimeRegistry.withSelectionLock")(
      <A, E, R>(effect: Effect.Effect<A, E, R>) => selectionLock.withPermits(1)(effect),
    ),
    getThreadBinding: Effect.fn("PoolRuntimeRegistry.getThreadBinding")((threadId: ThreadId) =>
      Ref.get(stateRef).pipe(Effect.map((state) => state.threadBindings[threadId])),
    ),
    setThreadBinding: Effect.fn("PoolRuntimeRegistry.setThreadBinding")(function* ({
      threadId,
      poolInstanceId,
      memberInstanceId,
      needsFreshNativeThread,
    }: {
      readonly threadId: ThreadId;
      readonly poolInstanceId: ProviderInstanceId;
      readonly memberInstanceId: ProviderInstanceId;
      readonly needsFreshNativeThread?: boolean;
    }) {
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      yield* updateState((current) => ({
        ...current,
        threadBindings: {
          ...current.threadBindings,
          [threadId]: {
            poolInstanceId,
            memberInstanceId,
            updatedAt,
            ...(needsFreshNativeThread === true ? { needsFreshNativeThread } : {}),
          },
        },
      }));
    }),
    getFailoverDepth: Effect.fn("PoolRuntimeRegistry.getFailoverDepth")((threadId: ThreadId) =>
      Ref.get(stateRef).pipe(Effect.map((state) => state.failoverDepths[threadId] ?? 0)),
    ),
    setFailoverDepth: Effect.fn("PoolRuntimeRegistry.setFailoverDepth")(
      (threadId: ThreadId, depth: number) =>
        updateState((current) => ({
          ...current,
          failoverDepths: {
            ...current.failoverDepths,
            [threadId]: depth,
          },
        })),
    ),
    getCooldowns: Effect.fn("PoolRuntimeRegistry.getCooldowns")((nowMs: number) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) => {
          const active = new Map<string, number>();
          for (const [key, until] of Object.entries(state.cooldowns)) {
            if (until > nowMs) active.set(key, until);
          }
          return active;
        }),
      ),
    ),
    recordCooldown: Effect.fn("PoolRuntimeRegistry.recordCooldown")(
      ({
        memberInstanceId,
        family,
        resetAtMs,
      }: {
        readonly memberInstanceId: ProviderInstanceId;
        readonly family: AntigravityModelFamily | "all";
        readonly resetAtMs: number;
      }) =>
        updateState((current, nowMs) => {
          const key = poolCooldownKey(memberInstanceId, family);
          const until = Math.max(resetAtMs, current.cooldowns[key] ?? 0);
          return {
            ...current,
            cooldowns: { ...current.cooldowns, [key]: until },
            cooldownsRecordedAt: { ...current.cooldownsRecordedAt, [key]: nowMs },
          };
        }),
    ),
    getUnhealthyMemberIds: Effect.fn("PoolRuntimeRegistry.getUnhealthyMemberIds")((nowMs: number) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) => {
          const active = new Set<ProviderInstanceId>();
          for (const [id, entry] of Object.entries(state.unhealthyMembers)) {
            if (entry.untilMs > nowMs) active.add(id as ProviderInstanceId);
          }
          return active;
        }),
      ),
    ),
    recordUnhealthyMember: Effect.fn("PoolRuntimeRegistry.recordUnhealthyMember")(
      ({
        memberInstanceId,
        untilMs,
        observedUsageCheckedAt,
      }: {
        readonly memberInstanceId: ProviderInstanceId;
        readonly untilMs: number;
        readonly observedUsageCheckedAt?: string | undefined;
      }) =>
        updateState((current, nowMs) => ({
          ...current,
          unhealthyMembers: {
            ...current.unhealthyMembers,
            [memberInstanceId]: {
              untilMs: Math.max(untilMs, current.unhealthyMembers[memberInstanceId]?.untilMs ?? 0),
              quarantinedAtMs: nowMs,
              ...(observedUsageCheckedAt === undefined ? {} : { observedUsageCheckedAt }),
            },
          },
        })),
    ),
    clearUnhealthyMember: Effect.fn("PoolRuntimeRegistry.clearUnhealthyMember")(
      (memberInstanceId: ProviderInstanceId) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef);
          if (!(memberInstanceId in current.unhealthyMembers)) return;
          yield* updateState((state) => {
            if (!(memberInstanceId in state.unhealthyMembers)) return state;
            const nextUnhealthy = { ...state.unhealthyMembers };
            delete nextUnhealthy[memberInstanceId];
            return { ...state, unhealthyMembers: nextUnhealthy };
          });
        }),
    ),
    enqueueFailover: Effect.fn("PoolRuntimeRegistry.enqueueFailover")(
      (request: PoolFailoverRequest) => Queue.offer(failoverQueue, request).pipe(Effect.asVoid),
    ),
    takeFailover: Queue.take(failoverQueue),
  });
});

export const makeMemoryPoolRuntimeRegistry = Effect.fn("PoolRuntimeRegistry.makeMemory")(
  function* () {
    return yield* makeRegistryFromState(EMPTY_STATE, () => Effect.void);
  },
);

const makePersistedPoolRuntimeRegistry = Effect.fn("PoolRuntimeRegistry.makePersisted")(function* (
  persistPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;

  let initialState = EMPTY_STATE;
  const raw = yield* fileSystem.readFileString(persistPath).pipe(Effect.orElseSucceed(() => null));
  if (raw !== null) {
    const decoded = decodePersistedState(raw);
    if (decoded._tag === "Some") {
      initialState = {
        threadBindings: Object.fromEntries(
          Object.entries(decoded.value.threadBindings).map(([id, binding]) => [
            id,
            {
              poolInstanceId: binding.poolInstanceId as ProviderInstanceId,
              memberInstanceId: binding.memberInstanceId as ProviderInstanceId,
              updatedAt: binding.updatedAt,
              ...(binding.needsFreshNativeThread === true ? { needsFreshNativeThread: true } : {}),
            },
          ]),
        ),
        cooldowns: { ...decoded.value.cooldowns },
        cooldownsRecordedAt: { ...decoded.value.cooldownsRecordedAt },
        failoverDepths: { ...decoded.value.failoverDepths },
        unhealthyMembers: { ...decoded.value.unhealthyMembers },
      };
    }
  }

  return yield* makeRegistryFromState(initialState, (next) =>
    writeFileStringAtomically({
      filePath: persistPath,
      contents: JSON.stringify(next, null, 2),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.ignoreCause({ log: true }),
    ),
  );
});

export const layer: Layer.Layer<
  PoolRuntimeRegistry,
  never,
  ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
> = Layer.effect(
  PoolRuntimeRegistry,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* makePersistedPoolRuntimeRegistry(
      path.join(config.stateDir, "fork-pool-state.json"),
    );
  }),
);

export const layerMemory: Layer.Layer<PoolRuntimeRegistry> = Layer.effect(
  PoolRuntimeRegistry,
  makeMemoryPoolRuntimeRegistry(),
);
