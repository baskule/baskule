import { assert, describe, it } from "@effect/vitest";
import { type OrchestrationV2ThreadProjection, ProviderDriverKind } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../Story.ts";

const errorText = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) => (item.type === "error" ? [item.failure.message] : []));

/** High-consequence regression guards migrated from RunExecutionService. */
describe("Regressions: Run Execution", () => {
  const story = Story.make({ name: "run-execution-regressions" });

  it.effect("[#25715] Stop wins over a provider start that is still in flight", () => {
    const t1 = Thread.ref("stop-during-start");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "first")),
      Story.call(Provider.startTurn, { threadId: t1, text: "first" }),

      // Stop commits while the provider is still accepting the prompt.
      Story.when(Thread.stop(t1)),
      Story.runs(t1, ["interrupted"]),
    );
  });

  it.effect(
    "[PR #15442] keeps Stop when the provider reports completion while the interrupt is in flight",
    () => {
      const t1 = Thread.ref("stop-wins-finalization");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.stop(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.emit(Provider.noWait(Provider.turnCompleted(t1))),
        Story.succeed(Provider.interruptTurn),
        Story.runs(t1, ["interrupted"]),
      );
    },
  );

  it.effect("[#54037] a failed first turn keeps its checkpoint and the thread baseline", () => {
    const t1 = Thread.ref("failed-turn-checkpoint");
    return story(
      Story.runningTurn(t1, "first"),
      Story.emit(Provider.turnFailed(t1, { message: "model overloaded" })),
      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => {
        const run = p.runs[0]!;
        assert.isNotNull(run.checkpointId);
        assert.deepEqual(
          p.checkpoints.map((checkpoint) => checkpoint.ordinalWithinScope).toSorted(),
          [0, 1],
        );
      }),
    );
  });

  it.effect.each(["structured", "unstructured"] as const)(
    "[#23019] fails the run with a curated message for a %s turn-start rejection",
    (shape) => {
      const t1 = Thread.ref(`start-rejected-${shape}`);
      const detail = "private provider diagnostic";
      return story(
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "read the attachment")),
        Story.call(Provider.startTurn, { threadId: t1 }),
        Story.fail(
          Provider.startTurn,
          Provider.startError(
            shape === "structured"
              ? new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: ProviderDriverKind.make("codex"),
                  reason: "attachment_unreadable",
                  detail,
                })
              : new Error(detail),
          ),
        ),
        Story.runs(t1, ["failed"]),
        // baskule: members see what to do next, never the provider's raw diagnostics.
        Story.projection(t1, (p) => {
          const messages = errorText(p).join("\n");
          assert.include(
            messages,
            shape === "structured"
              ? "The provider could not start this turn: an attachment could not be read."
              : "The provider could not start this turn.",
          );
          assert.notInclude(messages, detail);
        }),
      );
    },
  );

  it.effect(
    "[#37290] fails the run and ends its running command when the provider process exits",
    () => {
      const t1 = Thread.ref("process-exit");
      return story(
        Story.runningTurn(t1, "run the tests"),
        Story.emit(Provider.commandItem(t1, { id: "cmd:tests", command: "vp test" })),
        Story.emit(Provider.streamFailed(t1, { cause: "provider process exited" })),
        // The dead process cannot take the interrupt either.
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.fail(Provider.interruptTurn, Provider.interruptError("provider already exited")),
        Story.runs(t1, ["failed"]),
        Story.projection(t1, (p) => {
          assert.isTrue(
            errorText(p).some((message) =>
              message.includes("provider event stream closed unexpectedly"),
            ),
          );
          assert.notEqual(p.turnItems.find((item) => item.id === "cmd:tests")?.status, "running");
        }),
      );
    },
  );

  it.effect("[#19127] fails the run when its event stream ends without a terminal", () => {
    const t1 = Thread.ref("stream-eof");
    return story(
      Story.runningTurn(t1, "work"),
      Story.emit(Provider.streamEnded(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => {
        assert.isTrue(
          p.providerThreads.every((providerThread) => providerThread.status === "idle"),
        );
      }),
    );
  });

  it.effect(
    "[#19127] cancels an in-flight run on shutdown without recording a provider failure",
    () => {
      const t1 = Thread.ref("stream-shutdown");
      const recovering = Story.make({
        name: "run-execution-shutdown",
        continueThreadsAfterServerUpdate: false,
      });
      return recovering(
        Story.runningTurn(t1, "work"),
        // Recovery cancels the run; shutdown never reports it as a provider failure.
        Story.reconcile("shutdown"),
        Story.runs(t1, ["cancelled"]),
        Story.projection(t1, (p) => assert.deepEqual(errorText(p), [])),
      );
    },
  );

  const streamEnds: ReadonlyArray<{
    readonly name: string;
    readonly raisedByT3: boolean;
    readonly expected: "failed" | "running";
  }> = [
    { name: "[#37290] a dead provider fails it", raisedByT3: false, expected: "failed" },
    {
      name: "[#40724] a release T3 started leaves it to Stop",
      raisedByT3: true,
      expected: "running",
    },
  ];
  it.effect.each(streamEnds)(
    "a native child that outlived its root when the stream ends: $name",
    ({ raisedByT3, expected }) => {
      const parent = Thread.ref(`outlived-parent-${raisedByT3 ? "released" : "dead"}`);
      const child = Thread.ref(`outlived-child-${raisedByT3 ? "released" : "dead"}`);
      return story(
        Story.runningTurn(parent, "spawn and finish"),
        Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.streamFailed(parent, { cause: "provider process exited", raisedByT3 })),
        Story.runs(parent, ["completed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, expected);
        }),
      );
    },
  );

  it.effect(
    "[PR #21615] a superseded attempt's late terminal cannot overwrite its replacement or cascade into its children",
    () => {
      const t1 = Thread.ref("stale-attempt");
      const child = Thread.ref("stale-attempt-child");
      let checkpointsBefore = 0;
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.restart(t1, "replacement")),
        Story.turnInterrupts(t1),
        Story.turnStarts(t1, "replacement"),
        Story.emit(Provider.nativeChild(t1, { child, status: "running" })),
        Story.projection(t1, (p) => {
          checkpointsBefore = p.checkpoints.length;
        }),

        // The first attempt reports late, after the replacement took over.
        Story.emit(Provider.noWait(Provider.fromPreviousTurn(Provider.turnCompleted(t1)))),
        Story.projection(t1, (p) => {
          assert.equal(p.runs.at(-1)?.status, "running");
          assert.equal(p.subagents[0]?.status, "running");
          assert.equal(p.checkpoints.length, checkpointsBefore);
        }),
        Story.emit(Provider.nativeChild(t1, { child, status: "completed" })),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect("[PR #35710] captures a fork's baseline before prompting the provider", () => {
    const forkStory = Story.make({ name: "run-execution-fork-baseline" });
    const parent = Thread.ref("baseline-parent");
    const fork = Thread.ref("baseline-fork");
    return forkStory(
      Story.runningTurn(parent, "explore"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.fork(parent, fork)),
      Story.when(Thread.send(fork, "try another approach")),
      Story.call(Provider.forkThread, { threadId: fork }),
      Story.succeed(Provider.forkThread),
      Story.turnStarts(fork),
      Story.emit(Provider.turnCompleted(fork)),
      // The baseline the fork captured before its first prompt is a usable checkpoint.
      Story.projection(fork, (p) => {
        const baseline = p.checkpoints.find((checkpoint) => checkpoint.ordinalWithinScope === 0);
        assert.equal(baseline?.status, "ready");
      }),
    );
  });

  it.effect(
    "[#17154] Stop settles a run's native children and a late child completion cannot reopen them",
    () => {
      const parent = Thread.ref("stop-cascade-parent");
      const child = Thread.ref("stop-cascade-child");
      return story(
        Story.runningTurn(parent, "spawn a helper"),
        Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
        Story.when(Thread.stop(parent)),
        Story.turnInterrupts(parent),
        Story.projection(parent, (p) => assert.equal(p.subagents[0]?.status, "interrupted")),
        Story.emit(
          Provider.noWait(
            Provider.nativeChild(parent, {
              child,
              status: "completed",
              result: "should-not-apply",
            }),
          ),
        ),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "interrupted");
          assert.isNull(p.subagents[0]?.result ?? null);
        }),
      );
    },
  );

  it.effect("baskule: renews the thread's MCP credential only while its turn runs", () => {
    const t1 = Thread.ref("mcp-liveness");
    const touched: Array<string> = [];
    const recording = Story.make({
      name: "run-execution-mcp-liveness",
      touchMcpCredential: (threadId) => Effect.sync(() => touched.push(threadId)),
    });
    let touchedAtEnd = 0;
    return recording(
      Story.runningTurn(t1, "a long turn without MCP traffic"),
      Story.projection(t1, () => assert.deepEqual(touched, [t1])),
      Story.advance("2 hours"),
      Story.projection(t1, () => assert.deepEqual(touched, [t1, t1, t1])),

      Story.emit(Provider.turnCompleted(t1)),
      Story.projection(t1, () => {
        touchedAtEnd = touched.length;
      }),
      Story.advance("42 hours"),
      Story.projection(t1, () => assert.lengthOf(touched, touchedAtEnd)),
    );
  });
});
