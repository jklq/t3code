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
import { projectionOf } from "../testkit/story/ThreadCommands.ts";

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
  registry: PoolRuntimeRegistry.PoolRuntimeRegistryShape,
  members: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>,
) {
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

describe("Spec: Pool account failover", () => {
  const setup = Effect.gen(function* () {
    const registry = yield* PoolRuntimeRegistry.makeMemoryPoolRuntimeRegistry();
    const story = Story.make({
      name: "pool-failover",
      defaultModel: { instanceId: poolId, model },
      providers: { one: account, two: account },
      wrapAdapters: (stubs) => pooled(registry, stubs).pipe(Effect.scoped, Effect.orDie),
    });
    /** Creates the thread and connects the pool to the story's orchestrator, as the server does. */
    const startParent = (threadId: ThreadId, prompt: string) => {
      const create = Thread.create(threadId);
      return [
        Story.when({
          ...create,
          build: (ctx, tid) =>
            registry
              .attachContinuation((id, runId) =>
                Effect.gen(function* () {
                  const { messages } = yield* projectionOf(ctx.orchestrator, id);
                  yield* ctx.orchestrator.dispatch(
                    failoverContinuation({
                      threadId: id,
                      runId,
                      messages: messages.filter(
                        (message) => message.runId === runId && message.role === "user",
                      ),
                    }),
                  );
                  return true;
                }).pipe(Effect.orDie),
              )
              .pipe(
                Effect.andThen(
                  create.peerId === undefined
                    ? create.build(ctx, tid)
                    : Effect.die("creating a thread names no peer"),
                ),
              ),
        }),
        Story.when(Thread.send(threadId, prompt)),
        ...Story.turnStarts(threadId, prompt),
      ];
    };
    return { story, startParent, ...story.providers };
  });
  const delegate = (parent: ThreadId, prompt: string, as: ThreadId) =>
    Story.when(Thread.delegate(parent, prompt, { as, completionWake: "always" }));

  it.effect("a wake that hits the quota continues in the same thread on another account", () =>
    Effect.gen(function* () {
      const { story, startParent, one, two } = yield* setup;
      const parent = Thread.ref("pool-parent");
      const first = Thread.ref("pool-first");
      const second = Thread.ref("pool-second");
      yield* story(
        startParent(parent, "find the bugs"),
        delegate(parent, "audit A", first),
        Story.turnStarts(first, /audit A/),
        delegate(parent, "audit B", second),
        Story.turnStarts(second, /audit B/),
        Story.emit(Provider.assistantMessage(parent, "AUDITS_STARTED")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(first, "FOUND_A")),
        Story.emit(Provider.turnCompleted(first)),
        Story.turnStarts(parent, /FOUND_A/, { provider: one }),
        Story.emit(quotaReached(parent)),
        Story.call(one.interruptTurn, { threadId: parent }),
        Story.succeed(one.interruptTurn),

        // The other account never saw this conversation, so it gets the history once, with the
        // report that only the failed turn had received.
        Story.turnStarts(
          parent,
          /AUDITS_STARTED[\s\S]*Continue where you left off\.[\s\S]*FOUND_A/,
          { provider: two },
        ),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "keep going")),
        Story.turnStarts(parent, "keep going", { provider: two }),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, ({ runs, turnItems }) => {
          assert.isTrue(runs.every((run) => run.status === "completed"));
          assert.deepEqual(
            turnItems.flatMap((item) => (item.type === "system_notice" ? [item.message] : [])),
            ["one reached its usage limit. Continuing with two."],
          );
        }),
      );
    }),
  );

  it.effect("a subagent that hits the quota moves on, and its parent only hears the result", () =>
    Effect.gen(function* () {
      const { story, startParent, one, two } = yield* setup;
      const parent = Thread.ref("pool-lead");
      const child = Thread.ref("pool-child");
      yield* story(
        startParent(parent, "find the bugs"),
        delegate(parent, "audit A", child),
        Story.turnStarts(child, /audit A/, { provider: two }),
        Story.emit(Provider.assistantMessage(parent, "AUDITS_STARTED")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(quotaReached(child)),
        Story.call(two.interruptTurn, { threadId: child }),
        Story.succeed(two.interruptTurn),
        Story.runs(parent, ["completed"]),
        Story.turnStarts(child, /audit A[\s\S]*Continue where you left off\./, { provider: one }),
        Story.emit(Provider.assistantMessage(child, "FOUND_A")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /\[completed\][\s\S]*FOUND_A/, { provider: one }),
        Story.emit(Provider.turnCompleted(parent)),
      );
    }),
  );

  it.effect("a resumed subagent skips the account that ran out while it was idle", () =>
    Effect.gen(function* () {
      const { story, startParent, one, two } = yield* setup;
      const parent = Thread.ref("pool-boss");
      const other = Thread.ref("pool-other");
      const idle = Thread.ref("pool-idle");
      yield* story(
        startParent(parent, "find the bugs"),
        delegate(parent, "audit A", other),
        Story.turnStarts(other, /audit A/, { provider: two }),
        delegate(parent, "audit B", idle),
        Story.turnStarts(idle, /audit B/, { provider: one }),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(idle, "FOUND_B")),
        Story.emit(Provider.turnCompleted(idle)),
        Story.turnStarts(parent, /FOUND_B/, { provider: one }),
        Story.emit(quotaReached(parent)),
        Story.call(one.interruptTurn, { threadId: parent }),
        Story.succeed(one.interruptTurn),
        Story.turnStarts(parent, /FOUND_B/, { provider: two }),

        Story.when(Thread.send(idle, "dig deeper")),
        Story.turnStarts(idle, /FOUND_B[\s\S]*dig deeper/, { provider: two }),
      );
    }),
  );
});
