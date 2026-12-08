# 04 事件与流式完全指南

se-agent 的核心设计是**一切皆事件**：Runner（`src/runtime/runner.ts`）是全框架唯一的状态机，
所有行为——循环推进、流式增量、工具执行、插话、挂起、心跳保活——都通过统一的事件类体系
`SEEvent` 对外表达。`agent.run()` 返回的 `AgentRun` 是一个"三合一"句柄：

- **`await`**（Thenable）：直接拿最终结果 `AgentRunResult`——**唯一的取结果方式**
- **`for await`**（AsyncIterable）：订阅事件流——被动仪表盘，不消费也不影响运行
- **方法**：`abort / interrupt / inject / resume`——运行中控制

消费侧用 `ev instanceof TextDeltaEvent` 判别事件类型，instanceof 收窄即得完整字段类型
（参照 OpenAI Agents SDK 的 RunItem 类体系）。本章是事件主题的**唯一归属篇**：
23 个事件子类、流式机制、心跳与运行中控制全部在这里讲透。事件总线（多 Agent 汇聚）与轨迹落盘见 [07 可观测性](./07-observability.md)。

## 1. AgentRun：一个句柄，三种消费

```ts
const run = agent.run("你好");

// ── 用法 A：await（Thenable）—— 拿最终结果的唯一方式 ──
const result = await run;

// ── 用法 B：for await（AsyncIterable）—— 事件仪表盘 ──
for await (const ev of run) { /* ... */ }

// ── 用法 C：运行中控制（可与 A/B 同时使用）──
run.abort("用户取消");           // 立即取消 → 终态 cancelled
run.interrupt("等用户补充");     // 步骤边界优雅暂停 → 终态 paused
run.inject("重点看第三章");      // 随时插话，下一次请求立即可见
run.resume(suspendId, data);    // 向进程内挂起点投喂数据（挂起语义见 03 工具篇）
```

三种消费作用于**同一次 run**，可自由组合（典型姿势：先 `for await` 围观直播，结束后
`await` 拿结果——[examples/01-chat-stream.ts](../../examples/01-chat-stream.ts) 就是这么写的）。

![AgentRun 句柄：三种消费作用于同一次 run](./assets/run-handle-usages.svg)

### 用法 A：await 拿 AgentRunResult

`AgentRun` 实现了 `PromiseLike<AgentRunResult>`，`await run` 即得最终结果。
这是**唯一**的取结果方式——事件流里虽然也有 `run_completed.output` 等字段，
但那些是"观测数据"；类型完整、语义正式的结果只从 `await` 来。

### 用法 B：for await 订阅事件流

- **不消费也不影响运行**：事件在 run 生命周期内缓存于引擎内部队列，没人消费只是白存，
  循环逻辑完全独立推进；中途 `break`、只消费一部分，都只影响你自己的视图
- 事件对象是 `SEEvent` 子类实例，**按发射顺序**送达；每条都带基座字段（见第 3 节）
- run 结束后迭代器收到 `done: true` 关闭；**晚于 run 结束的事件**（如后台任务完成）
  不再入队，只进 EventBus（见 [07 可观测性](./07-observability.md)）

### 用法 C：运行中控制

四个方法都是**同步调用、异步生效**，详细语义见第 7 节。

## 2. 完整可运行示例（对齐 examples/01）

```bash
# 以硅基流动为例，推荐思考模型体验 reasoning 流式
SE_BASE_URL=https://api.siliconflow.cn/v1 \
SE_API_KEY=sk-.. \
SE_MODEL=deepseek-ai/DeepSeek-R1-0528-Qwen3-8B \
npm run demo:01
```

```ts
// 核心片段（完整版见 examples/01-chat-stream.ts）
import { RetryMiddleware } from "../src/middleware/retry.js";
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";
import { SEAgent } from "../src/runtime/agent.js";
import { ReasoningDeltaEvent, RunCancelledEvent, TextDeltaEvent } from "../src/core/types/events.js";

const model = createModel({
  baseURL: process.env.SE_BASE_URL!,
  model: process.env.SE_MODEL!,
  apiKey: process.env.SE_API_KEY,
});

const agent = new SEAgent({
  name: "chat-demo",
  systemPrompt: "你是 se-agent 的演示助手，回答简洁。",
  model,
  middleware: [new RetryMiddleware()],
  logger: silentLogger,
});

// A. 流式对话：思考模型先吐 reasoning_content（思考链），再吐 content（正文）
const run = agent.run("你好，请用两三句话介绍你自己。");
let output = "";
let inReasoning = false;
for await (const ev of run) {
  if (ev instanceof ReasoningDeltaEvent) {
    if (!inReasoning) {                                        // 思考链开始：暗色框线隔离
      inReasoning = true;
      process.stdout.write("\x1b[2m┌────── 思考过程 ──────┐\x1b[0m\n");
    }
    process.stdout.write(`\x1b[2m${ev.delta}\x1b[0m`);         // 思考链：暗色输出
  } else if (ev instanceof TextDeltaEvent) {
    if (inReasoning) {                                         // 首个正文 delta：收尾框线
      inReasoning = false;
      process.stdout.write("\n\x1b[2m└────── 思考结束 ──────┘\x1b[0m\n");
    }
    output += ev.delta;
    process.stdout.write(ev.delta);                            // 正文：原样输出
  }
}
if (inReasoning) process.stdout.write("\n\x1b[2m└────── 思考结束 ──────┘\x1b[0m\n");
process.stdout.write("\n");
const result = await run;                                   // 唯一取结果方式
console.log(`[usage] prompt=${result.usage?.promptTokens} completion=${result.usage?.completionTokens} steps=${result.steps}`);

// B. abort：收到首个文本 delta 后立即取消，流式生成中途停下
const run2 = agent.run("请写一段 200 字左右描写秋天的短文。");
let aborted = false;
for await (const ev of run2) {
  if (ev instanceof TextDeltaEvent && !aborted) {
    aborted = true;
    run2.abort("演示取消");
  }
  if (ev instanceof RunCancelledEvent) console.log("收到 run_cancelled:", ev.reason);
}
const result2 = await run2;                                 // status === "cancelled"
```

示例 01 的 Part C 演示深度思考开关（`RunOptions.providerOptions` 透传），属于模型接入主题，
见 [02 接入模型](./02-model.md) 第 4 节（4.4 真机验证）。

## 3. SEEvent 类体系：基类字段 + 23 个子类

事件定义在 [src/core/types/events.ts](../../src/core/types/events.ts)：`SEEvent` 基类只承载
基座字段与 `type` 事件名，23 个子类各自承载业务字段。Runner 内部发射的是纯数据
`SeedEvent` 联合，在 emit 边界经穷尽 switch（`toEvent`）统一构造为类实例并填充基座字段——
漏掉任何一种事件，TypeScript 编译直接报错，保证子类体系与内核同步。

### 基类字段（每条事件都有）

| 字段 | 类型 | 说明 |
|---|---|---|
| `ts` | `number` | 发射时间戳（`Date.now()`，毫秒） |
| `runId` | `string` | 本次 run 的唯一 ID（与 `run.runId`、`result.runId` 一致） |
| `parentRunId?` | `string` | 子 Agent 委派时携带父 runId——多 Agent 场景靠 `runId + parentRunId` 还原委派树 |
| `agentName` | `string` | 发射事件的 Agent 名 |
| `sessionId` | `string` | 会话 ID（`RunOptions.sessionId`，缺省自动生成） |
| `type` | `string` | 事件名（如 `"llm_text_delta"`），与子类一一对应，供序列化/日志/跨语言消费 |

### 23 个事件子类全表

| type 事件名 | 子类 | 触发时机 | 关键字段 |
|---|---|---|---|
| `run_started` | `RunStartedEvent` | run 主循环开始（策略 `begin` 组装消息栈之前；记忆中间件的 load 在 `onRun` 前段、早于此） | `input: string`（多模态输入时为纯文本提取，见 [05 多模态](./05-multimodal.md)） |
| `step_started` | `StepStartedEvent` | 每个循环步开始（插话 drain、取消/中断检查之后） | `step: number` |
| `llm_request` | `LLMRequestEvent` | 每次模型调用前（请求组装完毕，含虚拟工具注入后的最终形态） | `step`、`model: string`、`toolNames: string[]` |
| `llm_reasoning_delta` | `ReasoningDeltaEvent` | 思考链流式片段（R1 / Qwen thinking 等） | `step`、`delta: string` |
| `llm_text_delta` | `TextDeltaEvent` | 正文文本流式片段 | `step`、`delta: string` |
| `llm_response` | `LLMResponseEvent` | 完整响应（流已累积完毕、消息入栈后） | `step`、`message: ChatMessage`、`finishReason`、`usage?: TokenUsage` |
| `tool_approval_required` | `ToolApprovalRequiredEvent` | （预留）审批挂起时的待决策工具调用批次 | `step`、`calls: ToolCall[]` |
| `tool_call_started` | `ToolCallStartedEvent` | 单个工具调用执行前（被权限 gate 拒绝的调用也会先发 started 再发 completed） | `step`、`call: ToolCall` |
| `tool_result_delta` | `ToolResultDeltaEvent` | 流式工具逐块产出（`execute` 返回 AsyncGenerator 时，每块一个事件；拼接结果以 `tool_call_completed` 为准） | `step`、`callId: string`、`name: string`、`delta: string` |
| `tool_call_completed` | `ToolCallCompletedEvent` | 单个工具调用结束；后台任务有两次 `background: true` 事件——第一次是占位符（任务发起，UI 可观测/取消）、第二次是终态（真正完成/失败/取消） | `step`、`result: ToolResult`、`background?: boolean` |
| `message_injected` | `MessageInjectedEvent` | 插话已进入消息栈 | `step`、`message: ChatMessage`、`mode: "inject"` |
| `external_input_required` | `ExternalInputRequiredEvent` | 工具/中间件/策略 `ctx.suspend` 挂起等待外部数据 | `step`、`id: string`（挂起点定位）、`payload?: unknown`、`persist: boolean` |
| `run_paused` | `RunPausedEvent` | interrupt 优雅暂停 / 持久化挂起，run 结束于 paused | `reason?: "interrupted" \| "approval" \| "external"`、`pending?: ToolCall[]` |
| `run_resumed` | `RunResumedEvent` | `agent.resumeRun` 恢复重放（新句柄以此为开场事件） | `resumeData: Record<string, unknown>`（以挂起点 ID 为键） |
| `step_completed` | `StepCompletedEvent` | 每个循环步完成 | `step: number`（**已递增后的值**，与下一条 `step_started` 相同） |
| `heartbeat` | `HeartbeatEvent` | 通道静默达到间隔的保活信号（见第 6 节） | `step: number` |
| `run_completed` | `RunCompletedEvent` | 成功终态 | `output: string`、`steps: number`、`usage?: TokenUsage` |
| `run_failed` | `RunFailedEvent` | 失败终态（含超步数 `MaxStepsError` 与结构化输出 `SEError`） | `error: ErrorSummary`——`{ name, message, status?, retryable?, body? }`（ProtocolError 自动填充 status/body，按 429/5xx 启发 retryable） |
| `run_cancelled` | `RunCancelledEvent` | abort 终态 | `reason?: string`、（结果对象另有 `partialOutput`：中断前已生成的正文） |
| `memory_compacted` | `MemoryCompactedEvent` | 记忆中间件压缩完成（每次压缩一条，见 [09 记忆](./09-memory.md)） | `before`、`after`、`removed`、`summarized: boolean` |
| `memory_warning` | `MemoryWarningEvent` | memory.append 失败（非致命：run 仍成功，本轮对话未进入历史） | `phase: "append"`、`error: string`（同步进 `AgentRunResult.warnings`） |
| `persistence_warning` | `PersistenceWarningEvent` | 运行记录/会话落盘失败（非致命） | `phase: "persist"`、`error: string`（同步进 `AgentRunResult.warnings`） |
| `custom` | `SECustomEvent` | 唯一逃生舱：工具/中间件/策略经 `ctx.run.emit(name, payload)` 发送业务事件（内核系统事件不可伪造；也可 `ctx.run.emit(seedEvent)` 直接发类型化事件） | `name: string`、`payload: unknown` |

> `reason` 字段的三种取值：`"interrupted"` 来自 `run.interrupt()`；`"external"` 来自持久化挂起
> （工具 `ctx.suspend(payload, { persist: true })` 或审批 pause）；`"approval"` 预留给 Step2 审批流。
> `tool_approval_required` 当前为预留事件，内核尚未发射。

## 4. instanceof 判别消费模式

每个事件都是一个具体类，用 `instanceof` 判断即可获得完整的字段类型收窄：

```ts
import {
  LLMRequestEvent,
  ReasoningDeltaEvent,
  TextDeltaEvent,
  ToolCallCompletedEvent,
  ToolCallStartedEvent,
  RunCompletedEvent,
} from "../src/core/types/events.js";

for await (const ev of run) {
  if (ev instanceof LLMRequestEvent) {
    console.log(`→ step ${ev.step} 请求 ${ev.model}，工具 [${ev.toolNames.join(", ")}]`);
  } else if (ev instanceof ReasoningDeltaEvent) {
    process.stdout.write(`\x1b[2m${ev.delta}\x1b[0m`);      // 收窄为 ReasoningDeltaEvent
  } else if (ev instanceof TextDeltaEvent) {
    process.stdout.write(ev.delta);                          // 收窄为 TextDeltaEvent
  } else if (ev instanceof ToolCallStartedEvent) {
    console.log(`🔧 ${ev.call.name}(${ev.call.arguments})`);
  } else if (ev instanceof ToolCallCompletedEvent) {
    console.log(`👁 [${ev.result.state}] ${ev.result.content}`);
  } else if (ev instanceof RunCompletedEvent) {
    console.log(`✅ ${ev.steps} 步完成，tokens=${ev.usage?.totalTokens}`);
  }
}
```

只看部分事件也很常见——迭代器随时可 `break`（不影响运行），或按类型跳过：

```ts
for await (const ev of run) {
  if (ev instanceof ReasoningDeltaEvent) continue;   // 不想显示思考链
  if (ev instanceof TextDeltaEvent) process.stdout.write(ev.delta);
}
```

需要"订阅总线 + 多 Agent 汇聚 + 落盘回放"的进阶用法见 [07 可观测性](./07-observability.md)。

## 5. 事件时序图：一次带工具调用的 run

以"模型先调用 calculator，再给出答案"的一次 run（共 2 步）为例，全事件序列如下
（`*` 表示 0 到多次；流式开启时才有 delta 事件）：

```
run_started(input)
│
├─ step_started(step=0)
│   ├─ llm_request(step=0, model, toolNames)
│   │    ├─ llm_reasoning_delta(step=0, delta)*     ← 仅流式 + 思考模型
│   │    ├─ llm_text_delta(step=0, delta)*          ← 仅流式
│   │    └─ llm_response(step=0, finishReason="tool_calls")
│   ├─ tool_call_started(step=0, call)              ← call.id / call.name / call.arguments
│   ├─ tool_result_delta(step=0, callId, delta)*    ← 仅流式工具（AsyncGenerator 产出）
│   ├─ tool_call_completed(step=0, result)          ← result.state: "success" | "error" | "denied"（后台任务取消广播时为 "cancelled"）
│   └─ step_completed(step=1)                       ← 注意：step 已递增
│
├─ step_started(step=1)
│   ├─ llm_request(step=1, model, toolNames)
│   │    ├─ llm_text_delta(step=1, delta)*
│   │    └─ llm_response(step=1, finishReason="stop")
│   └─ step_completed(step=2)
│
└─ run_completed(output, steps=2, usage?)
```

要点：

- **循环边界**：`step_started(n)` → 请求/响应/工具事件 → `step_completed(n+1)`。
  循环是否继续由响应里的 `toolCalls` 决定（ReAct 判定规则见 [03 工具与 ReAct](./03-tools-react.md)），
  `finishReason` 字符串仅供参考
- **消息栈只含完整数据**：`llm_response.message` 是累积完成的完整消息，也是实际入栈的那条；
  delta 事件只是传输层增量，两者在事件流里都能拿到
- **插话时机**：`message_injected` 出现在两次循环步之间（每轮循环顶部 drain，早于
  `step_started`）；`heartbeat` 可能在任何静默期出现（长工具执行、慢响应、挂起等待）
- **终态三选一**：`run_completed` / `run_failed`（含 `max_steps` 状态）/
  `run_cancelled`；`run_paused` 是第四种合法终点（interrupt 或持久化挂起）
- `onMaxSteps: "force_answer"` 的收尾请求是一次"裸调用"：只发 `llm_response` →
  `run_completed`，不发 `llm_request` 与 `step_*`（第 7.2 节）

### 5.1 三个时刻的时序契约（后端必读）

**"终态事件"、“事件流结束”、"await run 完成"不是同一时刻**，依次错开：

| 时刻 | 发生什么 | 之后可以安全做什么 |
|---|---|---|
| ① 终态事件（run_completed 等） | Runner 主循环刚结束 | 前端可渲染最终结果；**不可**立刻启动同 session 下一轮 |
| ② 事件流关闭（for await 退出） | Runner 主循环的 finally 清理完毕 | 同上 |
| ③ `await run` resolve | **中间件收尾完成**（memory.append 已落账、structuredOutput 已 patch 进结果） | 可安全启动同 session 下一轮（历史已完整） |

记忆等收尾型中间件跑在 ③ 之前：若在 ①/② 就启动下一轮，下一轮 load 历史时上一轮的
`memory.append` 可能还没执行——上一轮内容"看起来完成却不在历史里"。**后端以
`await run` 为准**（消费不到结果时以 ③ 等价的 `run.settled` Promise 为准）。

另外几个与收尾相关的字段/机制：

- **`AgentRunResult.warnings`**：非致命告警（memory.append 失败、持久化失败——run 状态
  仍是成功，但会话没有保存/落账）。结构化数组 `RunWarning[]`（`kind: "memory" |
  "persistence"` + `message` + `error`），按 kind 过滤而非解析文案；同名类型化事件
  （`MemoryWarningEvent` / `PersistenceWarningEvent`）走事件流，`await run` 的
  `warnings` 字段保证调用方稳定拿到（不依赖事件是否被订阅）。**应用应按 kind 分类
  透传给用户**（如提示检查磁盘）。
- **`AgentRunResult.partialOutput`**（failed/cancelled 时）：中断前已生成的最后一条
  assistant 正文——UI 可展示半成品，不必自行从 delta 事件累积。
- **事件缓冲 `maxBuffered` + 溢出落盘 + 断点重放**：`for await` 不消费时 Runner 把事件
  缓冲到窗口（默认 2000 条）。窗口满后**最旧事件自动追加落盘**——NDJSON 日志（每 run
  一个文件，默认 `os.tmpdir()/se-agent-events/`，`eventSpillDir` 可改位置或传 `null`
  关闭；关闭后退化为丢弃最旧 text_delta，终态/工具/LLM 事件仍永不丢）。落盘模式下
  **事件零丢弃**：每个事件带 `seq`（run 内从 1 单调递增），磁盘日志覆盖到已交付位置，
  `run.from(seq)` 可从任意序号无缝重放（内存没有的 seq 自动去磁盘读）——SSE 断线重连
  就用"上次收到的最大 seq"调 `from()` 续传：

  ```ts
  const run = agent.run("...");
  for await (const ev of run) {           // 默认从 seq=1 完整回放
    if (ev instanceof TextDeltaEvent) lastSeq = ev.seq!;   // seq 由 Runner 填充
    // ... SSE 断开时退出循环，记住 lastSeq
  }
  // 重连后：
  for await (const ev of run.from(lastSeq + 1)) { /* 无缝续传 */ }
  ```

## 6. 流式机制

### 6.1 流式开关与降级

```ts
const agent = new SEAgent({ ..., stream: true });      // Agent 级，默认 true
await agent.run("你好", { stream: false });            // 单次覆盖：整段返回
```

- `stream: false` 时没有 `llm_text_delta` / `llm_reasoning_delta`（没有逐 token 增量），
  步骤级事件照常（`llm_request` / `llm_response` / `tool_call_*` / `run_completed`）
- Model 声明不支持流式（`supportsStream === false`，自实现 Model 时可设置）时，
  Runner 自动降级为 `complete` 并告警一次
- **流式是传输细节**：无论哪种模式，Runner 都累积出完整 `LLMResponse` 再交给策略与循环，
  下游逻辑无感知

### 6.2 SSE 解析（协议层）

SSE 流由手写解析器解析（[src/protocol/sse.ts](../../src/protocol/sse.ts)，零 SDK 依赖），
兼容性处理包括：CRLF 归一化、跨 chunk 边界缓冲、`data:` 后无空格、多行 data 按规范用
换行拼接、注释行（`:` 开头，部分服务用作心跳）跳过；`[DONE]` 由调用方处理。
解析产物就是一段段 `data:` 字符串，交给 chunk 解析器转成协议事件。

### 6.3 线上 chunk → 流式事件

[src/protocol/chat-mapping.ts](../../src/protocol/chat-mapping.ts) 的 `parseStreamChunk`
把 Chat Completions 的线上 chunk（`RawChunk`）映射为 `LLMStreamEvent`（协议层事件，只存在于
Provider 流中，不是 run 事件）：

| 线上字段 | 产物事件 | 说明 |
|---|---|---|
| `delta.content`（字符串） | `{ type: "text_delta", delta }` | 正文增量 |
| `delta.reasoning_content` | `{ type: "reasoning_delta", delta }` | 思考链增量（DeepSeek-R1 / Qwen thinking 等） |
| `delta.content`（parts 数组） | text part → `text_delta`；其余 → `{ type: "content_part", part }` | 少数兼容服务以 parts 流式输出（多模态输出，见 [05 多模态](./05-multimodal.md)） |
| `delta.tool_calls[]` | `{ type: "tool_call_delta", index, id?, name?, argsDelta }` | 流式工具调用，见 6.4 |
| `chunk.usage` | 累积记下 | 流式请求默认带 `stream_options: { include_usage: true }` |
| `choices[0].finish_reason` | 记下，流末统一产 `finish` | 兼容 finish_reason 与 usage 分属两个 chunk 的服务商 |

Provider 侧的流循环：遇到 `data: [DONE]` 结束；JSON 解析失败的坏块直接跳过
（部分服务会发心跳类 data）；流末尾统一 yield `{ type: "finish", reason, usage? }`。

### 6.4 Runner 累积：半截内容绝不入消息栈

Runner 的 `rawCall` 消费协议事件流并**累积**出完整 `LLMResponse`：

- `text_delta` → 累积成完整文本
- `tool_call_delta` → **按 `index` 建 Map 拼装**：流式工具调用的 `id`/`name` 通常只在
  首片出现，`arguments` 分多片送达，按 index 累积后按 index 排序还原为完整 `ToolCall[]`
- `content_part` → 收集为 parts（多模态输出）
- `finish` → 记下 `finishReason` 与 `usage`
- `error` → 直接抛出

两条铁律：

1. **半截内容绝不入消息栈**——只有累积完成的响应才 `messages.push()`。
   abort 打断流式时，未完成的半截内容不会写进历史，会话上下文始终干净
2. **`llm_reasoning_delta` 只进事件流**——思考链不累积、不入对话栈，
   不影响 ReAct 循环与上下文（想把思考链喂回模型请自行拼接进 prompt）

## 7. 运行中控制四件套

四个方法都是**同步调用、异步生效**——调用手里的只是"打标"，真正生效的时刻各不相同
（abort 立即、interrupt 等步骤边界、inject 等下一轮 drain、resume 即投即达）：

![abort 与 interrupt 的生效时点对比](./assets/abort-vs-interrupt.svg)

### 7.1 abort：立即取消

```ts
run.abort("用户关闭了页面");
// 或经由外部信号：agent.run(input, { signal: controller.signal })
```

- **立即生效**：内部 `AbortController` 被触发，正在进行的 SSE 流 / 工具执行 /
  进程内挂起等待都会抛 `CancelledError`
- 终态 `cancelled`，事件 `run_cancelled(reason?)`；`await run` 拿到
  `{ status: "cancelled", error?: CancelledError, steps }`（无 output）
- 半截流式内容不入消息栈（见 6.4），历史干净
- `RunOptions.signal` 传入的外部 `AbortSignal` 与内部控制器联动，效果完全相同
- 取消错误不会被 [RetryMiddleware](./06-middleware.md) 重试（内置规则：取消永不重试）

### 7.2 interrupt：步骤边界优雅暂停

```ts
run.interrupt("等用户补充材料");
```

- **不立即打断**：置位中断标记，当前步完整跑完（LLM 响应与工具结果均已入栈、
  状态一致）后，在下一循环顶部暂停
- 终态 `paused`，事件 `run_paused(reason: "interrupted")`；`await run` 拿到
  `{ status: "paused", steps }`
- 与 abort 的本质区别：**状态一致性**。abort 可能在任意点切断，interrupt 只在
  "当前无未完成动作"的边界停下
- 消息栈已随 `persist()` 落盘（配置了 `store` 时）——仅作留档/审计；**interrupt 产生的
  `paused` 没有恢复 API**（恢复重放只面向带 `pending` 挂起批次的持久化挂起，
  见 [03 工具与 ReAct](./03-tools-react.md) 第 9 节）

### 7.3 inject：随时插话（不中断循环）

```ts
run.inject("顺便把订单 B3001 也查了");
run.inject([{ type: "text", text: "这是补充图" }, { type: "image_url", image_url: { url } }]);
run.inject({ role: "user", content: "完整 ChatMessage 也行" });
```

- 输入为字符串或多模态 parts 时，自动包装为 `user` 消息入栈
- 每轮循环顶部 drain：注入的插话在下一次构建 LLM 请求前进入消息栈，
  **模型在该次请求中立即可见**；同时广播 `message_injected(mode: "inject")`
- 不改变终态、不中断循环——属于 HITL 的"插话模式"，与 `interrupt`（暂停模式）互补；
  与多模态插话的配合见 [05 多模态](./05-multimodal.md)

![inject：插话经队列在下一轮 drain 后进入下一次请求](./assets/inject-flow.svg)

### 7.4 resume：向进程内挂起点投喂数据

```ts
// 工具内挂起：const d = await ctx.suspend({ prompt: "请确认" })
for await (const ev of run) {
  if (ev instanceof ExternalInputRequiredEvent && !ev.persist) {
    run.resume(ev.id, { approved: true });   // id 即挂起点定位（工具场景为 callId）
  }
}
```

- 服务于工具/中间件内 `ctx.suspend()` 的**进程内挂起**（`persist: false`）：
  投喂数据后，挂起处的 `await` 随即 resolve，循环继续
- `id` 从 `external_input_required` 事件取；投递不存在的挂起点（或已恢复的）抛 `SEError`
- 持久化挂起（`persist: true`）走 `agent.resumeRun(sessionId, data)` 恢复重放，
  属于工具系统的挂起/恢复主题——**完整挂起语义（两条路线、超时、幂等、并行挂起）
  见 [03 工具与 ReAct](./03-tools-react.md) 第 9 节**（配置 SessionStore 的跨进程
  恢复见其 9.7）

![resume：向进程内挂起点投喂数据的闭环](./assets/resume-loop.svg)

### 7.5 四件套对比

| | abort | interrupt | inject | resume |
|---|---|---|---|---|
| 语义 | 立即取消 | 步骤边界优雅暂停 | 不中断插话 | 挂起点投喂数据 |
| 生效时机 | 立即（当前流/工具被中止） | 当前步完整跑完后 | 每轮循环顶部 drain | 立即 resolve 挂起点 |
| 终态影响 | `cancelled` | `paused` | 不改变 | 不改变 |
| 消息栈 | 不写入半截内容 | 保持一致状态 | 追加一条 user 消息 | 不变 |
| 相关事件 | `run_cancelled` | `run_paused` | `message_injected` | （恢复路径的事件照常发射） |
| 典型场景 | 用户关页面 / 超时兜底 | 人在环暂停补充材料 | 循环中追加要求 / 补图 | 表单确认、人工审核 |

## 8. 心跳事件：静默期保活

通道静默（长任务工具执行、挂起等待外部数据、模型慢响应）期间没有任何事件流出，
消费方无从判断"是卡死了还是在干活"。心跳事件提供**存活观测**辅助：

- **触发语义是静默检测**：距上一次事件（任意类型）超过 `heartbeatInterval` 秒才发
  `heartbeat(step)`；流式增量等高频事件会不断刷新计时，**自动抑制**，不产生噪音；
  心跳自身也会刷新计时，因此相邻心跳间隔 ≥ 设定值
- **配置三级**：

  | 层级 | 位置 | 默认 |
  |---|---|---|
  | Agent 级 | `new SEAgent({ heartbeatInterval: 15 })` | `15` 秒（源码 `DEFAULT_HEARTBEAT_SEC`） |
  | Run 级 | `agent.run(input, { heartbeatInterval: 30 })` | 覆盖 Agent 级 |
  | 关闭 | 任一级设 `0` | 不发心跳 |

- 检查粒度：内部定时器最长 1 秒一查，实际发射延迟不超过 1 秒
- **生命周期**：run 开始时启动，终态后自动停止；A 路线挂起等待（等人工投喂数据）
  属于静默期，心跳照发——消费侧可据此判断"run 还活着，在等人"
- run 结束后（队列已关闭）心跳与其它晚到事件一样只进 EventBus，不再进入 run 迭代器

```ts
for await (const ev of run) {
  if (ev instanceof HeartbeatEvent) {
    console.log(`[keep-alive] step=${ev.step} 通道静默中，run 仍在运行`);
  }
}
```

## 9. AgentRunResult 与 RunStatus

`await run` 的返回值。字段表（类型见
[src/core/types/run.ts](../../src/core/types/run.ts) 的 `AgentRunResult`）：

| 字段 | 类型 | 出现条件 | 说明 |
|---|---|---|---|
| `runId` | `string` | 总有 | 本次 run 唯一 ID（与 `run.runId` 一致） |
| `status` | `RunStatus` | 总有 | 六值状态，见下 |
| `output?` | `string` | `completed` | 最终文本答案（多模态输入时为纯文本提取） |
| `structuredOutput?` | `unknown` | 传了 `RunOptions.schema` 且模型命中虚拟工具 | 结构化输出结果，见 [08 结构化输出](./08-structured-output.md) |
| `error?` | `Error` | `failed` / `cancelled` | 终态错误对象（`MaxStepsError` / `SEError` / `CancelledError` / 业务异常） |
| `steps` | `number` | 总有 | 实际执行的步数 |
| `usage?` | `TokenUsage` | 有 token 消耗时 | `{ promptTokens, completionTokens, totalTokens }`，全 run 累计 |

`RunStatus` 六值：`"running" | "paused" | "completed" | "failed" | "cancelled" | "max_steps"`。

| 终态 | 产生路径 | 伴随事件 |
|---|---|---|
| `completed` | 正常产出最终答案 | `run_completed` |
| `failed` | 业务/协议异常；`maxSteps` 触顶且 `onMaxSteps: "fail"`（`MaxStepsError`）；结构化输出未命中虚拟工具（`SEError`） | `run_failed`（`error.name` 可区分） |
| `cancelled` | `run.abort()` 或 `RunOptions.signal` 中止 | `run_cancelled` |
| `max_steps` | 同上 `onMaxSteps: "fail"` 路径的专用状态值 | `run_failed`（`error.name === "MaxStepsError"`） |
| `paused` | `run.interrupt()`；工具持久化挂起（`ctx.suspend(payload, { persist: true })`） | `run_paused` |
| `running` | 状态机初始值（内部 `AgentState.status`）；`await` 拿到的结果不会是它 | — |

`"running"` 与 `"paused"` 是 `AgentState` 的合法中间/挂起态，事件与持久化里可见；
`await` 返回时状态已定型（后五种之一）。

## 10. 流式开关速查与故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `for await` 里没有 delta 事件 | `stream: false`；或模型不支持流式已降级 | 检查 `stream` 配置与 `supportsStream` |
| 有 `llm_response` 但无 `llm_text_delta` | 同上；或该步响应只有工具调用（content 为 null） | 正常现象 |
| abort 后历史出现半截内容 | 不会发生——半截内容不入消息栈 | 若观察到请提 issue |
| 心跳太密 / 太疏 | `heartbeatInterval` 配置不当 | Agent 级默认 15 秒；Run 级覆盖；0 关闭 |
| `for await` 提前 break 后想再消费 | 迭代器从缓冲队列续读，`break` 前的事件仍在 | 直接重新 `for await` 同一 run 句柄 |
| 想看所有 run / 跨 Agent 的事件 | run 迭代器只覆盖单次 run | 用 EventBus + TraceRecorder，见 [07 可观测性](./07-observability.md) |

---

> 本章对应可运行示例：[examples/01-chat-stream.ts](../../examples/01-chat-stream.ts)（`npm run demo:01`——流式 delta、abort 中途取消、深度思考开关三段式断言）。
