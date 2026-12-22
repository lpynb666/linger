# AIHT 2027 Topic 5.1 event harness

This standalone TypeScript prototype implements the event, policy, and replay
contracts from [Architecture v0](../docs/aiht2027-event-harness-design.md).
It runs on Node.js 24.2 or later and has no runtime dependencies.

```sh
npm --prefix lpy run demo
npm --prefix lpy run demo:recording
npm --prefix lpy test
```

Run these commands from the repository root. When running from a standalone
copy of `lpy`, use `npm run demo` and `npm test`.

| File                         | Responsibility                                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [contracts.ts](contracts.ts) | Text, image, and audio events, versioned policies, and replay inputs and observations                       |
| [policy.ts](policy.ts)       | Schema validation and ordered matching against structured fields                                            |
| [runtime.ts](runtime.ts)     | In-memory event acceptance, deduplication, stale revision checks, fixed windows, and the shared model queue |
| [replay.ts](replay.ts)       | Virtual and wall-clock replay, alert scoring, latency, usage, and pending work at the measurement cutoff    |
| [example.ts](example.ts)     | The v0 boundary timeline and a synthetic multimodal burst with three scheduling variants                    |
| [ollama.ts](ollama.ts)       | Streaming Ollama adapter for qwen3:1.7b-q4_K_M                                                              |
| [benchmark.ts](benchmark.ts) | Timed runs at concurrency 1 and 2 with a JSON report under reports/                                         |
| [recording.ts](recording.ts) | Real microphone recording converted to an audio event and evaluated through the replay engine              |
| [pack.ts](pack.ts)           | Portable replay bundles with relative evidence paths and SHA-256 integrity checks                           |

The microphone acceptance run uses the provided M4A file under `data/`. It exports a portable
bundle under `replays/microphone-reminder/`, reloads that bundle, and runs a
virtual-time policy replay. The recording was transcribed locally with
faster-whisper `base` on CPU. The replay fixture preserves the transcription,
audio evidence, a manually labeled reminder intent, and the expected alert
window. Its template policy produces one immediate reminder without invoking
the language model. The bundle manifest hashes every evidence file, so a copy
to a different directory can be integrity-checked before replay.

### Measure recognition from a recording

With Ollama serving `qwen3:1.7b-q4_K_M` and a Python environment with
`faster-whisper==1.2.1` and `imageio-ffmpeg`, run:

```sh
npm --prefix lpy run recognize:recording -- "<path-to-python>" "<absolute-path-to-recording>"
```

The first run downloads the Whisper base weights. FFmpeg decodes the recording
locally, faster-whisper produces the transcript, and Ollama receives that text
plus the local clock. The command reports ASR model setup time, decoding and
transcription time, Ollama response time and token counts, and total runtime.
Ollama extracts the proposed reminder and its calendar and clock fields. The
command resolves relative calendar days and prints the proposal for review. It
then asks for confirmation in the terminal. Only `y` creates a Windows Task
Scheduler task. The task uses the current interactive user, so Windows must
have that user's session available at the due time. Its action shows the
reminder title in a Windows popup for up to 60 seconds. The command returns
the task name, Windows-reported next run time, and whether it created or
reused the task. A deterministic request key makes retries idempotent. An
existing task is reused only after its user, action, and scheduled time match.
Declining or running with closed standard input creates no task. Offline replay
uses the separate `demo:recording` command.

Attach a source by registering its identity in `HarnessConfig.sources` and
submitting an event through `runtime.accept`. The policy variant retains
accepted events for lookup by event key unless their action is `ignore`.
An adapter supplies `HarnessConfig.model` and honors its abort signal so
replay teardown releases active work. In virtual mode, model delay must use
the injected clock. The model adapter can return a structured policy for
Chat requests designated for policy translation. The runtime checks the
expected version and validates the new policy before marking Chat completed.

The replay emits one JSON report per variant and concurrency limit. The
The `per_event` baseline submits every delivery to a FIFO model queue.
`priority_only` submits the same calls and prioritizes queued Chat work.
`policy` also routes events before enqueueing and bundles related work.
Priorities apply when a slot becomes free. Ordinary digests have their own
observation so the urgent alert scorer does not classify them as interruptions.
The scorer classifies each event by its first alert and counts subsequent
alerts for that event as duplicates.

The demo uses synthetic text, projected external camera and microphone
events, and a simulated local screenshot. Image and audio records contain
illustrative evidence references. Hardware capture, evidence resolution,
durable storage, and natural-language policy translation are outside this
prototype. Run npm run benchmark:ollama after Ollama serves
qwen3:1.7b-q4_K_M. The benchmark uses the same trace for all six runs, a
15 ms burst schedule, greedy decoding with temperature 0 and seed 51, a
4096-token context, and a 96-token output limit. It records Chat queue and
first-output times, mention and meeting cancellation latency and misses,
Ollama prompt and generation token counts, and queue, in-flight, and buffered
work at the cutoff.

The saved run used Ollama 0.40.25 on the local RTX 3050 Laptop GPU with a
12-second drain after the final replay input. Times are milliseconds. The
policy variant emits model-evaluated urgent alerts and coalesces routine
events, while both controls submit each delivery.

| Concurrency | Variant        | Chat queue | Chat first output | Mention alert | Meeting cancellation | Total tokens | Missed | Pending jobs / work |
| ----------: | -------------- | ---------: | ----------------: | ------------: | -------------------: | -----------: | -----: | ------------------- |
|           1 | per-event FIFO |          — |                 — |        missed |               missed |         3174 |      2 | 10 / 1 / 0          |
|           1 | priority only  |         54 |                84 |          2700 |                 2790 |         4297 |      0 | 0 / 0 / 0           |
|           1 | policy         |        370 |               395 |           370 |                  680 |          332 |      0 | 0 / 0 / 0           |
|           2 | per-event FIFO |       2564 |              2652 |          2634 |                 2932 |         4297 |      0 | 0 / 0 / 0           |
|           2 | priority only  |        329 |               418 |          2819 |                 2908 |         4297 |      0 | 0 / 0 / 0           |
|           2 | policy         |          1 |               336 |           318 |                  614 |          332 |      0 | 0 / 0 / 0           |

Pending values are queued, in-flight, and buffered counts in that order. The
concurrency-1 FIFO run reached its cutoff with ten queued jobs and one
in-flight job, so its two misses are reported alongside the unfinished
baseline work.
