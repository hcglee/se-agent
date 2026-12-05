# 11 技能（Skill）与 MCP 接入

把外部能力装进 Agent 有两条路，在 se-agent 里都收敛到同一个扩展点——**工具**：

- **Skill（技能包）**：可复用的"指令包"。索引（名字 + 描述）常驻 systemPrompt，
  正文按需经 `load_skill` 工具注入对话——像给 Agent 配一本"随用随查的操作手册"，
  不占常驻上下文（约定参照 Anthropic Agent Skills，零 SDK 实现）；
- **MCP（Model Context Protocol）**：接入外部工具服务器的事实标准协议。
  [createMcpTools](../../src/mcp/mcp-tools.ts) 基于**官方 [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) 客户端 + 薄适配层**（依赖边界见 §1.5）把远端工具转成框架
  `Tool`——stdio 与 Streamable HTTP 双传输，远端工具与本地 `createTool` 工具在同一个
  ReAct 循环里混用。

本章示例 [examples/11-skills-mcp.ts](../../examples/11-skills-mcp.ts) 全部 import 自
[src/index.ts](../../src/index.ts)。

## 1. Skill：可复用的指令包

一个 Skill = **索引元数据**（name + description，进 systemPrompt 供模型发现）+
**正文**（instructions，`load_skill` 时才注入）+ 可选**附带文件**（脚本/模板清单）。
文件形态遵循 Agent Skills 约定：`<dir>/<skill-name>/SKILL.md`：

```markdown
---
name: report-style
description: 公司周报格式规范：以【周报】开头、含"本周要点"行
---

周报输出规范（必须严格遵守）：
1. 第一行以【周报】开头；
2. 第二行为"本周要点：<一句话总结>"；
3. 写明数字的数据来源。
```

frontmatter 支持 `键: 值` 简单行（复杂 YAML 不解析；name 缺省取目录名）。加载与接线：

```ts
import { SEAgent, SkillMiddleware, loadSkills } from "../src/index.js";

const skills = await loadSkills("./skills"); // 逐子目录找 SKILL.md

const agent = new SEAgent({
  name: "assistant",
  systemPrompt: "你是公司助手。",
  model,
  middleware: [new SkillMiddleware(skills)], // 挂载即接线两件事（见下）
});
```

挂载 `SkillMiddleware` 后自动接线两件套（"提示词与工具 description 双重说明"模式）：

| 注入 | 内容 | 作用 |
|---|---|---|
| systemPrompt 末尾追加**技能索引** | `- report-style: 公司周报格式规范……` | 模型据此判断何时加载 |
| 注册 **`load_skill(name)` 工具** | 命中：返回正文 + `[附带文件]` 清单（递归列出）；未命中：回列可用技能名 | 正文按需进对话，模型按指示执行 |

不想手工构造时也可以全代码定义（`Skill` 就是三个字段），或把两者混用：

```ts
import { createSkillTools, skillsGuide } from "../src/index.js";
import type { Skill } from "../src/index.js";

const mySkill: Skill = { name: "sql-style", description: "写 SQL 的规范", instructions: "总是先 EXPLAIN……" };
const agent = new SEAgent({
  systemPrompt: basePrompt + skillsGuide([mySkill]), // 手动组合也一等支持
  tools: createSkillTools([mySkill]),
  // ...
});
```

设计要点：**索引常驻、正文按需**——技能数量增长不影响每轮 token 开销；
未命中技能名时回列可用技能（错误不中断循环原则，模型自我修正）。

## 2. MCP：标准协议接入外部工具

MCP 服务器把工具暴露为 `tools/list`（JSON Schema 描述参数）与 `tools/call`。
createMcpTools 完成连接、枚举、转换三步，产出直接可用的 `Tool[]`：

```ts
import { createMcpTools } from "../src/index.js";

// 方式 A：stdio——spawn 一个 MCP 服务器子进程（本地文件系统/数据库类工具的常见形态）
const mcp = await createMcpTools({
  type: "stdio",
  command: "npx",
  args: ["-y", "@modelcontextprotocol/server-filesystem", "/data"],
  prefix: "fs_", // 可选：工具名前缀，防与本地工具重名 → fs_read_file
});

// 方式 B：Streamable HTTP——连一个远端 MCP 服务（SSE 或 JSON 响应均可解析）
const remote = await createMcpTools({
  type: "http",
  url: "https://mcp.example.com/mcp",
  headers: { authorization: "Bearer <token>" },
});

const agent = new SEAgent({
  // ...
  tools: [...mcp.tools], // 与 createTool 本地工具混用，同一注册表、同一循环
});

// 进程退出前收口（stdio 杀子进程 / http 置空）
await mcp.close();
```

转换规则（远端 MCP 工具 → 框架 `Tool`）：

| MCP 侧 | 框架侧 |
|---|---|
| `inputSchema`（本就是 JSON Schema） | `parameters` 原样透传——**无需 zod**，模型侧约束与校验与本地工具同路 |
| `tools/call` 结果 `content` 文本块 | 拼接为返回文本（非文本块以 `[非文本内容: type]` 占位） |
| `structuredContent`（较新规范） | `ToolOutput.data`（只进事件旁路，不进对话） |
| `isError: true` | 抛 `SEError` → ToolExecutor 转为错误 tool 消息喂回模型（错误不中断循环） |

实现细节（SDK 承担 + 适配层补充）：initialize 握手 / `mcp-session-id` / **ping 自动
回包** / **取消传播**（signal → notifications/cancelled）/ **progress 上报**（onProgress
→ progressToken 自动注入）由官方 SDK 内置；适配层补充——`tools/list` 跟随 `nextCursor`
分页、**tools/list_changed 自动刷新**（存量工具原地更新，新增/删除经 `onToolsChanged`
回调）、**会话过期自动重 init**（HTTP 404 → 重连后重试，请求未执行过所以安全）、
只读方法失败重试一次（`tools/call` 永不自动重试，副作用安全）、outputSchema 契约检查。
resources / prompts 由 bundle 方法收敛（`listResources`/`readResource`/`listPrompts`/
`getPrompt`），`resourceTool: true` 时注册 `mcp_read_resource` 工具让模型按需读远端
知识；sampling/roots 等需要框架反向供能的能力在 backlog（见设计文档）。

### 依赖边界：官方 SDK 用在哪、不用在哪

先分清三者的定位——**FastMCP 依然不是我们要的东西**：

| | 定位 | 解决的问题 |
|---|---|---|
| FastMCP（Python/TS） | **服务端**快速开发框架 | 把*你自己的函数*快速暴露成一个 MCP 服务器 |
| @modelcontextprotocol/sdk | 官方 SDK | 客户端+服务端全套（OAuth、sampling、resources、自动重连……） |
| se-agent 需要的 | **纯客户端** | 连上任意 MCP 服务器 → tools/list → tools/call |

se-agent 站在**消费侧**（把别人的 MCP 服务器接进来当工具用），FastMCP 站在**提供侧**
（写服务器用的），两者互补而非替代：你想用 FastMCP 起一个服务器，`createMcpTools`
照样能连它（示例 11 的 fixture 是手写的最小 stdio 服务器，换成 FastMCP 起的服务器
握手流程一模一样）。

**为什么接官方 SDK**：

- MCP 协议面在持续演化（ping/取消传播/progress/会话管理……），手写子集等于自己
  维护一份会漂移的协议实现；
- 这些机制属于**外围集成适配器**，不是框架立身之本——用官方 SDK + 薄适配层，
  `check:deps` 守卫规则：`@modelcontextprotocol/sdk` 只允许在 `src/mcp/**` 引入；
- **不变的底线**：**LLM 线上协议（Chat Completions SSE/映射）与内核零依赖自研**——
  那是本框架的差异化所在；
- **边界收得干净**：MCP 细节全部封在 `src/mcp/` 内，对外只有 `createMcpTools`
  一个入口。

> 同一取向的还有 **A2A 互操作**（[10 章](./10-orchestration.md)第 3.1 节）：agent 间
> 互操作协议不是 LLM 线上协议，同样采用官方 `@a2a-js/sdk`；`check:deps` 守卫——
> `@a2a-js/sdk` 与 `express` 只允许在 `src/a2a/**` 引入。全部依赖例外只有三个
> （zod / MCP SDK / A2A SDK），各有唯一入口守卫。

## 3. 组合：技能 × MCP × 本地工具

三者在一个 Agent 里混用毫无特殊之处——都是注册表里的工具，ReAct 循环统一调度：

```ts
const agent = new SEAgent({
  systemPrompt: "涉及周报格式先加载周报技能；任何算术必须调用 add 工具，禁止心算。",
  model,
  tools: [...mcp.tools, localCalc], // MCP 工具 + 本地工具
  skills,                           // 技能
});
```

示例 11 场景 5 的真机断言即此组合：真模型先 `load_skill` 拿到周报格式，再用 MCP 的
add 工具算 1789+2341，输出符合技能规范的周报（含 4130）。
一个经验值得记下：**7B 模型对小数值算术会跳过工具直接心算**——换 4 位数并在
systemPrompt 写明"禁止心算"后行为稳定（工具 usage 在示例里可观测）。

## 4. 完整可运行示例（对齐 examples/11）

```bash
SE_BASE_URL=https://api.siliconflow.cn/v1 \
SE_API_KEY=sk-.. \
SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
npm run demo:11
```

五个场景：离线（确定性，不调用真实模型）——MCP stdio **全能力**（握手与能力面、ping
自动回包、progress 上报、annotations 透传、list_changed 动态刷新、resources/prompts、
取消传播，fixture 服务器 [mcp-demo-server.mjs](../../examples/mcp-demo-server.mjs)）、
本地 HTTP MCP（会话过期自动重 init + outputSchema 契约检查）、技能加载与回列、
skills 自动接线断言（索引进 systemPrompt、正文经工具进对话）；真机——技能 × MCP 组合
（内置 3 次重试）。

## 5. API 速查

| API | 说明 |
|---|---|
| `loadSkills(dir)` | 扫描 `<dir>/<skill>/SKILL.md` 加载技能（frontmatter 简单键值） |
| `Skill` | 技能契约：`name` / `description` / `instructions` / `dir?`（`core/types/skill.ts`） |
| `AgentConfig.skills` | 自动接线：技能索引追加 systemPrompt + 注册 `load_skill` 工具 |
| `createSkillTools(skills)` | 手动组合用：`load_skill` 工具（命中注入正文与附带文件清单） |
| `skillsGuide(skills)` | 技能索引文本（手动追加 systemPrompt 用） |
| `createMcpTools(options)` | MCP 服务器 → `Tool[]`；`options.type` = `"stdio"`（command/args/env/stderr）或 `"http"`（url/headers）；另支持 `prefix` / `timeoutMs` / `onProgress`（进度回调）/ `resourceTool`（注册 mcp_read_resource）/ `onToolsChanged`（list_changed 刷新回调） |
| `McpToolsBundle` | `{ serverInfo, capabilities, tools, refresh(), listResources(), readResource(uri), listPrompts(), getPrompt(name, args), close() }`；进程退出前 `close()` 收口 |
| `McpToolsBundle` | `{ tools, serverInfo, close() }`；进程退出前 `close()` 收口 |
| `LOAD_SKILL_TOOL` | 技能工具名常量（`"load_skill"`） |

完整可运行示例：[examples/11-skills-mcp.ts](../../examples/11-skills-mcp.ts)（`npm run demo:11`）。
