import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  createInMemoryRuntime,
  createReplayEngine,
  exportReplayBundle,
  loadReplayBundle,
  readEvidence,
} from "./index.ts";
import type { ReplayTrace } from "./contracts.ts";
import { recordingTrace } from "./recording.ts";

test("a real microphone replay bundle relocates and delivers its reminder once", async () => {
  const temporaryDirectory = await mkdtemp(
    path.join(os.tmpdir(), "lpy-microphone-replay-"),
  );
  try {
    const recordingBytes = Buffer.from("deterministic audio evidence");
    const evidenceDirectory = path.join(temporaryDirectory, "source");
    const firstBundleDirectory = path.join(temporaryDirectory, "first");
    const relocatedBundleDirectory = path.join(temporaryDirectory, "relocated");
    await mkdir(path.join(evidenceDirectory, "data"), { recursive: true });
    await writeFile(
      path.join(evidenceDirectory, "data", "recording.m4a"),
      recordingBytes,
    );
    const trace: ReplayTrace = structuredClone(recordingTrace);
    const eventStep = trace.steps[0];
    assert.equal(eventStep?.input.kind, "event");
    if (eventStep?.input.kind !== "event") {
      throw new Error("Expected audio event");
    }
    eventStep.input.event.payload.evidence!.uri = "data/recording.m4a";

    await exportReplayBundle(trace, evidenceDirectory, firstBundleDirectory);
    await cp(firstBundleDirectory, relocatedBundleDirectory, {
      recursive: true,
    });
    const bundle = await loadReplayBundle(relocatedBundleDirectory);
    assert.deepEqual(
      await readEvidence(bundle, "data/recording.m4a"),
      recordingBytes,
    );

    const source = { kind: "microphone", instanceId: "laptop-microphone" };
    const report = await createReplayEngine().run(bundle.trace, {
      mode: "virtual",
      variant: "policy",
      concurrency: 1,
      createRuntime: (options) =>
        createInMemoryRuntime(options, {
          sources: [source],
          maxWindowMs: 60_000,
          model() {
            throw new Error("The template reminder must bypass the model");
          },
        }),
    });
    assert.equal(report.metrics.alerts.onTime, 1);
    assert.equal(report.metrics.alerts.duplicate, 0);
    assert.deepEqual(report.metrics.alertLatencyByTypeMs, {
      spoken_reminder: [0],
    });
    assert.equal(
      report.observations.filter((item) => item.kind === "alert").length,
      1,
    );
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("a replay bundle rejects evidence changed after export", async () => {
  const temporaryDirectory = await mkdtemp(
    path.join(os.tmpdir(), "lpy-microphone-integrity-"),
  );
  try {
    const bundleDirectory = path.join(temporaryDirectory, "bundle");
    const eventStep = structuredClone(recordingTrace.steps[0]);
    assert.equal(eventStep?.input.kind, "event");
    if (eventStep?.input.kind !== "event") {
      throw new Error("Expected audio event");
    }
    eventStep.input.event.payload.evidence!.uri = "recording.m4a";
    const trace: ReplayTrace = {
      ...recordingTrace,
      steps: [eventStep],
    };
    await writeFile(path.join(temporaryDirectory, "recording.m4a"), "original");
    await exportReplayBundle(trace, temporaryDirectory, bundleDirectory);
    await writeFile(path.join(bundleDirectory, "recording.m4a"), "modified");
    await assert.rejects(
      loadReplayBundle(bundleDirectory),
      /integrity check failed/,
    );
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
