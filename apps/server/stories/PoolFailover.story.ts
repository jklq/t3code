import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";
import * as Effect from "effect/Effect";

import { failoverContinuation } from "../src/fork/PoolCoordinator.ts";
import { PoolDriver } from "../src/fork/PoolDriver.ts";
import * as PoolRuntimeRegistry from "../src/fork/PoolRuntimeRegistry.ts";
import type { ProviderEventBuilder } from "../testkit/story/ProviderEvents.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import { type CommandBuilder, projectionOf } from "../testkit/story/ThreadCommands.ts";

const model = "gemini-4-neon";
const poolId = ProviderInstanceId.make("pool");
const account = { driver: "antigravity", capabilities: AcpProviderCapabilities };

const memberSnapshot = (
  instanceId: ProviderInstanceId,
  driver: ServerProvider["driver"],
): ServerProvider => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.5.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-24T01:00:00.000Z",
  models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

/** The real Pool provider in front of the story's stub accounts. */
const pooled = Effect.fn("PoolStory.pooled")(function* (
  members: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>,
) {
  const registry = yield* PoolRuntimeRegistry.makeMemoryPoolRuntimeRegistry();
  yield* registry.attachHost({
    getInstance: (id) => {
      const orchestrationAdapter = members.find((member) => member.instanceId === id);
      return Effect.succeed(
        orchestrationAdapter === undefined
          ? undefined
          : // The pool reads only these fields of a member it opens a session on.
            ({
              instanceId: id,
              driverKind: orchestrationAdapter.driver,
              enabled: true,
              orchestrationAdapter,
            } as ProviderInstance),
      );
    },
    refreshInstance: () => Effect.void,
  });
  yield* registry.publishSnapshots(
    members.map(({ instanceId, driver }) => memberSnapshot(instanceId, driver)),
  );
  const pool = yield* PoolDriver.create({
    instanceId: poolId,
    displayName: "Pool",
    accentColor: undefined,
    environment: [],
    enabled: true,
    config: {
      memberDriver: "antigravity",
      memberInstanceIds: members.map(({ instanceId }) => instanceId),
    },
  }).pipe(Effect.provideService(PoolRuntimeRegistry.PoolRuntimeRegistry, registry));
  return [pool.orchestrationAdapter, ...members];
});

/** The pool ends this turn as completed, so no failed run shows that it was read. */
const quotaReached = (threadId: ThreadId): ProviderEventBuilder => {
  const failed = Provider.turnFailed(threadId, {
    class: "usage_limit",
    message: "Individual quota reached.",
    resetInMs: 7_200_000,
  });
  return {
    ...failed,
    build: (turn, ctx) => Effect.map(failed.build(turn, ctx), ({ events }) => ({ events })),
  };
};

/** What the failover worker sends for the turn that hit the quota. */
const continuation = (threadId: ThreadId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: "pool failover continuation",
  threadId,
  build: (ctx, tid) =>
    Effect.map(projectionOf(ctx.orchestrator, tid), ({ runs, messages }) => {
      const runId = runs[1]!.id;
      return failoverContinuation({
        threadId: tid,
        runId,
        messages: messages.filter((message) => message.runId === runId && message.role === "user"),
      });
    }),
});

describe("Spec: Pool account failover", () => {
  const story = Story.make({
    name: "pool-failover",
    defaultModel: { instanceId: poolId, model },
    providers: { one: account, two: account },
    wrapAdapters: (stubs) => pooled(stubs).pipe(Effect.scoped, Effect.orDie),
  });
  const { one, two } = story.providers;

  it.effect("subagents that finish after the quota is gone wake the same thread", () => {
    const parent = Thread.ref("pool-parent");
    const first = Thread.ref("pool-first");
    const second = Thread.ref("pool-second");
    const delegate = (prompt: string, as: typeof first) =>
      Story.when(Thread.delegate(parent, prompt, { as, completionWake: "always" }));
    return story(
      Story.runningTurn(parent, "find the bugs"),
      delegate("audit A", first),
      Story.turnStarts(first, /audit A/),
      delegate("audit B", second),
      Story.turnStarts(second, /audit B/),
      Story.emit(Provider.assistantMessage(parent, "AUDITS_STARTED")),
      Story.emit(Provider.turnCompleted(parent)),

      Story.emit(Provider.assistantMessage(first, "FOUND_A")),
      Story.emit(Provider.turnCompleted(first)),
      Story.turnStarts(parent, /FOUND_A|task_status/, { provider: one }),
      Story.emit(quotaReached(parent)),
      Story.call(one.interruptTurn, { threadId: parent }),
      Story.succeed(one.interruptTurn),

      Story.emit(Provider.assistantMessage(second, "FOUND_B")),
      Story.emit(Provider.turnCompleted(second)),
      // The other account never saw this conversation, so it gets the history once.
      Story.turnStarts(parent, /AUDITS_STARTED[\s\S]*FOUND_B/, { provider: two }),
      Story.emit(Provider.turnCompleted(parent)),
      // The first report reached only the turn that hit the quota, so the continuation repeats it.
      Story.when(continuation(parent)),
      Story.turnStarts(parent, /^Continue where you left off\.[\s\S]*FOUND_A/, { provider: two }),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(parent, "keep going")),
      Story.turnStarts(parent, "keep going", { provider: two }),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(
        parent,
        Array.from({ length: 5 }, () => "completed" as const),
      ),
      Story.projection(parent, ({ turnItems }) => {
        assert.deepEqual(
          turnItems.flatMap((item) => (item.type === "system_notice" ? [item.message] : [])),
          ["one reached its usage limit. Continuing with two."],
        );
      }),
    );
  });
});
