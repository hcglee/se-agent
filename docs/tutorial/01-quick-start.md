# 01 快速上手

本章目标：**5 分钟内跑起一个会流式输出、可随时取消的真实 Agent**——先跑通官方示例，再写出你自己的最小可运行 Agent，并理解一次 `run` 内部发生了什么。

## 本篇涵盖

- 5 分钟跑起来：安装、环境变量、`npm run demo:01`
- 最小可运行 Agent 完整代码：`createModel` + `SEAgent` + `agent.run`
- `agent.run` 的双用法：`await` 拿结果 / `for await` 订阅事件
- 一次 run 发生了什么：ReAct 循环与事件流的粗粒度走读（细节指到对应章节）
- 常见第一条命令问题排查

## 目录

1. [核心概念：三件套](#1-核心概念三件套)
2. [5 分钟跑起来](#2-5-分钟跑起来)
3. [最小可运行 Agent](#3-最小可运行-agent)
4. [`agent.run` 的双用法](#4-agentrun-的双用法)
5. [一次 run 发生了什么](#5-一次-run-发生了什么)
6. [常见第一条命令问题排查](#6-常见第一条命令问题排查)
7. [下一步](#7-下一步)

---

## 1. 核心概念：三件套

用 se-agent 写一个 Agent 只需要三个概念：

| 概念 | 是什么 | 从哪来 |
|---|---|---|
| **Model** | 可交互的模型对象：你给它 `baseURL` / 模型名 / 密钥，它负责把 Chat Completions 协议的回复（含 SSE 流）解析为框架事件 | `createModel({ baseURL, model, apiKey })` |
| **SEAgent** | Agent 装配体：名字 + 系统提示词 + 模型（可选再加工具、中间件等），负责发起 run | `new SEAgent(config)` |
| **AgentRun** | 一次运行的句柄：`await` 它拿最终结果，`for await` 它订阅事件流，运行中还能 abort / interrupt / inject | `agent.run(input)` |

**为什么这么设计**：框架把"模型怎么连"压扁成一个工厂函数（`createModel`），把"Agent 怎么装配"压扁成一个配置对象（`AgentConfig`），把"怎么拿结果"和"怎么围观过程"收敛到同一个 `run` 句柄上——你不需要学习 SDK 客户端、消息循环或流式解析的任何细节。

`createModel` 的完整参数表、各服务商 baseURL 速查见 [02 接入模型](./02-model.md)；`AgentConfig` 的全部可选字段（工具、中间件、记忆、权限管控等）在对应章节展开。

## 2. 5 分钟跑起来

### 2.1 安装

协议自研零 LLM SDK 依赖，运行时依赖只有 zod（工具参数定义）与 `@modelcontextprotocol/sdk`（MCP 接入，仅 `src/mcp/` 使用，不接 MCP 不会触碰），克隆后 `npm install` 即可：

```bash
git clone <仓库地址> se-agent
cd se-agent
npm install
```

### 2.2 配置环境变量

所有示例统一从环境变量读模型配置（**密钥只放环境变量，不要写进代码**）。以硅基流动为例：

| 环境变量 | 示例值 | 说明 |
|---|---|---|
| `SE_BASE_URL` | `https://api.siliconflow.cn/v1` | 服务根地址（内部拼 `/chat/completions`） |
| `SE_API_KEY` | `sk-...` | 硅基流动控制台申请的 API 密钥 |
| `SE_MODEL` | `Qwen/Qwen2.5-7B-Instruct` | 模型名；想看思考链可换 `deepseek-ai/DeepSeek-R1-0528-Qwen3-8B` |

macOS / Linux：

```bash
export SE_BASE_URL="https://api.siliconflow.cn/v1"
export SE_API_KEY="sk-..."
export SE_MODEL="Qwen/Qwen2.5-7B-Instruct"
```

Windows PowerShell：

```powershell
$env:SE_BASE_URL = "https://api.siliconflow.cn/v1"
$env:SE_API_KEY = "sk-..."
$env:SE_MODEL = "Qwen/Qwen2.5-7B-Instruct"
```

> 示例值以各服务商控制台实际为准；其它服务商（DeepSeek / 通义 / GLM / Kimi / 豆包）的 baseURL 速查表见 [02 接入模型](./02-model.md#5-国产模型-baseurl-速查表)。

### 2.3 运行官方示例

```bash
npm run demo:01
```

这会运行 `examples/01-chat-stream.ts`，包含三个阶段：

- **A. 流式对话**：思考模型会先输出暗色框线隔离的思考链（`reasoning` delta，`┌────── 思考过程 ──────┐` … `└────── 思考结束 ──────┘`），再输出正文（`text` delta），最后打印 usage；
- **B. abort 取消**：收到第一个文本增量后立即调用 `run.abort()`，验证流式中途取消得到 `cancelled` 终态；
- **C. 深度思考开关**：**仅当额外设置了 `SE_THINKING_MODEL`**（如 `Qwen/Qwen3-8B`）时才运行——同一模型分别用 `{ enable_thinking: true }` / `{ enable_thinking: false }` 各跑一次，断言思考片段数从"有"变"没有"。未设置该变量时此阶段自动跳过，属正常行为。

全部通过会打印 `✅ 示例 01 通过（流式 + 思考链 + abort）`。

示例内部用的是静默日志器；想看内核的 info/warn 日志，给自己的 Agent 配 `new ConsoleLogger()`（默认按 `AGENT_LOG_LEVEL` 环境变量过滤，默认 `info`，详见 [07 可观测性](./07-observability.md)）。

## 3. 最小可运行 Agent

新建 `my-agent.ts`（放在仓库根目录，运行 `npx tsx my-agent.ts`）：

```ts
// my-agent.ts —— 运行：npx tsx my-agent.ts
import { createModel } from "./src/protocol/chat-provider.js";
import { SEAgent } from "./src/runtime/agent.js";
import { RunCompletedEvent, RunFailedEvent, TextDeltaEvent } from "./src/core/types/events.js";

// ① 模型：传入 baseURL / 模型名 / apiKey，即得到可交互的 Model 对象
const model = createModel({
  baseURL: process.env.SE_BASE_URL!, // 也可不传，自动读环境变量 SE_BASE_URL
  model: process.env.SE_MODEL!,      // 也可不传，自动读环境变量 SE_MODEL
  apiKey: process.env.SE_API_KEY,    // 也可不传，自动读环境变量 SE_API_KEY
});

// ② Agent：名字 + 系统提示词 + 模型，三样必填
const agent = new SEAgent({
  name: "my-first-agent",
  systemPrompt: "你是 se-agent 的演示助手，用中文简洁回答。",
  model,
});

async function main(): Promise<void> {
  // ③ 用法一：await 直接拿最终结果（取结果的唯一方式）
  const result = await agent.run("用一句话介绍你自己");
  console.log(`[status=${result.status}] ${result.output}`);
  console.log(
    `steps=${result.steps} prompt=${result.usage?.promptTokens} completion=${result.usage?.completionTokens}`,
  );

  // ④ 用法二：for await 订阅事件流（打字机效果）
  const run = agent.run("用一句话介绍你自己");
  for await (const ev of run) {
    // instanceof 判别事件子类，收窄即得完整字段类型
    if (ev instanceof TextDeltaEvent) process.stdout.write(ev.delta);
    else if (ev instanceof RunCompletedEvent) console.log(`\n[完成 steps=${ev.steps}]`);
    else if (ev instanceof RunFailedEvent) console.error("\n[失败]", ev.error);
  }
  const result2 = await run; // 同一个句柄上拿最终结果
  console.log(`[status=${result2.status}]`);
}

main().catch((e) => {
  console.error("运行失败:", e);
  process.exit(1);
});
```

两个关键点：

- **`createModel` 的三个参数都可省略**——缺省时自动读环境变量 `SE_BASE_URL` / `SE_MODEL` / `SE_API_KEY`；`baseURL` 彻底缺失会在构造时抛 `ProtocolError`（见 [第 6 节排查](#6-常见第一条命令问题排查)）；
- **`await run` 与 `for await (const ev of run)` 跑的是同一次请求**，只是两种消费视图，详见下一节。

### 关键 API 速查（本篇用到的）

`SEAgent` 构造配置（`AgentConfig`）——本篇只列最小集：

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `name` | `string` | 必填 | Agent 名，出现在日志与每个事件的 `agentName` 上 |
| `systemPrompt` | `string` | 必填 | 系统提示词，支持 `{{key}}` 模板变量（由 `RunOptions.vars` 注入） |
| `model` | `Model` | 必填 | `createModel(...)` 产出的模型对象 |
| `stream` | `boolean` | `true` | 是否走 SSE 流式；`false` 时整段返回，没有 `TextDeltaEvent` |
| `logger` | `Logger` | `ConsoleLogger` | 内核日志器；示例中常用 `silentLogger` |
| `tools` / `middleware` / `memory` / … | — | — | 本篇不涉及，见 [03](./03-tools-react.md) / [06](./06-middleware.md) / [07](./07-observability.md) |

`agent.run(input, opts?)` 返回的 `AgentRun` 句柄：

| 成员 | 用法 | 说明 |
|---|---|---|
| `await run` | `PromiseLike<AgentRunResult>` | **取最终结果的唯一方式** |
| `for await (const ev of run)` | `AsyncIterable<SEEvent>` | 事件仪表盘，不消费也不影响运行 |
| `run.runId` | `string` | 本次 run 的唯一 ID |
| `run.abort(reason?)` | 立即取消 | 流式生成中途停下，终态 `cancelled` |
| `run.interrupt(reason?)` | 优雅暂停 | 在步骤边界挂起，终态 `paused` |
| `run.inject(content)` | 插话 | 注入 user 消息，下一轮 LLM 立即可见 |
| `run.resume(id, data)` | 投喂数据 | 向进程内挂起点投数据 |

`await` 得到的 `AgentRunResult`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `runId` | `string` | 本次 run 的唯一 ID |
| `status` | `RunStatus` | `running` / `completed` / `failed` / `cancelled` / `paused` / `max_steps` |
| `output?` | `string` | 最终答案文本（completed 时） |
| `structuredOutput?` | `unknown` | 传入 `RunOptions.schema` 时解析出的结构化结果（见 [08](./08-structured-output.md)） |
| `error?` | `Error` | 失败时的错误对象 |
| `steps` | `number` | 实际执行的步数 |
| `usage?` | `TokenUsage` | 累计 token 用量：`promptTokens` / `completionTokens` / `totalTokens` |

## 4. `agent.run` 的双用法

`AgentRun` 同时实现了 `AsyncIterable<SEEvent>` 与 `PromiseLike<AgentRunResult>`（Thenable）。这是刻意设计的：参照 OpenAI Agents SDK / LangGraph 的 invoke + stream 双消费形态，但收敛为**同一个句柄**——你不用在"调用方式"和"监听方式"之间做架构选择。

```ts
// 只要结果，不围观：await 即可
const result = await agent.run("总结一下 se-agent 的特点");

// 要围观直播：先拿句柄，订阅事件，再 await 同一句柄拿结果
const run = agent.run("总结一下 se-agent 的特点");
for await (const ev of run) {
  if (ev instanceof TextDeltaEvent) process.stdout.write(ev.delta);
}
const result2 = await run;
```

**为什么事件流"不消费也不影响运行"**：run 在引擎里独立推进，事件只是旁路仪表盘——没人订阅时事件进缓冲队列，订阅了就实时推送。这意味着订阅逻辑抛异常不会打断 Agent 本身（详见 [04 流式与事件](./04-streaming-events.md)）。

**关于流式开关**：是否真的逐 token 增量由 `stream` 配置决定（默认 `true`）。Agent 级 `new SEAgent({ ..., stream: false })` 对所有 run 生效；单次级 `agent.run(input, { stream: false })` 只影响这一次，优先级更高。`stream: false` 时 `for await` 里**没有** `TextDeltaEvent`，只剩步骤级事件（`llm_request` / `tool_call_*` / `run_completed` 等）。

## 5. 一次 run 发生了什么

`agent.run(input)` 背后的时间线（简化版）：

```
agent.run(input)
  └─ 创建 RunEngine（分配 runId、默认生成 sessionId、装配策略/注册表/中间件）
       └─ emit run_started
       └─ 组装消息栈：system(systemPrompt) + user(input)（跨 run 历史由记忆中间件在请求层注入，不进初始栈）
       └─ ReAct 循环（每步）：
            ① drainInjects        —— 处理插话（若有）
            ② emit step_started
            ③ 构建请求 + emit llm_request（含本次可用的工具名列表）
            ④ 调用 LLM（中间件洋葱链包裹；流式时 text_delta / reasoning_delta 实时 emit）
            ⑤ 完整响应入消息栈 + emit llm_response
            ⑥ 若响应带 toolCalls → 执行工具 + emit tool_call_started / tool_call_completed
               → tool 消息回填 → step_completed → 继续循环
            ⑦ 若无 toolCalls → 循环结束
       └─ emit run_completed（或 run_failed / run_cancelled / run_paused）
```

两个视角的展开：

- **ReAct 循环**（第 ③⑥⑦ 步：Reason → Action → Observation → 循环）是 Agent 干活的核心机制，包括步数控制（`maxSteps` 默认 10）、并行执行、权限管控、挂起恢复——见 [03 工具与 ReAct 循环](./03-tools-react.md)；
- **事件流**（每一步的 emit）是消费侧的仪表盘：20 类事件全表、abort / interrupt / inject 三种运行控制——见 [04 流式与事件](./04-streaming-events.md)。

> 值得留意：**思考链（reasoning）只进事件流、永不进消息栈**——它不影响上下文与循环判断，纯给 UI/日志围观用。

## 6. 常见第一条命令问题排查

| 症状 | 原因 | 解决 |
|---|---|---|
| 构造模型时就抛 `ProtocolError: 缺少 baseURL：请通过 options.baseURL 或环境变量 SE_BASE_URL 指定服务地址` | 没设 `SE_BASE_URL`（或传了空值） | `export SE_BASE_URL=...`；注意别在赋值时多打空格 |
| `ProtocolError: 服务返回 401/403: ...` | API key 错误、过期，或没随请求发送 | 检查 `SE_API_KEY`；确认密钥属于对应服务商 |
| `ProtocolError: 服务返回 404/400: ... Model ... not exist or not authorized` | **模型名写错**（最常见！） | 各服务商模型名不同：硅基流动要带组织前缀如 `Qwen/Qwen2.5-7B-Instruct`；DeepSeek 官方用 `deepseek-chat`；对照 [02 的速查表](./02-model.md#5-国产模型-baseurl-速查表) |
| `ProtocolError: 服务返回 404: ...` 且 URL 明显不对 | baseURL 少了 `/v1` 等版本段 | 多数服务商要带 `/v1`（GLM 是 `/api/paas/v4`）；框架在尾部拼 `/chat/completions`，baseURL 只写到版本段 |
| `ProtocolError: 服务返回 400: ... stream_options ...` | 个别服务不支持 `stream_options.include_usage` | `createModel({ ..., requestUsage: false })` 关掉 usage 上报 |
| `ProtocolError: 请求超时或被中止（timeoutMs=120000）` | 模型响应太慢（思考模型尤甚） | 加大超时：`createModel({ ..., timeoutMs: 300000 })` |
| `npm run demo:01` 提示 `请先设置环境变量 SE_BASE_URL / SE_API_KEY / SE_MODEL` | 环境变量没导出到当前 shell | 确认 `echo $SE_BASE_URL` 有值；PowerShell 用 `$env:` 语法 |
| demo:01 的 C 阶段没有运行 | 未设置 `SE_THINKING_MODEL` | 这是**门控跳过**，不是 bug；想验证思考开关按示例头部说明设置该变量 |
| `for await` 看不到任何 `TextDeltaEvent` | 该 Agent/Run 配置了 `stream: false`，或模型不支持流式 | 检查 `stream` 配置；模型不支持时内核会自动降级并 warn 一次 |

排查的通用思路：框架所有协议层错误都是 `ProtocolError`（带 `status` 与原始响应体 `body`），错误信息里直接包含服务商返回的前 500 字符——先读错误正文，再对照服务商文档。

## 7. 下一步

- 想换服务商、控制深度思考、理解 Model 抽象 → [02 接入模型](./02-model.md)
- 想让 Agent 调工具、并行执行、挂起等人审批 → [03 工具与 ReAct 循环](./03-tools-react.md)
- 想完整掌握事件流与 abort / interrupt / inject → [04 流式与事件](./04-streaming-events.md)
- 想发图片、音频 → [05 多模态](./05-multimodal.md)

> 本章对应可运行示例：[examples/01-chat-stream.ts](../../examples/01-chat-stream.ts)（`npm run demo:01`）；第 3 节的最小 Agent 代码保存为 `my-agent.ts` 后 `npx tsx my-agent.ts` 即可运行。
