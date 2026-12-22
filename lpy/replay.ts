import { setImmediate, setTimeout } from "node:timers/promises";
import {
  eventKeyId,
  type Clock,
  type ReplayEngine,
  type ReplayOptions,
  type ReplayReport,
  type ReplayTrace,
  type RuntimeObservation,
} from "./contracts.ts";

interface Waiter {
  atMs: number;
  wake(): void;
}

class VirtualClock implements Clock {
  #atMs: number;
  readonly #waiters = new Set<Waiter>();

  constructor(startAtMs: number) {
    this.#atMs = startAtMs;
  }

  nowMs(): number {
    return this.#atMs;
  }

  async sleepUntil(atMs: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (atMs <= this.#atMs) return;
    await new Promise<void>((resolve, reject) => {
      const remove = () => {
        this.#waiters.delete(waiter);
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        remove();
        reject(signal?.reason);
      };
      const waiter = {
        atMs,
        wake: () => {
          remove();
          resolve();
        },
      };
      this.#waiters.add(waiter);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  async advanceTo(target: number): Promise<void> {
    // Let queued promise continuations install their next timers at the current time.
    await setImmediate();
    while (true) {
      let next = Infinity;
      for (const { atMs } of this.#waiters) next = Math.min(next, atMs);
      if (next > target) break;
      this.#atMs = next;
      for (const waiter of this.#waiters) {
        if (waiter.atMs === next) waiter.wake();
      }
      await setImmediate();
    }
    this.#atMs = target;
  }
}

class TimedClock implements Clock {
  readonly #baseMs = Date.now();
  readonly #start = performance.now();

  nowMs(): number {
    return this.#baseMs + Math.floor(performance.now() - this.#start);
  }

  async sleepUntil(atMs: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    let remaining = atMs - this.nowMs();
    while (remaining > 0) {
      await setTimeout(Math.min(remaining, 2_147_483_647), undefined, {
        signal,
      });
      remaining = atMs - this.nowMs();
    }
  }
}

export function createReplayEngine(): ReplayEngine {
  return { run: runReplay };
}

async function runReplay(
  trace: ReplayTrace,
  options: ReplayOptions,
): Promise<ReplayReport> {
  const endOffset = validateTrace(trace);
  const virtual =
    options.mode === "virtual" ? new VirtualClock(trace.startAtMs) : undefined;
  const clock = virtual ?? new TimedClock();
  const start = clock.nowMs();
  const advance = (atMs: number) =>
    virtual?.advanceTo(atMs) ?? clock.sleepUntil(atMs);
  const observations: RuntimeObservation[] = [];
  let collecting = true;
  const runtime = await options.createRuntime({
    clock,
    initialPolicy: trace.initialPolicy,
    variant: options.variant,
    concurrency: options.concurrency,
    observe: (observation) => {
      if (collecting) observations.push(structuredClone(observation));
    },
  });
  try {
    for (const step of trace.steps) {
      await advance(start + step.atMs);
      await runtime.accept(step.input);
    }
    await advance(start + endOffset);
    const pending = runtime.pending();
    return {
      observations,
      pending,
      metrics: score(trace, start, observations),
    };
  } finally {
    collecting = false;
    await runtime.close();
  }
}

function validateTrace(trace: ReplayTrace): number {
  if (trace.schemaVersion !== 1 || !Number.isSafeInteger(trace.startAtMs)) {
    throw new TypeError("Invalid replay header");
  }
  let lastOffset = 0;
  for (const step of trace.steps) {
    if (!Number.isSafeInteger(step.atMs) || step.atMs < lastOffset) {
      throw new RangeError(
        "Replay offsets must be nonnegative and nondecreasing",
      );
    }
    lastOffset = step.atMs;
  }
  const endOffset = lastOffset + trace.drainMs;
  if (
    !Number.isSafeInteger(trace.drainMs) ||
    trace.drainMs < 0 ||
    !Number.isSafeInteger(endOffset) ||
    !Number.isSafeInteger(trace.startAtMs + endOffset)
  ) {
    throw new RangeError("Invalid replay drain");
  }
  const expected = new Set<string>();
  for (const alert of trace.expectedAlerts) {
    const key = eventKeyId(alert.event);
    if (
      expected.has(key) ||
      !Number.isSafeInteger(alert.earliestOffsetMs) ||
      !Number.isSafeInteger(alert.deadlineOffsetMs) ||
      alert.earliestOffsetMs < 0 ||
      alert.deadlineOffsetMs < alert.earliestOffsetMs
    ) {
      throw new RangeError("Invalid expected alert");
    }
    expected.add(key);
  }
  return endOffset;
}

function score(
  trace: ReplayTrace,
  start: number,
  observations: readonly RuntimeObservation[],
): ReplayReport["metrics"] {
  const alerts = {
    onTime: 0,
    late: 0,
    early: 0,
    missed: 0,
    unexpected: 0,
    duplicate: 0,
  };
  const alertLatencyMs: number[] = [];
  const alertLatencyByType = new Map<string, number[]>();
  const missedByType: Record<string, number> = {};
  for (const alert of trace.expectedAlerts) {
    missedByType[alert.alertType] = (missedByType[alert.alertType] ?? 0) + 1;
  }
  const chatQueueMs: number[] = [];
  const chatFirstOutputMs: number[] = [];
  const chatCompletionMs: number[] = [];
  const modelWaitMs: number[] = [];
  const tokens = { input: 0, output: 0, callsWithoutUsage: 0 };
  const expected = new Map(
    trace.expectedAlerts.map((alert) => [eventKeyId(alert.event), alert]),
  );
  const delivered = new Set<string>();
  const received = new Map<string, number>();
  const submitted = new Map<string, number>();
  const enqueued = new Map<string, number>();
  for (const observation of observations) {
    switch (observation.kind) {
      case "event_received": {
        const key = eventKeyId(observation.event);
        if (!received.has(key)) received.set(key, observation.atMs);
        break;
      }
      case "alert":
        for (const event of observation.events) {
          const key = eventKeyId(event);
          if (delivered.has(key)) {
            alerts.duplicate++;
            continue;
          }
          delivered.add(key);
          const target = expected.get(key);
          if (target === undefined) {
            alerts.unexpected++;
            continue;
          }
          const offset = observation.atMs - start;
          if (offset < target.earliestOffsetMs) alerts.early++;
          else if (offset > target.deadlineOffsetMs) alerts.late++;
          else alerts.onTime++;
          const arrival = received.get(key);
          if (arrival !== undefined)
            alertLatencyMs.push(observation.atMs - arrival);
          if (arrival !== undefined && target !== undefined) {
            const latencies = alertLatencyByType.get(target.alertType) ?? [];
            latencies.push(observation.atMs - arrival);
            alertLatencyByType.set(target.alertType, latencies);
            missedByType[target.alertType] = Math.max(
              0,
              (missedByType[target.alertType] ?? 1) - 1,
            );
          }
        }
        break;
      case "chat": {
        const { stage, requestId, atMs } = observation;
        if (stage === "submitted") {
          submitted.set(requestId, atMs);
        } else {
          const arrival = submitted.get(requestId);
          if (arrival === undefined) break;
          if (stage === "first_output") chatFirstOutputMs.push(atMs - arrival);
          if (stage === "model_started") chatQueueMs.push(atMs - arrival);
          if (stage === "completed") chatCompletionMs.push(atMs - arrival);
        }
        break;
      }
      case "model": {
        if (observation.stage === "enqueued") {
          enqueued.set(observation.callId, observation.atMs);
        } else {
          const arrival = enqueued.get(observation.callId);
          if (arrival !== undefined)
            modelWaitMs.push(observation.atMs - arrival);
        }
        break;
      }
      case "model_finished": {
        if (observation.usage === undefined) {
          tokens.callsWithoutUsage++;
        } else {
          tokens.input += observation.usage.inputTokens;
          tokens.output += observation.usage.outputTokens;
        }
        break;
      }
    }
  }
  for (const key of expected.keys()) {
    if (!delivered.has(key)) alerts.missed++;
  }
  return {
    alerts,
    alertLatencyMs,
    alertLatencyByTypeMs: Object.fromEntries(alertLatencyByType),
    missedByType,
    chatQueueMs,
    chatFirstOutputMs,
    chatCompletionMs,
    modelWaitMs,
    tokens,
  };
}
