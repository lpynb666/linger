# AIHT 2027 课题 5.1 架构设计 · 事件、策略与回放

本文定义独立框架的 v0 接口。示例用 TypeScript 表达数据结构和调用边界。接入 Linger、替换调度器或切换模型时，三份契约都可以保持稳定。

```mermaid
flowchart LR
  adapter["Linger 监听器 / 外接设备 / 本机采集"] --> ingest["事件接收"]
  replay["回放引擎"] --> ingest
  replay --> chat["Chat 入口"]
  chat --> policy["校验并发布策略版本"]
  policy --> route["事件路由与聚合"]
  ingest --> route
  route --> dispatch["调度器"]
  chat --> dispatch
  dispatch --> model["模型适配器"]
```

## 1. Event Schema

一个事件表示一次来源变化。一次变化可以被重复投递。同一个来源对象（例如群聊线程或日历会议）也可以产生多次不同的变化。因此分别保存**事件身份**和**对象身份**。

```ts
type EventPayload =
  | { modality: "text"; text: string; evidence?: EvidenceRef }
  | { modality: "audio"; evidence: EvidenceRef; transcript?: string }
  | { modality: "image"; evidence: EvidenceRef; description?: string };

interface EvidenceRef {
  uri: string;
  mediaType: string;
}

interface EventInput {
  schemaVersion: 1;
  source: { kind: string; instanceId: string };
  eventId: string;
  kind: string;
  entity?: { id: string; revision?: number };
  occurredAtMs?: number;
  attributes?: Record<string, string | number | boolean>;
  payload: EventPayload;
}

interface EventRecord extends EventInput {
  receivedAtMs: number;
}
```

- **身份与去重。** 幂等键是 `(source.kind, source.instanceId, eventId)`。同一来源实例内重试必须复用事件 ID。相同键带着不同内容再次到达，记录冲突。两个不同事件可以共享 `entity.id`，例如同一会议先改期、后取消。
- **时间与状态。** 时间是 UTC Unix 毫秒。适配器有可信发生时间时填写 `occurredAtMs`。接收入口用自己的时钟填写 `receivedAtMs`。只有来源保证同一对象的版本是可比较的单调整数时，才填 `entity.revision`。已接受会议版本 8 的取消后，晚到的版本 7 不能倒退其当前状态。无版本的来源可以记录事件，这些事件的到达顺序无法证明哪个业务状态更新。
- **内容与证据。** 普通匹配只看结构化字段，例如 `attributes.mentioned`。文本正文、音频转写和图像描述供模型理解。二进制由 `EvidenceRef` 指向，回放用包内相对引用，运行时由适配器解析。
- **Linger 映射。** 优先研究 `ListenerEvent` 一层。它保留了原始事件 ID、消息 ID、线程和提及字段。`EventFromListener` 再将这些内容归纳为主动提醒事件。在邮件路径中可用消息 ID 标识一次变化，用线程 ID 标识对象。日历的会议开始时间和摘要散列分别表示约定时间与内容指纹，应保留各自的语义。要评测普通群消息刷屏，输入应来自提及过滤前的接入点或包含普通消息的合成回放。 [Linger 监听事件](../apps/teamhub/internal/reminder/listener.go#L127) · [主动事件归一化](../apps/teamhub/internal/proactive/listener.go#L204)

模型上下文按任务组装。即时任务携带当前事实、变化和证据 ID，汇总任务携带该批次的计数、时间范围、重点预览和证据引用。模型需要细节时可以按引用读取。相同的事件可进入不同策略实验，事件本身不携带某次实验的路由结果。

## 2. Policy Schema

Chat 将用户意图转成结构化规则，事件路由器直接执行。v0 支持来源、种类、模态和属性精确匹配，足以覆盖「这个群的普通消息汇总，提及我就立刻提醒」。事件正在说什么，可以在被选中的模型任务里判断。

```ts
interface EventMatch {
  sourceKind?: string;
  sourceInstanceId?: string;
  kind?: string;
  modality?: EventPayload["modality"];
  attributeEquals?: Record<string, string | number | boolean>;
}

type PolicyAction =
  | { kind: "notify_now"; via: "template" | "model" }
  | { kind: "digest"; windowMs: number; groupBy: "source" | "entity" }
  | { kind: "record" }
  | { kind: "ignore" };

interface PolicyRule {
  id: string;
  match: EventMatch;
  action: PolicyAction;
}

interface PolicySpec {
  schemaVersion: 1;
  rules: readonly PolicyRule[];
  defaultAction: { kind: "record" } | { kind: "ignore" };
}

interface PublishedPolicy extends PolicySpec {
  revision: number;
  publishedAtMs: number;
}

interface RoutingDecision {
  eventId: string;
  source: EventInput["source"];
  receivedAtMs: number;
  policyRevision: number;
  ruleId: string | null;
  action: PolicyAction;
}

interface PolicyStore {
  current(): Promise<PublishedPolicy>;
  publish(input: {
    expectedRevision: number;
    spec: PolicySpec;
  }): Promise<PublishedPolicy>;
}
```

- **匹配顺序。** 规则从前往后取第一个匹配，没命中则走默认动作。一条规则中提供的条件全部成立才命中，缺失的事件属性不匹配。提及规则放在普通群消息规则前面。发布时校验 ID 唯一、来源已注册、字段与类型正确、窗口是配置允许的正整数。对依赖对象分组却没有对象 ID 的事件，按该来源分组，同时在决策日志标记回退。
- **动作语义。** `notify_now` 跳过汇总窗口，模板路径直接生成通知，模型路径提交高优任务。`digest` 到固定窗口截止时提交一次汇总任务。`record` 保留事件供后续查询，`ignore` 仅记处理结果。两者都不提交模型任务。调度器根据任务类别分配名额，规则负责决定事件是否提交、提交什么任务。
- **发布与生效。** Chat 解析出群名等对象后再提交策略。写入通过 `expectedRevision` 检查并发修改，发布成功后才向用户确认。事件在入口接受时绑定当前版本。发布和接受需要有明确的先后关系，因此用户收到确认后新接受的事件一定看到该版本或更新版本。
- **已缓冲事件。** v0 选择沿用其绑定的规则版本。汇总批次用 `(policyRevision, ruleId, groupKey)` 隔离，在该键的第一条事件被接受时开窗，后续事件不延长窗口。来源分组包含来源类型与实例，按对象分组时再加对象 ID。窗口用接收时钟，到期时关闭。跨来源事件默认分开。修改规则后，旧汇总可能仍按时发送，Chat 确认时可以提示这一点。
- **Linger 映射。** 监听器的 `MatchEvent` 是字段匹配的参考。Another Me 的夜间学习会生成自然语言偏好，后续主动 Run 再读它。这里的 `publish` 定义的是同步发布到入口路由层的契约。 [监听器字段匹配](../apps/teamhub/internal/reminder/listener.go#L152) · [Linger 偏好学习](../apps/node-services/src/memory/proactive-dreaming.ts#L263)

例如，用户说「项目群普通消息攒一分钟，提到我就马上提醒」。Chat 将「项目群」解析为会话 ID，交给策略校验和发布。

```ts
const projectChatPolicy: PolicySpec = {
  schemaVersion: 1,
  rules: [
    {
      id: "project-mention",
      match: {
        sourceKind: "slack",
        sourceInstanceId: "workspace-a",
        kind: "chat_message",
        attributeEquals: { channelId: "project", mentioned: true },
      },
      action: { kind: "notify_now", via: "template" },
    },
    {
      id: "project-digest",
      match: {
        sourceKind: "slack",
        sourceInstanceId: "workspace-a",
        kind: "chat_message",
        attributeEquals: { channelId: "project" },
      },
      action: { kind: "digest", windowMs: 60_000, groupBy: "source" },
    },
  ],
  defaultAction: { kind: "record" },
};
```

## 3. Replay Engine

回放和实时适配器共用事件入口与 Chat 入口。回放只负责提供输入、推进时间、记录观测和评分，路由以及模型执行仍由被测运行时完成。

```ts
type ReplayInput =
  | { kind: "event"; event: EventInput }
  | { kind: "chat"; requestId: string; text: string }
  | { kind: "publish_policy"; expectedRevision: number; spec: PolicySpec };

interface ReplayStep {
  atMs: number;
  input: ReplayInput;
}

interface EventKey {
  source: EventInput["source"];
  eventId: string;
}

interface ExpectedAlert {
  event: EventKey;
  earliestOffsetMs: number;
  deadlineOffsetMs: number;
}

interface ReplayTrace {
  schemaVersion: 1;
  startAtMs: number;
  initialPolicy: PolicySpec;
  steps: readonly ReplayStep[];
  expectedAlerts: readonly ExpectedAlert[];
  drainMs: number;
}

interface Clock {
  nowMs(): number;
  // Wait for an absolute instant using the same time base as nowMs().
  sleepUntil(atMs: number, signal?: AbortSignal): Promise<void>;
}

interface PendingWork {
  queued: number;
  inFlight: number;
  buffered: number;
}

type RuntimeObservation =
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
  | { kind: "alert"; atMs: number; events: readonly EventKey[] }
  | {
      kind: "chat";
      requestId: string;
      stage: "submitted" | "first_output" | "completed";
      atMs: number;
    }
  | {
      kind: "model";
      callId: string;
      workKind: "chat" | "policy_translation" | "event" | "digest";
      stage: "enqueued" | "started";
      atMs: number;
    }
  | {
      kind: "model_finished";
      callId: string;
      outcome: "completed" | "failed" | "canceled";
      atMs: number;
      usage?: { inputTokens: number; outputTokens: number };
    };

interface ReplayRuntime {
  accept(input: ReplayInput): Promise<void>;
  pending(): PendingWork;
  close(): Promise<void>;
}

type ReplayVariant = "per_event" | "priority_only" | "policy";

type CreateReplayRuntime = (input: {
  clock: Clock;
  initialPolicy: PolicySpec;
  variant: ReplayVariant;
  concurrency: 1 | 2;
  observe(observation: RuntimeObservation): void;
}) => Promise<ReplayRuntime>;

interface ReplayEngine {
  run(
    trace: ReplayTrace,
    options: {
      mode: "virtual" | "timed";
      variant: ReplayVariant;
      concurrency: 1 | 2;
      createRuntime: CreateReplayRuntime;
    },
  ): Promise<ReplayReport>;
}

interface ReplayReport {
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
    chatFirstOutputMs: readonly number[];
    chatCompletionMs: readonly number[];
    modelWaitMs: readonly number[];
    tokens: { input: number; output: number; callsWithoutUsage: number };
  };
}
```

- **编排。** `atMs` 是相对回放开始的毫秒数，按非递减顺序输入。同一时刻先处理已经到期的定时器，再按文件顺序接受输入，窗口边界因此是左闭右开。`accept` 等到输入进入接收边界即可返回，后续模型执行由运行时处理。同一场 Chat 更新规则的真实链路也要走模型队列，回放仍按原时间投递其他事件。
- **起点与记账。** 每次回放用全新的运行时状态，以 `initialPolicy` 初始化规则版本 1。虚拟模式以 `startAtMs` 初始化时钟，计时模式以实际开始时间加同一输入偏移投递。`queued` 和 `inFlight` 统计任务数，`buffered` 统计尚待汇总的事件数。
- **模式。** 虚拟模式用可控时钟和固定耗时的模型替身，可以精确验证窗口、重排和让位。计时模式按固定节奏向真实运行时投递，事件到达以运行时实际收到的时间为准。运行时工厂注入时钟和观测回调，调度器及模型适配器由工厂组装。三项契约因此无需随模型端点一起变化。可参考 Beam 对处理时钟与迟到事件的测试方式。 [Apache Beam TestStream](https://beam.apache.org/blog/test-stream/)
- **切换规则。** `publish_policy` 是回放控制输入，用于精确复现某毫秒发布的版本。它不计作 Chat。演示即时定制和测量完整 Token 开销时，使用原始 `chat` 输入，并记录真实发布时间与规则转换调用。控制步骤和真实 Chat 可以各自构成独立用例。
- **观测与评分。** 评测器根据 `expectedAlerts` 匹配实际通知的事件身份并判断准时、提前、超时、漏报或重复。期望值只交给评分程序。Token 取模型报告的实际使用量，缺失时标记未知。阶段结束时间统一按最后一个输入的计划时刻加 `drainMs` 计算，空回放从起点算。到点先采集观测和未完成工作快照，再关闭运行时并清理。仍未收到结束记录的模型调用计入未完成。若同一事件被多次提醒，只能贡献一次按时命中。
- **对照组。** `per_event` 对每次信号投递发起一次计划调用，按先来后到调度。`priority_only` 保留相同的调用量设计，改用优先队列。`policy` 在入队前启用去重、过滤、聚合与上下文组织。三组共享预处理、模型和投递时序。规则转换在走真实 Chat 更新时计入各组成本。观测里保留模型等待时间和前台首字时间，能区分拥塞发生在哪一段。

## 用一条时间线检查边界

假设已发布 v1，普通项目群消息先记录，提及用户的消息即时报。v2 将普通消息改为 1 秒汇总，提及规则照常优先。虚拟回放以并发 1 运行。

| 偏移     | 输入                                       | 可断言的行为                                                                                                                                        |
| -------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 ms     | 普通消息 E1                                | 绑定 v1，记录，无模型任务。                                                                                                                         |
| 10 ms    | 控制输入发布 v2，随后同毫秒投递普通消息 E2 | E2 绑定 v2，缓冲窗口在 1,010 ms 到期。                                                                                                              |
| 12 ms    | 重复投递 E2                                | 幂等层识别重复，批次仍只含一条消息。                                                                                                                |
| 20 ms    | 群消息提及用户 E3                          | 命中靠前的提及规则，跳过汇总。模板路线无需占用模型名额。                                                                                            |
| 25 ms    | 用户 Chat 查询近况                         | 进入共享队列。若名额被占用，依据调度策略启动。记录等待与首字时间。在压测变体中把 E3 改成模型路线，并让其推理耗时超过 5 ms，即可覆盖名额占用的情况。 |
| 1,010 ms | 汇总窗口到期，同时投递普通消息 E4          | 先关闭 E2 批次并提交一个汇总任务，再让 E4 打开新窗口。                                                                                              |

并发 1 时，队列优先级保证下一次可用名额优先给 Chat。对于已占用名额的请求，实际延迟还取决于模型适配器能否取消和停止。Linger 对符合条件的后台工作支持让位续跑，可用来对照设计。 [Linger 模型调度](model-scheduling.md)

接下来可先实现内存版接收入口、策略版本和虚拟回放，用上表跑通首个测试。随后接逐事件基线和真实模型，再增加 Linger 监听、外部设备及本机信号适配器。三项接口先在一个短回放里一起成立，后续每个适配器只需要交付符合契约的输入。
