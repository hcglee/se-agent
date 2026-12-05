# 13 Super-agent：常驻事件驱动的双层架构（Router/Worker）

[12 章](./12-agent-team.md)的 Team/Org 解决的是**单任务内**的协作——Team 是一场会议，
Org 是一次委派树；它们都随 `run()` 开始、随结果返回而结束。DeepSeek Harness 团队在
《Super-agent 设计探索：迈向更自主的 Agent 系统》（2026-10-31）中指出另一类需求：
Agent 应该是**常驻实体**——事件来了就研判、开了工单就并发执行、任务结束了上下文还在。
`createSuperAgent` 把这套 **Super-agent 核心域**原样落进框架：Router/Worker 双层架构、
事件驱动、订阅直通、Mandate 复活，全部是**组合层外部组件**（只用 `AgentLike` 驱动，
内核零改动，符合定位章程判据）。

官方四特征在本层的对应：

| 特征 | 语义 | 本层落点 |
|---|---|---|
| 连续 Continuous | 跨渠道始终是同一个 Agent，无需人记上下文 | 线程上下文与工单落账持续；人员消息按 Mandate 复活已结束工单 |
| 高效 Efficient | 并发多任务，不等前一个指令完成 | 多工单并发派工（`maxConcurrent`），单工单执行不阻塞其他线程 |
| 主动 Proactive | 观察环境事件、主动推进 | Source 事件（Trigger）触发研判与派工，无需逐条人工指令 |
| 持久 Persistent | 长期在线、异常自恢复 | 工单/汇报/写回全量落账可查（跨进程持久化属部署侧） |

本章示例 [examples/18-superagent.ts](../../examples/18-superagent.ts)（`npm run demo:18`）。

## 1. 核心域原语：与官方原型一一对应

术语保留 DeepSeek 官方原型（dsh-superagent-prototype）的命名，便于对照阅读：

```
Source（部署侧事件流）
  └→ Trigger        不可变外部事件（IM 消息 / GitHub 评论 / CI 通知；id 幂等）
       └→ Thread    同一线程键的触发按时间成线（同一 IM 话题 / 同一 PR）
            └→ Eval  两级过滤：程序 gate（谁有资格）+ Router 模型研判（要不要开工）
                 └→ Decision   accept（开票）/ ignore（仅落账）
                      └→ Ticket + Mandate   授权工作单元 + 授权凭据（复活依据）
                           └→ Assignment    派工给 Worker（上下文隔离、并发）
                                └→ Report   结构化汇报 progress/ready/blocked/failed/dropped
                                     └→ Channel（Reply）  统一对外写回——Worker 从不直接发声
```

| 原语 | 类型/入口 | 规则 |
|---|---|---|
| Trigger | `Trigger` | `id` 幂等键（重复提交返回 `duplicate`）；`threadKey` 决定归线；`actor` 供 gate 判定 |
| Policy | `policy` | `version` 进 Mandate 可溯；`gate(trigger)` 两级过滤第一级：`false` 过滤 / `true`·`"explicit"` 显式授权 / `"inferred"` 推断 |
| Router | `router: AgentLike` | 常驻研判会话：只研判分派、**不执行具体工作**（建议轻量模型 + 不配工具 + 带记忆）；研判输出经 `RunOptions.schema` 结构化（虚拟工具 + tool_choice 强制） |
| Worker | `worker: AgentLike` | 执行体：按 `ticket:<id>` 会话派生并发（建议强模型 + 带记忆 + 完整工具；也可传 team/org） |
| Ticket | `sa.tickets()` | 工单落账：task/mandate/subscriptions/reports/inputs 全量可查 |
| EvalRecord | `sa.evals()` | 研判落账——**复活语义的断言面：复活不产生新 Eval** |
| Reply | `sa.replies()` / `onReply` | Channel 写回：`ack`（受理）/ `result`（成果）/ `question`（等人）/ `note`（叫停/无需处理/失败） |

## 2. 最小可用

```ts
import { SEAgent, BufferMemory, createSuperAgent } from "../src/index.js";
import { createMemoryMiddleware } from "../src/middleware/memory-middleware.js";

const sa = createSuperAgent({
  name: "研发值班",
  router: new SEAgent({ name: "路由", systemPrompt: "你只研判事件、决定是否开立工单，绝不执行修复。",
                        model: lightModel,
                        middleware: [createMemoryMiddleware(new BufferMemory())] }),  // 轻量模型
  worker: new SEAgent({ name: "工程师", systemPrompt: "你是执行工程师…",
                        model: strongModel, tools: [...],
                        middleware: [createMemoryMiddleware(new BufferMemory())] }), // 强模型
  policy: { version: "v1", gate: (t) => (t.actor === "ci-bot" ? false : true) },
  onReply: (r) => imReply(r.threadKey, r.text),   // Channel 写回（缺省只落账）
});

sa.submit({ id: "msg-42", source: "im-ops", actor: "alice",
            text: "登录服务大量 500，请修复", threadKey: "im-ops" });  // 同步入账，处理异步进行

await sa.waitIdle();          // 等全部研判与 Worker 收场（demo/测试用；常驻服务可不调）
sa.tickets();  sa.evals();  sa.replies();  sa.usage();   // 落账视图
await sa.close();             // 级联取消在途工作，事件流终结
```

注意 `sa` **不是** AgentLike，也没有 `run()`——它与 `agent.run(input)` 是刻意不同的形态：
org/team 是"一次运行的编排"，super-agent 是"常驻实体"，输入是事件流而非单次指令。
Router/Worker 的 run 事件全部挂 `sa.runId` 为 `parentRunId`（同一 `eventBus` 下事件成树），
另有 `super_trigger_received` / `super_decision` / `super_ticket_created` /
`super_worker_started` / `super_worker_report` / `super_ticket_ended` / `super_reply` /
`super_reply_failed`（写回异常可观测）边界事件经 `sa.events`（AsyncIterable）流出。

## 3. 两级过滤：gate + assessment

第一级是**程序规则**（官方 Gate 语义，零 LLM 成本）：`policy.gate` 按触发元数据判定，
`false` 直接过滤只留痕（CI 噪音、机器人消息的典型去处）；第二级是 **Router 模型研判**
（官方 Assessment）：拿到「事件批次 + 本线程工单史 + 授权说明」，输出结构化 Decision。
无效输出诚实降级为 `ignore`（带原因落账），研判未完成也不崩——Super-agent 的路由层
不允许因单次研判失败而停摆。

批量合并（官方 batching）：研判期间到达的触发自动并入同线程下一批研判（Thread 内串行，
Router 记忆跨批连续——事件突发时单次研判覆盖整批，是官方吞吐实验的核心机制）。

## 4. 订阅直通与 Mandate 复活

这是 Super-agent 区别于"每条消息都问一遍主管"的两条关键路径：

| 场景 | 处置（`SubmitResult.disposition`） | 语义 |
|---|---|---|
| 线程上有**进行中**工单，后续事件到达 | `fanned-out` | **订阅直通**：程序注入 Worker 会话（`run.inject`，下一轮 LLM 立即可见），不经 Router 研判 |
| 人员消息到达**无活动会话**的工单（含 blocked） | `resumed` | 立即投递续跑：输入 = 原始任务 + 入箱消息（自包含，无状态 Worker 也可续） |
| 人员消息到达线程、工单**已结束** | `resumed` | **Mandate 复活**：按原授权重开派工，不产生新 Eval；被 `sa.stop()` 叫停过的工单不复活 |
| bot 消息到达已结束工单的线程 | `eval-queued` | 不唤醒工单，只入研判（Router 通常 ignore） |
| 无工单线程的新触发 | `eval-queued` | 常规研判 |

```ts
sa.submit({ source: "gh", actor: "alice", text: "又复现了，日志显示 timeout", threadKey: "im-ops" });
// → { status: "accepted", disposition: "resumed" }   ——evals() 计数不变
```

Worker 每轮 run 收场产出**结构化 Report**（缺省按 run 状态诚实降级：completed→ready /
paused·max_steps→blocked / failed→failed / 其余→dropped；`toReport` 可自定义推导）。
`ready`/`dropped` 收场关单并写回 Channel；`blocked`/`failed` **工单保持进行中**等人，
下一条人员消息自动投递续跑（官方 Attention 语义）。

## 5. 并发预算与人员叫停

- `maxConcurrent`（默认 4）：同时执行的 Worker 上限，超限派工排队，空位释放即启动；
- `sa.stop(ticketId, reason?)`：**只有人员叫停撤销 Mandate**（官方语义）——在途 Worker
  被取消、工单以 `stopped` 收场、不再复活，写回 `note`；
- `sa.waitIdle()` / `sa.close()`：忙闲收束。研判循环、排队派工、在途 Worker 全部落定才
  resolve；`close()` 级联取消（abort 级联经 RunOptions.signal 原生达成）。

## 6. 记忆与上下文管理：与单 Agent 的差异

组合层与单 Agent 最大的语义差异不在编排，而在**上下文的形态与归属**。三者共同点是
"**同一个 AgentLike 实例服务多个会话**"（成员各轮 / 下属各次委派 / 各张工单）——
因此进程内记忆必须按会话隔离，这是组合层正确性的前提：

| 层 | 上下文形态 | 会话策略 | 记忆件角色 |
|---|---|---|---|
| 单 Agent | Memory 注入历史 + 请求级中间件，state 不含历史 | 一个 sessionId 一段对话 | 记忆即上下文主体 |
| Team | **转写本即上下文**（黑板）：每轮输入由团队重组（档案 + 任务 + 全量会议记录） | 成员每轮独立会话 `round-name` | 成员无需记忆件；记忆在团队转写本上 |
| Org | 主管按**调用方 sessionId** 运行——跨轮次/跨 org run 接续用户对话；下属前情由主管写进交办任务 | 主管会话继承用户；下属每轮独立会话 | 主管记忆接续用户对话；下属刻意无状态 |
| Super-agent | Router 常驻会话（研判记忆跨批连续，官方"常驻路由会话"语义核心）；Worker 按 `ticket:<id>` 会话 | 同工单复活接续、跨工单彻底隔离 | Worker 同票跨轮接续；跨票零共享 |

落到实现上有两条硬约束（曾经都是缺陷形态，已修复并以示例 18 场景 5 断言防回归）：

1. **Memory 按会话分桶**：[BufferMemory](../../src/memory/buffer-memory.ts) 的历史按
   `sessionId` 严格隔离——无 store 时多会话各自成桶，跨会话零串扰；store 背书时桶以落盘
   历史为准（跨进程语义不变）。修复前是单个共享数组：并发双工单会互相看到对方全部对话。
2. **中间件视图按 run 隔离**：memory 中间件的注入历史按 `runId` 建视图、run 收场即清理
   （[memory-middleware.ts](../../src/middleware/memory-middleware.ts)）——并发 run 各自
   注入各自会话的历史。修复前是闭包单值：并发时后加载者覆盖先加载者，A 会话历史注入进
   B 会话请求。

已知取舍（登记不解决）：**Router 长程记忆无界增长**——常驻会话累积每次研判输入
（事件批次 + 线程快照），事件量大时上下文膨胀、跨线程细节混入；官方原文同样把
"Router 如何随任务规模扩展"列为未解决问题，缓解方式是给 Router 配
[压缩中间件](./09-memory-rag.md)（现有能力，组合层默认不配置）；**Team 转写本全量
序列化**——每轮输入随轮数线性膨胀（`maxRounds` 默认 8 兜底）；**复活输入自包含**——
"原始任务 + 新消息"对有记忆的 Worker 略冗余，但它是无状态 Worker（ForeignAgent/
远端 HTTP agent）能续跑的必要兜底。

## 7. 选型：Team / Org / Super-agent

| | `createTeam` | `createOrg` | `createSuperAgent` |
|---|---|---|---|
| 解决什么 | 单任务内的多角色讨论收敛 | 单任务内的层级分解委派 | **多任务间**的分派与并发执行 |
| 形态 | 一次会议（run → 转写本） | 一次委派树（run → 落账） | **常驻实体**（事件流 → 工单落账） |
| 输入 | 一段任务 | 一段任务 | 持续的 Trigger 事件 |
| 主管负载 | 主持人深入讨论 | Team Lead 深入任务细节 | Router 只研判分派、不碰执行 |
| 执行并发 | 轮流发言（串行） | 逐轮委派（串行） | 多工单并发（maxConcurrent） |
| 上下文 | 共享转写本 | 汇报上下文进主管 | 线程/工单隔离，直通/复活接续 |
| 可组合性 | 成员任意 AgentLike | 部门可为 team/嵌套 org | Worker 可为 SEAgent/team/org |

## 8. 与官方原型的取舍

不在本层（官方亦标注为部署侧或后续方向）：跨线程全局合批（本层为 Thread 级批量，
Router 记忆跨批连续）、Policy 热更新撤销 Mandate、Watchdog 外部控制回路、存算分离
（云端计算 + 本地 daemon）、投机执行、多渠道 Source 适配器（Source 属部署侧——
`submit()` 就是 Source 的接入点，IM/GitHub webhook 按需自接）。

## 9. 章程自查

零内核改动：Router/Worker 经 `AgentLike` 契约驱动（parentRunId 成树 / signal 级联 /
depth 防环原生达成）；工单与线程是纯数据落账（Map，非生产存储）；研判输出复用既有
结构化输出机制（`RunOptions.schema` → 虚拟工具 + tool_choice）。注意这理顺了「内核永不
内置 evals」的两种 eval：章程禁止的是**评测系统**一等抽象；官方 Eval 是**触发研判**，
作为组合层领域对象落地，不进内核。

## 10. 前端可观测：值班全过程同步到前端

Super-agent 的执行过程同样零改造可观测，且是三者中事件面最丰富的一层：

- `sa.events` 单流混排：Router/Worker 子 run 事件（parentRunId 成树、逐 token 流式）+
  `super_*` 边界事件（trigger_received 处置徽章 / decision / ticket_created /
  worker_started / worker_report / ticket_ended）——前端据此渲染**工单看板**：
  处置徽章（filtered / eval-queued / fanned-out / resumed）、工单状态机
  （open → running → ready → ended）、汇报流、Mandate 复活徽章（同一工单二次
  worker_started 即复活）；
- 与 Team/Org 的差异：sa 是**常驻实体**——事件流跨研判批次连续，`close()` 后收尾；
  run 直通流（`sa.trigger` / `sa.run` 返回的流）适合单次交互场景；
- 示例 19 用同一套 SSE 桥 + 前端同时呈现三层；离线剧本确定性回放，配 SE_* 环境变量
  即真机模式（同一套前端、同一套事件流）。

机器可观测（后端采集）走 TraceRecorder / OTLP exporter（示例 15），与人看的
前端事件流互补。

## 11. API 速查

| API | 说明 |
|---|---|
| `createSuperAgent({ name?, router, worker, policy?, onReply?, toReport?, maxConcurrent?, eventBus? })` | 创建常驻实体（刻意**非** AgentLike，无 `run()`）；`maxConcurrent` 默认 4 |
| `Trigger` | `{ id?, source, actor, text, threadKey, ts?, data? }`：id 幂等键；threadKey 归线；actor 供 gate 判定 |
| `Policy` | `{ version?, gate? }`：`gate(trigger)` → `false` 过滤 / `true`·`"explicit"` 显式授权 / `"inferred"` 推断 |
| `sa.submit(trigger)` | Source 入口（同步入账，处理异步进行）：返回 `{ triggerId, status, disposition? }`，status = `accepted`·`duplicate`·`filtered` |
| `Disposition` | `eval-queued`（入研判）/ `fanned-out`（订阅直通注入）/ `resumed`（投递续跑·Mandate 复活）/ `filtered`（gate 过滤） |
| `sa.tickets()` / `Ticket` | 工单落账：`{ id, threadKey, task, mandate, status, subscriptions, reports, inputs, endedAt?, endReason? }` |
| `Mandate` | `{ policyVersion, strength, actor, source }`：授权凭据；复活依据；`sa.stop` 后撤销 |
| `sa.evals()` / `EvalRecord` | 研判落账 `{ id, threadKey, triggerIds, decision, ts }`——**复活不产生新 Eval**（断言面） |
| `sa.replies()` / `Reply` | Channel 写回落账：`kind` = `ack`（受理）/ `result`（成果）/ `question`（等人）/ `note`（叫停·无需处理·失败） |
| `sa.usage()` | Router + Worker token 用量累计 |
| `sa.stop(ticketId, reason?)` | 人员叫停：撤销 Mandate、取消在途 Worker、`stopped` 收场、不再复活 |
| `sa.waitIdle()` / `sa.close(reason?)` | 忙闲收束（研判/排队/在途 Worker 全落定）/ 级联取消并终结事件流 |
| `sa.events` | AsyncIterable：Router/Worker 事件挂 `sa.runId` 成树 + `super_*` 边界事件（`trigger_received` / `decision` / `ticket_created` / `worker_started` / `worker_report` / `ticket_ended` / `reply` / `reply_failed`） |
| `Report` / `toReport` | 结构化汇报 `progress`·`ready`·`blocked`（含 `question`）·`failed`·`dropped`；缺省按 run 收场推导（completed→ready / paused·max_steps→blocked / failed→failed / 其余→dropped），`toReport` 自定义 |

完整可运行示例：[examples/18-superagent.ts](../../examples/18-superagent.ts)（`npm run demo:18`）。
