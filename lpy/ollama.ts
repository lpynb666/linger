import type { EventRecord } from "./contracts.ts";
import type { HarnessConfig, ModelResult, ModelWork } from "./runtime.ts";

export const OLLAMA_MODEL = "qwen3:1.7b-q4_K_M";
export const OLLAMA_GENERATION = {
  seed: 51,
  temperature: 0,
  top_p: 1,
  top_k: 1,
  num_ctx: 4_096,
  num_predict: 96,
  repeat_penalty: 1,
} as const;

interface OllamaChunk {
  message?: { content?: string };
  done?: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

interface OllamaOptions {
  baseUrl?: string;
  model?: string;
}

export function createOllamaConfig(options: OllamaOptions = {}): HarnessConfig {
  const baseUrl = (options.baseUrl ?? "http://127.0.0.1:11434").replace(
    /\/$/,
    "",
  );
  const model = options.model ?? OLLAMA_MODEL;
  return {
    sources: [
      { kind: "chat", instanceId: "workspace-a" },
      { kind: "camera", instanceId: "external-camera" },
      { kind: "desktop", instanceId: "local-screen" },
      { kind: "microphone", instanceId: "external-microphone" },
      { kind: "calendar", instanceId: "primary-calendar" },
    ],
    maxWindowMs: 60_000,
    async model(work, { signal, firstOutput }) {
      const response = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal,
        body: JSON.stringify({
          model,
          stream: true,
          think: false,
          ...(work.kind === "event"
            ? {
                format: {
                  type: "object",
                  properties: {
                    alertType: {
                      type: "string",
                      enum: ["mention", "meeting_cancellation", "none"],
                    },
                  },
                  required: ["alertType"],
                  additionalProperties: false,
                },
              }
            : {}),
          messages: [{ role: "user", content: promptFor(work) }],
          options: OLLAMA_GENERATION,
        }),
      });
      if (!response.ok) {
        throw new Error(`Ollama returned HTTP ${response.status}`);
      }
      if (response.body === null) {
        throw new Error("Ollama response has no body");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      let content = "";
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            if (line.trim().length === 0) continue;
            const chunk = parseChunk(line);
            if (chunk.error !== undefined)
              throw new Error("Ollama stream failed");
            const delta = chunk.message?.content ?? "";
            if (delta.length > 0) {
              content += delta;
              firstOutput();
            }
            if (chunk.done === true) {
              inputTokens = chunk.prompt_eval_count;
              outputTokens = chunk.eval_count;
            }
          }
        }
        if (pending.trim().length > 0) {
          const chunk = parseChunk(pending);
          if (chunk.error !== undefined)
            throw new Error("Ollama stream failed");
          content += chunk.message?.content ?? "";
          if (chunk.done === true) {
            inputTokens = chunk.prompt_eval_count;
            outputTokens = chunk.eval_count;
          }
        }
      } finally {
        reader.releaseLock();
      }
      const usage =
        inputTokens === undefined || outputTokens === undefined
          ? undefined
          : { inputTokens, outputTokens };
      return resultFor(work, content, usage);
    },
  };
}

function promptFor(work: ModelWork): string {
  if (work.kind === "chat") {
    return [
      "You are the text assistant for a personal agent.",
      "Answer the user directly in one short sentence.",
      work.text,
    ].join("\n");
  }
  if (work.kind === "policy_translation") {
    return "Return JSON with an empty policy rules list and record as the default action.";
  }
  if (work.kind === "digest") {
    return [
      "Summarize this event batch in one short sentence.",
      `Event count: ${work.count}`,
      `Sample payload: ${payloadText(work.preview)}`,
    ].join("\n");
  }
  return [
    "Classify this personal-agent event.",
    'Reply with JSON only: {"alertType":"mention"|"meeting_cancellation"|"none"}.',
    "Use mention for a direct mention of the user.",
    "Use meeting_cancellation for a canceled meeting the user organizes.",
    "Use none for routine messages and unrelated updates.",
    `Event kind: ${work.event.kind}`,
    `Structured attributes: ${JSON.stringify(work.event.attributes ?? {})}`,
    `Event content: ${payloadText(work.event)}`,
  ].join("\n");
}

function payloadText(work: EventRecord): string {
  const payload = work.payload;
  switch (payload.modality) {
    case "text":
      return payload.text;
    case "audio":
      return payload.transcript ?? "Audio evidence is available.";
    case "image":
      return payload.description ?? "Image evidence is available.";
  }
}

function resultFor(
  work: ModelWork,
  content: string,
  usage: { inputTokens: number; outputTokens: number } | undefined,
): ModelResult {
  if (work.kind === "event") {
    const alertType = parseAlertType(content);
    return {
      ...(alertType === "none" ? {} : { alert: true }),
      ...(usage === undefined ? {} : { usage }),
    };
  }
  if (work.kind === "chat") {
    return usage === undefined ? {} : { usage };
  }
  return usage === undefined ? {} : { usage };
}

function parseAlertType(
  content: string,
): "mention" | "meeting_cancellation" | "none" {
  const match =
    /\{[^}]*"alertType"\s*:\s*"(mention|meeting_cancellation|none)"[^}]*\}/.exec(
      content,
    );
  const result = match?.[1];
  if (result === "mention" || result === "meeting_cancellation") return result;
  return "none";
}

function parseChunk(line: string): OllamaChunk {
  const value: unknown = JSON.parse(line);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Invalid Ollama response chunk");
  }
  return value as OllamaChunk;
}
