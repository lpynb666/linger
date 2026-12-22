import assert from "node:assert/strict";
import { test } from "node:test";
import { message } from "./example.ts";
import {
  createOllamaConfig,
  OLLAMA_GENERATION,
  OLLAMA_MODEL,
} from "./ollama.ts";

test("Ollama streaming returns usage and reports the first content chunk", async () => {
  const previousFetch = globalThis.fetch;
  let requestBody: Record<string, unknown> | undefined;
  globalThis.fetch = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const chunks = [
      JSON.stringify({
        message: { content: JSON.stringify({ alertType: "mention" }) },
        done: false,
      }) + "\n",
      JSON.stringify({
        message: { content: "" },
        done: true,
        prompt_eval_count: 123,
        eval_count: 7,
      }) + "\n",
    ];
    return new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(new TextEncoder().encode(chunk));
          }
          controller.close();
        },
      }),
      { status: 200 },
    );
  };
  try {
    const config = createOllamaConfig();
    let firstOutputCount = 0;
    const result = await config.model(
      {
        kind: "event",
        event: { ...message("mention", true), receivedAtMs: 50 },
      },
      {
        clock: { nowMs: () => 50, async sleepUntil() {} },
        signal: new AbortController().signal,
        firstOutput: () => firstOutputCount++,
      },
    );
    assert.equal(firstOutputCount, 1);
    assert.deepEqual(result, {
      alert: true,
      usage: { inputTokens: 123, outputTokens: 7 },
    });
    assert.equal(requestBody?.model, OLLAMA_MODEL);
    assert.deepEqual(requestBody?.options, OLLAMA_GENERATION);
  } finally {
    globalThis.fetch = previousFetch;
  }
});
