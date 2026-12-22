import assert from "node:assert/strict";
import { test } from "node:test";
import {
  boundaryTrace,
  demoConfig,
  demoTrace,
  digestPolicy,
  message,
} from "./example.ts";
import {
  createReplayEngine,
  createInMemoryRuntime,
  type HarnessConfig,
  type ReplayTrace,
  type ReplayVariant,
} from "./index.ts";

function replay(
  trace: ReplayTrace,
  {
    config = demoConfig,
    variant = "policy",
    concurrency = 1,
  }: {
    config?: HarnessConfig;
    variant?: ReplayVariant;
    concurrency?: 1 | 2;
  } = {},
) {
  return createReplayEngine().run(trace, {
    mode: "virtual",
    variant,
    concurrency,
    createRuntime: (options) => createInMemoryRuntime(options, config),
  });
}

test("the v0 timeline binds policy versions and closes windows before boundary arrivals", async () => {
  const { observations, metrics, pending } = await replay(boundaryTrace);
  assert.deepEqual(
    observations
      .filter((item) => item.kind === "route")
      .map(({ decision }) => [
        decision.eventId,
        decision.policyRevision,
        decision.action.kind,
      ]),
    [
      ["E1", 1, "record"],
      ["E2", 2, "digest"],
      ["E3", 2, "notify_now"],
      ["E4", 2, "digest"],
    ],
  );
  assert.deepEqual(
    observations
      .filter((item) => item.kind === "rejected")
      .map((item) => item.reason),
    ["duplicate"],
  );
  const deadline = boundaryTrace.startAtMs + 1_010;
  const digest = observations.findIndex(
    (item) =>
      item.kind === "model" &&
      item.workKind === "digest" &&
      item.stage === "enqueued" &&
      item.atMs === deadline,
  );
  const arrival = observations.findIndex(
    (item) => item.kind === "event_received" && item.event.eventId === "E4",
  );
  assert.ok(digest >= 0 && digest < arrival);
  assert.deepEqual(
    observations.flatMap((item) =>
      item.kind === "digest" ? [item.events.map((event) => event.eventId)] : [],
    ),
    [["E2"], ["E4"]],
  );
  assert.equal(metrics.alerts.onTime, 1);
  assert.deepEqual(metrics.chatQueueMs, [75]);
  assert.deepEqual(metrics.chatFirstOutputMs, [90]);
  assert.deepEqual(metrics.alertLatencyByTypeMs, {
    mention: [80],
  });
  assert.deepEqual(pending, { queued: 0, inFlight: 0, buffered: 0 });
});

test("conflicting retries and late revisions do not enter routing", async () => {
  const canceled = {
    ...message("canceled"),
    entity: { id: "meeting", revision: 8 },
  };
  const conflict = { ...canceled, attributes: { mentioned: true } };
  const late = {
    ...message("scheduled"),
    entity: { id: "meeting", revision: 7 },
  };
  const { observations } = await replay({
    ...boundaryTrace,
    steps: [canceled, conflict, late].map((event, atMs) => ({
      atMs,
      input: { kind: "event", event },
    })),
    expectedAlerts: [],
  });
  assert.deepEqual(
    observations
      .filter((item) => item.kind === "rejected")
      .map((item) => item.reason),
    ["conflict", "stale"],
  );
  assert.equal(observations.filter((item) => item.kind === "route").length, 1);
});

test("Chat policy changes take effect after model completion and reject a concurrent revision", async () => {
  const config: HarnessConfig = {
    ...demoConfig,
    classifyChat: () => "policy_translation",
    async model(work, { clock, signal }) {
      assert.equal(work.kind, "policy_translation");
      await clock.sleepUntil(clock.nowMs() + 10, signal);
      return {
        policy: digestPolicy,
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    },
  };
  const trace: ReplayTrace = {
    ...boundaryTrace,
    steps: [
      {
        atMs: 0,
        input: {
          kind: "chat",
          requestId: "change",
          text: "Summarize this group.",
        },
      },
      { atMs: 5, input: { kind: "event", event: message("before") } },
      { atMs: 10, input: { kind: "event", event: message("after") } },
    ],
    expectedAlerts: [],
    drainMs: 0,
  };
  const { observations, metrics, pending } = await replay(trace, { config });
  assert.deepEqual(
    observations
      .filter((item) => item.kind === "route")
      .map((item) => item.decision.policyRevision),
    [1, 2],
  );
  assert.deepEqual(metrics.chatCompletionMs, [10]);
  assert.deepEqual(metrics.tokens, {
    input: 10,
    output: 5,
    callsWithoutUsage: 0,
  });
  assert.equal(pending.buffered, 1);
  const conflict = await replay(
    {
      ...trace,
      steps: [
        trace.steps[0]!,
        {
          atMs: 5,
          input: {
            kind: "publish_policy",
            expectedRevision: 1,
            spec: digestPolicy,
          },
        },
      ],
      drainMs: 10,
    },
    { config },
  );
  assert.equal(
    conflict.observations.filter((item) => item.kind === "policy_published")
      .length,
    1,
  );
  assert.ok(
    conflict.observations.some(
      (item) => item.kind === "chat" && item.stage === "failed",
    ),
  );
});

test("both controls dispatch every signal with the same costs", async () => {
  for (const concurrency of [1, 2] as const) {
    const fifo = await replay(demoTrace, { variant: "per_event", concurrency });
    const priority = await replay(demoTrace, {
      variant: "priority_only",
      concurrency,
    });
    const policy = await replay(demoTrace, { concurrency });
    assert.equal(fifo.metrics.modelWaitMs.length, demoTrace.steps.length - 1);
    assert.deepEqual(priority.metrics.tokens, fifo.metrics.tokens);
    assert.ok(
      priority.metrics.chatFirstOutputMs[0]! <
        fifo.metrics.chatFirstOutputMs[0]!,
    );
    assert.equal(policy.metrics.alerts.onTime, 2);
    assert.deepEqual(Object.keys(policy.metrics.alertLatencyByTypeMs).sort(), [
      "meeting_cancellation",
      "mention",
    ]);
    assert.deepEqual(policy.pending, { queued: 0, inFlight: 0, buffered: 0 });
  }
});

test("the report snapshots pending work before cancellation", async () => {
  const { pending, observations } = await replay({
    ...boundaryTrace,
    steps: [
      { atMs: 0, input: { kind: "chat", requestId: "one", text: "First" } },
      { atMs: 1, input: { kind: "chat", requestId: "two", text: "Second" } },
    ],
    expectedAlerts: [],
    drainMs: 5,
  });
  assert.deepEqual(pending, { queued: 1, inFlight: 1, buffered: 0 });
  assert.equal(
    observations.filter((item) => item.kind === "model_finished").length,
    0,
  );
});
