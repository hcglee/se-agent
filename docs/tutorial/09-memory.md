# 09 记忆

`agent.run()` 是一次性的：消息栈随 run 结束即弃，下一轮 run 模型不记得上一轮说过什么。
**Memory** 是 se-agent 的记忆扩展点——把一个 `Memory` 实现交给
[MemoryMiddleware](../../src/middleware/memory-middleware.ts)、放进 `middleware`
数组，框架就会在每次 run 开始前调 `load()` 注入历史/检索上下文、run 结束后调 `append()`
存下本次对话增量（实现归中间件，Runner 不感知 memory）。框架提供两个内置实现——
**BufferMemory**（对话记忆）与 **VectorMemory**（知识记忆）——与一个组合器
（**composeMemories**），全部建立在 [Memory 接口](../../src/core/types/memory.ts)之上。
**两者都是演示级参考实现**：薄内核哲学下，记忆的真实存储归外部成熟组件（Redis / pgvector /
Mem0 / Zep 等），经 Memory 端口接入（见第 8 节）。

## 1. Memory 接口：框架如何接线

```ts
export interface Memory {
  /** run 开始时调用：返回要注入 prompt 的历史/检索上下文 */
  load(ctx: RunContext): Promise<ChatMessage[]>;
  /** run 结束时调用：Runner 传本次 run 新增的消息增量 */
  append(ctx: RunContext, messages: ChatMessage[]): Promise<void>;
  clear(ctx: RunContext): Promise<void>;
}
```

接线在 [MemoryMiddleware](../../src/middleware/memory-middleware.ts)——记忆的唯一
接入方式（与护栏 / 循环内压缩等能力一致，`new MemoryMiddleware(memory)` 放进
`middleware` 数组；实现归中间件，Runner 不感知 memory），三个时机：

- **`load(ctx)`**：run 开始时调用（`onRun` 前段，先于策略循环）。返回的 `ChatMessage[]`
  在**请求层**注入：每次 LLM 请求都把历史垫在 system 之后、本轮 user 输入之前——
  `[system, ...history, user]`。注入只改请求视图，`state.messages`（消息栈）只含本次 run
  的对话——持久化快照与策略视图不受影响。多模态之外的注入上下文（摘要、知识检索结果）
  都以带标记的 user 消息进入这个位置，模型把它当参考资料读；
- **`append(ctx, increment)`**：run 结束后调用。`increment` 是本次 run **真实新增的
  对话轮次**（user 输入、assistant 响应、tool 消息），不含 system——`load` 注入的历史
  从不进消息栈，所以记忆里存的永远是"聊过什么"，不会把注入内容重复入库；
- **恢复重放跳过 load**：`agent.resumeRun` 恢复的 run（`ctx.resumed === true`）消息栈
  已含历史，不再注入（落账 `append` 照常）；
- append 失败只 `warn` 不阻断本次 run（记忆是增强不是正确性）。

## 2. BufferMemory：对话记忆

[BufferMemory](../../src/memory/buffer-memory.ts) 在内存里维护**按会话分桶**的对话缓冲：
同一 `sessionId` 连续 `run()` 天然连续对话；**不同 sessionId 严格隔离**（同一 Agent 实例
服务多个会话是 team/org/super-agent 组合层的常态，跨会话零串扰）。配置 `store` 后桶内以
落盘历史为准（跨进程记忆），语义不变。

```ts
import { BufferMemory, SEAgent } from "../src/index.js";
import { MemoryMiddleware } from "../src/middleware/memory-middleware.js";

const agent = new SEAgent({
  name: "assistant",
  systemPrompt: "你是一个贴心的助手。",
  model,
  middleware: [new MemoryMiddleware(new BufferMemory())],
});

await agent.run("请记住：我的工号是 E2048。", { sessionId: "s1" });
const r = await agent.run("我的工号是多少？", { sessionId: "s1" });
r.output; // → "您的工号是 E2048……"（第一轮事实经 load 注入）
```

**多会话隔离**：同一个 Agent（同一个 memory 实例）服务多个会话是 team / org /
super-agent 组合层的常态——历史按 `sessionId` 分桶，跨会话零串扰：

```ts
// 同一个 agent 实例、两个会话，各自记各自的事实：
await agent.run("请记住：我的工号是 E2048。", { sessionId: "alice" });
await agent.run("请记住：我的工号是 B7701。", { sessionId: "bob" });

const ra = await agent.run("我的工号是多少？", { sessionId: "alice" });
ra.output; // → "E2048……"（只注入 alice 桶的历史，bob 的 B7701 不会串进来）
```

**SessionStore 背书（跨进程记忆）**：传 `store` 后，历史随 `append` 落盘、`load` 时从
store 恢复——进程重启后用同一 store 新建 Agent，会话记忆无缝续上。与挂起恢复共用
[JsonFileStore](../../src/persistence/json-file-store.ts)（`PersistedSession.messages`
就是为它准备的字段），也兼容任何自定义 `SessionStore`：

```ts
import { JsonFileStore } from "../src/index.js";

const memory = new BufferMemory({ store: new JsonFileStore(".se-sessions") });
```

注意两条落盘通道互不干扰：挂起快照存的是**单次 run 的完整消息栈**（恢复重放用），
BufferMemory 存的是**跨 run 的会话历史**（下一轮 load 注入用）。

`memory.clear(ctx)` 清空缓冲并删除 store 中该会话的历史（需要自备 `RunContext`，
工具内可直接用 `ctx.run` 链路；外部直调见示例 09 的 `fakeRunCtx`）。

## 3. 记忆压缩：超限触发、配对不拆散、可选摘要

长会话历史无限增长，既撑爆上下文窗口又稀释重点。BufferMemory 内置压缩
（吸收 AgentScope `CompressionConfig` 思路）：

```ts
const memory = new BufferMemory({
  compression: {
    maxMessages: 40,   // 触发阈值：load 时历史超过 40 条则压缩（默认 40）
    keepRecent: 4,     // 压缩后保留最近 4 条原始消息（默认 4）
    model,             // 摘要模型：strategy 为 summarize 时使用
    strategy: "summarize", // 显式策略（缺省：配了 model 为 summarize，否则 truncate）
  },
});
```

**注意：压缩兜底默认开启**——不配置 `compression` 也会在 40 条触发 `truncate` 截断
（旧上下文被移除，配 store 时还会落盘覆盖）。要完全关闭：`strategy: "none"`
（历史无限增长，长会话上下文上限由应用负责）。三个关键行为：

1. **触发时机**：`load` 时惰性检查（`append` 后超限不立刻压缩，下一轮 run 开始时统一压）；
2. **配对不拆散**：切割点落在 tool 消息上时自动左移，把 tool 结果与其
   `assistant(toolCalls)` 一起留在保留区——压缩后的消息栈永远满足 Chat Completions
   的严格成对约束（这是 [03 章](./03-tools-react.md)反复强调的硬约束，压缩不能破坏它）；
3. **摘要注入**：`strategy: "summarize"` 时把被压缩的旧消息交给 `model` 产出结构化摘要
   （保留个人事实/数字/未完成事项），以 `[早前对话摘要]` 标记消息插入历史开头；
   `strategy: "truncate"` 则超限旧消息直接丢弃。**摘要失败自动降级为截断**，不阻断本次 run。

**压缩是可观测的**：每次压缩发一条 `MemoryCompactedEvent` 类型化事件，消费侧
`instanceof` 判别、字段强类型（事件流与 EventBus 都能收到）：

```ts
for await (const ev of run) {
  if (ev instanceof MemoryCompactedEvent) {
    ui.showTip(`较早对话已压缩（${ev.removed} 条，${ev.summarized ? "已生成摘要" : "直接截断"}）`);
    // ev.before / ev.after / ev.removed / ev.summarized
  }
}
```

UI 据此提示"较早对话已压缩"，避免"界面看得见、模型看不见"的静默落差——桌面端长会话
建议必接这个事件。

示例 09 的离线断言演示了完整过程（10 条合成历史 → 压缩成 4 条）：

```ts
const memory = new BufferMemory({
  compression: { maxMessages: 6, keepRecent: 2, model: fakeSummaryModel },
});
await memory.append(ctx, syntheticHistory());   // 10 条，含两段完整工具调用对
const compressed = await memory.load(ctx);      // → 4 条
// [0] [早前对话摘要]…（含 E2048 等旧事实）
// [1] assistant(toolCalls: 查订单 B200)  ← 初始切割点本来落在 tool 结果上，左移后
// [2] tool: 订单 B200 配送中                从 assistant 开始，配对完整
// [3] assistant: 订单 B200 配送中。
```

**压缩策略是端口（`MemoryCompressor`）**：摘要 / 截断只是内置参考实现
（[compressors.ts](../../src/memory/compressors.ts)），应用可整体替换任意策略——滚动窗口、
检索重建上下文、按 token 预算裁剪……：

```ts
import type { MemoryCompressor } from "../src/index.js";

// 例：只保留最近 10 条（真实场景可以是向量检索重建、按 token 预算裁剪等）
const rolling: MemoryCompressor = {
  compress(messages) {
    return { messages: messages.slice(-10), summarized: false };
  },
};

const memory = new BufferMemory({
  compression: { maxMessages: 40, compressor: rolling }, // 配置后优先于 strategy/model/keepRecent
});
```

**接口契约（逐方法逐参数）**：

| 成员 | 含义 |
|---|---|
| `compress(messages, ctx)` | 唯一方法：历史超过 `maxMessages` 阈值时由 Memory 调用（`load` 时惰性检查，每次至多一次），同步返回或 `Promise` 均可 |
| `messages` 参数 | 当前会话的**全部对话历史**（时间序）——压缩前输入，实现从中决定保留什么 |
| `ctx` 参数 | `RunContext`：`sessionId`（按会话定制策略）、`logger`（内部日志 / 降级告警）、`emit`（需要时发自定义事件进事件流） |
| 返回 `messages` | 压缩后的**新数组**，将成为注入 prompt 的新历史；返回入参原数组 = 本次无可压缩（不发事件、不落盘） |
| 返回 `summarized?` | 是否产生了摘要：透传给 `MemoryCompactedEvent.summarized`，UI 据此区分"已生成摘要"与"直接截断" |

实现责任归实现方：`tool_call/tool_result` 配对不拆散由实现自行保证（内置实现已处理）；
压缩失败的兜底策略也由实现决定（内置 SummarizeCompressor 摘要失败自动降级为截断，不阻断 run）。
`strategy: "none"` 优先级最高——完全关闭压缩，compressor 不生效。

## 4. VectorMemory：知识注入 RAG

对话记忆管"聊过什么"，知识记忆管"库有什么"。
[VectorMemory](../../src/memory/vector/vector-memory.ts) 在 run 开始时按用户输入检索
知识库，把命中资料注入 prompt：

```ts
import { InMemoryVectorStore, SEAgent, VectorMemory, hashEmbedding } from "../src/index.js";

const vectorStore = new InMemoryVectorStore();
const embed = (text: string) => hashEmbedding(text); // 同一知识库共用同一 embed（同一向量空间）

const vectorMemory = new VectorMemory({ store: vectorStore, embed, topK: 3, minScore: 0.1 });
await vectorMemory.add([
  { text: "差旅报销制度：员工单次差旅报销上限为 8000 元，需在出差结束后 15 天内提交。" },
  { text: "产品 SkyEye 的标准保修期为 24 个月，保修期内免费上门维修。" },
  // meta 可选，检索命中时原样带回
]);

const agent = new SEAgent({ /* ... */ middleware: [new MemoryMiddleware(vectorMemory)] });
// run 开始时 load(ctx)：用 ctx.input 的向量查 topK 条、过滤低于 minScore 的命中，
// 注入一条 [知识库检索] 标记消息（system 之后、user 输入之前）
```

要点：

- **知识库显式填充**：`add()` 手动入库，对话增量**不**自动进向量库（对话语义归
  BufferMemory 管）；
- **embedding 可替换**：默认 [hashEmbedding](../../src/memory/vector/embedding.ts)
  离线确定性、零成本可复现（ASCII 词 + CJK 单字/二元组分词，FNV-1a 哈希落桶，L2 归一化），
  质量是演示级。真实 RAG 换 embedding 服务——把自定义 `embed` 函数传给 VectorMemory 与
  knowledge_search 工具（三处必须同一函数：写入、注入、检索），向量库也是同理；
- **存储可替换**：默认 [InMemoryVectorStore](../../src/memory/vector/in-memory-store.ts)
  （手写余弦相似度暴力检索，千级条目内够用）；更大规模实现 `VectorStore` 接口接入任意
  向量库，`snapshot()` / `restore()` 是持久化钩子。

## 5. knowledge_search 工具：模型主动检索

第 4 节的注入是**自动 RAG**——每轮固定检索一次。第二条路径是把检索做成**工具**，
模型按需调用（ReAct 循环内可多轮检索、自主改写查询词）：

```ts
import { createKnowledgeSearchTool, SEAgent } from "../src/index.js";

// 与 VectorMemory 传同一 store + embed → 共享同一知识库与向量空间
const searchTool = createKnowledgeSearchTool({ store: vectorStore, embed, topK: 2 });

const agent = new SEAgent({ /* ... */ tools: [searchTool], middleware: [new MemoryMiddleware(vectorMemory)] });
```

`knowledge_search(query, k?)` 返回编号列表（每行带相关度），无命中时返回
"知识库中没有相关资料"。两条路径互补：**注入**保证"该知道的总在上下文里"，
**工具**保证"需要更多时模型自己会查"。

## 6. composeMemories：多记忆组合

Agent 只需要一条记忆接线，多路记忆用 [composeMemories](../../src/memory/compose.ts)
在接口层组合：`load` 结果按序拼接，`append` / `clear` 广播给全部成员：

```ts
import { composeMemories, SEAgent } from "../src/index.js";
import { MemoryMiddleware } from "../src/middleware/memory-middleware.js";

const agent = new SEAgent({
  name: "memory-demo",
  // ...
  tools: [searchTool],
  middleware: [new MemoryMiddleware(composeMemories(bufferMemory, vectorMemory))],
});
```

示例 09 的真机断言验证了组合效果：第一轮让 Agent 记住工号 E2048（进 BufferMemory），
第二轮问"我的工号是多少？另外公司差旅报销上限是多少元？"——回答**同时**引用了
对话记忆（E2048）与知识库事实（8000 元），两路记忆在同一次 run 里共同生效。

## 7. 完整可运行示例（对齐 examples/09）

```bash
SE_BASE_URL=https://api.siliconflow.cn/v1 \
SE_API_KEY=sk-.. \
SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
npm run demo:09
```

[examples/09-memory.ts](../../examples/09-memory.ts) 的两个场景（离线场景含三个断言点）：

1. **离线（确定性，不调用真实模型）**：压缩两条路径（摘要 / 截断，含配对不拆散断言）、
   余弦检索排序、knowledge_search 直调；
2. **真机**：composeMemories 组合两路记忆，第二轮同时引用第一轮事实与知识库事实
   （7B 模型输出有随机性，示例内置 3 次重试）。

环境变量与运行方式同[快速上手](./01-quick-start.md)第 3 节。

## 8. 外部记忆组件：端口模式（userId 寻址）

薄内核哲学：**框架不做记忆实现，只定义端口**。生产级记忆 = 外部成熟组件实现 `Memory`
三钩子（load/append/clear），经 [MemoryMiddleware](../../src/middleware/memory-middleware.ts)
`new MemoryMiddleware(memory)` 放进 `middleware` 数组接入，内核零改动。组件寻址用
`ctx` 上的规范作用域键：

| 键 | 来源 | 语义 |
|---|---|---|
| `ctx.userId` | `RunOptions.userId` | 用户级：`user:${userId}`——跨会话共享的用户记忆（画像/偏好） |
| `ctx.sessionId` | 每次 run 的会话 | 会话级：`session:${sessionId}`；未设 userId 时的回退 |

约定：**组件按 `ctx.userId ?? ctx.sessionId` 取键**。KV 形状组件（Redis / Mem0 同构模式）：

```ts
import type { Memory, RunContext } from "../src/index.js";

/** 最小 KV 客户端形状（ioredis / Mem0 等同构；换客户端即换后端） */
interface KVClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

function createKVMemory(kv: KVClient): Memory {
  const keyOf = (ctx: RunContext) => (ctx.userId ? `user:${ctx.userId}` : `session:${ctx.sessionId}`);
  return {
    async load: (ctx) => JSON.parse(await kv.get(keyOf(ctx)) ?? "[]"),
    async append: async (ctx, msgs) => {
      const key = keyOf(ctx);
      await kv.set(key, JSON.stringify([...JSON.parse(await kv.get(key) ?? "[]"), ...msgs]));
    },
    async clear: (ctx) => kv.delete(keyOf(ctx)),
  };
}
// agent.run("...", { userId: "u1", sessionId: "s1" }) —— 换 KV 客户端即换后端，其余零改动
```

完整可运行示例：`npm run demo:14` 场景 4（userId 跨会话共享 / 异 userId 隔离断言）与
场景 5（外部记忆 × [循环内压缩](./06-middleware.md) 组合）。

## 9. 选型建议

| 场景 | 做法 |
|---|---|
| 多轮对话要记住上下文 | `BufferMemory`（默认够用） |
| 会话要跨进程存活 | `BufferMemory({ store })`，与挂起恢复共用一份 JsonFileStore |
| 会话很长、上下文吃紧 | `compression`：小阈值 + 摘要模型效果最好（如 `maxMessages: 30, keepRecent: 6`） |
| 固定知识库问答 / 制度查询 | `VectorMemory`（自动注入）或 `createKnowledgeSearchTool`（模型主动查），常两者都上 |
| 生产级存储 / 跨会话用户记忆 | 外部组件实现 `Memory` 端口接入（第 8 节；内置 Buffer/Vector 仅为参考实现） |
| 真实生产 RAG | 自定义 `embed`（embedding 服务）+ 自定义 `VectorStore`（向量数据库），写入与检索两处共用同一 embed |
| 既聊事实又聊知识 | `composeMemories(buffer, vector)` |

调参直觉：`topK` 别贪多（注入条目越多，噪音与 token 越多，3 是常见起点）；hash embedding
下 `minScore` 0.1 过滤明显无关命中即可，换真实 embedding 后按分数量级重调（一般 0.5+）。

## 10. API 速查

| API | 说明 |
|---|---|
| `new BufferMemory({ store?, compression? })` | 对话记忆；`store` 背书跨进程，`compression` 控制压缩 |
| `CompressionConfig { maxMessages?, keepRecent?, model?, strategy? }` | 阈值（默认 40）/ 保留条数（默认 4）/ 摘要模型 / 策略 summarize-truncate-none（缺省：有 model 为 summarize，否则 truncate） |
| `new VectorMemory({ store?, embed?, topK?, minScore? })` | 知识注入 RAG；默认 InMemoryVectorStore + hashEmbedding |
| `vectorMemory.add(items)` | 显式填充知识库（`{ text, meta? }[]`，id 自动生成） |
| `composeMemories(...memories)` | 多记忆组合：load 拼接、append/clear 广播 |
| `createKnowledgeSearchTool({ store, embed?, topK?, minScore? })` | knowledge_search 工具（模型主动检索；与 VectorMemory 共享 store/embed 即共享知识库） |
| `new InMemoryVectorStore()` | 内存向量存储：`add` / `query` / `size` / `clear` / `snapshot` / `restore` |
| `hashEmbedding(text, dim?)` | 离线确定性 embedding（默认 256 维）；换真实服务时三处共用自定义 embed |
| `Memory` 接口 | 自定义记忆的唯一契约：`load` / `append` / `clear`（见 `src/core/types/memory.ts`） |
| `new MemoryMiddleware(memory)` | 记忆接入中间件（一切皆中间件）：放进 `middleware` 数组，load 注入 / append 落账 |

完整可运行示例：[examples/09-memory.ts](../../examples/09-memory.ts)（`npm run demo:09`）。
