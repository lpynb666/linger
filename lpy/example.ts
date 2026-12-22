import type {
  EventInput,
  PolicySpec,
  ReplayTrace,
  ReplayVariant,
} from "./contracts.ts";
import { createReplayEngine } from "./replay.ts";
import { createInMemoryRuntime, type HarnessConfig } from "./runtime.ts";

const chat = { kind: "chat", instanceId: "workspace-a" };
const camera = { kind: "camera", instanceId: "external-camera" };
const desktop = { kind: "desktop", instanceId: "local-screen" };
const microphone = { kind: "microphone", instanceId: "external-microphone" };
const calendar = { kind: "calendar", instanceId: "primary-calendar" };

export function message(eventId: string, mentioned = false): EventInput {
  return {
    schemaVersion: 1,
    source: chat,
    eventId,
    kind: "chat_message",
    attributes: { channelId: "project", mentioned },
    payload: { modality: "text", text: `Project update ${eventId}` },
  };
}

const initialPolicy: PolicySpec = {
  schemaVersion: 1,
  rules: [
    {
      id: "project-mention",
      match: {
        sourceKind: "chat",
        attributeEquals: { channelId: "project", mentioned: true },
      },
      action: { kind: "notify_now", via: "model" },
    },
    {
      id: "meeting-cancellation",
      match: { kind: "meeting_cancellation" },
      action: { kind: "notify_now", via: "model" },
    },
  ],
  defaultAction: { kind: "record" },
};

export const digestPolicy: PolicySpec = {
  ...initialPolicy,
  rules: [
    ...initialPolicy.rules,
    {
      id: "project-digest",
      match: { sourceKind: "chat", attributeEquals: { channelId: "project" } },
      action: { kind: "digest", windowMs: 1_000, groupBy: "source" },
    },
  ],
};

export const boundaryTrace: ReplayTrace = {
  schemaVersion: 1,
  startAtMs: 1_800_000_000_000,
  initialPolicy,
  steps: [
    { atMs: 0, input: { kind: "event", event: message("E1") } },
    {
      atMs: 10,
      input: {
        kind: "publish_policy",
        expectedRevision: 1,
        spec: digestPolicy,
      },
    },
    { atMs: 10, input: { kind: "event", event: message("E2") } },
    { atMs: 12, input: { kind: "event", event: message("E2") } },
    { atMs: 20, input: { kind: "event", event: message("E3", true) } },
    {
      atMs: 25,
      input: {
        kind: "chat",
        requestId: "C1",
        text: "Summarize recent activity.",
      },
    },
    { atMs: 1_010, input: { kind: "event", event: message("E4") } },
  ],
  expectedAlerts: [
    {
      event: { source: chat, eventId: "E3" },
      alertType: "mention",
      earliestOffsetMs: 20,
      deadlineOffsetMs: 120,
    },
  ],
  drainMs: 1_100,
};

export const demoTrace: ReplayTrace = {
  ...boundaryTrace,
  expectedAlerts: [
    ...boundaryTrace.expectedAlerts.map((alert) => ({
      ...alert,
      deadlineOffsetMs: 1_020,
    })),
    {
      event: { source: calendar, eventId: "meeting-canceled" },
      alertType: "meeting_cancellation",
      earliestOffsetMs: 30,
      deadlineOffsetMs: 1_030,
    },
  ],
  steps: [
    ...boundaryTrace.steps.slice(0, 4),
    ...Array.from({ length: 30 }, (_, index) => ({
      atMs: 15,
      input: { kind: "event" as const, event: message(`burst-${index}`) },
    })),
    ...boundaryTrace.steps.slice(4, 6),
    {
      atMs: 30,
      input: {
        kind: "event",
        event: {
          schemaVersion: 1,
          source: calendar,
          eventId: "meeting-canceled",
          kind: "meeting_cancellation",
          entity: { id: "planning-review", revision: 2 },
          payload: {
            modality: "text",
            text: "The planning review you organize was canceled.",
          },
        },
      },
    },
    {
      atMs: 35,
      input: {
        kind: "event",
        event: {
          schemaVersion: 1,
          source: camera,
          eventId: "camera-1",
          kind: "camera_frame",
          payload: {
            modality: "image",
            evidence: { uri: "fixtures/camera-1.jpg", mediaType: "image/jpeg" },
            description: "Simulated external camera frame",
          },
        },
      },
    },
    {
      atMs: 40,
      input: {
        kind: "event",
        event: {
          schemaVersion: 1,
          source: desktop,
          eventId: "screen-1",
          kind: "screenshot",
          payload: {
            modality: "image",
            evidence: { uri: "fixtures/screen-1.png", mediaType: "image/png" },
            description: "Simulated local screen capture",
          },
        },
      },
    },
    {
      atMs: 45,
      input: {
        kind: "event",
        event: {
          schemaVersion: 1,
          source: microphone,
          eventId: "audio-1",
          kind: "audio_clip",
          payload: {
            modality: "audio",
            evidence: { uri: "fixtures/audio-1.wav", mediaType: "audio/wav" },
            transcript: "Simulated microphone sample",
          },
        },
      },
    },
    ...boundaryTrace.steps.slice(6),
  ],
  drainMs: 12_000,
};

export const demoConfig: HarnessConfig = {
  sources: [chat, camera, desktop, microphone, calendar],
  maxWindowMs: 60_000,
  async model(work, { clock, signal, firstOutput }) {
    const start = clock.nowMs();
    if (work.kind === "chat") {
      await clock.sleepUntil(start + 15, signal);
      firstOutput();
    }
    await clock.sleepUntil(start + 80, signal);
    return {
      alert:
        work.kind === "event" &&
        (work.event.attributes?.mentioned === true ||
          work.event.kind === "meeting_cancellation"),
      usage: {
        inputTokens: work.kind === "digest" ? 150 : 100,
        outputTokens: 20,
      },
    };
  },
};

if (import.meta.main) {
  const engine = createReplayEngine();
  const variants: ReplayVariant[] = ["per_event", "priority_only", "policy"];
  for (const concurrency of [1, 2] as const) {
    for (const variant of variants) {
      const { metrics, pending } = await engine.run(demoTrace, {
        mode: "virtual",
        variant,
        concurrency,
        createRuntime: (options) => createInMemoryRuntime(options, demoConfig),
      });
      console.log(
        JSON.stringify({ variant, concurrency, pending, ...metrics }),
      );
    }
  }
}
