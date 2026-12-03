# 02 接入模型

se-agent 里用户面的模型概念只有一个：**Model**——`createModel({ baseURL, model, apiKey })` 即得一个可交互的模型对象，它负责把服务商回复按 Chat Completions 协议解析为框架事件。"Provider" 只是它下层的实现细节，日常开发不必接触。

## 本篇涵盖

- `createModel` 全参数表（逐个参数：类型 / 默认 / 说明）
- Model 与 Provider 的关系：为什么上层只见 Model
- 深度思考控制（重点）：`providerOptions` 三级配置、各服务商参数对照、真机验证、事件侧 `reasoning_delta`
- 国产模型 baseURL 速查表（示例值，以服务商文档为准）
- 自实现 Model：实现 `Model` 接口的最小示例
- 线上协议转换：内部类型 ⇄ 线上 JSON 的双向翻译

## 目录

1. [快速开始](#1-快速开始)
2. [createModel 全参数表](#2-createmodel-全参数表)
3. [Model 与 Provider 的关系](#3-model-与-provider-的关系)
4. [深度思考控制](#4-深度思考控制重点章节)
5. [国产模型 baseURL 速查表](#5-国产模型-baseurl-速查表)
6. [自实现 Model](#6-自实现-model)
7. [线上协议转换](#7-线上协议转换以一次真实请求为例)

---

## 1. 快速开始

```ts
import { createModel } from "../src/protocol/chat-provider.js";

const model = createModel({
  baseURL: "https://api.siliconflow.cn/v1", // 服务根地址，内部拼 /chat/completions
  model: "Qwen/Qwen2.5-7B-Instruct",        // 模型名
  apiKey: process.env.SE_API_KEY,           // 密钥只走环境变量
});
```

三个参数都可以省略——缺省时自动读环境变量 `SE_BASE_URL` / `SE_MODEL` / `SE_API_KEY`（这也是所有官方 demo 无需改动就能换服务商的原因）。`baseURL` 彻底缺失会在构造 `Model` 时抛 `ProtocolError: 缺少 baseURL`。

## 2. createModel 全参数表

`createModel(opts: ModelOptions): Model` 的全部参数（以 `src/protocol/chat-provider.ts` 为准）：

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `baseURL` | `string` | 环境变量 `SE_BASE_URL` | 服务根地址，框架在尾部拼 `/chat/completions`；末尾斜杠自动去除；缺省且环境变量也没有时**构造即抛** `ProtocolError` |
| `apiKey` | `string` | 环境变量 `SE_API_KEY` | 以 `Authorization: Bearer <key>` 请求头发送；不传则不带该头 |
| `model` | `string` | 环境变量 `SE_MODEL` | 默认模型名，写进每次请求体的 `model` 字段；单次请求可用 `LLMRequest.model` 覆盖（中间件改写请求时常用） |
| `headers` | `Record<string, string>` | `{}` | 额外请求头，如 DashScope 工作空间头 `X-DashScope-WorkSpace`；会合并进默认头（`Content-Type: application/json`） |
| `requestUsage` | `boolean` | `true` | 流式请求是否携带 `stream_options: { include_usage: true }`；个别服务拒识该字段报 400 时设 `false` |
| `timeoutMs` | `number` | `120000` | 单请求超时毫秒；超时或被中止转成 `ProtocolError: 请求超时或被中止`；思考模型建议调大 |
| `name` | `string` | `model` 参数名 | 展示名，出现在内核日志与 `llm_request` 事件的 `model` 字段里 |
| `providerOptions` | `Record<string, unknown>` | 无 | 服务商特有参数**默认值**，原样并入请求体顶层——深度思考开关/强度等（见[第 4 节](#4-深度思考控制重点章节)） |

除三件套之外最常用的几个可选参数（兼容性坑位一次配齐）：

```ts
import { createModel } from "../src/protocol/chat-provider.js";

const model = createModel({
  baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  model: "qwen-plus",
  apiKey: process.env.SE_API_KEY,
  headers: { "X-DashScope-WorkSpace": "ws-xxx" }, // 额外请求头（合并进默认 Content-Type 头）
  requestUsage: false,   // 个别服务拒识 stream_options.include_usage 报 400 时关掉
  timeoutMs: 300_000,    // 思考模型响应慢，把 120s 默认超时调大
  name: "qwen-plus-prod" // 展示名（默认取模型名），出现在日志与 llm_request 事件的 model 字段
});
```

请求体组装规则（`buildChatRequestBody`）：`model` / `messages` / `stream` 为基础字段；有工具时带 `tools`（`tool_choice` 仅在 `LLMRequest.toolChoice` 有值时写入）；`temperature` / `maxTokens` 有值才写入；`providerOptions` 最后 `Object.assign` 进顶层——**键名原样透传，不做任何大小写转换**（`enable_thinking` 就是 `enable_thinking`）。

## 3. Model 与 Provider 的关系

### 概念

`Model` 是框架定义的用户面接口（`src/core/types/llm.ts`）；`ChatCompletionsProvider` 是它的 Chat Completions 协议实现，`createModel` 是唯一入口工厂。**上层一律只依赖 `Model`**——`AgentConfig.model` 收的就是它，Runner 持有的也是它。"Provider" 这个词永远不会出现在你的业务代码里。

```ts
/** Model 接口（src/core/types/llm.ts） */
export interface Model {
  /** 展示名（默认取模型名），用于日志与事件 */
  readonly name: string;
  /** 非流式调用 */
  complete(req: LLMRequest, opts?: LLMCallOptions): Promise<LLMResponse>;
  /** 流式调用：AsyncIterable<LLMStreamEvent>，流末尾必有 finish 事件 */
  stream(req: LLMRequest, opts?: LLMCallOptions): AsyncIterable<LLMStreamEvent>;
  /** 不支持流式时置 false：Runner 自动降级 complete 并告警一次 */
  readonly supportsStream?: boolean;
}
```

### 为什么这么设计

- **换服务商 = 换三个参数**：`baseURL` / `model` / `apiKey` 指向别家即可，业务代码零改动；
- **换协议 = 换一个类**：Anthropic、Gemini 等非 Chat Completions 协议，或单测里的 mock 模型，只需实现 `Model` 接口（见[第 6 节](#6-自实现-model)），内核、策略、中间件全部无感；
- **流式是传输细节**：Runner 消费 `stream` 产出的事件后**累积出完整的 `LLMResponse`** 再进入循环逻辑——策略层只见"响应"，不感知 SSE。所以"流式开关"可以随便切，不影响任何上层行为。

### 在 Agent 中使用

`AgentConfig` 只收一个 `model` 字段，没有"provider + 模型名"的分离配置：

```ts
const agent = new SEAgent({
  name: "assistant",
  systemPrompt: "你是助手。",
  model,                      // ← 唯一的模型配置入口
  // temperature: 0.7,        // 可选：默认采样温度，由 ReAct 策略带入每次请求
  // stream: true,            // 可选：默认 true，false 时整段返回（不走 SSE）
  // providerOptions: { enable_thinking: true }, // 可选：Agent 级服务商参数（见第 4 节）
});
```

| 相关配置 | 位置 | 说明 |
|---|---|---|
| `model` | `AgentConfig` | 必填，`Model` 对象 |
| `temperature` | `AgentConfig` / `RunOptions.temperature` | 默认采样温度（Agent 级）；Run 级单次覆盖——同一 agent 按 run 切抽取（低温）/创作（高温）档位。优先级：Run > Agent > 服务商默认 |
| `maxTokens` | `RunOptions.maxTokens` | 单次 run 最大生成 token 总闸（`LLMRequest.maxTokens` 有值才写入；AgentConfig 无此字段） |
| `stream` | `AgentConfig` / `RunOptions.stream` | 默认 `true`；Run 级覆盖优先（详见 [04 流式与事件](./04-streaming-events.md)） |
| `providerOptions` | `AgentConfig` / `RunOptions.providerOptions` | 服务商特有参数（见第 4 节） |
| 换模型名 | `LLMRequest.model` | 请求级覆盖 Model 默认模型名；可在中间件里改写（见下文） |

Run 级覆盖的典型用法——同一 Agent 按 run 切换采样档位 / 生成总闸：

```ts
import { SEAgent } from "../src/runtime/agent.js";

const agent = new SEAgent({ name: "assistant", systemPrompt: "你是助手。", model, temperature: 0.7 });

// 抽取/结构化任务：低温 + 收紧生成 token；创作任务：高温放开
await agent.run("从这段合同里抽取甲乙方", { temperature: 0.1, maxTokens: 512 });
await agent.run("写一首关于秋天的诗", { temperature: 1.0, maxTokens: 2048 });
```

## 4. 深度思考控制（重点章节）

是否深度思考、思考多少，由**模型与服务商的请求参数**决定，而不是框架的某个开关。框架提供统一通道 `providerOptions` 把这些参数**原样透传**进请求体顶层。

### 4.1 原理：都走 body 顶层参数，没有 header 方案

各家控制思考的方式虽键名各异，但位置一致——**全部是请求体（JSON body）的顶层参数**，没有任何服务商通过 HTTP header 控制思考：

| 服务商 / 模型 | providerOptions 写法 | 说明 |
|---|---|---|
| Qwen3（硅基流动 / DashScope 兼容模式） | `{ enable_thinking: true }` / `{ enable_thinking: false }` | 混合思考模型的开关键 |
| Qwen3（DashScope 商业版） | `{ thinking_budget: 4096 }` | 思考 token 预算，控制思考强度 |
| GLM-4.5+（智谱） | `{ thinking: { type: "enabled" } }` / `{ thinking: { type: "disabled" } }` | 结构化开关 |
| 豆包 Doubao-Seed（火山方舟） | `{ thinking: { type: "enabled" \| "disabled" \| "auto" } }` | 还支持 `"auto"` 交由模型判断 |
| OpenAI o 系列 / GPT-5、xAI | `{ reasoning_effort: "low" \| "medium" \| "high" }` | 思考强度档位 |
| DeepSeek 官方 | 无参数 | 用模型名区分：`deepseek-chat` / `deepseek-reasoner` |

> 上表为常见写法的示例值，**以各服务商官方文档为准，非保证可用**；参数不识别时部分服务会报 400。

**为什么框架不定义自己的 `thinking: boolean` 配置**：各家参数的形态差异太大（布尔 / 预算数字 / 嵌套对象 / 档位枚举），收敛成框架抽象要么丢信息、要么跟着各家版本疲于适配。`providerOptions` 选择"原样透传 + 键名不转换"，把服务商文档 1:1 映射到代码——你读到什么就写什么。

### 4.2 providerOptions 三级配置

同一个通道在三级显式暴露，低级作默认、高级覆盖（同键覆盖，浅合并）：

| 层级 | 位置 | 生效范围 |
|---|---|---|
| Model 级 | `createModel({ providerOptions })` | 该模型的所有请求（底层默认） |
| Agent 级 | `new SEAgent({ providerOptions })` | 该 Agent 的每次 run |
| Run 级 | `agent.run(input, { providerOptions })` | 单次 run，优先级最高 |

```ts
// Agent 级：默认开启思考
const agent = new SEAgent({
  name: "thinker",
  systemPrompt: "直接给出结论。",
  model,
  providerOptions: { enable_thinking: true },
});

// Run 级覆盖：简单问题这次不要思考（省时省 token）
await agent.run("1+1 等于几？", { providerOptions: { enable_thinking: false } });
```

优先级链条（Runner 的 `applyRunOverrides` + 请求组装）：**RunOptions.providerOptions > AgentConfig.providerOptions > createModel 级默认**；策略自产的 `LLMRequest.providerOptions` 作为更底层默认。`temperature` / `maxTokens` 的 run 级覆盖在同一步生效（RunOptions > AgentConfig/请求自带 > 服务商默认）。合并发生在每次 LLM 请求构建之后——所以每次请求都会带上当前生效的那组参数。

### 4.3 middleware `onLLMCall` 的最终改写权

`providerOptions` 合并完成后，请求才进入中间件洋葱链（`onLLMCall`）。中间件可以通过 `next({ request })` **最终改写请求**——包括 `providerOptions`、`model`、`tools` 等一切字段。这是思考控制的最后一道闸门，适合按上下文动态决策：

```ts
import type { AgentMiddleware } from "../src/core/types/middleware.js";

// per-run 上下文标记"廉价请求"时强制关思考
const noThinkingWhenCheap: AgentMiddleware = {
  name: "no-thinking-when-cheap",
  onLLMCall: async (scope, next) => {
    if (scope.run.context?.cheap) {
      await next({
        request: {
          ...scope.request,
          providerOptions: { ...scope.request.providerOptions, enable_thinking: false },
        },
      });
    } else {
      await next();
    }
  },
};
// new SEAgent({ ..., middleware: [noThinkingWhenCheap] })
```

中间件的完整语义（短路接管、异常重试）见 [06 中间件](./06-middleware.md)；`scope.run.context` 是 per-run 结构化上下文，见 [03 工具与 ReAct 循环](./03-tools-react.md)。

### 4.4 真机验证：示例 01 Part C

`examples/01-chat-stream.ts` 的 Part C 用同一模型做开关对照实验：

```bash
SE_THINKING_MODEL=Qwen/Qwen3-8B npm run demo:01
```

内部逻辑（节选）：

```ts
const countReasoning = async (providerOptions: Record<string, unknown>): Promise<number> => {
  const run = thinkAgent.run("9.9 和 9.11 哪个大？", { providerOptions });
  let reasoning = 0;
  for await (const ev of run) {
    if (ev instanceof ReasoningDeltaEvent) reasoning++;   // 数思考片段
  }
  const result = await run;
  // ...
  return reasoning;
};

const on = await countReasoning({ enable_thinking: true });
const off = await countReasoning({ enable_thinking: false });
// 断言：on > 0 && off === 0 —— 开关真的生效了
```

未设置 `SE_THINKING_MODEL` 时该阶段门控跳过——因为普通/思考模型没有此开关，透传的参数会被服务商忽略甚至报错。

### 4.5 事件侧：reasoning_delta

思考链开启后，服务商以 `reasoning_content` 字段增量输出思考内容。协议层把它解析为 `LLMStreamEvent` 的 `reasoning_delta`，Runner 再转发为事件流的 `ReasoningDeltaEvent`（`type: "llm_reasoning_delta"`，字段 `step` / `delta`）：

```
服务商 delta.reasoning_content
  → parseStreamChunk → { type: "reasoning_delta", delta }
  → Runner emit → ReasoningDeltaEvent（消费侧 instanceof 判别）
```

关键约定：**思考链只进事件流、永不进消息栈**——不影响 ReAct 循环、上下文与持久化，纯供 UI/日志围观。事件流消费详见 [04 流式与事件](./04-streaming-events.md)。

## 5. 国产模型 baseURL 速查表

任何 Chat Completions 兼容服务都可以直接接。**以下均为示例值，以各服务商官方文档为准，非保证可用**：

| 服务商 | baseURL | 模型名示例 |
|---|---|---|
| DeepSeek 官方 | `https://api.deepseek.com/v1` | `deepseek-chat`、`deepseek-reasoner`（思考模型） |
| 通义千问（DashScope 兼容模式） | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus`、`qwen-vl-plus`（视觉） |
| 硅基流动 | `https://api.siliconflow.cn/v1` | `Qwen/Qwen2.5-7B-Instruct`、`deepseek-ai/DeepSeek-V3`、`deepseek-ai/DeepSeek-R1-0528-Qwen3-8B`（思考链）、`Qwen/Qwen3-VL-8B-Instruct`（视觉） |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | `glm-4-plus`、`glm-4v-plus`（视觉） |
| 月之暗面 Kimi | `https://api.moonshot.cn/v1` | `moonshot-v1-8k` |
| 字节豆包（火山方舟） | `https://ark.cn-beijing.volces.com/api/v3` | 方舟控制台创建的推理接入点 ID |

各家兼容性差异已在协议层内置处理（内核与循环逻辑不感知这些细节）：

- **思考链**：`reasoning_content` 自动解析为 `reasoning_delta` 事件（DeepSeek-R1、Qwen 思考系列）；
- **finish_reason 取值不一**（各家有 `"eos"`、`"end_turn"` 等）：内部归一为 `stop | tool_calls | length | content_filter | error`，未知值保守归 `"stop"`；ReAct 循环是否执行工具以"响应里有没有 `toolCalls`"为准，不依赖这个字符串；
- **usage 分块**：流式下兼容"finish_reason 与 usage 分属两个 chunk"的服务商（`stream_options.include_usage`）；
- **多模态流式**：少数服务以 parts 数组流式输出，text part 转 `text_delta`、其余转 `content_part` 原样保留（见 [05 多模态](./05-multimodal.md)）。

个别服务的坑位速查：拒识 `stream_options` → `requestUsage: false`；需要工作空间头 → `headers: { "X-DashScope-WorkSpace": "..." }`；接入排查见 [01 快速上手 · 问题排查](./01-quick-start.md#6-常见第一条命令问题排查)。

## 6. 自实现 Model

换协议（Anthropic、Gemini）或做测试桩时，实现 `Model` 接口即可无缝接入内核——Agent、策略、中间件全部无感。下面是一个**完整可运行**的最小示例（回声模型，也是写协议适配器的骨架）：

```ts
// echo-model.ts —— 运行：npx tsx echo-model.ts
import { SEAgent } from "./src/runtime/agent.js";
import { textContentOf } from "./src/core/types/content.js";
import type {
  LLMCallOptions,
  LLMRequest,
  LLMResponse,
  LLMStreamEvent,
  Model,
} from "./src/core/types/llm.js";

/** 最小自实现 Model：原样回声（测试桩 / 换协议骨架） */
class EchoModel implements Model {
  readonly name = "echo-model";
  readonly supportsStream = true;

  async complete(req: LLMRequest, _opts?: LLMCallOptions): Promise<LLMResponse> {
    const last = req.messages[req.messages.length - 1];
    return {
      message: { role: "assistant", content: `echo: ${textContentOf(last?.content ?? null)}` },
      finishReason: "stop",
    };
  }

  async *stream(req: LLMRequest, _opts?: LLMCallOptions): AsyncGenerator<LLMStreamEvent> {
    const text = `echo: ${textContentOf(req.messages[req.messages.length - 1]?.content ?? null)}`;
    for (const token of text.split(" ")) {
      yield { type: "text_delta", delta: `${token} ` };
    }
    yield { type: "finish", reason: "stop" }; // 流末尾必须 yield finish（可带 usage）
  }
}

async function main(): Promise<void> {
  const agent = new SEAgent({
    name: "echo-agent",
    systemPrompt: "随便说点什么。",
    model: new EchoModel(),
  });
  const result = await agent.run("你好");
  console.log(result.output); // echo: 你好
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
```

实现要点：

- `stream` 是 `AsyncGenerator<LLMStreamEvent>`，**末尾必须 yield `{ type: "finish", reason }`**（usage 可选挂在 finish 上）——Runner 以它收敛完整响应；中途出错可 yield `{ type: "error", error }`，Runner 会转为 `run_failed`；
- 不支持流式时把 `supportsStream` 置 `false`（或干脆只实现 `complete`），Runner 会自动降级为 `complete` 并告警一次；
- `LLMRequest` 携带 `model?` / `messages` / `tools?` / `temperature?` / `maxTokens?` / `toolChoice?` / `providerOptions?`，你的实现按需响应即可；
- `opts.signal`（`LLMCallOptions.signal`）是取消信号，长耗时实现应响应它，取消语义见 [04 流式与事件](./04-streaming-events.md)。

> 线上 JSON 格式只存在于 `protocol/` 层；框架其余部分只见 `ChatMessage` / `LLMResponse` / `LLMStreamEvent` 等自有类型——这正是模型可替换的保证。

## 7. 线上协议转换：以一次真实请求为例

"线上格式"（代码中以 `Raw` 前缀命名，如 `RawMessage` / `RawChunk`）指 HTTP 请求体里服务商要求的 JSON 形状。"线上协议转换"就是框架内部类型 ⇄ 线上 JSON 的**双向翻译**，唯一发生地是 `src/protocol/chat-mapping.ts`：

```
发送前：ChatMessage[]（框架类型，camelCase）──toRawMessages──▶ 请求体 JSON（snake_case）
收到后：响应/流式 JSON（snake_case）──parseStreamChunk 等──▶ LLMResponse（框架类型，camelCase）
```

为什么必须翻译：两边**形状不一致**——框架内部用 TypeScript 习惯（camelCase、扁平结构、类型安全），服务商的 HTTP 接口要求 OpenAI 制定的固定形状（snake_case、嵌套包装）。上层永远只见框架类型，翻译细节只在协议层一处存在。

下面用一次"带工具调用的天气问答"把两个方向各走一遍。

### 7.1 出站：框架内部 → 线上 JSON

**框架内部**（你在代码里操作的样子，camelCase、扁平）：

```ts
// AgentState.messages 里实际的样子
[
  { role: "system",    content: "你是天气助手" },
  { role: "user",      content: "北京今天天气？" },
  { role: "assistant", content: null,
    toolCalls: [ { id: "call_1", name: "get_weather", arguments: '{"city":"北京"}' } ] },
  { role: "tool",      content: "晴，12℃", toolCallId: "call_1", name: "get_weather" },
]
// registry 里的工具描述（ToolSchema，扁平）
{ name: "get_weather", description: "查询城市天气", parameters: { type: "object", ... } }
```

**发到服务器的请求体**（`toRawMessages` + `buildChatRequestBody` 的输出）：

```jsonc
{
  "model": "Qwen/Qwen2.5-7B-Instruct",
  "messages": [
    { "role": "system", "content": "你是天气助手" },
    { "role": "user", "content": "北京今天天气？" },
    { "role": "assistant", "content": null,
      "tool_calls": [                              // ① toolCalls → tool_calls
        { "id": "call_1",
          "type": "function",                      // ② 多出 type 字段
          "function": {                            // ③ name/arguments 被包进一层 function
            "name": "get_weather",
            "arguments": "{\"city\":\"北京\"}" } } ] },   // ④ 参数保持 JSON 字符串原样
    { "role": "tool", "content": "晴，12℃",
      "tool_call_id": "call_1",                    // ⑤ toolCallId → tool_call_id
      "name": "get_weather" }
  ],
  "tools": [                                       // ⑥ 工具描述同样被包装
    { "type": "function",
      "function": { "name": "get_weather", "description": "查询城市天气",
                    "parameters": { "type": "object", "..." : "..." } } }
  ],
  "tool_choice": "auto",                           // ⑦ 仅当 LLMRequest.toolChoice 有值才写入；ReAct 默认不传（服务端默认 auto）
  "stream": true
}
```

翻译规则就三条：**改名**（camelCase → snake_case）、**包装**（扁平的 `toolCalls`/`ToolSchema` 包进 `{ type: "function", function: {...} }`）、**透传**（`content`/`arguments` 等内容字段原样不动，`providerOptions` 的键名也不转换——`enable_thinking` 发出去就是 `enable_thinking`）。

### 7.2 入站：线上 JSON → 框架类型

**非流式响应**，服务商返回：

```jsonc
{
  "choices": [ { "finish_reason": "tool_calls",
    "message": { "role": "assistant", "content": null,
      "tool_calls": [ { "id": "call_1", "type": "function",
                        "function": { "name": "get_weather", "arguments": "{\"city\":\"北京\"}" } } ] } } ],
  "usage": { "prompt_tokens": 128, "completion_tokens": 9, "total_tokens": 137 }
}
```

翻译回来正好是 7.1 的逆操作：`choices[0].message` → `ChatMessage`（`tool_calls` 拍平回 `{ id, name, arguments }`），`finish_reason` → `finishReason`，usage 三字段转 camelCase——得到 `LLMResponse { message, finishReason: "tool_calls", usage: { promptTokens: 128, ... } }`。

**流式响应**不是"一个 JSON"，而是 SSE 事件流——每个 `data:` 行是一个增量 chunk，翻译层做**增量拼装**。以拼出一个完整工具调用为例：

```
chunk 1: delta: { tool_calls: [ { index: 0, id: "call_1", function: { name: "get_weather" } } ] }
         → 首片：记下 id 和 name
chunk 2: delta: { tool_calls: [ { index: 0, function: { arguments: '{"ci' } } ] }
         → 参数分片 1：append
chunk 3: delta: { tool_calls: [ { index: 0, function: { arguments: 'ty":"北京"}' } } ] }
         → 参数分片 2：append → '{"city":"北京"}' 拼装完成
```

按 `index` 把分片归到同一个调用、`arguments` 字符串逐段拼接——这就是 `delta.tool_calls` 增量协议的全部秘密。文本增量（`delta.content` → `text_delta`）、思考链增量（`delta.reasoning_content` → `reasoning_delta`）同理。SSE 解析与事件流的完整走读见 [04 流式与事件](./04-streaming-events.md)。

### 7.3 这层设计换来什么

换服务商 = 换 `baseURL`；哪家服务商字段有出入 = 只改 `chat-mapping.ts` 一处；内核与你的业务代码**从头到尾没见过一个 snake_case 字段**。这也是框架"零 SDK 依赖"能成立的原因——协议细节被压缩在一个文件里，其余全部是自有类型。

---

> 本章对应可运行示例：[examples/01-chat-stream.ts](../../examples/01-chat-stream.ts)（`npm run demo:01`，其 Part C 即 4.4 的 providerOptions 真机验证）；第 6 节的 `EchoModel` 保存为 `echo-model.ts` 后 `npx tsx echo-model.ts` 即可离线运行。
