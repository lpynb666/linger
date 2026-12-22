export interface EventSource {
  kind: string;
  instanceId: string;
}

export interface EventKey {
  source: EventSource;
  eventId: string;
}

export interface EvidenceRef {
  uri: string;
  mediaType: string;
}

export type EventPayload =
  | { modality: "text"; text: string; evidence?: EvidenceRef }
  | { modality: "audio"; evidence: EvidenceRef; transcript?: string }
  | { modality: "image"; evidence: EvidenceRef; description?: string };

export type AttributeValue = string | number | boolean;

export interface EventInput extends EventKey {
  schemaVersion: 1;
  kind: string;
  entity?: { id: string; revision?: number };
  occurredAtMs?: number;
  attributes?: Record<string, AttributeValue>;
  payload: EventPayload;
}

export interface EventRecord extends EventInput {
  receivedAtMs: number;
}

export interface EventMatch {
  sourceKind?: string;
  sourceInstanceId?: string;
  kind?: string;
  modality?: EventPayload["modality"];
  attributeEquals?: Record<string, AttributeValue>;
}

export type DefaultAction = { kind: "record" } | { kind: "ignore" };
export type PolicyAction =
  | { kind: "notify_now"; via: "template" | "model" }
  | { kind: "digest"; windowMs: number; groupBy: "source" | "entity" }
  | DefaultAction;

export interface PolicyRule {
  id: string;
  match: EventMatch;
  action: PolicyAction;
}

export interface PolicySpec {
  schemaVersion: 1;
  rules: readonly PolicyRule[];
  defaultAction: DefaultAction;
}

export interface PublishedPolicy extends PolicySpec {
  revision: number;
  publishedAtMs: number;
}

export interface RoutingDecision extends EventKey {
  receivedAtMs: number;
  policyRevision: number;
  ruleId: string | null;
  action: PolicyAction;
  groupingFallback?: "source";
}

export interface PublishPolicy {
  expectedRevision: number;
  spec: PolicySpec;
}

export interface PolicyStore {
  current(): Promise<PublishedPolicy>;
  publish(input: PublishPolicy): Promise<PublishedPolicy>;
}

export type ReplayInput =
  | { kind: "event"; event: EventInput }
  | { kind: "chat"; requestId: string; text: string }
  | ({ kind: "publish_policy" } & PublishPolicy);

export interface ReplayStep {
  atMs: number;
  input: ReplayInput;
}

export interface ExpectedAlert {
  event: EventKey;
  alertType: string;
  earliestOffsetMs: number;
  deadlineOffsetMs: number;
}

export interface ReplayTrace {
  schemaVersion: 1;
  startAtMs: number;
  initialPolicy: PolicySpec;
  steps: readonly ReplayStep[];
  expectedAlerts: readonly ExpectedAlert[];
  drainMs: number;
}

export interface Clock {
  nowMs(): number;
  sleepUntil(atMs: number, signal?: AbortSignal): Promise<void>;
}

export interface PendingWork {
  queued: number;
  inFlight: number;
  buffered: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export type WorkKind = "chat" | "policy_translation" | "event" | "digest";

export type RuntimeObservation =
  | { kind: "event_received"; event: EventKey; atMs: number }
  | { kind: "route"; decision: RoutingDecision }
  | {
      kind: "rejected";
      event: EventKey;
      atMs: number;
      reason: "duplicate" | "conflict" | "stale";
    }
  | {
      kind: "policy_published";
      revision: number;
      atMs: number;
      requestId?: string;
    }
  | { kind: "alert" | "digest"; atMs: number; events: readonly EventKey[] }
  | {
      kind: "chat";
      requestId: string;
      stage:
        | "submitted"
        | "model_started"
        | "first_output"
        | "completed"
        | "failed";
      atMs: number;
    }
  | {
      kind: "model";
      callId: string;
      workKind: WorkKind;
      stage: "enqueued" | "started";
      atMs: number;
    }
  | {
      kind: "model_finished";
      callId: string;
      outcome: "completed" | "failed" | "canceled";
      atMs: number;
      usage?: TokenUsage;
    };

export interface ReplayRuntime {
  accept(input: ReplayInput): Promise<void>;
  pending(): PendingWork;
  close(): Promise<void>;
}

export type ReplayVariant = "per_event" | "priority_only" | "policy";

export interface RuntimeOptions {
  clock: Clock;
  initialPolicy: PolicySpec;
  variant: ReplayVariant;
  concurrency: 1 | 2;
  observe(observation: RuntimeObservation): void;
}

export type CreateReplayRuntime = (
  input: RuntimeOptions,
) => Promise<ReplayRuntime>;

export interface ReplayOptions {
  mode: "virtual" | "timed";
  variant: ReplayVariant;
  concurrency: 1 | 2;
  createRuntime: CreateReplayRuntime;
}

export interface ReplayReport {
  observations: readonly RuntimeObservation[];
  pending: PendingWork;
  metrics: {
    alerts: {
      onTime: number;
      late: number;
      early: number;
      missed: number;
      unexpected: number;
      duplicate: number;
    };
    alertLatencyMs: readonly number[];
    alertLatencyByTypeMs: Readonly<Record<string, readonly number[]>>;
    missedByType: Readonly<Record<string, number>>;
    chatQueueMs: readonly number[];
    chatFirstOutputMs: readonly number[];
    chatCompletionMs: readonly number[];
    modelWaitMs: readonly number[];
    tokens: { input: number; output: number; callsWithoutUsage: number };
  };
}

export interface ReplayEngine {
  run(trace: ReplayTrace, options: ReplayOptions): Promise<ReplayReport>;
}

export function eventKeyId(event: EventKey): string {
  return JSON.stringify([
    event.source.kind,
    event.source.instanceId,
    event.eventId,
  ]);
}
