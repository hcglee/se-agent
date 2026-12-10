# 14 · Workspace —— 多 Agent 共享文件空间

> 委派时"把文件传给子 Agent"的 workspace 方案：主/子 Agent 在**同一空间**读写文件，消息里只有路径占位。
> 同环境共享实例；异构环境通过上层 Workspace 服务抽象成同一空间。
> 配套示例：[21-delegation-collab.ts](../../examples/21-delegation-collab.ts)（四段演示）、[22-org-parallel.ts](../../examples/22-org-parallel.ts)（org 并行 + workspace）。

## 为什么是 workspace

| 方案 | 做法 | 问题 |
| --- | --- | --- |
| 消息内嵌 parts | 把 `image_url` 等 parts 拼进子 run 输入 | 纯文本模型直接 400；大文件挤占上下文；产出文件难以回传 |
| **workspace 共享空间** | 主/子 Agent 读写同一份文件空间，消息里只有**路径占位** | 模型无关（文本模型也能处理文件）；产出经快照 diff 自动回传 |

se-agent 采用 workspace 方案，并把三个动作做成框架内建：

1. **输入落盘**：run 输入中的多模态 parts（data URL / 外链 / 附件文本）自动写入 `input/`，消息中替换为文本占位——纯文本模型也能处理文件
2. **委派共享**：`createAgentTool` 默认把主 Agent 的 workspace 传给子 run（`files: false` 关闭）
3. **产出回收**：委派期间 workspace 快照 diff，新增文件以清单回传主 Agent

## 快速上手

```ts
import { SEAgent, createModel, LocalWorkspace, createWorkspaceTools } from "../src/index.js";

const ws = new LocalWorkspace("./team-workspace"); // 共享空间：一个目录

const reviewer = new SEAgent({
  name: "reviewer",
  systemPrompt: "用 ws_read 读取输入文件评审，用 ws_write 写入 output/review.md",
  model,
  tools: createWorkspaceTools(ws), // ws_list / ws_read / ws_write
  workspace: ws,                   // 子 Agent 自身也配置同一空间
});

const lead = new SEAgent({
  name: "lead",
  systemPrompt: "委派评审任务，汇报结论与产出文件",
  model,
  workspace: ws,                   // 主 Agent 配置 workspace
  // tools: [createAgentTool({ agent: reviewer })]  // 委派时自动共享 workspace
});

// 输入中的多模态文件自动落入 workspace（消息替换为文本占位）
const result = await lead.run([
  { type: "text", text: "评审需求规格" },
  { type: "image_url", image_url: { url: "data:image/png;base64,..." } },
]);

console.log(result.output);        // 结论 + 【产出文件（workspace 共享空间）】清单
console.log(await ws.list());      // ['input/image-1.png', 'output/review.md']
```

## API

### LocalWorkspace / HttpWorkspace / serveWorkspace

```ts
const ws = new LocalWorkspace("./root-dir");   // 目录不存在会自动创建
await ws.write("output/a.md", "文本");          // 写入（string/Uint8Array），返回相对路径
const data = await ws.read("output/a.md");      // 读取，返回 Uint8Array
const files = await ws.list("output/");         // 列出（前缀过滤），排序后的相对路径列表
```

路径安全：拒绝 `..` 越界与绝对路径；同名写入为覆盖语义（输入落盘路径经 `ingestInputFiles` 自动追加 `-1/-2` 后缀去重）。

主/子 Agent 无法处于同一进程/主机时，由上层 Workspace 服务背书：

```ts
import { serveWorkspace, HttpWorkspace } from "../src/index.js";

const svc = await serveWorkspace("./team-workspace"); // 零依赖参考服务，立即开始监听
const remote = new HttpWorkspace(svc.url);        // "另一台机器"上的子 Agent 视角
await remote.write("remote/notice.txt", "来自远端"); // PUT /files/{path}
await remote.read("output/review.md");               // GET /files/{path}
await remote.list("output/");                        // GET /files?prefix=...
svc.close();
```

主侧继续用 `LocalWorkspace("./team-workspace")`——远端写的文件主侧立即可见，**抽象后仍是"同一空间"**。REST 约定只有三条，业务侧可自行实现服务端。

### createWorkspaceTools / ingestInputFiles

```ts
const tools = createWorkspaceTools(ws); // ws_list / ws_read / ws_write 三件套，直接进 config.tools
```

需要读写共享空间的 Agent 都应注册三件套（主 Agent 读子 Agent 产出、org 主管读下属产出、team 成员读会议附件）。

框架在 run 启动时自动调用 `ingestInputFiles`（runner boot；team / org 的输入落盘也走它）：

```ts
import { ingestInputFiles } from "../src/index.js";

const [newInput, stored] = await ingestInputFiles(input, ws);
// 非 text parts → 写入 input/，替换为 "[文件] input/xxx（已存入 workspace）" 文本占位
// data URL 直接解码；http(s) 外链尽力下载（失败占位注明原始 URL，不中断运行）
```

## 委派协作三件套（createAgentTool 增强）

```ts
import { createAgentTool } from "../src/index.js";

createAgentTool({
  agent: sub,
  persistent: true,   // args.session 命名会话：跨调用携带协作历史（与主 Agent 上下文独立）
  background: true,   // args.background：委派立即返回 ticketId，传 {"wait": ticketId} 收取结论
});
```

- **workspace 共享**：默认共享主 run 的 workspace 给子 run；产出 = 委派期间的快照 diff；`files: false` 关闭
- **会话延续**（`persistent: true`）：协作历史记录产出文件清单，同名会话再次委派时随历史注入
- **后台执行**（`background: true`）：委派立即返回 ticketId，主 Agent 并行做别的真实任务，随后 wait 收取子任务结论

## 与 Team / Org / Foreign Agent 的关系

| 层 | workspace 行为 |
| --- | --- |
| `createAgentTool` 委派 | 默认共享主 run 的 workspace 给子 run；产出 = 委派期间的快照 diff；`files: false` 关闭 |
| Team | 输入文件落共享空间，成员输入附「收到的文件」清单；成员 run 继承 workspace |
| Org | 主管/下属共享同一空间；下属任务文本自动附当前可读文件清单；并行委派（fan-out）下多人写同一空间 |
| Foreign Agent | 远端用 `HttpWorkspace` 指向同一服务 |

workspace 的注入链路：`AgentConfig.workspace`（Agent 级默认）→ `RunOptions.workspace`（单次 run 覆盖，委派时由 agent-tool 传入）→ `RunContext.workspace`（工具/策略可读）。

## 边界说明

- workspace 是**文件空间**，不是数据库：适合产物文件、输入附件、评审报告；不适合高频结构化状态
- 外链下载尽力而为（失败不中断运行）；内网不可达环境建议主 Agent 侧先取回文件再入 run
- `serveWorkspace` 是零依赖参考实现，生产可换对象存储后端实现同一契约（write/read/list）
