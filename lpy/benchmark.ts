import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { demoTrace } from "./example.ts";
import {
  OLLAMA_GENERATION,
  OLLAMA_MODEL,
  createOllamaConfig,
} from "./ollama.ts";
import { createReplayEngine } from "./replay.ts";
import { createInMemoryRuntime } from "./runtime.ts";

const baseUrl = (process.argv[2] ?? "http://127.0.0.1:11434").replace(
  /\/$/,
  "",
);
const outputPath = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "reports",
  "ollama-qwen3-1.7b-q4_K_M.json",
);
const tagsResponse = await fetch(`${baseUrl}/api/tags`);
if (!tagsResponse.ok)
  throw new Error(
    `Ollama tags request failed with HTTP ${tagsResponse.status}`,
  );
const tags = (await tagsResponse.json()) as {
  models?: Array<{ name?: string; model?: string }>;
};
if (
  !tags.models?.some(
    (item) => item.name === OLLAMA_MODEL || item.model === OLLAMA_MODEL,
  )
) {
  throw new Error(
    `Pull ${OLLAMA_MODEL} in Ollama before running this benchmark.`,
  );
}
const warmup = await fetch(`${baseUrl}/api/generate`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: OLLAMA_MODEL,
    prompt: "Ready.",
    stream: false,
    think: false,
    keep_alive: "10m",
    options: { ...OLLAMA_GENERATION, num_predict: 1 },
  }),
});
if (!warmup.ok) {
  throw new Error(`Ollama warmup failed with HTTP ${warmup.status}`);
}

const config = createOllamaConfig({ baseUrl });
const engine = createReplayEngine();
const runs = [];
for (const concurrency of [1, 2] as const) {
  for (const variant of ["per_event", "priority_only", "policy"] as const) {
    process.stderr.write(`Running ${variant}, concurrency ${concurrency}\n`);
    const startedAt = new Date().toISOString();
    const performanceStart = performance.now();
    const report = await engine.run(demoTrace, {
      mode: "timed",
      variant,
      concurrency,
      createRuntime: (options) => createInMemoryRuntime(options, config),
    });
    runs.push({
      variant,
      concurrency,
      startedAt,
      elapsedWallMs: Math.round(performance.now() - performanceStart),
      pendingAtCutoff: report.pending,
      metrics: report.metrics,
      observations: report.observations,
    });
  }
}

const result = {
  schemaVersion: 1,
  model: OLLAMA_MODEL,
  endpoint: baseUrl,
  generation: OLLAMA_GENERATION,
  trace: {
    name: "synthetic-burst-v1",
    inputSteps: demoTrace.steps.length,
    expectedAlertTypes: demoTrace.expectedAlerts.map(
      (alert) => alert.alertType,
    ),
    endOffsetMs: (demoTrace.steps.at(-1)?.atMs ?? 0) + demoTrace.drainMs,
  },
  runs,
};
await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
process.stdout.write(`${outputPath}\n`);
