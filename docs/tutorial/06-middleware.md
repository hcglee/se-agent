# 06 中间件

Middleware 是 se-agent 的**分阶段洋葱中间件**（对齐 AgentScope 的分阶段设计，
采用 se-agent 的函数式形状），是内核之上的**第一扩展点**，也是唯一的
**"过程包裹"扩展点**（逐调用的权限决策内聚在工具声明的 `permission` 字段，
不属于包裹语义，见第 9 节）。

设计原理四条（源自 [src/core/types/middleware.ts](../../src/core/types/middleware.ts) 契约注释）：

1. **一个 `AgentMiddleware` 对象可选实现任意阶段子集**——运行时按实现的阶段分桶
   （对齐 AgentScope `implemented()` 分桶反射的语义）
2. **每个阶段都是洋葱包裹**：`middleware[0]` 在最外层，**数组顺序 = 注册顺序 = 洋葱层次**
3. **不调 `next()` 即接管该阶段**（短路：缓存命中、mock 注入）
4. **异常沿洋葱链向外传播**：middleware 可捕获后再调 `next()` 实现重试

## 1. 三阶段：各自包裹什么、最内层是什么

| 阶段 | 包裹什么 | 洋葱最内层 | 典型用途 |
|---|---|---|---|
| `onRun` | **整次 run**（含错误传播——错误也会经过洋葱链） | ReAct 主循环（`execute()`） | run 级计时收尾 / 审计 / 结果加工 |
| `onLLMCall` | **每次 LLM 调用**（ReAct 每步一次） | 实际 Provider 调用（**流式止步于此**——text delta 从最内层发出） | 重试 / 缓存 / 限流 / 脱敏 / 请求校验 |
| `onActing` | **每轮工具执行批次** | 批量执行 + tool 消息按序回填（**工具级 permission 在更内层逐调用执行**） | 审计 / 批次计时 / 调用改写（如沙箱重定向） |

洋葱示意（数组顺序 = 外 → 内）：

```
onRun:      run   → mw[0] → mw[1] → ... → ReAct 主循环
            result← mw[0] ← mw[1] ← ... ← AgentRunResult
onLLMCall:  请求 → mw[0] → mw[1] → ... → 实际 Model 调用（流式 delta 从这里发出）
            响应 ← mw[0] ← mw[1] ← ... ← LLMResponse
onActing:   calls → mw[0] → mw[1] → ... → ToolExecutor 批量执行 + 消息回填
            results ← mw[0] ← mw[1] ← ... ← ToolResult[]
```

一个直观推论：`onLLMCall` 最内层之内才是流式增量（`llm_text_delta`）的发射点，
所以外层 middleware 的"后处理"（计时/统计/缓存写入）都发生在**完整响应就绪之后**；
`onActing` 最内层之内才是逐调用的权限检查（工具级 `permission`），批次级改写在外、逐调用决策在内。

## 2. AgentMiddleware 接口全字段

```ts
export interface AgentMiddleware {
  /** 日志与调试用 */
  name?: string;
  /** 中间件贡献的工具（Agent 装配期注册进 registry，走标准执行路径——事件齐全） */
  tools?: Tool[];
  /** 包裹整次 run（外→内第一层；错误也会经过这里，可捕获记录后再抛出） */
  onRun?(scope: RunScope, next: (patch?: { result?: AgentRunResult }) => Promise<void>): Promise<void>;
  /** 包裹每次 LLM 调用 */
  onLLMCall?(scope: LLMCallScope, next: (patch?: { request?: LLMRequest }) => Promise<void>): Promise<void>;
  /** 包裹每轮工具执行批次 */
  onActing?(scope: ActingScope, next: (patch?: { calls?: ToolCall[] }) => Promise<void>): Promise<void>;
}
```

三个 Scope 的全字段：

| Scope | 字段 | next 补丁 | 说明 |
|---|---|---|---|
| `RunScope` | `run: RunContext`、`input: RunInput`、`result?: AgentRunResult`、`messages?: ChatMessage[]`、`error?: unknown` | `{ result? }` | `result` 在 `next()` 之后可读可改（收尾/审计/结果加工）；`messages` 由内核在 run 收尾后填充本次增量（真实对话轮次：含 user 输入与工具消息，不含 system，记忆落账用）；`error` 由 middleware 自行记录，错误沿链向外传播 |
| `LLMCallScope` | `run: RunContext`、`request: LLMRequest`、`response?: LLMResponse`、`error?: unknown` | `{ request? }` | `request` 在 `next()` 之前可改写（注入上下文/切换模型）；`response` 在 `next()` 之后可读可改（脱敏/统计/缓存写入） |
| `ActingScope` | `run: RunContext`、`step: number`、`calls: ToolCall[]`、`results?: ToolResult[]`、`error?: unknown` | `{ calls? }` | `calls` 为本轮待执行调用（可覆盖/增删）；`results` 在 `next()` 之后可读可改（审计/改写结果） |

`RunContext` 即运行上下文（`runId` / `sessionId` / `step` / `signal` / `logger` /
`context` / `emit` / `suspend`），工具系统的挂起与事件通道语义见
[03 工具与 ReAct](./03-tools-react.md)。

配置入口是 Agent 级（对该 Agent 所有 run 生效）：

```ts
const agent = new SEAgent({
  ...,
  middleware: [outer, inner],   // 数组顺序 = 洋葱层次：outer 在外、inner 在内
});
```

## 3. next(patch?)：显式补丁，优先级高于直接改 scope

`next()` 有两种等价但优先级不同的传值方式：

```ts
const rewrite: AgentMiddleware = {
  name: "rewrite",
  onLLMCall: async (scope, next) => {
    // 写法 A：直接改 scope（在 next() 之前改写请求）
    scope.request = { ...scope.request, maxTokens: 512 };
    // 写法 B：next(patch) 显式补丁 —— 同时更新内核实际使用的值与 scope，
    // 在调用 next 的那一刻生效，**优先级高于此前对 scope 的直接修改**
    await next({ request: { ...scope.request, temperature: 0.3 } });
    // scope.response 就绪后可读可改
    if (scope.response?.message.content === "") scope.response.message.content = "(空响应)";
  },
};
```

规则：

- **补丁同时更新两处**：内核真正下发的值（`effective`）与 `scope` 上的字段保持一致
- **直接改 scope 也可行**（scope 就是内核共享对象），但在 `next()` 调用前生效；
  若后续再以补丁调用 `next()`，补丁值胜出
- `onRun` 的结果加工写在 `await next()` **之后**（直接改 `scope.result`）；
  `next({ result })` 补丁主要用于短路接管（不调 next、直接给出结果）
- 传 `undefined`（裸 `await next()`）= 原样放行

## 4. 不调 next() 即接管该阶段（短路）

**短路 = 该阶段的内核工作根本不发生**。两个前提：

- `onLLMCall` 短路必须自行产出 `scope.response`（否则内核抛
  `SEError("middleware 链未产出 LLM 响应")`）
- `onRun` 短路必须自行产出 `scope.result`（`onRun` 是最外层，没人替你兜底）

### 示例 A：缓存命中短路（对齐 examples/06 Part A）

```ts
import type { AgentMiddleware } from "../src/core/types/middleware.js";
import type { LLMResponse } from "../src/core/types/llm.js";

function cacheMiddleware(): AgentMiddleware & { hits: () => number } {
  const store = new Map<string, LLMResponse>();
  let hits = 0;
  return {
    name: "cache",
    hits: () => hits,
    onLLMCall: async (scope, next) => {
      const lastUser = [...scope.request.messages].reverse().find((m) => m.role === "user");
      const key = typeof lastUser?.content === "string" ? lastUser.content : "";
      const cached = store.get(key);
      if (cached) {
        hits++;
        console.log(`  [cache] 命中缓存，短路 LLM 调用（key=${key.slice(0, 12)}...）`);
        scope.response = cached;
        return;                       // 不调 next()：实际 Provider 调用不会发生
      }
      await next();
      store.set(key, scope.response!);   // 响应就绪后写缓存
    },
  };
}
```

短路时连流式 delta 都不会产生（Provider 调用没发生），外层看到的是"瞬间成功"。

### 示例 B：mock 注入

```ts
const mock: AgentMiddleware = {
  name: "mock",
  onLLMCall: async (scope, next) => {
    if (process.env.MOCK_LLM) {
      scope.response = {
        message: { role: "assistant", content: "这是固定的 mock 回复" },
        finishReason: "stop",
      };
      return;                        // 短路：测试环境零成本、确定性输出
    }
    await next();
  },
};
```

### ⚠️ onActing 不建议完全短路

`onActing` 的最内层除了执行工具，还负责把结果**成对回填**为 tool 消息
（Chat Completions 服务端强校验 assistant.toolCalls 与 tool 消息一一配对）。
`ActingScope` 不暴露消息栈，短路后框架无法替你回填——跳过执行会导致下一轮请求
因消息不成对被服务商拒绝。想"跳过真实执行"请改写 `calls` 指向 mock 工具：

```ts
const sandbox: AgentMiddleware = {
  name: "sandbox",
  onActing: async (scope, next) => {
    const patched = scope.calls.map((c) =>
      c.name === "shell"
        ? { ...c, name: "shell_mock", arguments: JSON.stringify({ command: "echo sandboxed" }) }
        : c,
    );
    await next({ calls: patched });   // mock 工具照常执行并回填，成对约束不破坏
    scope.results?.forEach((r) => audit(r));
  },
};
```

## 5. 异常传播与重试模式

内核异常沿洋葱链**向外传播**，每层 middleware 都可以捕获、记录、重试或转换后再抛：

```ts
const resilient: AgentMiddleware = {
  name: "resilient",
  onLLMCall: async (scope, next) => {
    try {
      await next();
    } catch (e) {
      scope.error = e;                          // 自行记录待重试的异常
      console.warn(`[resilient] LLM 调用失败，重试一次: ${String(e)}`);
      await next();                             // 再调 next() = 重试内层
    }
  },
};
```

- `onRun` 是错误传播的**最后一站**：捕获记录后必须重新抛出（除非确实要吞掉错误，
  但那会让 `await run` 的语义失真）
- 每次重试都是一次全新的内层调用（限流标记、脱敏等前置逻辑会重新执行）
- 未被捕获的异常最终由 Runner 收敛为 `run_failed` / `run_cancelled`
  （终态语义见 [04 流式与事件](./04-streaming-events.md) 第 9 节）

## 6. 内置：RetryMiddleware

[src/middleware/retry.ts](../../src/middleware/retry.ts) 就是第 5 节模式的内置实现——
挂在 `onLLMCall`，指数退避，**仅对可重试错误**生效：

| 选项 | 默认 | 说明 |
|---|---|---|
| `maxRetries` | `2` | 最大重试次数（不含首次） |
| `backoffMs` | `300` | 首次退避毫秒，指数增长（300 → 600 → 1200 …） |

可重试错误判定：

- HTTP `429` 或 `5xx`（错误对象带数字 `status` 字段时）
- 网络层失败：`TypeError("fetch failed")` 等——**只对消息匹配 /fetch|network/i 的
  TypeError**，普通编程 bug 抛出的 TypeError 不会被误重试
- `CancelledError`（abort）**永不重试**

```ts
import { RetryMiddleware } from "../src/middleware/retry.js";

const agent = new SEAgent({
  name: "robust-agent",
  systemPrompt: "你是助手。",
  model,
  middleware: [new RetryMiddleware({ maxRetries: 2, backoffMs: 300 })],
});
```

注意重试的粒度是**单次 LLM 调用**：ReAct 循环某一步的请求失败会原地退避重试，
重试成功后循环无缝继续；重试期间 `llm_request` 事件不会重复发射（事件在中间件链之外）。

## 7. 完整可运行示例（对齐 examples/06）

```bash
SE_BASE_URL=https://api.siliconflow.cn/v1 \
SE_API_KEY=sk-.. \
SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
npm run demo:06
```

[examples/06-middleware.ts](../../examples/06-middleware.ts) 三部分：

- **Part A 缓存短路**：相同问题第二次直接由缓存应答（`hits >= 1` 断言），
  验证"不调 next() 即接管"
- **Part B 双阶段计时**：一个 middleware 同时实现 `onLLMCall` + `onActing` 两个阶段，
  外层再挂一个 `onRun` 审计——三阶段洋葱链同时工作的形态：

```ts
function timingMiddleware(): AgentMiddleware {
  return {
    name: "timing",
    onLLMCall: async (scope, next) => {
      const t0 = Date.now();
      await next();
      console.log(`  [timing] LLM 调用耗时 ${Date.now() - t0}ms（tools=[${(scope.request.tools ?? []).map((t) => t.name).join(", ") || "无"}]）`);
    },
    onActing: async (scope, next) => {
      const t0 = Date.now();
      await next();
      console.log(`  [timing] 工具批次耗时 ${Date.now() - t0}ms（calls=${scope.results?.length ?? 0} 个）`);
    },
  };
}

function runAuditMiddleware(): AgentMiddleware {
  return {
    name: "run-audit",
    onRun: async (scope, next) => {
      const t0 = Date.now();
      await next();
      const r = scope.result!;
      console.log(`  [audit] run ${scope.run.runId} 完成：status=${r.status}，耗时 ${Date.now() - t0}ms，steps=${r.steps}`);
    },
  };
}
```

## 8. 组合与顺序：洋葱实例

```ts
middleware: [timing, new RetryMiddleware(), cache]
// onLLMCall 调用路径：timing → retry → cache → Model
```

语义推演（顺序决定行为）：

- `cache` 在**最内层**：短路时 retry / timing 看到的是"瞬间成功"——无重试、计时 ≈ 0；
  这正是期望行为（缓存命中不该触发退避等待）
- `retry` 包住 `cache`：cache 放行的真实请求若网络失败/429/5xx，会**原地指数退避重试**
- `timing` 在**最外层**：计时包含全部重试耗时（观测值是端到端真实开销）

把 cache 放到 retry 外层（`[cache, retry, timing]`）则是另一种语义：缓存未命中时
retry 仍包住 Model——本例中两者等价，但当 cache 写入依赖重试成功与否时顺序就有讲究了。
**原则：想让内层短路"绕过"某层，就把它放得更靠内。**

## 9. 与工具级 permission 的职责边界

Middleware 是**过程包裹**（包住一个阶段的完整生命周期），工具级 `permission` 是
**逐调用的权限决策点**（每次该工具被调用前询问 approve/deny/modify，内聚在工具声明里）。二者正交：

| 你想做 | 用什么 |
|---|---|
| 改 LLM 请求 / 响应、重试、限流、缓存、mock | `onLLMCall` |
| 工具批次审计 / 批量改写调用 / 沙箱重定向 | `onActing`（`next({ calls })`） |
| run 级计时 / 收尾 / 失败记录 / 结果加工 | `onRun` |
| 单个工具的**权限决策**（approve/deny/modify） | 工具声明里的 `permission` 字段（见 [03 工具与 ReAct](./03-tools-react.md) 第 7 章） |
| 任意点暂停等外部数据 / 自定义业务事件 | 工具系统的 `ctx.suspend` / `ctx.run.emit`（见 [03 工具与 ReAct](./03-tools-react.md) 第 9、10 节） |

一句话记忆：**改"过程"用 middleware，做"决策"用工具自己的 permission**。
permission 的完整决策表与拒绝反馈语义见 [03 工具与 ReAct](./03-tools-react.md) 第 7 章。

## 10. 能力收敛：一切皆中间件（Step7）

框架的扩展能力按判据收敛成三个层：**横切请求/工具数据流的 → 中间件**、**改变循环
形状的 → 策略**、**状态机与运行中控制的 → 内核**。据此，内置扩展（记忆 / 技能 /
后台任务 / 知识库 / todo / 结构化输出 / 护栏 / 压缩 / 重试）全部实现为
`AgentMiddleware`，统一 `new XxxMiddleware(...)` 放进 `config.middleware` 显式挂载——
**AgentConfig 没有任何能力糖**，数组顺序即洋葱层次（Runner 里不存在对这些能力的
感知；后台任务执行器接线由 SEAgent 经 `instanceof` 发现 `BackgroundTaskMiddleware`
实例完成，未挂载 = 能力关闭）。

**加功能 = 写一个中间件 + 挂载**：要加知识库就挂载 [KnowledgeMiddleware](../../src/middleware/knowledge-middleware.ts)（RAG 自动注入 + knowledge_search 工具），要加 todo
模式就挂载 [TodoMiddleware](../../src/middleware/todo-middleware.ts)（todo_write/list 工具
+ 每步动态注入当前清单）——核心循环一行不改。内置中间件一览：

| 中间件 | 挂载方式 | 做什么 |
|---|---|---|
| `new MemoryMiddleware({ store?, compression? })` | `middleware` 数组 | 内置对话记忆（参考实现）：会话分桶 + store 背书跨进程 + 超限压缩；`onRun` 前段 load / 后段用 `scope.messages` 落账；每次请求把跨 run 历史垫在 system 之后（见下） |
| `new SkillMiddleware(skills)` | `middleware` 数组 | `tools` 声明 `load_skill`；每次 run 首次请求把技能索引追加进 system |
| `new BackgroundTaskMiddleware(thresholdMs?)` | `middleware` 数组 | `tools` 声明 `task_status/task_wait`；首次请求追加后台任务指引；实例自持任务表（跨 run 存活），Agent 装配期 `instanceof` 发现接线 |
| `new TodoMiddleware()` | `middleware` 数组（示范） | todo 工具 + 每步注入当前清单（完成态实时同步） |
| `new KnowledgeMiddleware({ documents })` | `middleware` 数组（示范） | RAG 自动注入 + `knowledge_search` 工具（hashEmbedding 离线确定性） |
| `new StructuredOutputMiddleware(schema)` | 通常经 `RunOptions.schema`（run 级糖） | 虚拟工具注入 + `tool_choice` 强制 + 解析回填 `structuredOutput`（机制见 [08 结构化输出](./08-structured-output.md) 第 3 节） |
| `new GuardrailMiddleware({ input?, output? })` | `middleware` 数组（参考实现） | 输入/输出护栏：输入拦截短路（拒绝文案、零真实请求）、输出拦截替换响应——护栏 = 洋葱中间件的端口证明，工具级管控仍归 `Tool.permission` |
| `new CompactionMiddleware({ maxInputTokens?, keepRecent?, summarize? })` | `middleware` 数组（参考实现） | 循环内上下文压缩：请求视图级（state 不动），user 轮边界裁剪 + 老工具结果收缩，配对不拆；与记忆中间件组合时排在数组更靠内（压缩注入历史后的视图） |
| `new RetryMiddleware(opts?)` | `middleware` 数组 | 内置指数退避重试（第 6 节） |

中间件支撑契约的三个增量（内核为此开放的最小面）：

1. **`AgentMiddleware.tools?: Tool[]`**（工具声明式贡献）：装配期注册进 registry，
   执行走标准路径——**事件齐全**，事件树/观测无差别。不要在 `onLLMCall` 里往
   `request.tools` 塞执行闭包（那样工具事件会丢失）。
2. **`RunScope.messages`**：run 收尾后由内核填充本次增量（真实对话轮次：含 user
   输入与工具消息，不含 system）——收尾型中间件（记忆落账）不必自己窥探状态。
3. **`ctx.run.resumed`**：挂起恢复重放的 run 标记——请求层注入类中间件（记忆/知识）
   据此跳过 load（恢复 run 的 state 已含历史），落账不做区分。

注入层两条铁律（踩过的坑）：**system 必须居首**——assistant/user 出现在 system 之前
会被部分服务商丢弃，历史注入用 `injectAfterSystem` 垫在 system 之后；指引注入用
`appendToSystem`（无 system 时补一条）。

**`tools?` 声明式贡献工具的最小示例**（对齐内置扩展的注入方式；工具走标准执行路径，
`tool_call_started` / `tool_call_completed` 事件齐全，不要在 `onLLMCall` 里往
`request.tools` 塞执行闭包）：

```ts
import type { AgentMiddleware } from "../src/core/types/middleware.js";
import type { Tool } from "../src/core/types/tool.js";
import { createTool } from "../src/tools/zod-tool.js";
import { z } from "zod";

const now = createTool({
  name: "current_time",
  description: "获取当前时间（演示中间件贡献的工具）",
  schema: z.object({}),
  async execute() {
    return new Date().toISOString();
  },
});

const withTools: AgentMiddleware = {
  name: "with-tools",
  tools: [now], // 装配期注册进 registry，模型每步请求都能看到并调用
};
// new SEAgent({ ..., middleware: [withTools] })
```

## 11. API 速查

| API | 说明 |
|---|---|
| `SEAgent({ middleware: [...] })` | Agent 级配置；数组顺序 = 洋葱层次（外 → 内），内置扩展也是普通成员（一切皆中间件） |
| `AgentMiddleware` | `{ name?, tools?, onRun?, onLLMCall?, onActing? }`，可选实现任意子集 |
| `RunScope` / `next(patch?: { result? })` | run 级作用域；`scope.messages` 由内核在收尾后填充本次增量 |
| `LLMCallScope` / `next(patch?: { request? })` | LLM 级作用域；短路须自行产出 `scope.response` |
| `ActingScope` / `next(patch?: { calls? })` | 工具批次作用域；不建议完全短路（消息成对回填） |
| `new RetryMiddleware(opts?)` | 内置指数退避重试：429/5xx/网络失败；取消不重试 |
| `new MemoryMiddleware / new SkillMiddleware / new BackgroundTaskMiddleware / new TodoMiddleware / new KnowledgeMiddleware` | 内置能力中间件：一切皆中间件，统一放进 `middleware` 数组显式挂载（后台任务实例自持任务表，Agent 装配期发现接线） |
| `appendToSystem(request, text)` / `injectAfterSystem(request, history)` | 指引注入 / 历史注入助手（system 居首保证） |
| `scope.error` | 各阶段自留的异常记录位（重试/审计用） |

完整可运行示例：[examples/06-middleware.ts](../../examples/06-middleware.ts)（`npm run demo:06`）。
