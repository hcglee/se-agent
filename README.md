# se-agent

**se-agent**（Science Easy Agent）是一个协议自研的 TypeScript Agent 框架：`agent.run()`
返回的句柄同时是"取结果的 Promise"（Thenable）与"事件流的 AsyncIterable"，内核之上
Everything is an Event。

不依赖任何 LLM SDK——Chat Completions 协议（SSE 解析 / 线上映射）完全自研；外围
集成适配器采用官方实现（MCP 接入用 [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk)、
A2A 互操作用 [@a2a-js/sdk](https://github.com/a2aproject/a2a-js)、工具定义用 zod），
各自有唯一入口。分层依赖由 [scripts/check-deps.mjs](scripts/check-deps.mjs)
守卫强制。`baseURL` 任配 DeepSeek / 通义 / GLM / Kimi / 豆包 / 硅基流动等任意
Chat Completions 服务商。

## 特性一览

| 能力 | 一句话 |
|---|---|
| 协议自研 | LLM 线上协议（SSE 解析器 / 线上协议映射）全手写；内核零依赖，适配器唯一入口 |
| 一切皆事件 | 23 类事件子类（消费侧 `instanceof` 判别、字段强类型）+ EventBus 汇聚成委派树；`await run` 取结果 / `for await` 观测互不干扰；可序列化错误摘要（status/retryable）、结构化告警 `warnings`、中断半成品 `partialOutput`、事件溢出自动落盘 + `seq` + `run.from(seq)` 断点重放（SSE 断线无缝续传） |
| 工具系统 | zod 声明（`createTool`，装饰器风格 `@tool` + `collectTools`）、并行执行、权限管控、审批挂起恢复（LangGraph interrupt 语义）、后台任务、**流式工具**（`execute` 返回 AsyncGenerator → 逐块 `tool_result_delta`） |
| 运行中控制 | abort / interrupt / inject（随时插话）/ resume（任意点挂起原语）/ 心跳保活 |
| 会话持久化 | `JsonFileStore` 会话记忆与 run 记录分文件增量落盘（每 run 一文件、缺省永不裁剪可从任意 run 回放；`RunRetentionPolicy` 端口自定义清理，内置 `keepLastRuns`）+ 原子写；挂起快照跨进程恢复（进程重启接续）；同会话串行排队（`serializeSameSession`） |
| 记忆 | **记忆 = 中间件**：MemoryMiddleware（对话记忆，**按会话分桶**——组合层"一实例多会话"跨会话零串扰 + SessionStore 背书跨进程 + 超限压缩：tool_call/tool_result 配对不拆散 + 可选摘要 + 显式策略 summarize/truncate/none + 自定义压缩器端口 `MemoryCompressor` + `memory_compacted` 可观测事件）、KnowledgeMiddleware（RAG 注入 + knowledge_search 工具）、多记忆组合 = 多中间件挂载、自定义记忆中间件（userId 寻址配方接 Redis/Mem0） |
| 编排 | 子 Agent 委派（`createAgentTool`：parentRunId 成树 / abort 级联 / depth 防递归）、**异构子 Agent**（`createForeignAgent`/`createRemoteAgent`：任意框架或远端 HTTP agent 包装成 AgentLike、事件转换进委派树）、PlanExecuteStrategy、自定义策略、**Agent Team**（`createTeam`：转写本黑板 + 成员档案 + 发言策略 round_robin/selector/custom + 终止谓词；`createTeamTool` supervisor 模式）、**组织树**（`createOrg`：主 Agent 配置下属，@点名委派而非工具、追问再派、汇总答复，层级可递归嵌套）、**Super-agent**（`createSuperAgent`：DeepSeek Super-agent 核心域——Router/Worker 双层、Trigger/Thread/Eval 两级过滤、Ticket+Mandate 复活、订阅直通、结构化 Report + Channel 写回） |
| 技能与 MCP | `loadSkills`（Agent Skills 约定 SKILL.md）+ `load_skill` 按需注入；`createMcpTools`（官方 SDK，stdio / Streamable HTTP，ping/取消/progress/会话重 init/list_changed 动态刷新/resources/prompts）把远端工具转成框架 Tool |
| A2A 互操作 | [A2A](https://a2a-protocol.org)（Agent2Agent 开放协议）双向：`serveA2a` 把本地 agent 挂为 A2A server（AgentCard 发现 + JSON-RPC/HTTP+JSON REST 双传输，官方 @a2a-js/sdk）暴露给任何框架的客户端；`createA2aAgent` 把远端 A2A agent（LangGraph / ADK / CrewAI…）包装成 AgentLike 进委派树（parentRunId 同源、abort→cancelTask 级联） |
| 结构化输出 | `RunOptions.schema`（run 级糖）→ `StructuredOutputMiddleware`：虚拟工具 + tool_choice 强制（`Tool.terminates` 终止协议），不依赖各家 JSON mode |
| 中间件 | onRun / onLLMCall / onActing 三阶段洋葱链；**一切皆中间件**——内置扩展（记忆/技能/后台任务/知识库/todo/护栏/压缩/重试）统一 `new XxxMiddleware(...)` 放进 `middleware` 数组显式挂载，加功能 = 挂载一个中间件（Todo/Knowledge 示范）；参考实现：护栏（`GuardrailMiddleware` 输入/输出拦截）、循环内压缩（`CompactionMiddleware` 请求视图级、配对不拆） |
| 多模态 | ContentPart 协议原生表示（文本 / 图片 URL / 音频 / 自定义块） |

每项能力的讲解与代码见[教程总览](docs/tutorial/README.md)（01–13 章 + 示例对照表）。

## 愿景

se-agent 按 **"Agent = Model + Harness"** 的世界观设计：模型冻结，能力长在 harness 上。内核只有数百行且永不膨胀，工具、记忆、技能、审批、组合层全部外挂在扩展点上——这个架构本身就是为"harness 可被持续替换与改进"预留的接口。

| 阶段 | 目标 | 关键内容 |
|---|---|---|
| **NOW** | 把已有能力打磨到生产可用 | **当前的全部焦点**：薄内核 + 23 类事件、工具/记忆/技能/结构化输出/HITL、Team/Org/Super-agent 组合层 |
| **NEXT** | Harness 成为可实验的对象 | HarnessProfile（harness 组件文件化、可序列化）、Probe fork（同输入 × 多 harness 并行对照、事件流留证）、Propose–Probe–Compose 改进管线（用 Team/Org 表达） |
| **BEYOND** | 改进改进过程本身 | Harness Improvement Library（采纳的 harness + 改进经验，跨任务迁移）；两级递归；安全闸：行为对比 ≠ 正确性，产出必须过 HITL 审批，不自动晋升 |

三条章程恰好是 RSI 的安全前提：**内核不膨胀**（被改进对象边界清晰）、**事件是唯一数据面**（改进过程可审计）、**协议层适配器唯一**（被改进的是 harness，不是地基）。当前版本**不包含任何自改进管线**——路线是架构方向的声明，不是发布承诺。

路线详见[教程第 14 章：愿景与路线](site/docs.html#ch14)。

## 安装

三种方式，任选其一：

```bash
# ① npm 安装（发布后）
npm install se-agent

# ② 直接从 GitHub 安装（自动执行 prepare 构建脚本）
npm install github:hcglee/se-agent

# ③ 从源码编译安装（适合参与开发 / 改源码）
git clone https://github.com/hcglee/se-agent.git
cd se-agent
npm install        # 安装开发依赖并自动构建（prepare → npm run build）
npm run build      # 手动重新构建到 dist/（tsc -p tsconfig.build.json，产出 .js + .d.ts）
```

发布 npm 包只包含 `dist/` + `README.md` + `LICENSE`（`files` 白名单，113 项）；TypeScript 用户可直接拿到 `.d.ts` 类型，Node >= 18 零额外运行时依赖（`zod`、MCP SDK、A2A SDK 与 express 随包自动安装）。

发布流程：本地 `npm publish`（会自动跑 build + 依赖守卫），或在 GitHub 上推 `v*` 标签触发 [.github/workflows/publish.yml](.github/workflows/publish.yml) 自动发布（需在仓库 Secrets 配置 `NPM_TOKEN`，带 npm provenance）。

## 快速开始

```bash
# 环境变量（任配一个 Chat Completions 服务商）
export SE_BASE_URL=https://api.siliconflow.cn/v1
export SE_API_KEY=sk-...
export SE_MODEL=Qwen/Qwen2.5-7B-Instruct
```

```ts
import { SEAgent, createModel } from "./src/index.js";

const agent = new SEAgent({
  name: "assistant",
  systemPrompt: "你是一个简洁的助手。",
  model: createModel({
    baseURL: process.env.SE_BASE_URL!,
    apiKey: process.env.SE_API_KEY!,
    model: process.env.SE_MODEL!,
  }),
});

const result = await agent.run("用一句话介绍你自己。"); // Thenable：直接取结果
console.log(result.output);
```

## 运行示例

| 命令 | 演示内容 |
|---|---|
| `npm run demo:01` | 流式对话（含深度思考模型门控） |
| `npm run demo:02` | ReAct 循环 + 事件双消费 |
| `npm run demo:03` | 多模态输入 |
| `npm run demo:04` | 结构化输出（schema 强制） |
| `npm run demo:05` | 工具系统全能力（并行/权限/后台任务/双路线挂起恢复） |
| `npm run demo:06` | 分阶段洋葱中间件 |
| `npm run demo:07` | zod 工具声明 |
| `npm run demo:08` | 会话持久化 + 跨进程审批恢复 |
| `npm run demo:09` | 记忆中间件（压缩 / store 背书跨进程 / RAG / 双中间件挂载） |
| `npm run demo:10` | 子 Agent 委派树 + Plan-Execute（编排 e2e） |
| `npm run demo:11` | 技能（Skill）+ MCP 工具接入 |
| `npm run demo:12` | 异构子 Agent（其他框架 / 远端 HTTP agent 接入委派树） |
| `npm run demo:13` | 能力收敛示范中间件（Todo / Knowledge）+ 一切皆中间件等价性回归（SkillMiddleware 显式挂载与记忆中间件同源） |
| `npm run demo:14` | 薄内核端口证明：流式工具 / 护栏 / 循环内压缩 / 自定义记忆中间件配方（userId 寻址，含真机流式工具） |
| `npm run demo:15` | OTel 零依赖 OTLP/HTTP exporter（span 关联离线断言） |
| `npm run demo:16` | Agent Team 智能体团队：转写本会议 / 发言策略 / 终止谓词 / supervisor 三层委派树 + 真机三方会议 |
| `npm run demo:17` | 组织树 createOrg：主 Agent @点名委派下属（不是工具）/ 追问再派 / 层级嵌套 + 真机两轮委派汇总 |
| `npm run demo:18` | Super-agent createSuperAgent：两级过滤 / 并发多工单 / 订阅直通（不经 Router）/ Mandate 复活 / blocked 挂起待人 / 人员叫停 + 真机值班事件流 |
| `npm run demo:19` | 前端可观测：Team/Org/Super-agent 执行过程 → SSE 桥（零依赖 node:http）+ 单页可视化（会议转写/委派树/工单看板/全局事件树，逐 token 流式）；`npm run demo:19 -- serve` 后浏览器打开 http://localhost:4619 |
| `npm run demo:20` | A2A 双向互操作：暴露侧协议闭环（serveA2a + 官方 SDK 客户端发现/调用）+ 消费侧委派树（createA2aAgent）+ 真机 worker serveA2a × 主 agent createA2aAgent 单进程真 HTTP 闭环 |
| `npm run demo:all` | 全部示例串跑 |

示例统一走 `SE_*` 环境变量连真实端点，内置 3 次重试应对 7B 级模型的输出随机性。

## 目录结构

```
src/
├── core/types/      纯类型契约层（零内部依赖）：run/llm/tool/events/memory/storage/skill/…
├── protocol/        自研 Chat Completions（SSE 解析 / 协议映射 / Provider）
├── observability/   ConsoleLogger / EventBus / TraceRecorder
├── tools/           createTool(zod) / registry / 后台任务 / knowledge-search / agent-tool
├── memory/          压缩器（MemoryCompressor 参考实现）/ vector（余弦 + 哈希 embedding，KnowledgeMiddleware 与 knowledge_search 共用）
├── skills/          loadSkills / createSkillTools / skillsGuide
├── mcp/             createMcpTools（官方 @modelcontextprotocol/sdk 客户端 + 薄适配层）
├── a2a/             A2A 协议互操作（官方 @a2a-js/sdk：serveA2a 暴露 / createA2aAgent 消费，零内核改动）
├── persistence/     JsonFileStore（会话记忆 + 每 run 一文件，原子写）
├── middleware/      内置扩展中间件：memory / skill / background-task / todo / knowledge / structured-output / guardrail / compaction / retry / inject
├── team/            Agent Team + 组织树：会议（转写本/发言策略/终止谓词）与层级委派（@点名/追问再派），零内核改动
├── superagent/      Super-agent（DeepSeek 核心域）：Router/Worker 双层、Trigger/Thread/Eval 两级过滤、Ticket+Mandate 复活、订阅直通，零内核改动
├── runtime/         Runner（唯一状态机）/ Agent / ReAct + PlanExecute 策略
└── index.ts         公共出口（显式导出全部公共 API）
```

## 验证

```bash
npm run typecheck      # tsc --noEmit
npm run check:deps     # 分层与依赖边界守卫（zod 仅限 zod-tool.ts、MCP SDK 仅限 mcp/、A2A SDK 与 express 仅限 a2a/、runtime 仅公共出口可引）
npm run demo:all       # 全部示例真机串跑
```

## 文档

- **教程**（推荐入口）：[docs/tutorial/README.md](docs/tutorial/README.md)——01–13 章，
  举例讲解 + 每章对应可运行示例
- **示例 ↔ demo ↔ 教程对照表**：[教程总览第 4 节](docs/tutorial/README.md#4-示例与-demo-对照表)
