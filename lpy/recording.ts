import assert from "node:assert/strict";
import { cp, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createReplayEngine, createInMemoryRuntime } from "./index.ts";
import type { EventInput, ReplayTrace } from "./contracts.ts";
import { exportReplayBundle, loadReplayBundle, readEvidence } from "./pack.ts";

const root = import.meta.dirname;
const sourceAudioUri = "data/\u5f55\u97f3 (2).m4a";
const microphone = { kind: "microphone", instanceId: "laptop-microphone" };

const reminder: EventInput = {
  schemaVersion: 1,
  source: microphone,
  eventId: "recording-reminder-001",
  kind: "spoken_reminder_request",
  occurredAtMs: 1_170,
  attributes: {
    intent: "reminder",
    attentionRequired: true,
    transcriptStartMs: 1_170,
    transcriptEndMs: 7_610,
  },
  payload: {
    modality: "audio",
    evidence: { uri: sourceAudioUri, mediaType: "audio/mp4" },
    transcript:
      "\u7ed9\u6211\u505a\u4e00\u4e2a\u63d0\u9192\u8bd5\u4e0b\uff0c\u63d0\u9192\u6211\u660e\u5929\u65e9\u4e0a10\u70b9\u949f\u5f00\u4f1a",
  },
};

export const recordingTrace: ReplayTrace = {
  schemaVersion: 1,
  startAtMs: 1_800_000_000_000,
  initialPolicy: {
    schemaVersion: 1,
    rules: [
      {
        id: "spoken-reminder-now",
        match: {
          sourceKind: "microphone",
          modality: "audio",
          attributeEquals: { intent: "reminder", attentionRequired: true },
        },
        action: { kind: "notify_now", via: "template" },
      },
    ],
    defaultAction: { kind: "record" },
  },
  steps: [{ atMs: 7_610, input: { kind: "event", event: reminder } }],
  expectedAlerts: [
    {
      event: { source: microphone, eventId: reminder.eventId },
      alertType: "spoken_reminder",
      earliestOffsetMs: 7_610,
      deadlineOffsetMs: 7_710,
    },
  ],
  drainMs: 100,
};

if (import.meta.main) {
  const bundleDirectory = path.join(root, "replays", "microphone-reminder");
  await exportReplayBundle(recordingTrace, root, bundleDirectory);
  const movedBundleDirectory = await mkdtemp(
    path.join(os.tmpdir(), "lpy-microphone-replay-"),
  );
  try {
    await cp(bundleDirectory, path.join(movedBundleDirectory, "bundle"), {
      recursive: true,
    });
    const bundle = await loadReplayBundle(
      path.join(movedBundleDirectory, "bundle"),
    );
    const evidence = await readEvidence(bundle, sourceAudioUri);
    const report = await createReplayEngine().run(bundle.trace, {
      mode: "virtual",
      variant: "policy",
      concurrency: 1,
      createRuntime: (options) =>
        createInMemoryRuntime(options, {
          sources: [microphone],
          maxWindowMs: 60_000,
          model() {
            throw new Error("The template reminder must bypass the model");
          },
        }),
    });

    const alerts = report.observations.filter((item) => item.kind === "alert");
    assert.equal(evidence.length, 184_200);
    assert.equal(report.metrics.alerts.onTime, 1);
    assert.equal(report.metrics.alerts.duplicate, 0);
    assert.equal(alerts.length, 1);
    console.log(
      JSON.stringify({
        recordingBytes: evidence.length,
        reminderAlerts: alerts.length,
        duplicateAlerts: report.metrics.alerts.duplicate,
        alertLatencyMs: report.metrics.alertLatencyByTypeMs.spoken_reminder,
        modelCalls: report.observations.filter((item) => item.kind === "model")
          .length,
        evidenceIntegrity: "passed",
        replayAfterRelocation: "passed",
      }),
    );
  } finally {
    await rm(movedBundleDirectory, { recursive: true, force: true });
  }
}
