# 12 智能体团队与组织树：Team 与 Org

[10 章](./10-orchestration.md)的委派是"父把任务**整段**交给一个子 Agent"——一对一。
当任务需要**多个角色围绕同一份上下文互相看见彼此的发言**（方案 → 评估 → 评审结论），
就该用团队：`createTeam` 把任意一组 `AgentLike` 编成一个会议，成员共享一份**转写本**
（黑板），按**发言策略**轮流发言，直到**终止条件**满足。需要**层级委派**（主 Agent
配置下属，点名派活而非工具调用，类似公司组织架构）时，用同一层的 `createOrg`（第 8 节）。

主流框架语义的收敛（借鉴语义，不引入其实现）：AutoGen GroupChat 的 speaker 选择 +
max_round + 终止条件、CrewAI 的 role/goal 成员档案与 hierarchical 分派、AgentScope
MsgHub 的广播黑板。Team/Org 都是**组合层外部组件**——只用 `AgentLike` 契约驱动成员，
内核零改动（定位章程判据）。

本章示例 [examples/16-agent-team.ts](../../examples/16-agent-team.ts)（`npm run demo:16`）与
[examples/17-agent-org.ts](../../examples/17-agent-org.ts)（`npm run demo:17`）。

## 1. 最小团队：转写本 + 轮转发言

```ts
import { SEAgent, createTeam } from "../src/index.js";

const team = createTeam({
  name: "product_meeting",
  members: [
    { name: "产品经理", role: "产品方案",   agent: pmAgent },    // agent: 任意 AgentLike
    { name: "工程师",   role: "技术评估",   agent: engAgent },
    { name: "评审员",   role: "总结结论",   agent: reviewAgent },
  ],
  turnPolicy: { type: "round_robin" },          // 发言策略：按声明顺序轮转
  stopWhen: (transcript, round) => round >= 3,  // 终止谓词：3 轮后散会
  maxRounds: 6,                                 // 预算上限（默认 8），双保险
});

const result = await team.run("为「通勤骑行者」设计一款车载配件并给出可行性结论");
result.status;    // "completed"
result.output;    // 末位发言（评审员的结论）
result.transcript; // TurnRecord[]：[{ speaker, role, content, round, status }, …]
```

一次 `team.run` 是一场会议：反复「**选人 → 成员发言 → 落账转写本 → 终止判定**」。
每位成员的发言是一次完整的 `AgentLike.run`（成员自己可以有工具、记忆、任意策略），
发言前收到的输入由团队组装：

```
你是多智能体团队中的成员「工程师」（技术评估），正在参加一次团队会议。

【团队任务】
为「通勤骑行者」设计一款车载配件……

【会议记录】
[第1轮] 产品经理（产品方案）：……

请以你的角色就任务发言：……直接输出发言内容……
```

成员档案（name/role）进发言上下文与主持人视野——这就是 CrewAI role/goal 语义的最小形。
成员名必须唯一（会议记录署名与选人匹配键）。

## 2. 发言策略 turnPolicy

| 策略 | 写法 | 语义 |
|---|---|---|
| 轮转 | `{ type: "round_robin" }` | 按成员声明顺序轮流（确定性、零额外成本） |
| 主持人点名 | `{ type: "selector", model }` | 由一个 Model 依据成员档案 + 会议记录选出下一位发言者（AutoGen selector 语义） |
| 自定义 | `{ type: "custom", select }` | `(ctx) => string`：拿到任务/成员/转写本/轮次自己决定 |

selector 每轮把"参会成员名单 + 会议记录 + 任务"交给主持人模型，只让它输出一个名字；
**应答里解析不出成员名或调用异常时回退轮转**——会议不因主持人失误而中断（示例 16
场景 3 对两条路径都有离线断言）。自定义 `select` 返回未知名字则按团队失败收场（明确契约）。

```ts
turnPolicy: { type: "selector", model }   // model = createModel({ baseURL, model, apiKey })
turnPolicy: { type: "custom", select: ({ transcript, members }) =>
  transcript.length % 2 === 0 ? members[0].name : members[1].name }
```

## 3. 终止条件：stopWhen / maxRounds

- **`stopWhen(transcript, round)`**：每轮发言落账后判定，返回 true 即散会（`completed`）。
  常见写法：轮数上限、出现"结论"关键词、自定义谓词（如某成员发言后即止）；
- **`maxRounds`**（默认 8）：预算用尽时以 **`max_steps`** 诚实收场——转写本与产出照常
  返回，但状态不冒充"达成共识"（与内核 `onMaxSteps` 同一哲学）；
- 两者都不设不行：`maxRounds` 是兜底，`stopWhen` 是语义终止。

成员发言**失败不中断会议**（错误不中断循环原则）：失败轮以
`（发言未完成：failed：原因）` 落账，其他成员能看见失败并继续推进。

## 4. 事件与 turn 级流式

团队是事件生产者，消费方式与单 Agent 完全一致（一切皆事件）：

```ts
const run = team.run("会议任务");
for await (const ev of run) {
  if (ev instanceof TextDeltaEvent) process.stdout.write(ev.delta);       // 成员 token 级流式
  if (ev instanceof SECustomEvent && ev.name === "team_turn_completed") { // 轮次边界
    const { round, speaker, content } = ev.payload;
  }
}
const result = await run;
```

- **成员事件原样转发**进团队事件流（`agentName` 是成员名）——UI 拿到的是逐 token 的
  发言流；成员自己也在独立运行（消费不影响运行，与单 Agent 同语义）；
- **`team_turn_completed`**（`SECustomEvent`）标记每轮边界，payload 含轮次/发言者/内容；
- **`run.transcript`** 只读视图：不用等终态，发言一轮落一轮。

## 5. 事件成树：团队进委派树

团队的成员 run 全部携带 `parentRunId = 团队 runId`；团队自身也接受 `RunOptions.parentRunId`。
成员、团队、父 Agent 传**同一个 `EventBus`**，就得到多层委派树：

```ts
const bus = new EventBusImpl();
const team = createTeam({ /* ... */ eventBus: bus });
const supervisor = new SEAgent({ /* ... */ eventBus: bus, tools: [createTeamTool(team)] });
// 事件树上：supervisor → research_team → alice/bob，parentRunId 全程同源
```

**supervisor 模式**：`createTeamTool(team)` 复用 [createAgentTool](../../src/tools/agent-tool.ts)
的全部委派语义（成树 / abort 级联 / depth 防递归 / 挂起恢复指引），团队对主 Agent 来说
就是一个普通工具。团队也是 `AgentLike`——可以直接 `team.run(input, { parentRunId })`
嵌套进更大的编排，甚至作为成员嵌进另一个团队（会议套会议）。

## 6. 取消、超时与控制面

| 操作 | 行为 |
|---|---|
| `run.abort(reason)` | 级联取消当前成员 run（signal 直通），团队以 `cancelled` 收场；已发生的转写本照常返回 |
| `timeoutMs`（默认 0 不限时） | 会议总时长上限，超时按 `cancelled` 收场 |
| `run.interrupt()` | 降级为 abort（会议无挂起恢复机制，与异构 agent 同语义） |
| `inject` / `resume` | no-op（成员输入由转写本组装，插话无处可去） |

挂死成员不用担心：成员若是 `createForeignAgent` 包装的异构 agent，适配器的 abort 竞速
保证成员 run 一定终结（[10 章](./10-orchestration.md)第 3 节），团队随之收场。

## 7. 选型：委派 vs 团队 vs 组织

| 场景 | 用法 |
|---|---|
| 一对一整段外包（查询、子任务） | `createAgentTool`（[10 章](./10-orchestration.md)） |
| 多角色需要互相看见发言、讨论收敛 | `createTeam`（本章第 1–6 节） |
| 层级委派：主管点名下属，下属不是工具 | `createOrg`（本章第 8 节） |
| 换循环组织方式（先规划后执行） | `OrchestrationStrategy`（[10 章](./10-orchestration.md)第 5 节） |
| 前三者的执行体是外部框架/远端服务 | `createForeignAgent` / `createRemoteAgent`（[10 章](./10-orchestration.md)第 3 节） |

## 8. 组织树：createOrg——层级委派（下属不是工具）

主 Agent **声明式配置下属**，父子/兄弟层级像公司组织架构：用户与主管（主 Agent）对话，
主管看**名册**点名委派给具体下属（"@成员名 任务"），下属**独立完成整个任务**后汇报，
主管可**追问再派**兄弟部门或汇总答复——下属不出现在主管的工具表里。

```ts
import { SEAgent, createOrg, createTeam } from "../src/index.js";

const org = createOrg({
  name: "配件公司",
  manager,               // 主 Agent：通常是有记忆的 SEAgent（对话入口）
  reports: [
    { name: "市场部", role: "需求调研", agent: marketing },  // 子 Agent
    { name: "研发部", role: "技术评估", agent: devTeam },    // 部门也可以是 team 会议
  ],
  maxDelegations: 3,     // 追问再派上限（默认 3），用尽强制主管直接答复
  // summarize: false,   // 单次委派即采纳汇报（省一次主管调用）
});

const result = await org.run("为通勤骑行者设计车载配件并给出结论", { sessionId: "user-42" });
result.output;      // 主管的最终答复（汇总）
result.delegations; // [{ round, assignee, task, report, status }, …] 委派落账
```

| 机制 | 说明 |
|---|---|
| **点名协议** | 主管回复含 `@成员名`（与名册一字不差）即委派，其后内容为交办任务（缺省用成员职责兜底）；不含任何 `@成员名` 即最终答复。解析不出的 @提及按答复处理并另发 `org_route_unmatched` 事件（可观测） |
| **追问再派** | 每轮汇报后主管续轮：可再派兄弟部门或直接给出最终答复；`maxDelegations` 用尽时强制主管直接答复——仍点名则回退末位汇报（诚实收场） |
| **对话记忆** | 主管按调用方 `sessionId` 运行：多轮对话经 `org.run(input, { sessionId })` 接续主管记忆（记忆中间件）。**不要在 org 外再包一层对话 Agent**——那会把组织又变回工具形式 |
| **层级与防环** | 下属是 `AgentLike`：子 Agent、team（部门会议）、嵌套 org（子组织）皆可；子 run `depth+1`，循环声明（A↔B 互为上下级）触达上层委派工具的 `maxDepth` 防护 |
| **事件成树** | 主管与下属事件都挂 `parentRunId = org runId`（同 `eventBus` 汇聚）；`org_delegation_completed` 标记每轮委派边界 |
| **失败容忍** | 下属汇报失败以语义化占位落账，主管能看见失败并改派他人（错误不中断循环原则）；主管 run 失败则组织按 `failed` 收场 |

org 自身也是 `AgentLike`：`createOrgTool(org)` 把整个组织变成更大委派树里的一个节点
（org 套 org = 集团-子公司），与 team 完全同构。与 `createTeam` 的分工：**team 是会议**
（成员围绕转写本讨论收敛），**org 是公司**（主管点名派活、逐层汇报）——一个部门完全
可以既是 org 的下属又是内部开会的 team。

## 9. 完整可运行示例（对齐 examples/16、17）

```bash
SE_BASE_URL=https://api.siliconflow.cn/v1 \
SE_API_KEY=sk-.. \
SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
npm run demo:16
```

六个场景：离线——round_robin 基本会议（转写本落账 / turn 级流式 / 事件成树 / usage
聚合）、stopWhen 与 maxRounds 两路径、selector 点名与回退、supervisor 三层委派树、
abort 级联（挂死成员竞速收场）；真机——三方会议（产品经理 → 工程师 → 评审员）。
7B 模型输出有随机性，真机场景内置 3 次重试。

```bash
npm run demo:17
```

[examples/17-agent-org.ts](../../examples/17-agent-org.ts) 六个场景（组织树）：离线——
基本委派（主管 @研发部(team) → 汇报 → 汇总，四层委派树同源）、追问再派（兄弟部门相继
点名）、直接答复与 maxDelegations 强制答复/回退、summarize=false、abort 级联；真机——
主管 + 市场部(子Agent) + 研发部(team)，按点名协议多轮委派后汇总。

## 10. 前端可观测：执行过程同步到前端

Team/Org 的执行过程可以**零改造**同步到前端——执行过程本身就是一条完整事件流：

- **TeamRun / OrgRun 本身就是 async-iterable 事件流**：`for await (const ev of run)`
  与 `await run` 并行（不消费不影响运行）；成员/下属子 run 的 `llm_text_delta` 携带
  `agentName`（逐 token 流式可归属到人），子 run 事件携带 `parentRunId` 天然成树；
- 边界事件混流：`team_turn_completed`（轮次转写）/ `org_delegation_completed`（委派落账）；
- 传输只是最后一公里：示例 19 用零依赖 SSE 桥（node:http）+ 单页可视化
  （EventSource 消费）演示了全过程——会议转写逐轮流式、委派树卡片、全局事件树嵌套。

```ts
const run = team.run("评估新产品方向");
const pump = (async () => { for await (const ev of run) sse.write(ev); })().catch(() => {});
const result = await run;
await pump;
```

示例 19（[19-frontend-observability.ts](../../examples/19-frontend-observability.ts)）
离线剧本模式确定性回放，`npm run demo:19 -- serve` 后浏览器打开
http://localhost:4619 即可看到三个组合层的实时面板。

## 11. API 速查

| API | 说明 |
|---|---|
| `createTeam({ name, members, turnPolicy, stopWhen?, maxRounds?, eventBus?, timeoutMs? })` | 创建团队；成员 ≥1 且 name 唯一；产出 `TeamLike`（AgentLike） |
| `TeamMember` | `{ name, role, agent }`：档案进发言上下文与主持人视野；agent 任意 AgentLike |
| `TurnPolicy` | `round_robin` / `selector`（model 选人，无效应答回退轮转）/ `custom`（select 返回未知名字=团队失败） |
| `StopWhen` | `(transcript, round) => boolean`：每轮落账后判定；true 即 `completed` |
| `team.run(input, opts?)` | 开会：返回 `TeamRun`（AsyncIterable + `await` 直得 `TeamRunResult`） |
| `TeamRunResult` | `{ status, output, transcript, steps, usage?, runId }`：output=末位发言；`max_steps`=预算用尽 |
| `TeamRun.transcript` | 进行中的转写本快照（发言一轮落一轮） |
| `team_turn_completed`（SECustomEvent） | 轮次边界事件：payload `{ round, speaker, role, content, memberStatus }` |
| `createTeamTool(team, opts?)` | 团队 → 工具（supervisor 模式），复用 createAgentTool 全部委派语义 |
| `eventBus`（TeamOptions） | 与成员共享同一实例 → 多层委派树（parentRunId 同源） |
| `createOrg({ name, manager, reports, maxDelegations?, summarize?, eventBus?, timeoutMs? })` | 组织树：主管点名委派下属（下属不是工具）；reports ≥1 且 name 唯一；主管按 sessionId 接续对话记忆 |
| `OrgMember` / `OrgDelegation` | 下属档案 `{name, role, agent}`；委派落账 `{round, assignee, task, report, status}` |
| `org.run(input, opts?)` | 组织运行：`await` 直得 `OrgRunResult{output, delegations}`；`org.delegations` 进行中只读视图 |
| `org_delegation_completed` / `org_route_unmatched`（SECustomEvent） | 委派边界事件 / 点名解析失败事件（可观测） |
| `createOrgTool(org, opts?)` | 组织 → 工具（org 作为更大委派树的下属，集团-子公司嵌套） |

完整可运行示例：[examples/16-agent-team.ts](../../examples/16-agent-team.ts)（`npm run demo:16`）、
[examples/17-agent-org.ts](../../examples/17-agent-org.ts)（`npm run demo:17`）。
