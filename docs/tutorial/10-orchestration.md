# 10 编排：子 Agent 与 Plan-and-Execute

单个 Agent 是"一套 systemPrompt + 一组工具 + 一个循环"。任务变复杂后有两条扩展路径：
**把别的 Agent 当工具用**（委派，`createAgentTool`）与**换一种循环组织方式**（策略，
`OrchestrationStrategy`）。两者都建立在既有扩展点之上——前者是 `Tool`，后者是
[03 章](./03-tools-react.md)的 ReAct 循环抽出后的策略接口——内核不需要为新形态改一行。

本章示例 [examples/10-e2e-orchestration.ts](../../examples/10-e2e-orchestration.ts)、
[examples/12-foreign-agents.ts](../../examples/12-foreign-agents.ts) 与
[examples/20-a2a.ts](../../examples/20-a2a.ts) 全部 import 自
[src/index.ts](../../src/index.ts)（公共出口）。

## 1. AgentLike：最小子 Agent 契约

```ts
export interface AgentLike {
  readonly name: string;
  run(input: string, opts?: RunOptions): AgentRun;
}
```

[SEAgent](../../src/runtime/agent.ts) 天然满足它；自定义实现（薄封装、远端代理）也行。
createAgentTool 只依赖这两个成员而不依赖 SEAgent 类型——这是刻意的分层设计：
工具定义在 `tools/` 层，runtime 只能被 runtime 引用（[依赖守卫](../../scripts/check-deps.mjs)），
用最小接口避免了 tools → runtime 的反向依赖。

## 2. createAgentTool：委派即工具调用

```ts
import { SEAgent, createAgentTool } from "../src/index.js";

const child = new SEAgent({
  name: "kb-assistant",
  systemPrompt: "你是公司制度查询助手……",
  model,
  tools: [knowledgeSearch],
});

const parent = new SEAgent({
  name: "main",
  systemPrompt: "涉及公司制度的问题先委派给子助手查询，再转述结果。",
  model,
  tools: [
    createAgentTool({
      agent: child,
      name: "delegate_to_kb_assistant",
      description: "把公司制度/事实查询任务委派给子助手（它能检索公司知识库）",
      maxDepth: 1,
    }),
  ],
});

const result = await parent.run("公司差旅报销上限是多少元？");
result.output; // 父 Agent 调用工具 → 子 Agent 独立完成 → 结果作为 tool 结果回到父循环
```

父循环决定"何时委派、委派什么"，子 Agent 在**自己的 run** 里独立完成（有自己的策略、
工具、记忆、审批流）。机制三件套，全部由包装自动保证：

| 机制 | 实现 | 效果 |
|---|---|---|
| **事件成树** | 子 run 以 `parentRunId = 父 runId` 发射 | 父子传同一 `eventBus`，事件汇聚成委派树（见第 4 节） |
| **父 abort 级联** | 子 run 挂在父 run 的 signal 上 | 父取消/超时，子立即取消，不泄漏后台任务 |
| **depth 防递归** | 子 run `depth = 父 depth + 1`；达到 `maxDepth`（默认 1）的委派被拒 | 返回"已达到最大委派深度"的语义化消息，模型改为自己直接回答（错误不中断循环原则） |

结果映射（子 run 终态 → 父模型看到的 tool 结果）：

| 子 run 终态 | tool 结果 |
|---|---|
| `completed` | 子 Agent 的最终回答 |
| `paused`（子任务挂起） | 恢复指引：含派生的子 `sessionId`（**父会话:callId**，确定性可复现），对它执行 `child.resumeRun(sessionId, data)` 即可让子任务继续 |
| `cancelled` / `failed` | 语义化错误消息（父模型可改道，不会拖垮父 run） |

两个实践要点：

- **description 写清能力边界**：模型据此决定何时委派。"把公司制度查询委派给子助手"
  远好于通用的"委派任务"；
- **任务描述要自包含**：子 Agent 看不到父对话，`task` 参数里要把目标、上下文、期望产出
  一次说清。

## 3. 异构子 Agent：createForeignAgent / createRemoteAgent

子 Agent 不必是 SEAgent。任意 agent——其他框架的对象、规则引擎、一个远端 HTTP 服务——
只要收敛到**一个执行函数**，[createForeignAgent](../../src/tools/foreign-agent.ts) 就把
它包装成 `AgentLike`，`createAgentTool` 无需任何改动即可包装：

```ts
import { EventBusImpl, createAgentTool, createForeignAgent } from "../src/index.js";

const bus = new EventBusImpl();
const legacy = createForeignAgent({
  name: "legacy-expert", // 事件 agentName，委派树节点名
  eventBus: bus,         // 与父 Agent 同一实例 → 适配事件进委派树
  handler: async (task, { signal, context, emitText }) => {
    // 这里可以是任何东西：老框架的 .invoke()、规则引擎、子进程……
    emitText?.("分析中…");            // 可选：分块透传（树里可见流式输出）
    const out = await runLegacyAgent(task, signal); // signal 直通，父取消即取消
    return { output: out, usage: { completionTokens: 42 } };
  },
});
const parent = new SEAgent({ /* ... */ eventBus: bus, tools: [createAgentTool({ agent: legacy })] });
```

适配层把异构 agent 的执行转换成 **SEAgent 事件**（全部带 `parentRunId = 父 runId`）：
`run_started → llm_text_delta*（emitText 分块）→ run_completed / run_failed /
run_cancelled`——在委派树里，异构子与原生子外观完全一致。机制要点：

| 机制 | 说明 |
|---|---|
| **abort 级联** | signal 直通 handler（fetch 可直接作 signal）；父取消/超时，异构子同步取消 |
| **挂死兜底** | handler 完全不尊重 signal 时，适配器以 abort 竞速收场——run 一定终结 |
| **超时** | `timeoutMs`（默认 120 秒），超时按 `cancelled` 收场 |
| **控制面** | `inject` / `resume` 对异构 agent 无意义（no-op）；`interrupt` 降级为 abort |

**远端 HTTP agent** 用 [createRemoteAgent](../../src/tools/foreign-agent.ts)（自研 fetch，
零 SDK）——默认 wire 协议就是 `POST {task} → {output}`；接别人的既有 API 时写两个映射
函数即可：

```ts
import { createRemoteAgent } from "../src/index.js";

const remote = createRemoteAgent({
  name: "remote-expert",
  url: "https://agents.example.com/invoke",
  headers: { authorization: "Bearer <token>" },
  // 默认映射 buildRequest: (task, context) => ({ task, context })
  // 默认映射 parseResponse: (json) => ({ output: json.output })
  buildRequest: (task) => ({ prompt: task }),      // 适配任意请求形态
  parseResponse: (json) => ({ output: json.answer.text }), // 适配任意响应形态
});
// createAgentTool({ agent: remote }) 照常包装——远端 agent 在委派树里就是一个普通子节点
```

与 MCP 的分工：MCP 接的是**工具**（无状态单次调用）；本层接的是 **agent**（有独立任务
语义、可观测的委派节点）。远端 agent 走 MCP 也可以，但那只是一个工具——要进委派树、
要 parentRunId 溯源，用本层。

### 3.1 A2A（Agent2Agent）：跨框架协议互操作

createRemoteAgent 接的是"自己人的 API"（两个映射函数适配）；接**陌生框架**的 agent
需要双方都认的标准——[A2A](https://a2a-protocol.org)（Agent2Agent 开放协议）：
AgentCard 发现（对方是谁、会什么技能）、任务生命周期（提交→执行→终态）、
Artifact（结构化产出）。se-agent 双向支持，均为组合层适配器
（官方 @a2a-js/sdk，零内核改动）。

**暴露侧** [serveA2a](../../src/a2a/a2a-server.ts)——把本地 agent 挂上 HTTP，
任何框架的 A2A 客户端都能发现并委派它：

```ts
import { serveA2a } from "../src/index.js";

const server = await serveA2a({
  agent: workerAgent, // 任意 AgentLike（SEAgent / createForeignAgent 包装的异构 agent 皆可）
  skills: [{ id: "translate", name: "翻译", description: "中英互译，返回译文", tags: ["nlp"] }],
  port: 4126, // 缺省 4126；传 0 用临时端口（示例/测试防冲突）
});
server.card;  // 发布的 AgentCard（直连 / 供注册中心用）
await server.close();
```

映射契约：**一次委派 = 一个 A2A task**——run 开始发布 WORKING，completed 把最终
输出整体作为 artifact 并发布 COMPLETED，failed/cancelled 对应 FAILED/CANCELED；
客户端 cancelTask 级联 abort 到 agent.run。A2A 线上没有 token 级流式事件，
`llm_text_delta` 不逐条转发（避免污染协议流）。

**消费侧** [createA2aAgent](../../src/a2a/a2a-agent.ts)——别人暴露的 A2A agent
（LangGraph / Google ADK / CrewAI / 任意实现）进 se-agent 委派树：

```ts
import { createA2aAgent } from "../src/index.js";

const remote = createA2aAgent({
  name: "langgraph-expert",          // 委派树节点名（建议显式传，对齐对方 AgentCard.name）
  baseUrl: "http://localhost:4127",
  eventBus: bus,                     // 与父 Agent 同一实例 → 远端任务流转进委派树
});
const parent = new SEAgent({ /* ... */ eventBus: bus, tools: [createAgentTool({ agent: remote })] });
```

远端任务流转成委派树事件（parentRunId 同源）；终态映射——COMPLETED 取 artifact/
agent message 文本为输出，FAILED/CANCELED 语义化失败（父模型可改道），
INPUT_REQUIRED 返回部分结果并附提示，AUTH_REQUIRED 抛错；父取消/超时 →
client.cancelTask 同步取消远端任务。

四条接入路径的分工（谁接谁）：

| 接入对象 | 机制 |
|---|---|
| 无状态单次调用（外部工具） | `createMcpTools`（MCP，[11 章](./11-skills-mcp.md)） |
| 自己人的任意 API（远端 agent） | `createRemoteAgent`（裸 HTTP + 双映射，本章第 3 节） |
| 陌生框架 agent 的标准协议接入 | `createA2aAgent`（A2A 消费侧） |
| 把自己的 agent 标准化暴露给任何框架 | `serveA2a`（A2A 暴露侧） |

## 4. 委派树：EventBus 汇聚

委派是独立 run——子 run 的事件**不进**父 run 的 `for await` 流（那只是父引擎自己的
队列）；要看到整棵树，让父子 Agent 共享同一 `EventBus` 实例，子事件的
`parentRunId` 就是父 runId：

```ts
import { EventBusImpl, TraceRecorder } from "../src/index.js";

const bus = new EventBusImpl();
const parent = new SEAgent({ /* ... */ eventBus: bus });
const child = new SEAgent({ /* ... */ eventBus: bus }); // 同一实例

const recorder = new TraceRecorder();
recorder.attach(bus);
await parent.run("公司差旅报销上限是多少元？");

// 还原委派树：子 Agent 的事件 parentRunId === 父 runId
const tree = recorder.all().filter((e) => e.agentName === "kb-assistant" && e.parentRunId);
await recorder.dump("trace.json");
```

示例 10 场景 4 的真机断言正是这么做的：父转述的答案含报销上限，且能从事件流里找到
`parentRunId === 父 runId` 的子 run 事件。

## 5. PlanExecuteStrategy：先规划后执行

ReAct 是"边想边做"，复杂多步任务容易迷失。[PlanExecuteStrategy](../../src/runtime/strategies/plan-execute-strategy.ts)
把循环组织成三阶段状态机（存在 `state.data`，全部 JSON-safe，随挂起快照落盘，
恢复后从断点继续）：

```
plan（规划，不带 tools，输出 {"steps": [...]} JSON）
  → execute（逐步执行，每步是一次小型 ReAct 循环，可多轮工具调用）
      → …
  → report（综合所有步骤结果，给出面向用户的最终答案）
```

```ts
import { PlanExecuteStrategy } from "../src/index.js";

const agent = new SEAgent({
  name: "planner",
  systemPrompt: "你是严谨的助手。",
  model,
  tools: [calculator],
  strategy: (cfg) => new PlanExecuteStrategy(cfg), // 工厂形式；AgentConfig.strategy 同一扩展点
});
```

要点：

- **阶段机字段**：`data.phase`（plan/execute/report）、`data.plan`（string[]）、
  `data.stepIndex`、`data.results`（每步结果总结）——恢复重放后从 `data` 断点续跑；
- **规划阶段不带 tools**：模型专注拆解，只产出 `{"steps": [...]}`；执行阶段才带全部工具；
- **解析容错**：提取响应里的首个 `{...}` 解析 steps；失败兜底按行拆步骤（去编号），
  循环永不卡死；
- **选型**：单轮问答/简单工具调用用默认 `ReActStrategy`；步骤多、有明确先后依赖、
  需要过程留痕的任务用 `PlanExecuteStrategy`（步数更多，token 成本相应更高）。

## 6. 自定义策略

两种内置策略之外，`OrchestrationStrategy` 三方法即可接入任何循环形态：

| 方法 | 调用时机 | 职责 |
|---|---|---|
| `begin(ctx, input, history)` | 新 run 开始（history 来自 memory.load） | 组装初始消息栈（system + 历史 + user），初始化 `ctx.state.data` |
| `buildRequest(ctx)` | 每步 LLM 调用前 | 产出请求（选消息/tools/temperature），按阶段切换 |
| `afterStep(ctx, outcome)` | 每步响应（+工具结果）后 | 推进状态机，返回 `{ done: false }` 或 `{ done: true, output }` |

[ReActStrategy](../../src/runtime/strategies/react-strategy.ts) 只有 50 余行，是最佳模板。
纪律：`state.data` 只放 JSON-safe 值（可持久化恢复）；工具消息由 Runner 统一成对回填，
策略不碰。

## 7. 完整可运行示例（对齐 examples/10、12）

```bash
SE_BASE_URL=https://api.siliconflow.cn/v1 \
SE_API_KEY=sk-.. \
SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
npm run demo:10
```

六个场景：离线（确定性，不调用真实模型）——PlanExecute 阶段机步数断言、委派深度防护
（孙 Agent 零调用）、父 abort 级联（`run_cancelled` 事件可证）；真机——委派树断言
（父转述知识库答案）、委派 × 审批 × 持久化（子任务挂起落盘 → `resumeRun` 恢复 →
`resumedFrom` 溯源）、PlanExecute + calculator 工具。7B 模型输出有随机性，真机场景
内置 3 次重试。

```bash
npm run demo:12
```

[examples/12-foreign-agents.ts](../../examples/12-foreign-agents.ts) 四个场景（异构子
Agent）：离线——进程内异构 agent（规则式 handler 分块输出，委派树事件 parentRunId 同源
断言）、远端 HTTP agent（本地服务器默认映射直通）、父 abort 级联（挂死 handler 被竞速
收场）；真机——真模型父 Agent 委派远端伪专家（结论转述 + foreign 支 parentRunId 同源）。

```bash
npm run demo:20
```

[examples/20-a2a.ts](../../examples/20-a2a.ts) 三个场景（A2A 双向互操作）：离线——
暴露侧协议闭环（stub agent 经 serveA2a 暴露，官方 SDK 客户端发现 AgentCard +
JSON-RPC 全流程，断言 WORKING/COMPLETED 状态与 artifact 文本）、消费侧委派树
（createA2aAgent 包装远端 agent 接入假模型父 Agent，foreign 支 parentRunId 同源）；
真机——真模型 worker serveA2a + 主 agent createA2aAgent 委派（单进程真 HTTP 闭环，
父转述 worker 结论）。

## 8. API 速查

| API | 说明 |
|---|---|
| `createAgentTool({ agent, name?, description?, maxDepth? })` | 子 Agent → 工具；默认名 `delegate_to_<name>`，`maxDepth` 默认 1；异构子 Agent 照常包装 |
| `createForeignAgent({ name, handler, eventBus?, timeoutMs? })` | 异构 agent → AgentLike：handler 收敛到 `(task, { signal, context, emitText })`，事件适配进委派树 |
| `createRemoteAgent({ name, url, headers?, buildRequest?, parseResponse?, ... })` | 远端 HTTP agent → AgentLike：默认 `{task}→{output}`，双映射函数适配任意既有 API |
| `serveA2a({ agent, skills?, card?, port?, host?, rest?, timeoutMs? })` | AgentLike → A2A server：AgentCard 发现 + JSON-RPC/HTTP+JSON REST 双传输；一次委派 = 一个 task，最终输出整体 artifact |
| `createA2aAgent({ name?, baseUrl, headers?, timeoutMs?, eventBus? })` | 远端 A2A agent → AgentLike：card 发现、任务终态映射、abort → client.cancelTask 级联，进委派树 |
| `A2aServer` | serveA2a 句柄：`port` / `url` / `card`（可直接喂 createA2aAgent 或任意 A2A 客户端）/ `close()` |
| `ForeignAgentResult` | 异构结果契约：`{ output, usage? }`（handler 负责把任意框架/远端返回收敛到这里） |
| `AgentLike` | 最小子 Agent 契约（name + run）；SEAgent 天然满足，createForeignAgent/createRemoteAgent 产出同样满足 |
| `data.parentRunId`（事件基座） | 子 run 事件携带父 runId；同 `eventBus` 实例汇聚成委派树 |
| 子 sessionId（派生） | `父会话Id:callId`；子任务挂起后按它 `child.resumeRun(sessionId, data)` |
| `strategy: (cfg) => new PlanExecuteStrategy(cfg)` | 启用先规划后执行（`AgentConfig.strategy` 同一扩展点，工厂/实例二选一） |
| `PlanExecuteStrategy` 阶段机 | `data.phase` plan→execute→report；`plan`/`stepIndex`/`results` 全部 JSON-safe 可恢复 |
| `OrchestrationStrategy` | 自定义循环的三方法契约：`begin` / `buildRequest` / `afterStep` |
| `TraceRecorder` | `attach(bus)` 收集全量事件，`dump(file)` 导出 JSON（委派树靠 parentRunId 还原） |

完整可运行示例：[examples/10-e2e-orchestration.ts](../../examples/10-e2e-orchestration.ts)（`npm run demo:10`）、
[examples/12-foreign-agents.ts](../../examples/12-foreign-agents.ts)（`npm run demo:12`）、
[examples/20-a2a.ts](../../examples/20-a2a.ts)（`npm run demo:20`）。
