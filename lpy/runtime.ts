import { setMaxListeners } from "node:events";
import { isDeepStrictEqual } from "node:util";
import {
  eventKeyId,
  type Clock,
  type EventInput,
  type EventKey,
  type EventRecord,
  type EventSource,
  type PendingWork,
  type PolicyStore,
  type PolicySpec,
  type PublishedPolicy,
  type PublishPolicy,
  type ReplayInput,
  type ReplayRuntime,
  type RoutingDecision,
  type RuntimeOptions,
  type TokenUsage,
} from "./contracts.ts";
import {
  firstMatchingRule,
  sourceId,
  validateEvent,
  validatePolicy,
} from "./policy.ts";

export type ModelWork =
  | { kind: "chat"; requestId: string; text: string }
  | { kind: "policy_translation"; requestId: string; text: string }
  | { kind: "event"; event: EventRecord }
  | {
      kind: "digest";
      policyRevision: number;
      count: number;
      firstReceivedAtMs: number;
      lastReceivedAtMs: number;
      preview: EventRecord;
      events: readonly EventKey[];
    };

export interface ModelResult {
  usage?: TokenUsage;
  alert?: boolean;
  policy?: PolicySpec;
}

export interface ModelContext {
  clock: Clock;
  signal: AbortSignal;
  firstOutput(): void;
}

export interface HarnessConfig {
  sources: readonly EventSource[];
  maxWindowMs: number;
  classifyChat?(text: string): "chat" | "policy_translation";
  model(work: ModelWork, context: ModelContext): Promise<ModelResult>;
}

export interface InMemoryHarness extends ReplayRuntime, PolicyStore {
  getEvent(key: EventKey): EventRecord | undefined;
}

interface Job {
  callId: string;
  work: ModelWork;
  done(result: ModelResult): void;
  firstOutput?(): void;
  failed?(): void;
}

interface Batch {
  revision: number;
  events: EventRecord[];
  first: EventRecord;
  deadline: number;
}

const priorities = { chat: 0, policy_translation: 0, event: 1, digest: 2 };

class InMemoryRuntime implements InMemoryHarness {
  readonly #options: RuntimeOptions;
  readonly #config: HarnessConfig;
  readonly #sources: Set<string>;
  readonly #seen = new Map<string, EventInput>();
  readonly #records = new Map<string, EventRecord>();
  readonly #entities = new Map<string, number>();
  readonly #batches = new Map<string, Batch>();
  readonly #queue: Job[] = [];
  readonly #running = new Set<Promise<void>>();
  readonly #shutdown = new AbortController();
  #policy: PublishedPolicy;
  #nextCall = 1;

  constructor(options: RuntimeOptions, config: HarnessConfig) {
    this.#options = options;
    this.#config = config;
    this.#sources = new Set(config.sources.map(sourceId));
    // Every open batch registers its own cancellation listener.
    setMaxListeners(0, this.#shutdown.signal);
    if (!Number.isSafeInteger(config.maxWindowMs) || config.maxWindowMs < 1) {
      throw new RangeError("maxWindowMs must be a positive safe integer");
    }
    validatePolicy(options.initialPolicy, config.sources, config.maxWindowMs);
    this.#policy = {
      ...structuredClone(options.initialPolicy),
      revision: 1,
      publishedAtMs: this.#now(),
    };
  }

  async current(): Promise<PublishedPolicy> {
    return structuredClone(this.#policy);
  }

  getEvent(key: EventKey): EventRecord | undefined {
    return structuredClone(this.#records.get(eventKeyId(key)));
  }

  async publish(input: PublishPolicy): Promise<PublishedPolicy> {
    this.#shutdown.signal.throwIfAborted();
    return structuredClone(this.#publish(input));
  }

  #publish(
    { expectedRevision, spec }: PublishPolicy,
    requestId?: string,
  ): PublishedPolicy {
    if (expectedRevision !== this.#policy.revision) {
      throw new RangeError("Policy revision conflict");
    }
    validatePolicy(spec, this.#config.sources, this.#config.maxWindowMs);
    const atMs = this.#now();
    this.#policy = {
      ...structuredClone(spec),
      revision: expectedRevision + 1,
      publishedAtMs: atMs,
    };
    this.#options.observe({
      kind: "policy_published",
      revision: this.#policy.revision,
      atMs,
      ...(requestId === undefined ? {} : { requestId }),
    });
    return this.#policy;
  }

  async accept(input: ReplayInput): Promise<void> {
    this.#shutdown.signal.throwIfAborted();
    if (input.kind === "publish_policy") {
      this.#publish(input);
    } else if (input.kind === "event") {
      this.#receive(input.event);
    } else {
      this.#chat(input.requestId, input.text);
    }
  }

  #now(): number {
    return this.#options.clock.nowMs();
  }

  #receive(input: EventInput): void {
    validateEvent(input);
    if (!this.#sources.has(sourceId(input.source)))
      throw new TypeError("Unregistered event source");
    const event = structuredClone(input);
    const atMs = this.#now();
    const key = toEventKey(event);
    this.#options.observe({ kind: "event_received", event: key, atMs });
    const record = { ...event, receivedAtMs: atMs };
    if (this.#options.variant !== "policy") {
      this.#eventJob(record, false);
      return;
    }
    const id = eventKeyId(event);
    const previous = this.#seen.get(id);
    if (previous !== undefined) {
      const reason = isDeepStrictEqual(previous, event)
        ? "duplicate"
        : "conflict";
      this.#options.observe({ kind: "rejected", event: key, atMs, reason });
      return;
    }
    this.#seen.set(id, event);
    const entity = event.entity;
    if (entity?.revision !== undefined) {
      const entityKey = eventKeyId({
        source: event.source,
        eventId: entity.id,
      });
      const revision = this.#entities.get(entityKey);
      if (revision !== undefined && entity.revision < revision) {
        this.#options.observe({
          kind: "rejected",
          event: key,
          atMs,
          reason: "stale",
        });
        return;
      }
      this.#entities.set(entityKey, entity.revision);
    }
    const policy = this.#policy;
    const rule = firstMatchingRule(policy, event);
    const action = rule?.action ?? policy.defaultAction;
    const fallback =
      action.kind === "digest" &&
      action.groupBy === "entity" &&
      entity === undefined;
    const decision: RoutingDecision = {
      ...key,
      receivedAtMs: atMs,
      policyRevision: policy.revision,
      ruleId: rule?.id ?? null,
      action: structuredClone(action),
      ...(fallback ? { groupingFallback: "source" } : {}),
    };
    this.#options.observe({ kind: "route", decision });
    if (action.kind === "ignore") return;
    this.#records.set(id, record);
    if (action.kind === "notify_now") {
      if (action.via === "template") {
        this.#options.observe({ kind: "alert", atMs, events: [key] });
      } else {
        this.#eventJob(record, true);
      }
    }
    if (action.kind === "digest") {
      const group = action.groupBy === "entity" ? (entity?.id ?? null) : null;
      const batchKey = JSON.stringify([
        policy.revision,
        decision.ruleId,
        sourceId(event.source),
        group,
      ]);
      this.#buffer(batchKey, decision.policyRevision, record, action.windowMs);
    }
  }

  #eventJob(event: EventRecord, forceAlert: boolean): void {
    this.#enqueue({
      work: { kind: "event", event },
      done: (result) => {
        if (forceAlert || result.alert === true) {
          this.#options.observe({
            kind: "alert",
            atMs: this.#now(),
            events: [toEventKey(event)],
          });
        }
      },
    });
  }

  #buffer(
    key: string,
    revision: number,
    event: EventRecord,
    windowMs: number,
  ): void {
    const current = this.#batches.get(key);
    if (current && current.deadline > event.receivedAtMs) {
      current.events.push(event);
      return;
    }
    if (current) this.#flush(key, current);
    const batch = {
      revision,
      first: event,
      events: [event],
      deadline: event.receivedAtMs + windowMs,
    };
    this.#batches.set(key, batch);
    void this.#options.clock
      .sleepUntil(batch.deadline, this.#shutdown.signal)
      .then(
        () => this.#flush(key, batch),
        () => {},
      );
  }

  #flush(key: string, batch: Batch): void {
    if (this.#shutdown.signal.aborted || this.#batches.get(key) !== batch)
      return;
    this.#batches.delete(key);
    const events = batch.events.map(toEventKey);
    this.#enqueue({
      work: {
        kind: "digest",
        policyRevision: batch.revision,
        count: events.length,
        firstReceivedAtMs: batch.first.receivedAtMs,
        lastReceivedAtMs:
          batch.events.at(-1)?.receivedAtMs ?? batch.first.receivedAtMs,
        preview: batch.first,
        events,
      },
      done: () =>
        this.#options.observe({ kind: "digest", atMs: this.#now(), events }),
    });
  }

  #chat(requestId: string, text: string): void {
    const kind = this.#config.classifyChat?.(text) ?? "chat";
    const expectedRevision = this.#policy.revision;
    const observe = (
      stage:
        | "submitted"
        | "model_started"
        | "first_output"
        | "completed"
        | "failed",
    ) =>
      this.#options.observe({
        kind: "chat",
        requestId,
        stage,
        atMs: this.#now(),
      });
    let outputSeen = false;
    const firstOutput = () => {
      if (outputSeen) return;
      outputSeen = true;
      observe("first_output");
    };
    observe("submitted");
    this.#enqueue({
      work: { kind, requestId, text },
      ...(kind === "chat" ? { firstOutput } : {}),
      done: (result) => {
        if (kind === "policy_translation") {
          if (result.policy === undefined)
            throw new TypeError("Model omitted policy");
          this.#publish({ expectedRevision, spec: result.policy }, requestId);
        }
        firstOutput();
        observe("completed");
      },
      failed: () => observe("failed"),
    });
  }

  #enqueue(input: Omit<Job, "callId">): void {
    const job = { ...input, callId: String(this.#nextCall++) };
    this.#queue.push(job);
    this.#options.observe({
      kind: "model",
      callId: job.callId,
      workKind: job.work.kind,
      stage: "enqueued",
      atMs: this.#now(),
    });
    this.#dispatch();
  }

  #dispatch(): void {
    while (
      !this.#shutdown.signal.aborted &&
      this.#running.size < this.#options.concurrency &&
      this.#queue.length > 0
    ) {
      let next = 0;
      if (this.#options.variant !== "per_event") {
        next = this.#queue.reduce(
          (best, job, index, queue) =>
            priorities[job.work.kind] < priorities[queue[best]!.work.kind]
              ? index
              : best,
          0,
        );
      }
      const [job] = this.#queue.splice(next, 1);
      if (job === undefined) break;
      const running = this.#run(job);
      this.#running.add(running);
      void running.then(() => {
        this.#running.delete(running);
        this.#dispatch();
      });
    }
  }

  async #run(job: Job): Promise<void> {
    const { callId } = job;
    const signal = this.#shutdown.signal;
    this.#options.observe({
      kind: "model",
      callId,
      workKind: job.work.kind,
      stage: "started",
      atMs: this.#now(),
    });
    if (job.work.kind === "chat") {
      this.#options.observe({
        kind: "chat",
        requestId: job.work.requestId,
        stage: "model_started",
        atMs: this.#now(),
      });
    }
    let usage: TokenUsage | undefined;
    let outcome: "completed" | "failed" | "canceled";
    try {
      const result = await this.#config.model(structuredClone(job.work), {
        clock: this.#options.clock,
        signal,
        firstOutput: () => {
          if (!signal.aborted) job.firstOutput?.();
        },
      });
      usage = result.usage;
      signal.throwIfAborted();
      job.done(result);
      outcome = "completed";
    } catch {
      outcome = signal.aborted ? "canceled" : "failed";
      if (!signal.aborted) job.failed?.();
    }
    this.#options.observe({
      kind: "model_finished",
      callId,
      outcome,
      atMs: this.#now(),
      ...(usage === undefined ? {} : { usage }),
    });
  }

  pending(): PendingWork {
    return {
      queued: this.#queue.length,
      inFlight: this.#running.size,
      buffered: [...this.#batches.values()].reduce(
        (count, batch) => count + batch.events.length,
        0,
      ),
    };
  }

  async close(): Promise<void> {
    this.#shutdown.abort();
    this.#queue.length = 0;
    this.#batches.clear();
    await Promise.all(this.#running);
  }
}

function toEventKey({ source, eventId }: EventKey): EventKey {
  return { source: { ...source }, eventId };
}

export async function createInMemoryRuntime(
  options: RuntimeOptions,
  config: HarnessConfig,
): Promise<InMemoryHarness> {
  return new InMemoryRuntime(options, {
    ...config,
    sources: structuredClone(config.sources),
  });
}
