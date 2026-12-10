# se-agent 使用教程（总览）

**se-agent**（Science Easy Agent）是一个协议自研的 TypeScript Agent 框架：一个 `agent.run()` 句柄同时是"取结果的 Promise"和"事件流的 AsyncIterable"，内核之上 Everything is an Event。

## 本篇涵盖

- 框架定位与五条设计理念（协议自研零 LLM SDK 依赖、一切皆事件、分阶段洋葱中间件、协议中立、分层架构）
- 特性总表：每个特性一句话 + 详见哪一章
- 章节导航（01–13）
- 示例文件 ↔ demo 命令 ↔ 教程章节对照表
- 学习路径建议与环境约定

## 目录

1. [框架定位与设计理念](#1-框架定位与设计理念)
2. [特性总表](#2-特性总表)
3. [章节导航](#3-章节导航)
4. [示例与 demo 对照表](#4-示例与-demo-对照表)
5. [学习路径建议](#5-学习路径建议)
6. [环境要求与约定](#6-环境要求与约定)

---

## 1. 框架定位与设计理念

### 1.1 协议自研：零 LLM SDK 依赖

框架不依赖任何 LLM SDK（`openai` / `anthropic` 等一概不出现，`check:deps` 守卫强制），唯一运行时依赖是 [zod](https://zod.dev)（工具参数定义）。Chat Completions 协议完全自研：

- **SSE 解析器**（`src/protocol/sse.ts`）：手写 `ReadableStream` 解析，兼容 CRLF 归一化、跨 chunk 边界缓冲、`data:` 无空格、多行 data 拼接、注释行（`:` 开头的心跳行）；
- **线上协议映射**（`src/protocol/chat-mapping.ts`）：框架自有类型 ⇄ 线上 JSON 的双向转换，兼容 DeepSeek / 通义 / GLM / Kimi / 豆包 / 硅基流动等各家取值差异；
- **HTTP 调用**（`src/protocol/chat-provider.ts`）：直接用 Node 18 内置的 `fetch` 与 `AbortSignal.timeout`。

**为什么这么设计**：不引入 SDK 就没有供应链风险、没有版本冲突、没有抽象泄漏——协议细节烂在自己手里，恰恰是"兼容任意 Chat Completions 服务商"的最大自由度。工具定义用 zod（唯一入口 `createTool`）：一份声明同时产出 JSON Schema、强类型 args、字段级校验。

### 1.2 一切皆事件

Runner（`src/runtime/runner.ts`）是全框架唯一的状态机，所有行为都通过 **`SEEvent` 类体系**对外表达：基类承载基座字段（`ts` / `runId` / `parentRunId` / `agentName` / `sessionId`），23 个具体子类承载业务字段（`RunStartedEvent`、`TextDeltaEvent`、`ToolCallCompletedEvent`、`RunPausedEvent`、`HeartbeatEvent`……）。消费侧 `ev instanceof TextDeltaEvent` 判别即收窄，得到完整字段类型。

`agent.run(input)` 返回的 `AgentRun` 句柄是双面接口：

- `await run`（Thenable）→ 最终 `AgentRunResult`——**取结果的唯一方式**；
- `for await (const ev of run)`（AsyncIterable）→ 事件仪表盘，**不消费也不影响运行**；
- `run.abort()` / `run.interrupt()` / `run.inject()` / `run.resume()` → 运行中控制。

事件同时经 `EventBus` 同步广播；父子 Agent 传入同一个 `EventBus` 实例，事件就会汇聚成一棵委派树。

### 1.3 分阶段洋葱中间件

中间件不是"一个钩子"，而是**按阶段分桶的洋葱链**：`onRun`（包裹整次 run）、`onLLMCall`（包裹每次 LLM 调用，最内层才是真实 Provider 调用）、`onActing`（包裹每轮工具执行批次）。数组顺序 = 洋葱层次（`middleware[0]` 在最外层）：

- **不调用 `next()` 即接管该阶段**（短路：缓存命中、mock 注入）；
- **`next(patch?)` 可显式覆盖该阶段输入**（改写请求 / 增删工具调用）；
- **异常沿洋葱链向外传播**，外层可捕获后重新 `next()` 实现重试（内置 `RetryMiddleware` 就这么实现）。

权限决策内聚在工具声明的 `permission` 字段——它是逐调用的"决策点"而非"包裹语义"，与中间件互补。

### 1.4 协议中立：baseURL 任配国产模型

用户面的概念只有 **Model**：`createModel({ baseURL, model, apiKey })` 即得。`baseURL` 指向任何 Chat Completions 兼容服务，就能接入 DeepSeek、通义千问（DashScope 兼容模式）、GLM、Kimi、豆包（火山方舟）、硅基流动等国产模型。各家差异（`finish_reason` 取值不一、`reasoning_content` 思考链、usage 与 finish 分属两个 chunk）都在协议层归一，循环逻辑不依赖这些字符串细节。深度思考开关等服务商特有参数经 `providerOptions` 原样透传（详见 [02 接入模型](./02-model.md)）。

### 1.5 分层架构

```
core/types     纯类型契约层：run / llm / tool / middleware / events / storage /
               content / memory / observability —— 零内部依赖（不引用 core 之外任何模块）
   ↑
能力层          protocol（协议）/ observability（日志·事件总线）/ tools（createTool·注册表）/
               middleware（retry 等）/ strategies（ReAct 等）/ persistence（契约在 core/types）/
               memory（压缩器与向量原语）
   ↑
runtime        agent（SEAgent 装配）+ runner（RunEngine 状态机）—— 唯一允许引用全部层的层
```

依赖方向由 `npm run check:deps`（`scripts/check-deps.mjs`）静态守卫：`core/` 不允许引用 `core` 之外的模块、`runtime/` 只能被 runtime 自己引用、全项目禁止 `import "openai"`。**为什么这么设计**：契约层稳定不变，能力层可替换，扩展永远发生在内核之上而不是内核之中。

---

## 2. 特性总表

| 特性 | 一句话 | 详见章节 |
|---|---|---|
| 流式 | `stream` 默认开启，token 级 `text_delta` / `reasoning_delta` 实时流出，流式只是传输细节（下游只见完整响应） | [04 流式与事件](./04-streaming-events.md) |
| 多模态 | 输入传 `ContentPart[]`（文本/图片/音频/厂商自定义透传），输出侧 parts 数组原样保留 | [05 多模态](./05-multimodal.md) |
| 工具系统 | `createTool` 定义（一份 zod 声明 = JSON Schema + 强类型 args + 字段级校验；`parallel: false` 声明独占）→ 注册表 → ReAct 循环执行；分段并发（parallelToolCalls + 工具级 parallel）、后台异步（`new BackgroundTaskMiddleware(thresholdMs?)` + `listBackgroundTasks`/`cancelBackgroundTask` UI 入口）、权限管控（approve/deny/modify）、挂起恢复、per-run context | [03 工具与 ReAct 循环](./03-tools-react.md) |
| 深度思考控制 | `providerOptions` 三级配置把各服务商的思考开关透传进请求体顶层，思考链以 `reasoning_delta` 事件流出、不进对话栈 | [02 接入模型](./02-model.md) |
| 结构化输出 | `agent.run(input, { schema })`：虚拟工具 + `tool_choice` 强制方案，不依赖各家 JSON mode，结果放 `result.structuredOutput` | [08 结构化输出](./08-structured-output.md) |
| 中间件 | 分阶段洋葱链：短路接管、`next(patch)` 覆盖、异常外传重试；**能力收敛**——内置扩展（技能/后台任务/记忆）都实现为中间件，加功能 = 加载一个中间件 | [06 中间件](./06-middleware.md) |
| 可观测性 | `Logger` / `EventBus` / `TraceRecorder`：同一批事件的旁路消费，汇聚父子 Agent 委派树 | [07 可观测性](./07-observability.md) |
| 运行控制 | `abort` 立即取消 / `interrupt` 步骤边界优雅暂停 / `inject` 不中断插话 / `resume` 向挂起点投数据 | [04 流式与事件](./04-streaming-events.md) |
| 心跳事件 | 通道静默（长任务执行/挂起等待/慢响应）达到 `heartbeatInterval`（默认 15 秒）发 `heartbeat` 保活事件 | [04 流式与事件](./04-streaming-events.md) |
| 挂起与恢复 | 工具/中间件内 `ctx.suspend()` 任意点暂停等外部数据：进程内 `run.resume(id, data)` 或持久化 `agent.resumeRun(sessionId, data)`（LangGraph interrupt 语义）；配置 `SessionStore` 后挂起状态落盘，进程重启可跨进程恢复 | [03 工具与 ReAct 循环](./03-tools-react.md) |
| 记忆 | **记忆 = 中间件**：`MemoryMiddleware` 对话记忆（会话分桶多会话零串扰 + SessionStore 背书跨进程 + 压缩：超限触发、tool_call/tool_result 配对不拆散、可选摘要注入 + `MemoryCompressor` 端口 + `memory_compacted` 可观测事件）、`KnowledgeMiddleware` 知识注入 RAG（自动注入 + `knowledge_search` 工具，InMemoryVectorStore + hashEmbedding，embed/向量库可替换）、多记忆组合 = 多中间件挂载；**自定义记忆中间件**（四段式配方 + `userId` 寻址，接入 Redis/Mem0 等） | [09 记忆](./09-memory.md) |
| 子 Agent 委派 | `createAgentTool(子Agent)` 把子 Agent 变成工具：事件 parentRunId 成委派树（同 eventBus 汇聚）、父 abort 级联、depth 防递归、子任务挂起可按派生 sessionId resumeRun；**异构子 Agent**：`createForeignAgent`/`createRemoteAgent` 把任意 agent（其他框架、远端 HTTP）包装成 AnyAgent 并转换成带 parentRunId 的框架事件；**A2A 互操作**：`serveA2a` 把本地 agent 标准化暴露给任何框架的 A2A 客户端、`createA2aAgent` 把远端 A2A agent（LangGraph/ADK/CrewAI…）接进委派树 | [10 编排](./10-orchestration.md) |
| 编排策略 | `OrchestrationStrategy` 可插拔循环：内置 ReActStrategy 与 PlanExecuteStrategy（先规划后执行；state.data 阶段机 JSON-safe，挂起恢复断点续跑） | [10 编排](./10-orchestration.md) |
| 智能体团队 | `createTeam`：多成员共享转写本（黑板）多轮会议——`turnPolicy` 发言策略（round_robin / selector 主持人选人 / custom）、`stopWhen` 终止谓词 + `maxRounds` 预算、turn 级流式（成员 token 事件进团队流）、`team_turn_completed` 轮次边界；团队自身是 AnyAgent：`createTeamTool` 变工具（supervisor）、可嵌套、事件成树零内核改动 | [12 智能体团队与组织树](./12-agent-team.md) |
| 组织树 | `createOrg`：主 Agent 声明式配置下属（父子/兄弟层级，类似公司组织架构），看名册 **@点名** 委派具体下属（**下属不是工具**）、追问再派、汇总答复；主管按 `sessionId` 接续对话记忆；部门可为 team/嵌套 org（集团-子公司）；`maxDelegations` 预算 + `org_delegation_completed` 落账事件 | [12 智能体团队与组织树](./12-agent-team.md) |
| Super-agent | `createSuperAgent`：DeepSeek《Super-agent 设计探索》核心域的常驻事件驱动实体——Router/Worker 双层（Router 只研判分派不执行、Worker 隔离并发）、Trigger/Thread/Eval 两级过滤（程序 gate + 模型研判）、Ticket+Mandate（工单落账 + 复活）、订阅直通（线程事件程序注入 Worker 不经 Router）、结构化 Report + Channel 统一写回；记忆/上下文与单 Agent 的差异与单 Agent 分层对照（Router 常驻 / Worker 按票隔离 / 记忆中间件会话分桶）；`waitIdle`/`close` 忙闲收束，零内核改动 | [13 Super-agent](./13-superagent.md) |
| 技能（Skill） | `loadSkills(dir)` 扫描 SKILL.md；`new SkillMiddleware(skills)` 挂载即接线：索引常驻 systemPrompt、正文按需经 `load_skill` 注入（Agent Skills 约定，零 SDK） | [11 技能与 MCP](./11-skills-mcp.md) |
| MCP 接入 | `createMcpTools` 基于**官方 @modelcontextprotocol/sdk**（stdio / Streamable HTTP 双传输，ping/取消/progress/会话重 init 内置）+ 薄适配层把远端工具转成框架 Tool；tools/list_changed 自动刷新、resources/prompts 收敛 | [11 技能与 MCP](./11-skills-mcp.md) |

---

## 3. 章节导航

| 章节 | 内容 |
|---|---|
| [01 快速上手](./01-quick-start.md) | 5 分钟跑起第一个 Agent：`npm run demo:01`、最小可运行代码、`agent.run` 双用法、第一条命令问题排查 |
| [02 接入模型](./02-model.md) | `createModel` 全参数表、Model 与 Provider 的关系、深度思考控制、国产模型 baseURL 速查、自实现 Model、线上协议转换 |
| [03 工具与 ReAct 循环](./03-tools-react.md) | `createTool`、注册表、ReAct 循环与步数控制；并行执行、权限管控、后台异步、emit + suspend 挂起恢复（配置 store 跨进程）、per-run context |
| [04 流式与事件](./04-streaming-events.md) | `AgentRun` 双用法、19 类事件全表、abort / interrupt / inject 三种控制、流式开关、心跳 |
| [05 多模态](./05-multimodal.md) | ContentPart 输入输出、data URL 图片、音频 |
| [06 中间件](./06-middleware.md) | 分阶段洋葱中间件（onRun / onLLMCall / onActing）、短路接管、`next(patch)` 覆盖、内置 retry、**能力收敛**（内置扩展都是中间件 + Todo/KnowledgeBase 示范中间件） |
| [07 可观测性](./07-observability.md) | Logger、EventBus、TraceRecorder |
| [08 结构化输出](./08-structured-output.md) | `RunOptions.schema`：JSON Schema 约束模型输出（AgentScope 同款方案；声明推荐用 zod → `z.toJSONSchema` 转换，结果用 `safeParse` 校验收窄） |
| [09 记忆](./09-memory.md) | 记忆 = 中间件：MemoryMiddleware（对话记忆 + SessionStore 背书 + 压缩 + MemoryCompressor 端口）、KnowledgeMiddleware（知识注入 RAG + knowledge_search 工具）、多记忆 = 多中间件挂载、自定义记忆中间件配方（userId 寻址） |
| [10 编排](./10-orchestration.md) | 子 Agent 委派（AnyAgent / createAgentTool：委派树、abort 级联、深度防护）、异构子 Agent（createForeignAgent / createRemoteAgent）、A2A 双向互操作（serveA2a / createA2aAgent）、PlanExecuteStrategy 先规划后执行、自定义策略 |
| [11 技能与 MCP](./11-skills-mcp.md) | Skill 技能包（loadSkills / load_skill 按需注入 / SkillMiddleware 显式挂载自动接线）、MCP 工具接入（createMcpTools：官方 SDK + 薄适配，stdio/HTTP、动态刷新、resources/prompts）、依赖边界原则、组合用法 |
| [12 智能体团队与组织树](./12-agent-team.md) | Agent Team：转写本黑板 + 成员档案 + turnPolicy 三种发言策略 + stopWhen/maxRounds 终止条件、turn 级流式与轮次边界事件、事件成树、supervisor 模式（createTeamTool）、选型（委派 vs 团队）；组织树 createOrg：层级委派（点名协议/追问再派/对话记忆/防环）、org 嵌套 |
| [13 Super-agent](./13-superagent.md) | DeepSeek Super-agent 核心域原生落地：Router/Worker 双层架构、Trigger/Thread/Eval 两级过滤与批量合并、Ticket/Mandate/订阅直通/复活、结构化 Report 与 Channel 写回、maxConcurrent 并发预算与 sa.stop 人员叫停、Team/Org/Super-agent 选型对照、记忆/上下文管理与单 Agent 的差异、前端可观测（事件流即前端数据面） |
| [14 Workspace](./14-workspace.md) | 多 Agent 共享文件空间（workspace 方案）：LocalWorkspace/HttpWorkspace/serveWorkspace、输入落盘占位（纯文本模型也能处理文件）、createAgentTool 委派增强（workspace 共享 + 快照 diff 产出回传 + persistent 会话延续 + background 后台执行）、Team/Org workspace 联动、org 并行委派（fan-out/join） |

---

## 4. 示例与 demo 对照表

所有示例都在仓库根目录用 `npm run demo:0X` 运行，统一从环境变量读模型配置（密钥不要写进代码）：

```bash
export SE_BASE_URL="https://api.siliconflow.cn/v1"
export SE_API_KEY="sk-..."
export SE_MODEL="Qwen/Qwen2.5-7B-Instruct"
```

| 示例文件 | 运行命令 | 内容 | 对应章节 |
|---|---|---|---|
| `examples/01-chat-stream.ts` | `npm run demo:01` | 纯对话流式（reasoning + text delta）、abort 取消、深度思考开关（需另设 `SE_THINKING_MODEL`） | [01 快速上手](./01-quick-start.md)、[02 接入模型](./02-model.md)、[04 流式与事件](./04-streaming-events.md) |
| `examples/02-react-loop.ts` | `npm run demo:02` | ReAct 工具循环：calculator 工具、事件轨迹、最终答案断言 | [03 工具与 ReAct 循环](./03-tools-react.md) |
| `examples/03-multimodal.ts` | `npm run demo:03` | 多模态输入（data URL 图片，需 VL 视觉模型，可用 `SE_VL_MODEL` 单独指定） | [05 多模态](./05-multimodal.md) |
| `examples/04-structured-output.ts` | `npm run demo:04` | 结构化输出（虚拟工具 + `tool_choice` 强制） | [08 结构化输出](./08-structured-output.md) |
| `examples/05-tool-system.ts` | `npm run demo:05` | 工具系统综合示例：并行执行、后台异步、权限管控、挂起恢复（A 进程内 / B 持久化两条路线）、心跳事件 | [03 工具与 ReAct 循环](./03-tools-react.md) |
| `examples/07-zod-tools.ts` | `npm run demo:07` | createTool：一份 zod 声明 = JSON Schema + 强类型 args + 字段级校验拦截（不匹配参数自动喂回模型引导重试） | [03 工具与 ReAct 循环](./03-tools-react.md) |
| `examples/08-persistent-resume.ts` | `npm run demo:08` | 会话持久化与跨进程恢复：审批挂起落盘（JsonFileStore）→ 进程重启（新 Agent 实例）→ 从 store 恢复重放 | [03 工具与 ReAct 循环](./03-tools-react.md) |
| `examples/09-memory.ts` | `npm run demo:09` | 记忆中间件：压缩（摘要/截断两路径 agent run 端到端驱动 + memory_compacted 事件断言 + 配对不拆散，离线）、store 背书跨进程（重启接续）、KnowledgeMiddleware 知识注入 + knowledge_search、双中间件挂载（第二轮同时引用第一轮事实与知识库事实） | [09 记忆](./09-memory.md) |
| `examples/10-e2e-orchestration.ts` | `npm run demo:10` | 编排 e2e：PlanExecute 阶段机、委派深度防护、父 abort 级联（离线）+ 委派树断言、委派×审批×持久化、PlanExecute+工具（真机）；全部 import 自 src/index.ts 公共出口 | [10 编排](./10-orchestration.md) |
| `examples/11-skills-mcp.ts` | `npm run demo:11` | 技能与 MCP：stdio/HTTP 双传输握手与直调、loadSkills 加载与回列、skills 自动接线（离线）+ 技能×MCP 真机组合（load_skill 格式 + MCP add 计算） | [11 技能与 MCP](./11-skills-mcp.md) |
| `examples/12-foreign-agents.ts` | `npm run demo:12` | 异构子 Agent：进程内异构/远端 HTTP（委派树事件 parentRunId 同源断言）、挂死 handler 竞速收场（离线）+ 真机父委派远端伪专家 | [10 编排](./10-orchestration.md) |
| `examples/06-middleware.ts` | `npm run demo:06` | 缓存中间件短路接管、计时中间件（onLLMCall + onActing 双阶段）、`next(patch)` 覆盖 | [06 中间件](./06-middleware.md) |
| `examples/13-middleware-capabilities.ts` | `npm run demo:13` | 能力收敛示范：TodoMiddleware / KnowledgeMiddleware（加 todo 模式/知识库 = 挂载一个中间件）+ 一切皆中间件等价性回归（离线）+ 真机两中间件协同 | [06 中间件](./06-middleware.md) |
| `examples/14-kernel-ports.ts` | `npm run demo:14` | 薄内核端口证明：流式工具（`tool_result_delta`）、护栏中间件（输入短路/输出替换）、循环内压缩（配对不拆）、自定义记忆中间件配方（userId 寻址 KV 模式）、记忆历史 × 压缩（离线）+ 真机流式工具 | [03](./03-tools-react.md) / [06](./06-middleware.md) / [09](./09-memory.md) |
| `examples/15-otel-exporter.ts` | `npm run demo:15` | OTel 零依赖 OTLP/HTTP(JSON) exporter：run/llm/tool 三层 span，trace 关联与父子关系离线断言（接真实 Collector 设 `OTLP_ENDPOINT`） | [07 可观测](./07-observability.md) |
| `examples/16-agent-team.ts` | `npm run demo:16` | Agent Team：round_robin 会议（转写本/turn 级流式/事件成树/usage 聚合）、stopWhen 与 maxRounds 两路径、selector 点名与回退、supervisor 三层委派树、abort 级联（离线）+ 真机三方会议 | [12 智能体团队与组织树](./12-agent-team.md) |
| `examples/17-agent-org.ts` | `npm run demo:17` | 组织树 createOrg：@点名委派（下属不是工具）、追问再派、maxDelegations 强制答复/回退、summarize=false、abort 级联、四层委派树同源（离线）+ 真机主管点名两轮汇总 | [12 智能体团队与组织树](./12-agent-team.md) |
| `examples/18-superagent.ts` | `npm run demo:18` | Super-agent：两级过滤（gate 滤 CI 噪音 → Router 研判 accept）、并发双工单 + 订阅直通（注入不经 Router）、Mandate 复活（Eval 计数不变）、bot 不唤醒已结束工单、sa.stop 撤销 Mandate、blocked 挂起待人后投递续跑、maxConcurrent 排队串行化（离线）+ 真机值班事件流（过滤/ignore/accept/复活续跑） | [13 Super-agent](./13-superagent.md) |
| `examples/19-frontend-observability.ts` | `npm run demo:19` | 前端可观测：Team/Org/Super-agent 执行过程 → SSE 桥（零依赖 node:http）+ 单页可视化（会议转写/委派树/工单看板/全局事件树，逐 token 流式）；`-- serve` 后浏览器打开 http://localhost:4619 | [07 可观测](./07-observability.md) |
| `examples/20-a2a.ts` | `npm run demo:20` | A2A 双向互操作：暴露侧协议闭环（serveA2a + 官方 SDK 客户端发现/调用，离线）、消费侧委派树（createA2aAgent，parentRunId 同源，离线）+ 真机 worker serveA2a × 主 agent createA2aAgent 单进程真 HTTP 闭环 | [10 编排](./10-orchestration.md) |

各示例可能追加自己的环境变量（如 `SE_THINKING_MODEL`、`SE_VL_MODEL`），以示例文件头部说明为准。

---

## 5. 学习路径建议

**推荐顺序：快速上手 → 模型 → 工具 → 事件 → 进阶。**

1. **[01 快速上手](./01-quick-start.md)**——先把 `npm run demo:01` 跑通，理解 `createModel + SEAgent + agent.run` 三件套与 await / for await 双用法；
2. **[02 接入模型](./02-model.md)**——把你手头的服务商接进来：全参数表、深度思考控制、国产模型 baseURL 速查；
3. **[03 工具与 ReAct 循环](./03-tools-react.md)**——Agent 真正干活的能力：工具定义、ReAct 循环、并行/后台/权限/挂起恢复；
4. **[04 流式与事件](./04-streaming-events.md)**——消费侧视角：事件全表与 abort / interrupt / inject 运行控制；
5. **进阶（按需选读）**：
   - 要接图片/音频 → [05 多模态](./05-multimodal.md)
   - 要重试、限流、缓存、审计 → [06 中间件](./06-middleware.md)
   - 要日志、trace、跨 Agent 事件汇聚 → [07 可观测性](./07-observability.md)
   - 要模型输出严格 JSON → [08 结构化输出](./08-structured-output.md)
   - 要跨 run 记住上下文、知识库问答 → [09 记忆](./09-memory.md)
   - 要多 Agent 协作、先规划后执行 → [10 编排](./10-orchestration.md)
   - 要多角色会议式协作（讨论收敛、评审结论）或多层级组织委派 → [12 智能体团队与组织树](./12-agent-team.md)
   - 要常驻事件驱动的多任务并发分派（值班/助理形态）→ [13 Super-agent](./13-superagent.md)
   - 要沉淀指令手册、接外部 MCP 工具服务器 → [11 技能与 MCP](./11-skills-mcp.md)

---

## 6. 环境要求与约定

- **Node.js 18+**：依赖内置的 `fetch`、`AbortSignal.timeout`、`crypto.randomUUID`；
- 运行时依赖仅 [zod](https://zod.dev)（工具参数定义），开发依赖仅 `typescript` / `tsx`；
- 所有示例都可在本仓库根目录直接运行（`npm run demo:0X` 或 `npx tsx <文件>.ts`）。教程中的 import 使用源码相对路径；
- 真实模型通过环境变量接入（密钥不要写进代码）：

| 环境变量 | 说明 |
|---|---|
| `SE_BASE_URL` | 服务根地址（内部拼 `/chat/completions`），如 `https://api.siliconflow.cn/v1` |
| `SE_API_KEY` | API 密钥，以 `Authorization: Bearer <key>` 发送 |
| `SE_MODEL` | 默认模型名，如 `Qwen/Qwen2.5-7B-Instruct` |

各家服务的 baseURL 与推荐模型速查见 [02 接入模型](./02-model.md)。
