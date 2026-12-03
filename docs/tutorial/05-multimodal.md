# 05 多模态

se-agent 的多模态核心类型是 `ContentPart`
（[src/core/types/content.ts](../../src/core/types/content.ts)）：它是 Chat Completions
协议的**原生表示**——输入侧按协议标准三类（text / image_url / input_audio）+ 自定义透传，
输出侧（assistant 返回 parts 数组）也用同一套类型**原样保留**。协议层只做原样序列化与
解析，不对任何 part 做语义解释。

`agent.run()` 的输入只有两种形态（`RunInput`）：

```ts
type RunInput = string | ContentPart[];
// 纯文本 → 直接传字符串；多模态 → 传 ContentPart 数组
```

## 1. 四类 ContentPart

### 1.1 text：文本部件

```ts
{ type: "text", text: "这张图片里是什么？请简述。" }
```

- 多模态数组里通常放第一条，作为指令/问题；也可以多条 text 混排
- 纯文本输入没必要用 parts——直接传字符串即可（二者发出的请求等价）

### 1.2 image_url：图片部件

```ts
{
  type: "image_url",
  image_url: {
    url: "https://example.com/cat.jpg",            // http(s) 链接
    // url: "data:image/png;base64,iVBORw0K...",   // 或 data URL（base64 内联）
    detail: "low",                                  // 可选："auto" | "low" | "high"
  },
}
```

- `url` 支持 **http(s) 链接**或 **data URL**（`data:<mime>;base64,xxx`）两种形态
- `detail` 透传给服务商，控制视觉 token 消耗：`low` 最省、`high` 最精细、`auto` 由服务商决定
- 需要模型具备视觉能力（VL / Omni 类模型，见第 4 节实战提醒）

### 1.3 input_audio：音频部件

```ts
{
  type: "input_audio",
  input_audio: {
    data: "<base64 编码的音频数据>",
    format: "wav",                                  // 仅 "wav" | "mp3"
  },
}
```

- 音频以 base64 内联传入，`format` 声明编码格式
- 需要服务商支持音频输入（如 Qwen-Omni 系列）；不支持的模型会直接报错

### 1.4 CustomPart：厂商扩展透传

```ts
{ type: "video_url", video_url: { url: "https://example.com/clip.mp4" } }  // 厂商扩展示例
{ type: "file", file_id: "file-abc123" }                                   // 任意形态均可
```

- 只要满足 `{ type: string, ...任意字段 }` 即为合法 part，**协议层原样透传**，
  不做语义解释（如 `video_url`、`file` 等厂商扩展都走这里）
- 框架升级不会拦住新 part 类型——服务商加了新模态，你立刻可以用
- 注意：自定义 part 的字段是否生效完全取决于服务商；`textContentOf` 提取纯文本时
  只认 `type: "text"` 的部件，其余 part 对"只关心文本"的场景不可见

## 2. 完整可运行示例（对齐 examples/03）

```bash
# 需要 VL（视觉）模型；可用 SE_VL_MODEL 单独指定视觉模型
SE_BASE_URL=https://api.siliconflow.cn/v1 \
SE_API_KEY=sk-.. \
SE_MODEL=Qwen/Qwen3-VL-8B-Instruct \
npm run demo:03
```

```ts
// 核心片段（完整版见 examples/03-multimodal.ts）
import { TextDeltaEvent } from "../src/core/types/events.js";
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";
import { SEAgent } from "../src/runtime/agent.js";

// 64x64 纯色 PNG（data URL 形式；主流 VL 模型要求图片边长 > 28px）
const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAe0lEQVR4nO3PUQkAIBTAwBfJCPbPYRBD+HEIgwW4zdnr64YLGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLXjsAnx/QTxi8dMjAAAAAElFTkSuQmCC";

const model = createModel({
  baseURL: process.env.SE_BASE_URL!,
  model: process.env.SE_VL_MODEL ?? process.env.SE_MODEL!,   // 多模态要选 VL / Omni 类模型
  apiKey: process.env.SE_API_KEY,
});

const agent = new SEAgent({
  name: "vl-demo",
  systemPrompt: "你是视觉助手，描述用户提供的图片。",
  model,
  logger: silentLogger,
});

// 多模态输入：ContentPart 数组（text + image_url）
const run = agent.run([
  { type: "text", text: "这张图片里是什么？请简述。" },
  { type: "image_url", image_url: { url: TINY_PNG, detail: "low" } },
]);

let output = "";
for await (const ev of run) {
  if (ev instanceof TextDeltaEvent) {
    output += ev.delta;
    process.stdout.write(ev.delta);
  }
}
process.stdout.write("\n");
const result = await run;   // 唯一取结果方式：await run（Thenable）
console.log(`status=${result.status} steps=${result.steps}`);
```

### data URL 的典型生产用法：本地文件转 base64

examples/03 直接内联了一张微型 PNG；生产中更常见的是把本地文件编码成 data URL：

```ts
import { readFile } from "node:fs/promises";

async function fileToDataUrl(path: string, mime: string): Promise<string> {
  const buf = await readFile(path);
  return `data:${mime};base64,${buf.toString("base64")}`;
}

const run = agent.run([
  { type: "text", text: "对比这两张截图的差异" },
  { type: "image_url", image_url: { url: await fileToDataUrl("before.png", "image/png") } },
  { type: "image_url", image_url: { url: await fileToDataUrl("after.png", "image/png") } },
]);
```

http(s) 链接形态则由服务商侧拉取，适合图片已托管在公网的场景；二选一即可。

## 3. 输出侧：parts 原样保留

多模态是双向的：少数兼容服务支持模型**输出** parts 数组（如"文本 + 图片引用"混合回复）。
se-agent 的原则是**原样保留**，不丢字段、不重排结构。

### 3.1 非流式响应

`fromRawResponse`（[src/protocol/chat-mapping.ts](../../src/protocol/chat-mapping.ts)）
对 assistant 消息的 `content` 做直通映射：

- `content` 是字符串 → 原样保留为字符串
- `content` 是数组 → **原样保留为 `ContentPart[]`**（各 part 不做解释与改写）
- `content` 为 null → null（仅出现在 assistant 携带 toolCalls 的响应中，协议约定）

### 3.2 流式响应

流式下各 part 的去向（`parseStreamChunk`）：

| 输出 part | 流式事件（协议层 LLMStreamEvent） | 最终去向 |
|---|---|---|
| `type: "text"` | 转为 `text_delta` 增量 | 累积成文本 |
| 其余（厂商扩展 part） | `{ type: "content_part", part }` | 收集进 parts |

Runner 累积完成后重建 `content`：

- 有文本时：`[{ type: "text", text }, ...parts]`——**文本在前，扩展 parts 在后**
- 无文本时：parts 原样数组

注意：**非文本 part 不产生独立的 run 事件**。`content_part` 是协议层事件（Provider 流内），
Runner 消费后不发射对应的 run 级事件——输出的非文本部分只在
`llm_response.message.content` 与 `result.output` 之外的结构里可见
（`llm_response` 事件的 `message` 字段、消息栈、持久化里都是原始 parts 结构）。

### 3.3 result.output 是纯文本提取

`AgentRunResult.output` 走 `textContentOf()`：只拼接 parts 中 `type: "text"` 的文本
（null 安全，返回空串表示无文本）。下游 UI 若需要完整多模态结构，请从
`llm_response` 事件或消息栈取，不要依赖 `output`：

```ts
import { LLMResponseEvent } from "../src/core/types/events.js";
import { textContentOf } from "../src/core/types/content.js";

let parts: unknown;
for await (const ev of run) {
  if (ev instanceof LLMResponseEvent && Array.isArray(ev.message.content)) {
    parts = ev.message.content;   // 完整 parts 结构（文本 + 扩展 part 原样保留）
  }
}
const result = await run;
result.output;                    // 纯文本提取：只含 type: "text" 拼接结果
textContentOf(null);              // "" —— null 安全，无文本时返回空串
```

## 4. 与事件、记忆的交互

### 4.1 与事件流的交互

- `run_started` 事件的 `input` 字段是**纯文本提取**（`textContentOf`）——多模态输入里
  的图片/音频不会出现在这个字段；完整原始输入在消息栈中
- `llm_text_delta` 只覆盖输出的文本部分；非文本输出 part 无增量事件（见 3.2）
- `message_injected` 事件的 `message.content` 保留完整的 parts 结构（支持多模态插话）

### 4.2 与记忆的交互

`Memory` 契约（`load/append/clear`）存取的是框架自有 `ChatMessage`——
`content` 为 parts 数组时**原样存储、原样回放**，不会退化成纯文本；
向量检索等"只关心文本"的实现则用 `textContentOf` 提取纯文本再做嵌入。
细节与实现见 [09 记忆](./09-memory.md)。

### 4.3 插话与多模态

`run.inject` 同样接受 parts（也可传完整 `ChatMessage`）：

```ts
run.inject([
  { type: "text", text: "这是第二张图，对比一下" },
  { type: "image_url", image_url: { url: PNG_DATA_URL } },
]);
```

注入消息以 `user` 角色、完整 parts 结构进入消息栈，下一次 LLM 请求立即可见
（插话语义见 [04 流式与事件](./04-streaming-events.md) 第 7.3 节）。

## 5. 实战提醒

- **图片别太小**：主流 VL 模型要求图片边长 > 28px，1x1 测试图会被服务商拒绝
  （实测 Qwen3-VL 报 `height(1) or width(1) must be larger than 28`）
- **detail 参数**：`auto | low | high` 透传给服务商，控制视觉 token 消耗；
  批量截图比对用 `low` 能显著省成本
- **音频**：`input_audio` 需要服务商支持（如 Qwen-Omni 系列），普通 chat 模型会报错
- **模型选择**：`AgentConfig` 只有一个 `model` 字段，视觉任务请直接把 VL 模型名传给
  `createModel`；也可以创建两个 Agent 分别持有不同 Model（文本 Agent + 视觉 Agent）。
  examples/03 支持 `SE_VL_MODEL` 环境变量单独指定视觉模型
- **工具返回多模态？** 工具结果（`ToolResult.content`）是字符串，进对话的是文本；
  想让"工具查到的图"进入模型上下文，用 data URL 组装 `user` 消息插话
  （`run.inject`），或让下一轮由模型自己发起请求
- **成本控制**：多模态输入的 token 消耗远高于纯文本，`llm_response` 事件的
  `usage` 字段与 `result.usage` 可观测实际开销

## 6. API 速查

| API | 说明 |
|---|---|
| `agent.run(input: string \| ContentPart[])` | 纯文本传字符串；多模态传 parts 数组（唯一形式） |
| `{ type: "text", text }` | 文本部件 |
| `{ type: "image_url", image_url: { url, detail? } }` | 图片部件；url 为 http(s) 或 data URL |
| `{ type: "input_audio", input_audio: { data, format } }` | 音频部件；`format: "wav" \| "mp3"` |
| `{ type: string, ... }` | CustomPart：厂商扩展原样透传 |
| `textContentOf(content)` | 提取纯文本（null 安全）：日志、事件字段、检索用 |
| `run.inject(content: string \| ContentPart[] \| ChatMessage)` | 多模态插话 |
| `llm_response.message.content` | 输出侧完整结构（字符串或原样 parts 数组） |

完整可运行示例：[examples/03-multimodal.ts](../../examples/03-multimodal.ts)（`npm run demo:03`）。
