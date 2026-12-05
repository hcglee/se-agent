# 07 可观测性

se-agent 的可观测性由三个组件构成（契约在
[src/core/types/observability.ts](../../src/core/types/observability.ts)，实现在
[src/observability/](../../src/observability)）：

| 组件 | 职责 | 配置入口 |
|---|---|---|
| `Logger` | 结构化日志（内核运行细节：降级告警、持久化失败、handler 异常隔离等） | `SEAgent({ logger })` |
| `EventBus` | 事件总线：跨 run、跨 Agent 的全局事件汇聚 | `SEAgent({ eventBus })` |
| `TraceRecorder` | 轨迹记录与落盘（挂到总线上收集全部事件） | 独立使用，`attach(bus)` |

与事件流的关系：`agent.run()` 返回的 `for await` 迭代器只覆盖**单次 run**（事件语义见
[04 流式与事件](./04-streaming-events.md)）；EventBus 是**全局通道**——每条事件在发射时
同时进入两个通道，run 结束后（队列关闭）**晚到事件（如后台任务完成）只进 EventBus**。
常驻服务建议总是配一个共享总线。

```
                ┌─ run 迭代器（单 run 视图，随 run 关闭）
Runner.emit ────┤
                └─ EventBus（全局视图，Agent 级汇聚）→ TraceRecorder 落盘
```

## 1. Logger

### 1.1 接口与内置实现

`Logger` 接口只有四个方法，`meta` 为可选的结构化元数据：

```ts
export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}
```

内置两个实现（[src/observability/logger.ts](../../src/observability/logger.ts)）：

- **`ConsoleLogger`**：默认日志实现，按级别过滤。级别数值
  `debug(10) < info(20) < warn(30) < error(40) < silent(99)`
  ——级别来源优先级：构造参数 > 环境变量 `AGENT_LOG_LEVEL` > 默认 `info`。
  输出格式 `[ISO 时间] [LEVEL] 消息 {"meta": ...}`；error 走 `console.error`、
  warn 走 `console.warn`、其余走 `console.log`
- **`silentLogger`**：全静默对象（示例与测试用），接口同 `Logger`

```ts
import { ConsoleLogger, silentLogger } from "../src/index.js";

const agent = new SEAgent({
  name: "observed",
  systemPrompt: "你是助手。",
  model,
  logger: new ConsoleLogger("debug"),  // 也可不传：按 AGENT_LOG_LEVEL 过滤（默认 info）
  // logger: silentLogger,             // 示例/测试用静默实现
});
```

不改代码打开详细日志：

```bash
AGENT_LOG_LEVEL=debug npx tsx demo.ts
```

内核与内置扩展在哪些地方打日志（便于定位问题）：模型不支持流式降级（warn）、
memory.append 失败（warn）、记忆压缩与摘要降级（info/warn，见 [09 记忆](./09-memory.md)）、
持久化失败——不影响运行（warn）、EventBus handler 异常隔离（error）等。

### 1.2 自定义 Logger：接 pino / winston

接口只有四个方法，接任意日志库只需薄薄包一层（`logger` 不传时默认创建 `ConsoleLogger`）：

```ts
import pino from "pino";
import type { Logger } from "../src/index.js";

const pinoLogger: Logger = {
  debug: (msg, meta) => pino.debug(meta ?? {}, msg),
  info: (msg, meta) => pino.info(meta ?? {}, msg),
  warn: (msg, meta) => pino.warn(meta ?? {}, msg),
  error: (msg, meta) => pino.error(meta ?? {}, msg),
};

const agent = new SEAgent({ ..., logger: pinoLogger });
```

## 2. EventBus：跨 run、跨 Agent 汇聚事件

`for await` 只看单次 run；要看**全部 run / 多个 Agent** 的事件，用总线。
实现为同步事件总线（[src/observability/event-bus.ts](../../src/observability/event-bus.ts)）：

```ts
import { EventBusImpl, SEAgent } from "../src/index.js";

const bus = new EventBusImpl();        // 可传 logger：记录 handler 异常（已隔离）

// 按类型订阅：handler 收到的是收窄后的具体事件（如 RunCompletedEvent）
const stop = bus.on("run_completed", (e) => {
  console.log(`${e.agentName} 完成: ${e.output.slice(0, 50)} (run=${e.runId})`);
});
// 全量订阅：处理所有事件
const stopAll = bus.onAny((e) => console.log(`[${e.type}] ${e.agentName}`));

// 多 Agent 汇聚：父子 / 兄弟 Agent 传同一个 bus 实例即可
const agentA = new SEAgent({ name: "A", systemPrompt: "...", model, eventBus: bus });
const agentB = new SEAgent({ name: "B", systemPrompt: "...", model, eventBus: bus });
```

### API 表

| 方法 | 说明 |
|---|---|
| `emit(event)` | 同步广播：先发给订阅了该类型的 handler，再发给 onAny 的 handler |
| `on(type, handler)` | 订阅指定类型事件（`type` 为 23 个事件名之一：22 个业务事件 + `custom` 逃生舱），handler 自动收窄为对应子类；返回**退订函数** |
| `onAny(handler)` | 订阅全部事件；返回退订函数 |

### 设计要点（以源码为准）

- **handler 必须是同步函数**：总线不做任何异步排队——异步 UI / 队列消费请
  在 handler 内部自行入队（push 进自己的队列后由异步循环处理）
- **异常隔离**：单个 handler 抛异常会被捕获并交给 logger
  （`事件处理器异常（已隔离，不影响主循环）`），绝不打断主循环与其余 handler
- **Agent 级汇聚**：`eventBus` 不传时 Agent 处于"无总线"模式，只有 run 句柄迭代器可用
  （一次性脚本够用）；`SEAgent({ eventBus })` 配置后该 Agent 全部 run 的事件都进总线
- **委派树还原**：不做层级 bus——子 Agent 与父 Agent 共享同一实例，靠事件基座字段
  关联：子 Agent 事件带 `parentRunId`（父 run 的 runId），事后按
  `runId / parentRunId` 即可还原多 Agent 委派树
- **晚到事件**：run 结束后队列关闭，其后才完成的事件（如后台任务）
  只进 EventBus，不进已关闭的 run 迭代器——总线是唯一不丢事件的通道
- **业务自定义事件**：工具 / 策略 / 中间件经 `ctx.emit(name, payload)` 发 `custom` 事件
  （`SECustomEvent`），与内核系统事件同进 run 迭代器与总线——扩展点只此一个事件出口，
  无需另开观测通道

## 3. TraceRecorder：轨迹落盘

`TraceRecorder`（[src/observability/trace-recorder.ts](../../src/observability/trace-recorder.ts)）
按 attach 的总线收集全部事件，可 dump 为 JSON：

```ts
import { EventBusImpl, TraceRecorder } from "../src/index.js";

const bus = new EventBusImpl();
const tracer = new TraceRecorder();
const detach = tracer.attach(bus);     // 返回退订函数；重复 attach 会先解绑旧总线

// ... 运行若干 run（任意多个 Agent，只要都连到这条总线）...

const events = tracer.all();           // 内存中的事件数组（副本），可直接分析
await tracer.dump("./runs/trace.json");// 落盘：自动创建父目录
detach();                              // 按需停止收集
```

### 落盘格式

```json
{
  "recordedAt": "2026-11-12T08:00:00.000Z",
  "count": 42,
  "events": [
    { "type": "run_started", "ts": 1762924800000, "runId": "…", "agentName": "prod-agent", "sessionId": "…", "input": "…" },
    { "type": "llm_text_delta", "ts": 1762924800100, "runId": "…", "step": 0, "delta": "…" }
    ...
  ]
}
```

- 事件按**时间序**排列，`type` 记录的是事件名（与 23 个子类一一对应：22 个业务事件 +
  `custom` 逃生舱，见 [04 流式与事件](./04-streaming-events.md) 事件全表）
- 多 Agent 场景包含 `parentRunId`，可直接还原成委派树
- 序列化遇到不可序列化字段（如 `error` 对象、自定义 payload 里的特殊值）时，
  **整体降级**为带提示的 JSON（`note: "部分事件含不可序列化字段"`），不会抛错

### 读取与分析示例

```ts
import { readFile } from "node:fs/promises";

const trace = JSON.parse(await readFile("./runs/trace.json", "utf8"));

// 1. 按 runId 分组：每个 run 的事件时间线
const byRun = new Map<string, typeof trace.events>();
for (const ev of trace.events) {
  (byRun.get(ev.runId) ?? byRun.set(ev.runId, []).get(ev.runId)!).push(ev);
}

// 2. 还原委派树：parentRunId 指向父 run
const roots = trace.events.filter((e: any) => e.type === "run_started" && !e.parentRunId);
for (const root of roots) {
  const children = trace.events.filter(
    (e: any) => e.type === "run_started" && e.parentRunId === root.runId,
  );
  console.log(`${root.agentName} → [${children.map((c) => c.agentName).join(", ")}]`);
}

// 3. 统计：每个 run 的 token 消耗（run_completed / run_failed 均可查）
const completions = trace.events.filter((e: any) => e.type === "run_completed");
for (const c of completions) {
  console.log(`${c.agentName} run=${c.runId.slice(0, 8)} tokens=${c.usage?.totalTokens ?? 0}`);
}
```

## 4. 心跳作为存活观测辅助

EventBus / 轨迹解决"发生了什么"；**心跳事件**（`heartbeat`）解决"还活着吗"：
通道静默（长任务执行、挂起等待、慢响应）达到 `heartbeatInterval`（Agent 级默认 15 秒，
Run 级可覆盖，0 关闭）时自动发出，消费侧可据此判活、做读超时兜底。
静默检测语义与配置详见 [04 流式与事件](./04-streaming-events.md) 第 8 节。

在总线上做全局判活看门狗：

```ts
const lastSeen = new Map<string, number>();
bus.onAny((e) => lastSeen.set(e.runId, e.ts));   // 任何事件都刷新该 run 的活跃时间
bus.on("heartbeat", (e) => console.log(`run ${e.runId} 静默中（step=${e.step}），仍在运行`));
```

## 5. 推荐的生产配置

```ts
import { ConsoleLogger, EventBusImpl, SEAgent, TraceRecorder } from "../src/index.js";

const bus = new EventBusImpl();
const tracer = new TraceRecorder();
const detach = tracer.attach(bus);   // attach 返回退订函数，按需保存

// 常驻服务：一个总线收所有 Agent 事件 + TraceRecorder 定期落盘 + 按级别过滤的日志
const agent = new SEAgent({
  name: "prod-agent",
  systemPrompt: "...",
  model,
  eventBus: bus,
  logger: new ConsoleLogger(),       // 默认 info；AGENT_LOG_LEVEL=debug 打开细节
});

// 定期落盘（示例：每 60 秒快照一次）
setInterval(() => {
  void tracer.dump(`./runs/trace-${Date.now()}.json`);
}, 60_000);
```

要点回顾：

- **一次性脚本**：不配总线，`for await` + `await run` 足够
- **常驻服务**：总是配一个共享 `EventBusImpl`；多 Agent 传同一实例即可汇聚，
  无需手动组织层级
- **审计/回放/告警**：`TraceRecorder.attach(bus)` 一行接入，dump 即 JSON
- **判活**：心跳事件 + `onAny` 刷新活跃时间，简单可靠

## 6. 组件源码索引

| 文件 | 内容 |
|---|---|
| [src/core/types/observability.ts](../../src/core/types/observability.ts) | `Logger` / `EventBus` 接口契约 |
| [src/observability/logger.ts](../../src/observability/logger.ts) | `ConsoleLogger` / `silentLogger` |
| [src/observability/event-bus.ts](../../src/observability/event-bus.ts) | `EventBusImpl` |
| [src/observability/trace-recorder.ts](../../src/observability/trace-recorder.ts) | `TraceRecorder` |

## 7. 可运行示例

- [examples/15-otel-exporter.ts](../../examples/15-otel-exporter.ts)（`npm run demo:15`）：
  中间件 onRun / onLLMCall / onActing 三钩子把事件流导出为 OTel span（OTLP/HTTP JSON），
  接真实 Collector 只需 `OTLP_ENDPOINT` 指过去——"一切皆事件"的观测端口证明；
- [examples/19-frontend-observability.ts](../../examples/19-frontend-observability.ts)
  （`npm run demo:19`）：Team / Org / Super-agent 执行过程经零依赖 SSE 桥同步到浏览器面板，
  子 run 事件靠 `parentRunId` 还原成委派树。
