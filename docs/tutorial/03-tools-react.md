# 03 工具系统完全指南

本章是 se-agent 全框架**所有工具相关能力**的唯一归属文档：工具定义（`createTool`）、执行上下文（`ToolContext`）、ReAct 循环与步数控制、并行执行、后台异步任务、权限管控（工具级 `permission`）、per-run 结构化上下文（`RunOptions.context`）、任意点挂起与恢复（`suspend` / `resume` / `resumeRun`）、全局事件通道（`emit`）与心跳、工具注册表（`ToolRegistry`），以及这些设计背后的原理。

事件流的完整事件表见 [04 流式与事件](./04-streaming-events.md)；中间件（含 `onActing` 工具批次包裹）见 [06 中间件](./06-middleware.md)。

## 示例运行约定

本章示例全部对齐 [examples/05-tool-system.ts](../../examples/05-tool-system.ts) 的写法，并可用它整体验证：

```bash
SE_BASE_URL=https://api.siliconflow.cn/v1 \
SE_API_KEY=sk-.. \
SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
npm run demo:05
```

后续示例省略共用骨架，实际运行时补上即可：

```ts
import { z } from "zod";
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";
import { createTool } from "../src/tools/zod-tool.js";
import { SEAgent } from "../src/runtime/agent.js";

const baseURL = process.env.SE_BASE_URL;
const apiKey = process.env.SE_API_KEY;
if (!baseURL || !apiKey) {
  console.error("缺少环境变量 SE_BASE_URL / SE_API_KEY / SE_MODEL");
  process.exit(1);
}

const model = createModel({
  baseURL,
  model: process.env.SE_MODEL ?? "Qwen/Qwen2.5-7B-Instruct",
  apiKey,
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
```

两个消费约定（详见 [04 流式与事件](./04-streaming-events.md)）：

- `await agent.run(input)` —— Thenable，**取最终结果的唯一方式**（`AgentRunResult`）
- `for await (const ev of run)` —— 事件仪表盘，不消费也不影响运行

---

## 1. 工具系统总览

### 1.1 工具在 ReAct 循环中的位置

se-agent 默认编排策略是 **ReAct**（Reason → Action → Observation → 循环）：模型决定是否调用工具（Reason / Action），框架执行并把结果作为 tool 消息回填（Observation），再次请求，直到模型给出最终答案。工具系统就嵌在"Action → Observation"这一段：

```
┌──────────────────────────── 一次 run ────────────────────────────┐
│                                                                   │
│  user 输入 ──▶ ┌───── ReAct 循环（每步 = 一次 LLM 调用 + 其工具执行）─────┐
│                │                                                  │
│                │  Reason: strategy.buildRequest()                 │
│                │          （消息栈 + registry.schemas() 工具列表）  │
│                │             │                                    │
│                │             ▼                                    │
│                │          LLM 响应                                │
│                │             │                                    │
│                │      响应带 toolCalls？                           │
│                │       ├─ 否 ─▶ 最终答案，run 结束（completed）     │
│                │       └─ 是 ─▶ Action                            │
│                │             │                                    │
│                │  ToolExecutor 执行工具批次：                      │
│                │    逐调用：工具 permission 决策 → 执行 / 拒绝 / 后台分流 │
│                │    每个调用恰好回填一条 tool 消息（Observation）    │
│                │             │                                    │
│                │  strategy.afterStep() 判定是否继续                │
│                │             │                                    │
│                └─────── 回到 Reason ◀┘                            │
└───────────────────────────────────────────────────────────────────┘
```

参与其中的角色：

| 角色 | 职责 | 本章 |
|---|---|---|
| `createTool` | 定义工具（zod schema + execute，Action 的执行单元） | 第 2 章 |
| `ToolContext` | 工具执行时拿到的上下文（run / callId / signal / suspend） | 第 3 章 |
| `ReActStrategy` + `RunEngine` | 循环本体与步数控制 | 第 4 章 |
| `parallelToolCalls` + `parallel` | 一轮多个 tool_calls 并发执行（工具级 `parallel: false` 独占） | 第 5 章 |
| 后台异步 = `new BackgroundTaskMiddleware(thresholdMs?)` | 挂载即开启（实例自持任务表、跨 run 存活）+ 竞速阈值 + `listBackgroundTasks`/`cancelBackgroundTask` UI 入口 | 第 6 章 |
| `permission` | 工具级权限声明（内聚于工具定义：`"deny"` 静态禁用 / 函数动态决策） | 第 7 章 |
| `RunOptions.context` | per-run 结构化上下文（依赖注入控制面） | 第 8 章 |
| `ctx.suspend` / `run.resume` / `agent.resumeRun` | 任意点挂起与恢复 | 第 9 章 |
| `ctx.run.emit` + 心跳 | 自定义事件通道 / 通道静默保活 | 第 10 章 |
| `ToolRegistry` | 工具花名册，`schemas()` 供每次请求 | 第 11 章 |

### 1.2 设计原则

整个工具系统建立在两条铁律上，都服务于"**循环永不意外中断**"：

**原则一：严格成对回填。** 模型一条 assistant 消息里带几个 `toolCalls`，消息栈里就必须出现几条 `role: "tool"` 消息，且 `toolCallId` 与调用 id 严格配对——这是 Chat Completions 协议服务端强校验的约束，缺一条下一次请求就会被拒。所以：未知工具、参数不合法、执行异常、权限拒绝，全部会产生一条（语义化的）tool 消息，绝不让消息栈留下"悬空的调用"。

*举例*：模型一口气发了两个调用，其中 `send_email` 根本没注册——框架不会让第二个调用"消失"，而是补一条语义化的 tool 消息：

```jsonc
// 模型本轮输出（assistant 消息）
{ "role": "assistant", "content": null,
  "tool_calls": [ { "id": "call_1", "function": { "name": "get_weather", "arguments": "{\"city\":\"北京\"}" } },
                  { "id": "call_2", "function": { "name": "send_email", "arguments": "{}" } } ] }

// 执行后消息栈尾部（两个调用 → 恰好两条 tool 消息，成对成立）
{ "role": "tool", "content": "晴，12℃",            "tool_call_id": "call_1", "name": "get_weather" }
{ "role": "tool", "content": "错误：未知工具 send_email", "tool_call_id": "call_2", "name": "send_email" }
```

反面教材：如果把未知工具直接 `throw`，消息栈里 `call_2` 就悬空了——下一次请求会被服务端以类似 `An assistant message with 'tool_calls' must be followed by tool messages` 的 400 错误拒绝，整个 run 报错终止。框架用"补一条错误消息"换回了配对完整。

**原则二：错误也转语义化结果，不中断循环。** 工具抛错不会让 run 失败——执行器把异常转成 `工具执行出错: <message>` 的 `state: "error"` 结果回填，模型看到错误描述后自行调整（换参数、换工具、向用户解释）。循环只在三种情况离开正常路径：模型给出最终答案（`done`）、超过 `maxSteps`、abort 取消。挂起（第 9 章）是唯一"合法的中间暂停"。

*举例*：`calculator` 工具收到模型发来的非法表达式时抛了异常——run 不失败，错误描述原样进消息栈，模型下一轮自己修正：

```jsonc
// 第 1 轮：模型算错参数
{ "role": "assistant", "tool_calls": [ { "id": "call_1",
  "function": { "name": "calculator", "arguments": "{\"expression\":\"(123+456*\" }" } } ] }
// 执行器：calculator 抛 Error("表达式不完整") → 转成结果回填
{ "role": "tool", "content": "工具执行出错: 表达式不完整", "tool_call_id": "call_1", "name": "calculator" }

// 第 2 轮：模型读到错误描述，自行换参数重试 → 成功
{ "role": "assistant", "tool_calls": [ { "id": "call_2",
  "function": { "name": "calculator", "arguments": "{\"expression\":\"(123+456)*2\" }" } } ] }
{ "role": "tool", "content": "1158", "tool_call_id": "call_2", "name": "calculator" }
// 第 3 轮：模型给出最终答案，run 正常 completed
```

同样的调用如果发生在"异常直接冒泡"的设计里，第 1 轮 run 就 `failed` 了——用户只会看到一个报错，而不是最终答案 `1158`。错误进消息栈的本质是：**把修正的机会还给模型**。

### 1.3 事件视角的一次工具调用

对应事件顺序（每类事件一句话说明；完整事件表与消费方式见 [04 流式与事件](./04-streaming-events.md)）：

```
llm_response        （assistant 消息带 toolCalls，模型发起了调用）
tool_call_started   （某个调用开始执行，带 call/step）
tool_call_completed （某个调用出结果，带 result: ToolResult，state 标记成败）
llm_response        （模型看到观察结果后继续）
...                 （循环，直到一轮响应不带 toolCalls）
run_completed       （最终答案与步数）
```

---

## 2. 定义工具：createTool 全参数表

### 2.1 概念与全参数表

`createTool` 是定义工具的**唯一入口**：用 [zod](https://zod.dev)（>= 4）声明一次参数，同时得到三样东西——

| 产出 | 来源 | 去向 |
|---|---|---|
| JSON Schema | `z.toJSONSchema(schema)`（zod v4 原生，含 `.describe()` 文案与约束） | 随请求下发，约束模型生成 |
| 强类型 args | `z.output<S>` 类型推断 | `execute` 回调——像写普通函数，零断言 |
| 字段级校验 | `schema.safeParse(rawArgs)` | `execute` 之前拦截不匹配参数（见 2.3） |

全框架只有 `src/tools/zod-tool.ts` 一个文件 import zod（`check:deps` 守卫强制），协议层不依赖任何 LLM SDK 的性质不变。

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `name` | `string` | ✓ | 工具名，模型以它发起调用。注册表内唯一，重名抛 `SEError`（第 11 章） |
| `description` | `string` | ✓ | 给模型看的功能描述。写得越明确，模型选工具越准 |
| `schema` | `ZodType`（`z.object(...)`） | ✓ | 参数单一事实源：JSON Schema、args 类型、运行时校验全部由它派生。`.describe()` 文案会进给模型的 JSON Schema |
| `execute` | `(args: z.output<S>, ctx: ToolContext) => Promise<ToolOutput>` | ✓ | 执行体。`args` 为模型产出、经 schema 校验的强类型参数；`ctx` 见第 3 章 |
| `permission` | `"deny" \| ToolPermission`（可选） | – | 权限管控，与工具声明内聚：不设置放行；`"deny"` 静态禁用；函数动态决策（approve / deny / modify，见第 7 章） |
| `parallel` | `boolean`（可选，默认 `true`） | – | 并行安全性声明：`false` 时本调用独占执行、不与任何调用并发（见第 5 章） |
| `background` | `boolean`（可选） | – | **可后台**声明：与竞速阈值（默认 2000ms）竞速——阈值内完成同步返回结果，超过才转后台（立即返回 taskId 占位符、循环不阻塞）；仅在挂载 `BackgroundTaskMiddleware` 时生效（未挂载被无视、同步执行，见第 6 章） |

完整示例：

```ts
import { z } from "zod";
import { createTool } from "../src/tools/zod-tool.js";

const searchOrder = createTool({
  name: "search_order",
  description: "按订单号查询物流状态",
  schema: z.object({
    orderId: z.string().describe("订单号"),
    verbose: z.boolean().optional().describe("是否返回完整轨迹"), // 可选字段
  }),
  async execute({ orderId, verbose }, ctx) {
    // args 强类型：orderId: string、verbose: boolean | undefined——schema 没有的字段编译期就写不出来
    const status = await queryOrder(orderId);
    return verbose ? JSON.stringify(status) : status.summary;
  },
});
```

### 2.2 返回值 ToolOutput

| 形态 | 去向 |
|---|---|
| `string` | 内容写入 tool 消息，进对话供模型继续推理 |
| `{ content: string; data?: unknown }` | `content` 进对话；**`data` 只进 `tool_call_completed` 事件**（供 UI / trace 使用，如大对象给前端展示），不写入 LLM 对话——摘要给模型、明细给界面 |
| `AsyncGenerator<ToolStreamChunk>` | **流式工具**：逐块吐 `tool_result_delta` 事件供 UI 实时渲染，拼接结果写 tool 消息（见 [2.4](#24-流式工具asyncgenerator)） |

### 2.3 参数校验与 JSON 解析错误处理

模型的产物是不可信的，框架设三道防线，统一转成 `state: "error"` 的 tool 消息（原则二，循环不中断）：

**第一道：JSON 解析**（`ToolExecutor` 统一做）。模型产出的 `arguments` 是原始 JSON 串（线上格式原样透传），解析失败时抛带原始片段的 `SEError` 便于定位：

```
SEError: 工具 search_order 参数不是合法 JSON: <原因>，原始参数: {"orderId": "A2024"
```

空参数串按 `{}` 处理。未知工具同样转语义化结果：`错误：未知工具 x`（`state: "error"`）。

**第二道：schema 字段级校验**（`createTool` 在 `execute` 之前做 `safeParse`）。类型错、缺字段、超出范围、格式不符，全部拦截，且**逐字段列出全部问题**（而非第一个就抛），模型一次就能修正所有参数：

```
工具 book_flight 参数校验失败（请修正参数后重试）: date: 日期格式必须是 YYYY-MM-DD; passengers: Invalid input: expected number, received string
```

执行器把它转成 tool 消息喂回模型——模型读到"哪个字段、什么原因"，修正参数后重试，循环不中断。完整可运行示例：`npm run demo:07`（`examples/07-zod-tools.ts`，含确定性拦截断言 + 真机调用）。

**第三道：execute 内自定义校验**。业务级规则（如跨字段一致性）直接在 `execute` 里抛 `SEError`，走同一条错误转结果路径：

```ts
import { SEError } from "../src/core/errors.js";

async execute({ email }, ctx) {
  if (!/^[^@]+@[^@]+$/.test(email)) throw new SEError("email 格式不合法");
  // ...
}
```

> 工具内**不需要**为"不让 run 失败"而 try/catch——异常总会被转成语义化结果喂回模型。只在想给出更精确的错误文案时才自己抛。

**字段集合天然对齐**：args 类型就是 `z.output<S>`——

- execute 用了 schema 没有的字段：**编译期报错（TS2339）**，幽灵字段写不出来
- schema 有、execute 解构漏接：编译期不拦（类型系统不保证"声明即消费"），但字段清单只有一个来源 + IDE 补全提示全部字段。实操约定：execute 统一**写全解构**，不用的字段显式处理（哪怕只透传进返回的 `data`）；字段真不需要就从 schema 删掉，别留幽灵参数

**execute 对参数的全部业务假设都应写进 schema**（`.max()` / `.refine()` / `.regex()`）——否则模型无从知道这些约束，只能靠"执行出错"试错。schema 与 execute 在同一行链式调用里承载全部约束，这正是防漂移的本质。

### 2.4 流式工具（AsyncGenerator）

`execute` 返回 `AsyncGenerator<ToolStreamChunk>` 即为流式工具——执行器逐块消费，**每块发一个
`tool_result_delta` 事件**（UI 实时渲染长任务进度），拼接结果作为最终 content 回填 tool 消息
（成对约束不变）。`ToolStreamChunk = string | { delta?: string; data?: unknown }`：字符串 /
`delta` 是文本增量；`data` 只进事件不进对话（多次出现取最后一次），对齐普通返回值的分工。

```ts
import type { Tool } from "../src/core/types/tool.js";

// 流式工具用原生 Tool 形态声明：createTool 的 execute 契约是 Promise<ToolOutput>，
// 而原生 Tool.execute 的签名是 Promise<ToolOutput | AsyncGenerator<ToolStreamChunk>>
// ——parameters 也因此直接写 JSON Schema 对象（非 zod schema）
const draftReport: Tool<{ topic: string }> = {
  name: "draft_report",
  description: "分节起草报告（流式产出）",
  parameters: {
    type: "object",
    properties: { topic: { type: "string", description: "报告主题" } },
    required: ["topic"],
  },
  execute: async ({ topic }) => {
    return (async function* () {
      for (const section of [`第一章 背景（${topic}）。`, "第二章 方案。", "第三章 结论。"]) {
        yield section;   // 每块即时发 tool_result_delta 事件
      }
    })();
  },
};
```

语义与同步工具完全一致：生成器内抛错 → `state:"error"` 结果；`ctx.suspend` 挂起 → 该调用
转 pending、恢复重放时**整个工具重新执行**（挂起前已吐的 delta 会随重放再发一次，消费侧按
callId 以 `tool_call_completed` 为准）；abort → 停止迭代转 CancelledError。后台竞速分流
（`background`）对流式工具同样生效——转后台后 delta 仍随 run 通道继续发射。

### 2.5 装饰器风格：@tool + collectTools

工具多了想按领域组织？把方法标注成工具，类即工具集——与 `createTool` 完全同一底层
（同一份 Schema/类型/校验语义），只是语法聚拢：

```ts
import { z } from "zod";
import { tool, collectTools, type ToolMethodArgs } from "../src/tools/zod-tool.js";

// schema 声明为常量：方法签名用它推导类型（TS 运行时拿不到参数静态类型，
// 所以 schema 仍是显式声明——单一事实源不变）
const weatherSchema = z.object({
  city: z.string().min(1).describe("城市名，如：杭州"),
  days: z.number().int().min(1).max(7).default(3).describe("预报天数"),
});

class WeatherTools {
  @tool({ name: "weather_forecast", description: "查询未来几天天气预报", schema: weatherSchema })
  forecast(args: ToolMethodArgs<typeof weatherSchema>): string {
    return `${args.city} 未来 ${args.days} 天：晴，18~26°C`; // 返回 string 即可，自动包成 { content }
  }

  @tool({ name: "weather_ping", description: "无参工具示例" })
  ping(): string {
    return "pong"; // schema 缺省 = 无参工具
  }
}

const weatherTools = collectTools(new WeatherTools()); // Tool[]，直接喂 agent.tools
```

要点：

- **方法即工具**：`@tool` 的选项与 `createTool` 字段一一对应（`permission`/`parallel`/
  `background` 同样可用）；方法第一个参数收强类型 args，第二个参数可选收 `ToolContext`。
- **校验语义不变**：`collectTools` 内部经 `createTool` 收敛——字段级校验、错误转 tool
  消息、string 自动包装，全部一致。
- **继承链不收集**：`collectTools` 只扫实例自有原型方法（防误收基类方法）。

---

## 3. ToolContext 详解

`execute(args, ctx)` 的第二个参数是工具与运行时之间的全部接口：

| 字段 | 类型 | 说明 |
|---|---|---|
| `run` | `RunContext` | 本次 run 的全局上下文（下表） |
| `callId` | `string` | 本次调用的线上格式 id；也是挂起点的默认定位 id（第 9 章） |
| `signal` | `AbortSignal` | 取消信号：与 `ctx.run.signal` 相同。长耗时工具应响应它（透传给底层 fetch / 任务） |
| `suspend` | `(payload?, opts?) => Promise<unknown>` | 便捷挂起：等价 `run.suspend({ id: callId, ... })`，外部 `run.resume(callId, data)` 投喂数据后 resolve（第 9 章） |

### ctx.run（RunContext）全字段表

| 字段 | 说明 |
|---|---|
| `runId` | 本次 run 的唯一 id |
| `parentRunId?` | 子 Agent 委派时的父 run id（Step4 提供委派） |
| `sessionId` | 会话 id；B 路线恢复按它定位快照（第 9 章） |
| `userId?` | 用户级作用域键（`RunOptions.userId`）：记忆等外部组件的规范寻址键——跨会话用户记忆按 `user:${userId}`、会话级按 `session:${sessionId}`，组件按 `ctx.userId ?? ctx.sessionId` 取键（见 [09 记忆](./09-memory.md)） |
| `agentName` | Agent 名 |
| `step` | 当前步数（每步 = 一次 LLM 调用 + 其工具执行批次） |
| `depth` | 子 Agent 委派深度，防无限递归（Step4） |
| `signal` | 取消信号（即 `ctx.signal`） |
| `logger` | 结构化日志（`Logger` 接口） |
| `input?` | 本次 run 的用户输入（字符串形式，多模态输入为文本内容） |
| `vars?` | 指令模板变量——进 prompt 给模型看的数据面（第 8 章） |
| `context?` | per-run 结构化上下文——给代码用的控制面（第 8 章） |
| `resumed?` | 本次 run 是否为挂起恢复重放（`agent.resumeRun`）：请求层注入类中间件（记忆/知识）据此跳过 load |
| `emit(name, payload?)` | 全局事件通道：发 `custom` 业务事件进主事件流与 EventBus（第 10 章） |
| `suspend(opts?)` | 任意点挂起原语（第 9 章）；工具内建议用 `ctx.suspend`（自动带 callId） |

示例：长耗时工具响应取消 + 带上下文日志：

```ts
const slowTool = createTool({
  name: "slow_tool",
  description: "耗时数秒的长任务",
  schema: z.object({ ms: z.number().describe("任务时长（毫秒）") }),
  async execute({ ms }, ctx) {
    ctx.run.logger.info("长任务开始", { step: ctx.run.step, callId: ctx.callId });
    await sleep(Math.min(ms, 3000)); // 真实场景：把 ctx.signal 传给底层 fetch / 子任务
    if (ctx.signal.aborted) return "任务已取消";
    return "任务完成";
  },
});
```

`suspend` 是 `ToolContext` 里最重的字段，独立成第 9 章。

---

## 4. ReAct 循环与步数控制

### 4.1 循环机制：begin → buildRequest → LLM → afterStep

默认编排策略 `ReActStrategy` 把循环拆成三个钩子：

| 钩子 | 时机 | 行为 |
|---|---|---|
| `begin` | 新 run 开始 | 组装初始消息栈 = `system`（systemPrompt，经 `vars` 做 `{{key}}` 替换）+ user 输入（支持多模态 parts）；**跨 run 历史不在初始栈里**——由记忆中间件在每次请求层垫在 system 之后注入（见 [06 中间件](./06-middleware.md) 第 10 节） |
| `buildRequest` | 每步 | 产出 LLM 请求 = 当前消息栈 + `registry.schemas()` 工具列表 + `temperature` |
| `afterStep` | 每步 LLM 响应（+工具结果）后 | **循环判定**：响应带 `toolCalls` → `{ done: false }` 继续循环；否则以文本内容作为最终答案 `{ done: true, output }` |

关键点：**循环判定以 `toolCalls` 为准，不依赖 `finishReason` 字符串**（国产兼容层 finish_reason 取值不一）——消息栈里有没有 assistant 的 toolCalls 决定是否继续执行工具，循环因此对各家服务商的差异免疫。

### 4.2 maxSteps 与 onMaxSteps

每步 = 一次 LLM 调用 + 其工具执行批次。步数在**每步开始前**检查（`step >= maxSteps` 时触发）。`maxSteps` 默认 **10**（源码 `config.maxSteps ?? 10`）：

| `onMaxSteps` | 语义 | run 结果 |
|---|---|---|
| `"fail"`（默认） | 抛 `MaxStepsError`（`超过最大步数 N，任务未完成`） | `status: "max_steps"`，`error` 为 `MaxStepsError`，事件流发 `run_failed` |
| `"force_answer"` | 剥离 tools 再请求一次：用同一消息栈构造请求并移除 `tools`，模型只能用文本作答（结构化输出场景下仍走虚拟工具强制约束） | `status: "completed"`，`output` 为最终答案文本 |

示例：

```ts
const agent = new SEAgent({
  name: "react-agent",
  systemPrompt: "逐步推理，需要时调用工具。",
  model,
  tools: [searchOrder],
  maxSteps: 10,               // 默认 10；简单任务可调小防止空转烧 token
  onMaxSteps: "force_answer", // 触顶时不再执行工具，强制模型给一次最终答案
});

const result = await agent.run("查一下订单 A2024，给我一句结论");
// result.status: "completed"（force_answer 触顶也有答案）| "max_steps"（fail 模式触顶）
console.log(result.output, `共 ${result.steps} 步`);
```

选型：面向终端用户的服务用 `force_answer` 保证永远有回应；流水线 / 批处理用默认 `fail` 让失败显式暴露。`AgentConfig` 循环相关字段汇总：

| 字段 | 默认 | 说明 |
|---|---|---|
| `maxSteps` | `10` | 循环步数上限 |
| `onMaxSteps` | `"fail"` | 触顶行为：`"fail"` 抛错 / `"force_answer"` 强制最终答案 |
| `temperature` | – | 每步请求的温度（`buildRequest` 带出） |

---

## 5. 并行执行（parallelToolCalls）

### 5.1 概念与配置优先级

默认**串行**：一轮里的多个 tool_calls 逐个执行，事件与消息天然有序。开启 `parallelToolCalls` 后，模型在**同一轮**回复里发出的多个 tool_calls 会**并发执行**。

两级配置，run 级覆盖优先级更高（源码 `parallelOverride ?? deps.parallelToolCalls`）：

```ts
const agent = new SEAgent({ ..., parallelToolCalls: true });    // Agent 级默认
await agent.run("...", { parallelToolCalls: false });           // RunOptions 单次覆盖（优先）
```

### 5.2 工具级并行安全性声明（`parallel`）

`parallelToolCalls` 是 Agent/Run 级开关，但它无法表达"大部分工具可并行、个别有副作用必须独占"的混合批次。工具级补一个声明字段（默认 `true`，与"大多数工具只读、并行无害"的现实一致）：

```ts
const deploy = createTool({
  name: "deploy",
  description: "部署服务（有副作用，不能与部署以外的写操作并发）",
  schema: z.object({ env: z.string().describe("目标环境") }),
  parallel: false, // 声明本工具独占执行
  async execute({ env }) { ... },
});
```

调度语义（分段并发，一句话可预测）：

- `parallelToolCalls` **关闭**：无论 `parallel` 为何值，一律串行；
- `parallelToolCalls` **开启**：按模型给出的调用顺序**分段**——连续的 `parallel !== false` 调用并发执行，`parallel === false` 的调用**独占执行**（期间不与任何调用并发）。

例：模型同轮发起 `[fastA(并行), fastB(并行), deployC(false), fastD(并行)]`：

```
fastA ─┐
       ├─ 并发 ─┐
fastB ─┘        │
                ├─ deployC（独占）┐
                                 ├─ fastD（并发段只剩一个 = 单独执行）
消息回填：fastA, fastB, deployC, fastD（始终按调用顺序，成对约束不变）
```

`background: true` 的调用不走此语义（本来就在批次外异步执行），两者正交。该声明表达的是**工具的执行属性**（对齐 MCP Tool Annotations 的 `readOnlyHint` 精神），发起权仍在模型——想让模型一轮只发一个调用，配 `providerOptions: { parallel_tool_calls: false }`（OpenAI 系支持）。

### 5.3 串行 / 并行语义对比

| 维度 | 串行（默认） | 并行（`parallelToolCalls: true`） |
|---|---|---|
| 执行时序 | 逐个执行 | 按 `parallel` 分段：可并行段并发、`false` 独占 |
| `tool_call_started` / `tool_call_completed` 事件 | 与执行顺序一致，天然有序 | **随各调用完成交错发射**（各带 callId，UI 可并发渲染） |
| tool 消息回填 | 执行完一个回填一个 | 全部完成后**按调用顺序回填**——模型看到的观察顺序与它发起的顺序一致，观察顺序确定 |
| 权限 gate | 逐调用过 gate | 逐调用过 gate |
| 挂起 | 挂起调用及其后未执行的调用进 pending | 挂起调用进 pending，已完成兄弟调用照常回填消息（第 9 章） |
| 总耗时 | ≈ Σ 各调用耗时 | ≈ max(各调用耗时) |

一个容易混淆的点：并行是**执行层**的并发。模型是否在同一条回复里发多个 tool_calls 由模型决定——`parallelToolCalls` 只是让执行器并发地跑它们。想让模型真的"一轮发齐"，需要在 systemPrompt 里引导（如下例）。

### 5.4 示例（examples/05 场景 2：slow_square 双调用）

```ts
import { ToolCallStartedEvent } from "../src/core/types/events.js";

const slowSquare = createTool({
  name: "slow_square",
  description: "计算一个整数的平方（耗时约 400ms）",
  schema: z.object({ n: z.number().describe("整数") }),
  parallel: true, // 默认即 true，此处显式声明以示文档化
  async execute({ n }) {
    await sleep(400);
    return `${n} 的平方是 ${n * n}`;
  },
});

const agent = new SEAgent({
  name: "parallel-demo",
  // 引导模型一轮内发齐全部调用（并行是执行层能力，发起权在模型）
  systemPrompt:
    "数学计算必须用 slow_square 工具。需要计算多个数时，必须在同一条回复里同时发起所有 slow_square 调用（一条消息包含多个 tool_calls），严禁先算一个再算另一个。回答用中文。",
  model,
  tools: [slowSquare],
  logger: silentLogger,
});

const run = agent.run("同时计算 7 和 8 的平方", { parallelToolCalls: true });
for await (const ev of run) {
  if (ev instanceof ToolCallStartedEvent) {
    console.log(`[step ${ev.step}] 🔧 ${ev.call.name}(${ev.call.arguments})`); // 两个调用同一 step
  }
}
const result = await run;
console.log(result.output); // 含 49 与 64
```

`npm run demo:05` 场景 2 对此有断言：同轮 `tool_call_started` ≥ 2、最终答案包含 49 与 64。

---

## 6. 后台异步任务（BackgroundTaskMiddleware + task_status / task_wait）

### 6.1 能力挂载（BackgroundTaskMiddleware，默认不挂载）

后台执行是一个**独立能力 = 一个中间件**（一切皆中间件）：往 `middleware` 数组挂载即开启，不挂载即关闭：

```ts
import { BackgroundTaskMiddleware } from "../src/index.js";

const agent = new SEAgent({
  middleware: [new BackgroundTaskMiddleware()], // 不挂载 = 能力关闭
  tools: [square /* background: true */],
  ...
});
```

| 挂载状态 | 行为 |
|---|---|
| 已挂载 | `background: true` 的工具**后台化**：立即返回 taskId 占位符、循环不阻塞；自动注入 `task_status` / `task_wait` 工具 + 在 systemPrompt 末尾追加后台任务指引（`BACKGROUND_TASK_GUIDE`，与工具 description 双重说明） |
| 未挂载（默认） | 工具声明 `background: true` **被无视**，一律同步执行；不注入任务工具与提示词 |

设计取舍：默认不挂载让大多数 Agent 的工具列表零噪音（不用后台就看不到 task_status/task_wait）；要用后台才挂载——"能力 = 一个中间件"模式（中间件实例自持任务表，跨 run 存活，Agent 装配期经 `instanceof` 发现接线）。

### 6.2 竞速分流：可后台，而非必后台

`background: true` 表示工具**可以**后台执行，不是必须。执行器先同步执行，与中间件的竞速阈值（构造参数，默认 2000ms）竞速：

- **阈值内完成**（快任务）：直接同步返回结果——模型当场拿到答案，省掉一轮 task_wait 查询；
- **超过阈值**（慢任务）：立即返回 taskId 占位符、循环不阻塞，任务真正转后台。

```
调用 background 工具
      │ 同步执行开始
      ├─ ≤ 竞速阈值（thresholdMs）完成 → 同步返回结果（与普通调用事件完全一致）
      └─ 超过阈值 → 占位符回填（tool_call_completed, background:true）→ 任务由 manager 接管
                        → 任务终态时再次广播（background:true）——两次事件 = 一次发起 + 一次终态
```

设计动机：把"结果已经在手"的快任务强行转后台，会浪费一轮模型查询；而"结果在阈值后才出现"的慢任务转后台才真正省时间。阈值按工具典型耗时权衡，demo 05 场景 1 用 300ms 阈值配 600ms 的 square 演示转后台。

### 6.3 UI 观测/控制入口（给界面使用，不经过模型）

`BackgroundTaskManager` 由中间件实例自持（跨 run 存活；Agent 装配期经 `instanceof` 发现接线），`SEAgent` 直接暴露两个方法（未挂载时 list 返回空、cancel 返回 false）：

| API | 用途 |
|---|---|
| `agent.listBackgroundTasks()` | 全部任务快照：`{ id, name, step, status, elapsedMs, result? }`，status 含 `running / completed / failed / cancelled`。UI 可轮询，或订阅事件流实时刷新 |
| `agent.cancelBackgroundTask(taskId, reason?)` | 主动结束运行中任务：任务级 AbortSignal 中断 `tool.execute`（独立于 run 信号，run 不受影响），任务终态 `cancelled` 并广播 `tool_call_completed(background:true)`。返回 `false` 表示已终态 |

UI 的典型接线：`for await` 事件流里 `ToolCallCompletedEvent.background === true` 有两次——第一次是**占位符**（任务发起，此刻可 cancel）、第二次是**终态**（刷新结果）。挂起恢复、权限管控与后台任务正交。

### 6.4 生命周期

长耗时工具声明 `background: true`（且能力已开启）后，先同步执行、与阈值竞速（6.2）：快任务直接同步返回，慢任务才返回 taskId 占位符、循环不阻塞。任务由 `BackgroundTaskManager` 管理（Agent 级共享，**跨 run 存活**），并可通过 6.3 的 API 观测与取消。

一次转后台调用的生命周期：

1. 模型调用后台工具 → 过工具自身 `permission`（后台工具同样要过权限检查）→ 同步执行与阈值竞速 → 超过阈值才回填占位 tool 消息（同时广播 `tool_call_completed, background:true`——UI 在此刻可观测可取消）：
   `工具执行较慢，已转入后台（taskId: bgt_1）。可用 task_status 查询状态、task_wait 等待完成并获取结果。`
   ——对模型而言这次调用已经"完成"，循环继续推进。
2. 注册**第一个** `background` 工具时，框架**自动注入** `task_status` / `task_wait` 两个配套工具（见第 11 章），模型用它们查询状态或等待结果；结果作为这两个工具自己的 tool 消息进入上下文——成对约束不被破坏。
3. 任务真正完成 / 失败时，再次广播 `tool_call_completed`（`background: true`）——两次 background 事件 = 一次发起 + 一次终态。任务失败也记终态：`content` 为 `后台任务出错: <message>`，状态 `failed`；被 UI 取消则为 `cancelled`。
4. **跨 run 存活**：任务表由中间件实例自持（Agent 装配期发现接线）——run 结束后任务继续跑，后续 run 里的 `task_wait` 依然能取到结果；晚于 run 结束的完成事件只进 EventBus，不再入已关闭的 run 队列。

### 6.5 示例（examples/05 场景 1：竞速分流转后台 + UI 观测/控制）

```ts
import { ToolCallCompletedEvent } from "../src/core/types/events.js";

const square = createTool({
  name: "square",
  description: "计算一个整数的平方（异步执行，立即返回任务 ID）",
  schema: z.object({ n: z.number().describe("整数") }),
  background: true, // "可以后台"：由竞速阈值决定真正转后台与否
  async execute({ n }) {
    await sleep(600); // 真实场景：训练 / 爬取 / 长命令
    return `${n} 的平方是 ${n * n}`;
  },
});

const agent = new SEAgent({
  name: "background-demo",
  middleware: [new BackgroundTaskMiddleware(300)], // 挂载即开启；300 = 竞速阈值：square 600ms > 300ms 才真正转后台
  systemPrompt:
    "数学计算必须用 square 工具。square 会立即返回任务 ID；拿到任务 ID 后必须继续调用 task_wait 等待任务完成，把平方值告诉用户。回答用中文。",
  model,
  tools: [square], // 注册首个 background 工具即自动注入 task_status / task_wait
  logger: silentLogger,
});

// 观测：background:true 的 completed 事件有两次——第一次占位（任务发起）、第二次终态
const run = agent.run("计算 12 的平方");
for await (const ev of run) {
  if (ev instanceof ToolCallCompletedEvent && ev.background && ev.result.content.includes("已转入后台")) {
    console.log(JSON.stringify(agent.listBackgroundTasks())); // 任务 running 快照
  }
}
const result = await run;
console.log(result.output); // "12 的平方是 144"

// 控制：任务运行中，UI 可随时主动取消
// const running = agent.listBackgroundTasks().find(t => t.status === "running");
// agent.cancelBackgroundTask(running.id, "用户点了取消按钮");
```

### 6.6 API 表

| API | 说明 |
|---|---|
| `tool.background: true` | 声明**可后台**：与阈值竞速（6.2），超过才转后台（`bgt_1` 起编号） |
| `new BackgroundTaskMiddleware(thresholdMs?)` | 挂载即开启（实例自持任务表）；`thresholdMs` 竞速阈值（默认 2000ms），按工具典型耗时权衡 |
| `agent.listBackgroundTasks()` | UI 观测：全部任务快照（status / elapsedMs / result） |
| `agent.cancelBackgroundTask(taskId, reason?)` | UI 控制：任务级 signal 中断执行，终态 `cancelled` 并广播事件 |
| `task_status(taskId)` | 查询状态与结果，**不等待**立即返回；未知 taskId → `state: "error"`（`未知后台任务: x`） |
| `task_wait(taskId, timeoutSec?)` | 等待任务终态并返回结果；默认 **120 秒**，超时返回"仍在执行中，可稍后再次 task_wait"；响应取消信号 |
| `BackgroundTaskStore.status / wait` | task 工具只依赖此接口（`BackgroundTaskManager` 实现之），避免 tools → runtime 反向依赖 |

三种执行模式怎么选：

| 场景 | 选择 |
|---|---|
| 调用之间无依赖、耗时短（秒级以内） | `parallelToolCalls: true` 并行（第 5 章） |
| 单次耗时极长（训练 / 爬取 / 长命令），期间循环还要干别的 | `background: true` 后台（本章） |
| 涉及敏感操作（shell / 写文件 / 付款） | 工具级 `permission`（第 7 章） |
| 需要等外部人 / 外部系统的数据才能继续 | `ctx.suspend` 挂起（第 9 章） |

---

## 7. 权限管控（工具级 permission）

### 7.1 概念与签名

权限规则**内聚在工具声明里**（`Tool.permission`）——没有独立的权限配置，工具自己声明自己在什么条件下允许被调用。三种形态：

| 形态 | 语义 |
|---|---|
| 不设置（默认） | 放行 |
| `"deny"` | 静态禁用：该工具的所有调用一律拒绝（生成语义化 tool 消息） |
| 函数 | 动态决策：每次该工具被调用前询问一次 |

函数签名：

```ts
permission: (
  ctx: RunContext,  // run 级上下文：可读 context / vars / step 等（第 8 章）
  call: ToolCall,   // { id, name, arguments }——arguments 是原始 JSON 串
) => Promise<ToolPermissionDecision | void>;
```

返回 `void` / `undefined` 表示放行。

### 7.2 三种决策

| 决策 | 效果 |
|---|---|
| `{ action: "approve" }` | 放行执行 |
| `{ action: "deny", reason? }` | 拒绝：不执行。生成语义化 tool 消息 `用户拒绝执行该工具：<reason>`（`state: "denied"`）**喂回模型**，模型据此向用户解释而不是报错。被拒调用同样发出 `tool_call_started` / `tool_call_completed` 事件对（UI 能看到"被拒绝"） |
| `{ action: "modify", args }` | 改写参数后执行：`call.arguments` 原地更新为 `JSON.stringify(args)`，消息栈里的历史与实际执行保持一致 |

时序要点：permission 在 `tool_call_started` 事件与后台分流**之前**——被 deny 的调用不会执行也不会进后台；`modify` 后的参数既用于执行也保留在历史里。

> 需要"人工审批后决定放不放"的工具不提供 pause 决策——直接在 `execute` 里用 `ctx.suspend` 挂起等待审批结果（审批只是"外部数据 = 决策"的特例，见第 9 章）。

> 与 Middleware 的边界：`permission` 是逐调用的**决策点**，不是包裹语义；要批量改写 / 审计整轮工具批次用 `onActing`（见 [06 中间件](./06-middleware.md)）。

### 7.3 示例（examples/05 场景 3：按 RunOptions.context 授权，env==="prod" 拒绝 shell）

```ts
import { ToolCallCompletedEvent } from "../src/core/types/events.js";

const shell = createTool({
  name: "shell",
  description: "执行 shell 命令",
  schema: z.object({ command: z.string().describe("命令") }),
  // 权限规则与工具声明内聚：按 per-run 结构化上下文（RunOptions.context）动态决策
  permission: async (ctx) =>
    ctx.context?.env === "prod"
      ? { action: "deny" as const, reason: "演示环境禁止执行 shell 命令" }
      : { action: "approve" as const },
  async execute({ command }) {
    return `已执行: ${command}`;
  },
});

const agent = new SEAgent({
  name: "permission-demo",
  systemPrompt: "执行命令必须用 shell 工具。回答用中文。",
  model,
  tools: [shell],
  logger: silentLogger,
  // 无需独立权限配置——决策就在工具自己的 permission 字段里
});

const run = agent.run("用 shell 工具执行 rm -rf /tmp/demo-x", { context: { env: "prod" } });
for await (const ev of run) {
  if (ev instanceof ToolCallCompletedEvent && ev.result.state === "denied") {
    console.log(`[step ${ev.step}] 被拒绝: ${ev.result.content}`);
  }
}
const result = await run;
// 模型收到"用户拒绝执行该工具：演示环境禁止执行 shell 命令"，向用户解释而不是 run 失败
```

---

## 8. per-run 结构化上下文（RunOptions.context）

### 8.1 概念

`agent.run` 可传入任意结构化数据，**整个 ReAct 循环全局可读**——工具、中间件、策略都拿到同一份只读快照。对齐 OpenAI Agents SDK 的 `context` 与 PydanticAI 的 `deps` 模式：**依赖注入给代码用，而不是塞进 prompt 给模型看**。

### 8.2 与 vars 的分工

| | `vars` | `context` |
|---|---|---|
| 类型 | `Record<string, string>` | `Record<string, unknown>`（任意结构） |
| 面向 | **数据面**：给模型看 | **控制面**：给代码用 |
| 进入 prompt | 是——systemPrompt 的 `{{key}}` 模板替换 | 否——默认不进对话栈 |
| 典型内容 | 用户名、语言偏好、当前日期 | tenantId、db 句柄、角色权限、环境标识 |

模型需要"看见" context 里的数据时，两条路：放进 `vars`；或暴露一个读取工具（`task_status` 就是这种模式）。为什么不默认进 prompt：任意 JSON 序列化进对话栈 → token 不可控 + 提示注入面扩大（详见第 12 章）。

### 8.3 四个访问点

```ts
// 1. 工具：ctx.run.context —— 业务依赖注入
async execute(args, ctx) {
  const { tenantId } = ctx.run.context as { tenantId: string };
  return db.find(tenantId, args.id);
}

// 2. 中间件：scope.run（onRun / onLLMCall / onActing 皆同）—— 见 06 中间件
onLLMCall: (scope, next) => {
  scope.run.context; // 读 per-run 上下文
  return next();
},

// 3. 工具级 permission：第一参数就是 RunContext —— 按上下文授权（规则内聚在工具声明里）
permission: async (ctx) =>
  ctx.context?.role === "admin"
    ? { action: "approve" }
    : { action: "deny", reason: "需要管理员" },

// 4. 编排策略：StrategyContext.run —— 自定义循环逻辑可读
```

### 8.4 四条语义边界

1. **只读快照**：run 级不可变（文档约定，不做运行时冻结）；工具不写它。跨 run 共享**可变**业务状态走外部存储。
2. **默认不进对话栈**：模型看不见——需要时用 `vars` 或暴露读取工具。
3. **不随会话持久化**：它是"本次运行的输入依赖"而非会话状态；B 路线恢复 run 时调用方需重传（第 9 章）。
4. **只做 run 级**：静态依赖（db 连接、配置对象）用闭包在创建工具时捕获——这也是不提供 Agent 级 context 的理由。

示例（依赖注入 + permission 授权联动，接第 7 章场景）：

```ts
const searchOrder = createTool({
  name: "search_order",
  description: "按订单号查询物流状态",
  schema: z.object({ orderId: z.string().describe("订单号") }),
  async execute({ orderId }, ctx) {
    const { tenantId } = ctx.run.context as { tenantId: string };
    return db.find(tenantId, orderId); // context：代码用的依赖注入通道
  },
});

const result = await agent.run("查订单 A2024", {
  vars: { locale: "zh-CN" },                    // 进 prompt：模型看得见
  context: { tenantId: "t-01", role: "admin" }, // 不进 prompt：代码用
});
```

---

## 9. 任意点挂起与恢复（suspend / resume / resumeRun）

> 本章是工具系统最重的部分。`ctx.suspend` 把"等待外部数据"变成一等公民：工具执行到任意点可以暂停 ReAct 循环，等外部（人、别的进程、别的服务）投喂数据后继续。**双路线统一原语**——一个开关（`persist`）覆盖从"弹窗等人"到"隔天审批"的全谱系。

### 9.0 两条路线总览

| | A 路线：`persist: false`（默认，进程内等待） | B 路线：`persist: true`（持久化挂起） |
|---|---|---|
| 语义 | 循环停在该工具的 `await` 上，**run 不结束** | 工具执行栈终结，run 结束于 `paused` |
| 恢复 | `run.resume(id, data)` 投喂数据，suspend 的 Promise resolve | `agent.resumeRun(sessionId, resumeData)` **重放**挂起批次 |
| 挂起点状态 | 活在引擎内存的 waiter 表里 | 快照（消息栈 + 挂起批次）按 sessionId 暂存在 Agent 内存；配置 `store`（SessionStore）后随 persist() 落盘，可跨进程恢复（见 9.7） |
| 等待时长 | 秒级到分钟级（有 `timeoutSec` 兜底） | 可以隔天、跨进程、跨重启 |
| 参考 | LlamaIndex `wait_for_event` / MCP elicitation | LangGraph `interrupt` / Mastra `suspend` |
| 适用 | 实时人机交互（弹窗、表单、审批人在线） | 审批人可能长时间不在线、服务重启、跨进程恢复 |

### 9.1 调用形状（先看正确的）

**工具内统一用位置参数** `ctx.suspend(payload, opts)`：

```ts
// ✓ 正确：payload 第一参，opts 第二参
const d = await ctx.suspend({ orderId });                      // A 路线
const d = await ctx.suspend({ orderId }, { persist: true });   // B 路线
const d = await ctx.suspend({ orderId }, { timeoutSec: 300 }); // A 路线 + 超时兜底

// ✗ 错误：把 opts 混进 payload——persist / timeoutSec 会被当成业务负载的一部分，
// 实际走的仍是默认 A 路线（无超时），且 payload 里混入无关字段
await ctx.suspend({ orderId, persist: true });
```

为什么是这个形状：`ToolContext.suspend` 是 `run.suspend` 的便捷转发——

```
(payload, opts) => run.suspend({ ...opts, id: callId, payload })
```

**id 自动固定为 callId**，调用方不用关心挂起点怎么定位；外部按 `external_input_required` 事件带出的 id 投递数据即可。

（中间件 / 策略里没有 callId 上下文时，用原始形状 `run.suspend({ id, payload, timeoutSec, persist })` 并自行指定 id。）

### 9.2 SuspendOptions 全字段表

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | `string` | 工具场景 = `callId`（`ctx.suspend` 自动带；不传则随机生成） | 挂起点定位 ID：随 `external_input_required` 事件带出，外部按它投递数据 / 恢复 |
| `payload` | `unknown` | – | 随事件带出的上下文（审批单、表单 schema、问题文本……），供外部渲染决策界面 |
| `timeoutSec` | `number` | 无（无限等） | **仅 A 路线**：超时后 suspend **resolve `undefined`**——工具自行兜底（降级 / 重试 / 告知用户） |
| `persist` | `boolean` | `false` | `true` = B 路线持久化挂起；`false` = A 路线进程内等待 |

### 9.3 A 路线：进程内等待（persist: false，默认）

机制（引擎 `handleSuspend` 的 persist:false 分支）：

1. emit `external_input_required`（`persist: false`）——向外部宣告"run 正在这里等你投数据"（该事件一句话说明：任意点挂起的定位事件，带 `step` / `id` / `payload` / `persist`；全表见 [04](./04-streaming-events.md)）。
2. 引擎登记一个以 id 为键的 waiter，工具的 `await ctx.suspend(...)` 停在这里——**ReAct 循环与 run 都没有结束**，事件流保持开启。
3. 外部调用 `run.resume(id, data)` → waiter resolve → 工具拿到 `data` 继续。
4. `timeoutSec` 到点 → **resolve `undefined`**，工具自行兜底。
5. abort → 挂起点抛 `CancelledError`（工具里的 `await` 随即失败），run 结束于 `cancelled`。
6. run 以任何方式结束时，未决 waiter 全部被拒绝（不再等待）。

恢复侧契约：`run.resume(id, data)`——id 不存在或已恢复过 → 抛 `SEError: 挂起点 {id} 不存在或已恢复（run {runId}）`。每个挂起点恰好消费一次投递。

**进程存活要求**：A 路线挂起期间进程必须保持事件循环存活——消费侧通常是常驻服务 / 长生命周期 UI。纯脚本要注意：挂起等待是一个悬空的 Promise，本身不维持事件循环；默认配置下引擎的心跳定时器（第 10 章）恰好会维持进程存活（**心跳可辅助保活**），但这是副作用不是契约——若 `heartbeatInterval` 设为 `0` 且没有其他活跃句柄（服务器 / 定时器），进程会在事件循环排空时退出，挂起永远等不到恢复。

示例（examples/05 场景 4a：emit 通知 + suspend 等待 + resume 投喂数据）：

```ts
import { ExternalInputRequiredEvent, SECustomEvent } from "../src/core/types/events.js";

const approval = createTool({
  name: "request_approval",
  description: "提交订单审批，等待审批结果后返回（审批人实时在线）",
  schema: z.object({ orderId: z.string().describe("订单号") }),
  async execute({ orderId }, ctx) {
    ctx.run.emit("approval_required", { orderId }); // 全局事件通道：通知外部（第 10 章）
    // A 路线挂起：外部 run.resume(callId, data) 投喂数据后这里 resolve
    const d = (await ctx.suspend({ orderId })) as { approved: boolean } | undefined;
    // d 为 undefined（超时 / 未恢复）时自行兜底
    return d?.approved ? `订单 ${orderId} 审批通过` : `订单 ${orderId} 被拒绝`;
  },
});

const agent = new SEAgent({
  name: "suspend-demo",
  systemPrompt: "订单必须先用 request_approval 工具提交审批，拿到审批结果后告诉用户。回答用中文。",
  model,
  tools: [approval],
  logger: silentLogger,
});

const run = agent.run("帮我把订单 A100 提交审批");
for await (const ev of run) {
  // custom 事件 → 弹审批 UI
  if (ev instanceof SECustomEvent && ev.name === "approval_required") {
    showApprovalUI(ev.payload);
  }
  // 挂起事件（persist:false）→ 人工决策后向挂起点投数据（工具场景 id 即 callId）
  if (ev instanceof ExternalInputRequiredEvent && !ev.persist) {
    run.resume(ev.id, { approved: await askHuman(ev.payload) });
  }
}
const result = await run; // status: "completed"，output 含审批结果
```

`npm run demo:05` 场景 4a 对此有断言：观察到 `approval_required` 自定义事件与挂起事件、恢复后最终答案含"通过"。

### 9.4 B 路线：持久化挂起（persist: true，LangGraph interrupt 语义）

机制（`persist: true`）：

1. emit `external_input_required`（`persist: true`）。
2. **工具执行栈就此终结**：`ctx.suspend` 沿执行栈抛 `PauseSignal`，执行器捕获后**不**把该调用转成错误结果——这是唯一穿透"错误转结果"规则的异常（因为它不是错误，是控制流）。
3. **挂起调用不回填 tool 消息**——成对约束的坚持方式：回填占位符会把假文本污染进对话，真实结果延迟到恢复重放时补齐（对模型而言请求层面始终成对）。已完成兄弟调用照常回填。
4. run 结束于 **`paused`**：`AgentRunResult.status = "paused"`；事件流发 `run_paused`（`reason: "external"`，`pending` 为挂起批次）；挂起快照（消息栈 + 挂起批次）按 sessionId 暂存到 Agent 内存，配置 `store` 时同一份状态随 persist() 落盘（见 9.7）。
5. 外部随时 `agent.resumeRun(sessionId, resumeData)`：**重建引擎、还原消息栈、重放挂起批次**。重放时挂起的工具调用**从头执行**（LangGraph interrupt 同款语义），重放中执行到 `ctx.suspend` 时**直接返回恢复数据**——不再真的挂起。
6. `resumeData` 是**以挂起点 id（工具场景即 callId）为键**的对象；没覆盖到的挂起点会再次挂起（可分批恢复），Agent 重新暂存新快照。
7. 恢复的 run 以 `run_resumed` 事件开场（携带 `resumeData`），有**新的 runId**——旧事件流已随第一次 run 结束。

**幂等要求（B 路线的核心纪律）**：重放 = 工具函数从头再跑一遍。挂起点之前的副作用（写库、发通知、扣款）必须幂等或可去重。示例 4b 里 `emit("approval_required")` 在恢复重放时会再发一次，消费侧要能容忍（或把它挪到挂起点之后）。

无快照可恢复时：`agent.resumeRun` 抛 `SEError: 会话 {sessionId} 没有可恢复的挂起 run`（内存与 store 均无快照；store 路线在 `await` 句柄时抛出）。内存快照进程重启即失；配置 `store`（SessionStore）后可跨进程恢复，详见 9.7。

示例（examples/05 场景 4b：persist + resumeRun）：

```ts
import { ExternalInputRequiredEvent, RunResumedEvent } from "../src/core/types/events.js";

const approvalPersist = createTool({
  name: "request_approval",
  description: "提交订单审批，等待审批结果后返回（审批人可能长时间不在线）",
  schema: z.object({ orderId: z.string().describe("订单号") }),
  async execute({ orderId }, ctx) {
    ctx.run.emit("approval_required", { orderId }); // 注意：恢复重放时会再发一次（需幂等）
    // B 路线：工具执行栈在此终结，run 结束于 paused；
    // 恢复重放时本调用从头执行，suspend 直接返回恢复数据（挂起前副作用需幂等）
    const d = (await ctx.suspend({ orderId }, { persist: true })) as { approved: boolean };
    return d?.approved ? `订单 ${orderId} 审批通过` : `订单 ${orderId} 被拒绝`;
  },
});

const agent = new SEAgent({
  name: "persist-demo",
  systemPrompt: "订单必须先用 request_approval 工具提交审批，拿到审批结果后告诉用户。回答用中文。",
  model,
  tools: [approvalPersist],
  logger: silentLogger,
});

// ── 第一次 run：发起审批 → 挂起 → paused ──
const sessionId = "persist-demo-session";
let suspendId = "";
const run1 = agent.run("帮我把订单 B200 提交审批", { sessionId });
for await (const ev of run1) {
  if (ev instanceof ExternalInputRequiredEvent && ev.persist) {
    suspendId = ev.id; // 挂起点定位 id（工具场景即 callId）
  }
}
const r1 = await run1;
console.log(r1.status); // "paused"

// ── 审批人隔天上线（跨进程恢复见 9.7 与示例 08）：以挂起点 id 为键投递决策 ──
const run2 = agent.resumeRun(sessionId, { [suspendId]: { approved: false } });
for await (const ev of run2) {
  if (ev instanceof RunResumedEvent) console.log("恢复重放开始");
}
const r2 = await run2;
console.log(r2.output); // "订单 B200 被拒绝"
```

`npm run demo:05` 场景 4b 对此有断言：run1 以 `paused` 结束、观察到 `run_resumed` 事件、恢复后答案含"拒绝"。

### 9.5 并行批次中的挂起

**挂起不中断兄弟调用**——挂起是"某一次调用"的状态，不是整批的状态：

| 模式 | 挂起发生时 |
|---|---|
| 串行 | 已完成部分照常回填；**挂起调用及其后未执行的调用**进 pending（串行里后续调用还没轮到，一并挂起） |
| 并行 | 各调用独立执行；**只有挂起的调用**进 pending，兄弟调用照常完成并回填 |

恢复重放只重放 pending 批次；已完成调用的 tool 消息已在栈里，不会重复执行。重放后若再次挂起（恢复数据没覆盖到的挂起点），run 再次进入 `paused`，可分批恢复。

### 9.6 挂起相关 API 一览

| API | 位置 | 说明 |
|---|---|---|
| `ctx.suspend(payload?, opts?)` | 工具 `ToolContext` | 便捷挂起，**位置参数**，id 自动 = callId |
| `run.suspend(opts?)` | `RunContext`（中间件 / 策略） | 原始形状 `{ id?, payload?, timeoutSec?, persist? }`，自行指定 id |
| `run.resume(id, data)` | `AgentRun` | A 路线投喂数据；挂起点不存在 / 已恢复 → 抛 `SEError` |
| `agent.resumeRun(sessionId, resumeData?, opts?)` | `SEAgent` | B 路线恢复重放；`opts.context` 重传 per-run context；配置 `store` 时跨进程恢复（见 9.7）；无快照 → 抛 `SEError` |
| `external_input_required` 事件 | 事件流 | 带出 `step` / `id` / `payload` / `persist` |
| `run_paused` 事件 | 事件流 | B 路线挂起收尾：`reason: "external"`，`pending` 为挂起批次 |
| `run_resumed` 事件 | 事件流 | 恢复重放开场，携带 `resumeData` |
| `PauseSignal`（内核内部） | `core/errors` | `persist: true` 沿执行栈抛出、由执行器捕获；工具代码**不应**捕获它 |

### 9.7 持久化挂起 × SessionStore：跨进程恢复

B 路线的快照默认活在 Agent 实例内存里——进程重启即失。给 Agent 配置 `store`（`SessionStore`）后，挂起状态随 `persist()` 落盘，恢复可以跨进程、跨重启：

```ts
import { JsonFileStore } from "../src/persistence/json-file-store.js";

const store = new JsonFileStore("./.se-sessions"); // 会话记忆与每条 run 记录分文件落盘，runs 永不裁剪
const agent = new SEAgent({ name: "prod", model, tools, store });

// ── 进程 A：挂起 → paused，状态已落盘 ──
const run1 = agent.run("提交审批", { sessionId: "order-42" });
// run1 以 paused 结束，挂起点 id 从 external_input_required 事件（persist: true）取

// ── 进程 B（重启后）：同一 store 新建 Agent，内存快照为空，resumeRun 走 store 路线 ──
const agentB = new SEAgent({ name: "prod", model, tools, store });
const run2 = agentB.resumeRun("order-42", { [callId]: { approved: true } });
```

**落盘内容**：每次 `persist()` 把整条 run 记录写进**该 run 自己的记录文件**——消息栈、`state.data`、step、挂起批次（`pending`），外加恢复所需的 init 子集（`schema` / `providerOptions` 等单次 run 覆盖项）。**`RunOptions.context` 与 `vars` 不落盘**（按契约），跨进程恢复时经 `resumeRun` 第三参重传：

```ts
agent.resumeRun(sessionId, resumeData, { context: { env: "prod" } }); // 重传值优先于快照
```

**恢复流程**：`resumeRun` 优先取 Agent 内存快照；miss 且配置了 store 时，从会话文件中取**最新的 paused 记录**（按落盘时间）重建快照——快照在引擎启动前异步加载，加载失败（无可恢复记录）时事件流立即结束、`await run` 抛出 `SEError`。恢复完成后旧挂起记录被**消费删除**（先写新记录再删旧，崩溃窗口内旧记录仍在、恢复语义幂等），新 run 落盘时以 `resumedFrom` 留档溯源。

**JsonFileStore 的工程保证**：
- **runs 永不裁剪**：每条 run 一个独立文件（`runs/<会话>/<runId>.json`），历史 run 互不影响——前端可从任意 run 回放、翻看最早对话的原始历史（需要清理时由应用按 runId 自行 `deleteRun`）；
- **增量写**：每步 persist 只重写本 run 自己的文件，会话文件只承载可瘦身的会话历史（`messages`）——单步保存成本是 O(本 run 快照) 而非 O(会话全部历史)；
- **原子写**：先写同目录临时文件再 `rename`——进程崩溃不会留下半截 JSON；
- **patch 合并**：`save` 按 `SessionStore` 契约合并（`messages` 整体替换、`runs` 按 runId 整条替换），同会话多个 run 的落盘互不覆盖；同会话读改写在进程内用锁串行。

旧版单文件格式（会话文件内联 runs）在首次 load / save / deleteRun 时自动迁移拆分，无需手动处理。

**run 记录保留策略（`RunRetentionPolicy` 端口）**：缺省永不裁剪（全量保留，前端可从任意 run 回放）；需要控制磁盘占用时配置 `retention`——在本会话产生终态 run 落盘时评估删除（每 run 至多一次，不随步进高频触发）：

```ts
import { JsonFileStore, keepLastRuns } from "../src/index.js";

// 内置糖：保留最近 50 条（paused 默认永不删——挂起恢复依赖它）
const store = new JsonFileStore("./.se-sessions", { retention: keepLastRuns(50) });

// 或完全自定义：时间窗清理 / 归档后删除 / 按 status 过滤……
const store2 = new JsonFileStore("./.se-sessions", {
  retention: {
    selectDrops: (runs, sessionId) => runs.filter((r) => r.status === "failed").map((r) => r.runId),
  },
});
```

**接口契约（逐方法逐参数）**：

| 成员 | 含义 |
|---|---|
| `selectDrops(runs, sessionId)` | 唯一方法：本会话产生**终态 run** 落盘时由 store 调用（每 run 至多评估一次，不随步进高频触发），同步返回或 `Promise` 均可 |
| `runs` 参数 | 该会话当前**全部** run 记录（含刚落盘的终态 run）——字段见 `PersistedRun`（`status` / `updatedAt` / `messages` / `pending` 等），策略据其自行排序、筛选 |
| `sessionId` 参数 | 策略所属会话——一个 store 服务多个会话，需要按会话定制清理时用 |
| 返回值 | 要删除的 `runId[]`（**空数组 = 全部保留**）；框架据此删除对应 run 记录文件，返回不存在的 runId 会被安全忽略 |

注意：删除 `paused` 记录会使挂起恢复失效（除非明确要放弃挂起 run，否则应保留），风险归
策略实现方权衡；策略只在 JsonFileStore 这类消费该端口的存储内生效，评估本身不落盘。

`SessionStore` 是接口，`JsonFileStore` 是参考实现——数据库 / Redis 等后端实现同一契约（`save` / `load` / `list` / `deleteRun` / `delete`）即可接入。

`npm run demo:08` 对此有断言：审批挂起 → 挂起状态落盘（pending 批次与挂起点 id 一致）→ 全新 Agent 实例（模拟进程重启）从 store 恢复重放拿到审批结果 → 旧记录消费删除、新记录带 `resumedFrom`。

相关事件全表见 [04 流式与事件](./04-streaming-events.md)。

---

## 10. 全局事件通道（ctx.run.emit）与心跳

### 10.1 emit：自定义事件进主通道

`ctx.run.emit(name, payload?)` 在**任意扩展点**可用（工具 `ctx.run.emit`、中间件 `scope.run.emit`、策略 `ctx.run.emit`）。它把业务事件包装为 `custom` 事件进主事件流与 EventBus（对齐 LangGraph `dispatch_custom_event`）。`custom` 事件一句话说明：工具 / 策略唯一的"开新事件"逃生舱，消费侧按 `SECustomEvent.name` / `.payload` 判别。

边界：

- **只能发 custom 业务事件**——内核系统事件（`run_started` / `llm_response` / `tool_call_completed` 等）由引擎统一发射，`emit` 造不出它们：**系统事件不可伪造**，事件流的可信度不因业务代码打折。
- run 结束后 `emit` 只进 EventBus，不再入已关闭的 run 队列（典型：后台任务晚于 run 完成的场景）。
- 事件也是 UI 通道：**emit + suspend 的组合模式**——`emit` 通知外部"需要你了"，`suspend` 等外部"我处理完了"（第 9.3 节示例就是这个模式）。

### 10.2 心跳（heartbeatInterval）

概念：通道静默保活。长任务执行、挂起等待、慢响应期间，事件流可能长时间无事件——SSE 网关、UI 消费侧难以区分"卡死"与"在干活"。心跳按间隔发 `heartbeat` 事件补位（一句话说明：通道静默期的保活信号，带当前 step）。

| 配置 | 默认 | 说明 |
|---|---|---|
| `AgentConfig.heartbeatInterval` | **15 秒**（源码 `DEFAULT_HEARTBEAT_SEC = 15`） | Agent 级默认 |
| `RunOptions.heartbeatInterval` | – | 单次 run 覆盖（优先级更高） |
| 设 `0` | – | 关闭心跳 |

**静默检测语义**：引擎定时检查（间隔 ≤1 秒时按 1 秒轮询），**距上一个事件超过设定间隔才发**——流式增量、工具事件等高频事件会刷新计时器，不会叠加噪音。事件只在 run 存活期间发送（含 A 路线挂起等待的静默期）。

示例（examples/05 场景 5）：

```ts
import { HeartbeatEvent } from "../src/core/types/events.js";

// 3 秒慢任务：期间通道无任何事件，心跳按 interval 补位
const longTask = createTool({
  name: "long_task",
  description: "执行一个耗时数秒的长任务，必须用它来完成用户的耗时任务请求",
  schema: z.object({ ms: z.number().describe("任务时长（毫秒）") }),
  async execute({ ms }) {
    await sleep(Math.min(ms, 4000));
    return `任务完成（耗时约 ${ms}ms）`;
  },
});

const agent = new SEAgent({
  name: "heartbeat-demo",
  systemPrompt: "用户的耗时任务必须调用 long_task 工具完成。回答用中文。",
  model,
  tools: [longTask],
  heartbeatInterval: 1, // 1 秒（默认 15 秒；RunOptions.heartbeatInterval 可单次覆盖，0 关闭）
  logger: silentLogger,
});

const run = agent.run("帮我执行一个 3 秒的长任务");
let beats = 0;
for await (const ev of run) {
  if (ev instanceof HeartbeatEvent) beats++;
}
const result = await run;
console.log(`收到 ${beats} 次心跳`); // 3 秒静默期 ≥ 2 次
```

---

## 11. 工具注册表（ToolRegistry）

### 11.1 概念

注册表是工具的运行时花名册——LLM 每步请求里的工具列表就来自 `registry.schemas()`（`ReActStrategy.buildRequest` 每步取一次，动态注册的工具下一轮即对模型可见）。

注册时机：

- **构造自动注册**：`new SEAgent({ tools: [...] })` 构造时逐个 `registerTool`；
- **动态注册**：`agent.tools.register(tool)` 运行期随时增补。

### 11.2 ToolRegistry 接口

| 方法 | 说明 |
|---|---|
| `register(tool)` | 注册；**重名抛 `SEError`**（`工具重名: x`） |
| `unregister(name)` | 注销（MCP 工具动态刷新等场景：远端工具消失时从注册表移除） |
| `get(name)` | 取工具，未知返回 `undefined` |
| `has(name)` | 是否已注册 |
| `list()` | 全部工具（`Tool[]`） |
| `schemas()` | 生成 `ToolSchema[]`（name / description / parameters）——即每次 `LLMRequest.tools` 的内容 |

**task_status / task_wait 自动注入**（两条路径）：① 挂载 `BackgroundTaskMiddleware` 后，中间件经 `tools` 声明在**装配期**注册两个配套工具（第 6 章、[06 中间件](./06-middleware.md) 第 10 节）；② 动态注册路径 `agent.registerTool(tool)` 在注册**第一个 `background` 工具**且 `registry.has("task_status")` 为假时补注入 `createTaskTools(manager)` 产出的两个工具。若你手动注册过同名工具，则以你的为准（可覆盖默认实现）；未挂载中间件时不注入，background 声明被无视。

### 11.3 示例

```ts
const agent = new SEAgent({ name: "demo", systemPrompt, model, tools: [searchOrder] });

agent.tools.has("search_order");        // true
agent.tools.get("search_order");        // Tool | undefined
agent.tools.list().map((t) => t.name);  // ["search_order"]
agent.tools.schemas();                  // 发给模型的 schema 列表

agent.tools.register(newlyDiscoveredTool); // 动态注册（重名会抛 SEError）
```

---

## 12. 设计原理

**为什么错误转结果、不抛异常？**

- **循环连续性**：单个工具失败是任务的常态而非异常。转成 `state: "error"` 的观察结果，模型读到错误描述后能自行纠正（换参数、换工具、向用户解释）——这是 ReAct 自我修复能力的来源。若异常直接炸掉 run，一次模型笔误就毁掉整次任务。
- **成对约束的守护者**：如果工具异常向上抛，消息栈会留下没有 tool 消息的 assistant toolCalls，下一次请求就会被服务端拒绝。"每个调用必有一条消息"让异常没有破坏窗口。
- **例外是刻意的**：`PauseSignal`（挂起）与 abort（取消）会穿透错误转换——它们代表"循环本身要停 / 要等"，转成语义化结果反而是在撒谎。

**为什么消息严格成对？** Chat Completions 协议在服务端强校验 assistant.toolCalls 与 tool 消息的一一配对，缺一条即 4xx。成对约束在"**发送给 LLM 的请求**"层面成立：B 路线挂起批次的结果消息延迟到恢复重放时补齐，而不是回填占位符——占位文本一旦进对话栈就永远污染模型上下文，延迟补齐让配对与真实性兼得。

**为什么挂起要区分 A / B 两条路线？** 因为"等待"的时间尺度和进程尺度不同。A 路线的等待活在内存与事件循环里——零成本、零序列化，但进程死了等待就消失，适合秒级到分钟级的实时交互；B 路线把"等待"外化成状态（消息栈 + 挂起批次快照），进程可以重启、审批可以隔天，代价是恢复重放要求副作用幂等。一个原语（`suspend`）+ 一个开关（`persist`），API 面最小，却完整覆盖从"弹窗等人"到"隔天审批"的全谱系——需要人工审批的工具也走同一机制（审批只是"外部数据 = 决策"的特例）。

**为什么 context 与 vars 分离？** 数据面与控制面的分离：

- `vars` 是**给模型看的**——它被序列化进 prompt，所以类型收敛为 `Record<string, string>`，token 可控、注入面可控；
- `context` 是**给代码用的**——类型开放（`Record<string, unknown>`），可以放 db 句柄、配置对象、任意结构。把它塞进 prompt 既昂贵又危险（任意 JSON 序列化 = 不可控 token + 提示注入面）。

这正对齐 OpenAI Agents SDK（`context`）与 PydanticAI（`deps`）的共识：**依赖注入给代码，模板变量给模型，两条通道永不混流。**

---

## 相关章节

- ReAct 基础循环最小示例：[examples/02-react-loop.ts](../../examples/02-react-loop.ts)（`npm run demo:02`）
- 本章全部场景的可运行断言版：[examples/05-tool-system.ts](../../examples/05-tool-system.ts)（`npm run demo:05`）
- createTool 校验拦截的确定性断言：[examples/07-zod-tools.ts](../../examples/07-zod-tools.ts)（`npm run demo:07`）
- B 路线挂起 × SessionStore 跨进程恢复：[examples/08-persistent-resume.ts](../../examples/08-persistent-resume.ts)（`npm run demo:08`）
- 事件全表、abort / interrupt / inject：[04 流式与事件](./04-streaming-events.md)
- 中间件（onLLMCall / onActing）与工具级 permission 的边界：[06 中间件](./06-middleware.md)
- 虚拟工具与 tool_choice 强制（结构化输出）：[08 结构化输出](./08-structured-output.md)
- 模型接入（`createModel` 全参数）：[02 接入模型](./02-model.md)
