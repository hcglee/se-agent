# 08 结构化输出

让模型按你定义的 **JSON Schema** 返回结构化数据，而不是一段自由文本——抽取信息、
生成配置、对接下游 API 时必需。

se-agent 采用 **AgentScope 同款方案**：传入 `RunOptions.schema` 后，本次 run 的每次
LLM 请求都会附加一个虚拟工具 `generate_structured_response`，并以 `tool_choice` 强制
模型调用它——模型"填写工具参数"的过程就是产出结构化数据的过程。
相比依赖各家 `response_format` / JSON mode，它**不挑服务商**：任何兼容 Chat Completions
协议的模型（DeepSeek / Qwen / GLM / Kimi / 豆包 / 硅基流动等）都能用。
内核零依赖原则不变：`RunOptions.schema` 直接收 JSON Schema，协议层不出现 zod；
但 schema 的**声明**推荐用 zod（见第 1 节）——应用层一步转换，与 [createTool](./03-tools-react.md) 第 2 章同一理念。

## 1. 用法

唯一入口是 `RunOptions.schema`（`JsonSchemaObject`：`type` 必须为 `"object"`，
`properties` / `required` 等字段原样透传给服务商）。

**推荐用 zod 声明**——一份声明同时产出三样东西：

| 产出 | 来源 | 去向 |
|---|---|---|
| JSON Schema | `z.toJSONSchema(schema)` | 传给 `RunOptions.schema`（`.describe()` 文案自动带上） |
| 强类型结果 | `z.infer`（safeParse 后自动收窄） | `structuredOutput` 从 `unknown` 变强类型，零断言 |
| 字段级校验 | `schema.safeParse(...)` | 结构化结果同样是模型产物，不可信——框架只校验"是对象"，字段级防线交给 zod |

```ts
import { z } from "zod";
import type { JsonSchemaObject } from "../src/index.js";

const ProfileSchema = z.object({
  name: z.string().describe("用户姓名"),
  age: z.number().int().describe("年龄（岁）"),
  city: z.string().describe("居住城市"),
  occupation: z.string().describe("职业"),
});

// RunOptions.schema 收 JSON Schema：zod 一步转换（内核零 zod 不变）
const profileJsonSchema = z.toJSONSchema(ProfileSchema) as JsonSchemaObject;

// 传入 schema 的这一次 run 走结构化；同一 agent 其他 run 不受影响
const run = agent.run("我叫王小明，今年 28 岁，住在杭州，是一名后端工程师。帮我整理一下。", {
  schema: profileJsonSchema,
});
const result = await run;

// structuredOutput 是 unknown：zod safeParse 校验 + 类型收窄，一步到位
const parsed = ProfileSchema.safeParse(result.structuredOutput);
if (!parsed.success) throw new Error(`字段校验失败: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
parsed.data.name;   // string："王小明"
parsed.data.age;    // number：28
```

不想引入 zod 时，手写 `JsonSchemaObject` 同样一等支持（内核对两者无差别）：

```ts
const ProfileSchema: JsonSchemaObject = {
  type: "object",
  properties: {
    name: { type: "string", description: "用户姓名" },
    // ...
  },
  required: ["name", "age", "city", "occupation"],
};
// result.structuredOutput 为 unknown，按 schema 自行断言
```

## 2. 完整可运行示例（对齐 examples/04）

```bash
SE_BASE_URL=https://api.siliconflow.cn/v1 \
SE_API_KEY=sk-.. \
SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
npm run demo:04
```

[examples/04-structured-output.ts](../../examples/04-structured-output.ts) 核心片段：

```ts
import { z } from "zod";
import { LLMRequestEvent, SEAgent, createModel, silentLogger } from "../src/index.js";
import type { JsonSchemaObject } from "../src/index.js";

const model = createModel({
  baseURL: process.env.SE_BASE_URL!,
  model: process.env.SE_MODEL ?? "Qwen/Qwen2.5-7B-Instruct",
  apiKey: process.env.SE_API_KEY,
});

// 一份 zod 声明 = JSON Schema + 强类型结果 + 字段级校验
const ProfileSchema = z.object({
  name: z.string().describe("用户姓名"),
  age: z.number().int().describe("年龄（岁）"),
  city: z.string().describe("居住城市"),
  occupation: z.string().describe("职业"),
});
const profileJsonSchema = z.toJSONSchema(ProfileSchema) as JsonSchemaObject;

const agent = new SEAgent({
  name: "structured-demo",
  systemPrompt: "你负责从用户的话里抽取个人信息。",
  model,
  logger: silentLogger,
});

const run = agent.run(
  "我叫王小明，今年 28 岁，住在杭州，是一名后端工程师。帮我整理一下。",
  { schema: profileJsonSchema },
);

// 两种消费方式照常可用：这里围观事件（llm_request 里能看到虚拟工具），最后 await 拿结果
for await (const ev of run) {
  if (ev instanceof LLMRequestEvent) {
    console.log(`[step ${ev.step}] llm_request tools=[${ev.toolNames.join(", ")}]`);
    // 输出：tools=[generate_structured_response] —— 虚拟工具已注入
  }
}
const result = await run;

if (result.status !== "completed") {
  console.error("运行失败:", result.error?.message);
  process.exit(1);
}
console.log("structuredOutput:", JSON.stringify(result.structuredOutput, null, 2));

// structuredOutput 是 unknown：同一份 zod 做 safeParse，校验 + 类型收窄一步到位
const parsed = ProfileSchema.safeParse(result.structuredOutput);
if (!parsed.success) {
  console.error("字段校验失败:", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  process.exit(1);
}
console.log("强类型结果:", parsed.data.name, parsed.data.age);  // 王小明 28
```

环境变量与运行方式同[快速上手](./01-quick-start.md)第 3 节。

## 3. 设计原理：虚拟工具 + tool_choice 强制

传入 `schema` 后，本次 run 的**每一次** LLM 请求都被结构化输出中间件改写
（[createStructuredOutputMiddleware](../../src/middleware/structured-output-middleware.ts)，
`RunOptions.schema` 是它的 run 级糖；Step7 能力收敛后实现归 middleware，Runner 只认
`Tool.terminates` 终止协议）。中间件做两件事：

1. **注入虚拟工具**——追加到请求的 tools 列表末尾：

```json
{
  "name": "generate_structured_response",
  "description": "生成严格符合给定 JSON Schema 的结构化响应",
  "parameters": "<你的 schema 原样透传>"
}
```

2. **强制调用**——请求携带线上格式的 `tool_choice`：

```json
{ "type": "function", "function": { "name": "generate_structured_response" } }
```

响应侧，中间件在 `onLLMCall` 后段检查每次响应是否命中虚拟工具：

- 命中 → 解析 `call.arguments` 为 JSON，**立即终止 ReAct 循环**（`Tool.terminates`
  终止协议：不执行任何真实工具、不回填 tool 消息——运行已结束），解析结果经中间件
  `onRun` 后段 patch 进 `result.structuredOutput`；正常发 `step_completed` 与 `run_completed`
- `schema.type === "object"` 时额外校验：解析结果必须是对象（非 null / 非数组），
  否则抛 `SEError`
- 解析失败（参数不是合法 JSON）→ 抛 `SEError`，消息带原始参数前 500 字符便于定位

**为什么不依赖 JSON mode**：`response_format` / JSON mode 是各服务商的私有扩展，
支持度参差、参数名不一；而"工具调用 + tool_choice 强制指定函数"是 Chat Completions
协议的标准能力，主流兼容服务都支持——一套方案全通。

## 4. 与普通工具循环的关系

| 维度 | 普通工具循环（[03 工具与 ReAct](./03-tools-react.md)） | 结构化输出 |
|---|---|---|
| 传了 `schema`？ | 否 | 是（`RunOptions.schema`） |
| 请求里的 tools | 真实工具，模型自主选择 | 真实工具 + 虚拟工具，但 `tool_choice` 已强制到虚拟工具 |
| 循环终止条件 | 模型不再发 tool_calls | 第一次命中虚拟工具 |
| 结果位置 | `result.output`（文本） | `result.structuredOutput`（JSON 对象） |
| 真实工具会被执行吗 | 会 | 不会（命中即终止）；由于 `tool_choice` 强制，模型通常第一步就调虚拟工具 |

两个注意点：

- **`result.output` 通常为空串**：虚拟工具调用响应的 `content` 一般是 null（协议约定），
  `output` 取其纯文本提取结果。**不要**从 `output` 拿数据，结构化结果只在
  `structuredOutput` 上
- `maxSteps` 几乎不会触达（第一步即命中），但仍建议合理配置——
  与 `onMaxSteps: "force_answer"` 的组合见第 6 节

## 5. 模型不调用虚拟工具时：SEError 与容错重试

`tool_choice` 强制指定函数需要服务商支持。若服务商不支持（或行为异常），可能出现
三类失败，都会以**明确的 `failed` 终态**告终，而不是悄悄丢掉结构化结果：

| 失败形态 | 触发条件 | 错误内容 |
|---|---|---|
| 未调用虚拟工具 | 响应未命中 `generate_structured_response`（如服务商忽略 tool_choice 直接回文本，或只调了真实工具） | `SEError: 模型未返回结构化输出（未调用 generate_structured_response）：服务商可能不支持 tool_choice 强制指定函数` |
| 参数不是合法 JSON | 命中了虚拟工具但 arguments 解析失败 | `SEError: 结构化输出不是合法 JSON：... 原始参数：<前 500 字符>` |
| 结果不是对象 | schema 要求 object 但解析出 null/数组/标量 | `SEError: 结构化输出期望 object，实际：...` |

三种错误都经由 `run_failed` 事件、`result.status === "failed"`、`result.error` 暴露
（终态语义见 [04 流式与事件](./04-streaming-events.md) 第 9 节）。

**容错重试**：内置的 [retryMiddleware](./06-middleware.md) 帮不上忙——它只重试
网络类错误（429/5xx/fetch 失败），`SEError` 不在其重试白名单。但这三种 `SEError`
都抛自结构化中间件的 `onLLMCall`（中间件链内、每次 LLM 响应的判定阶段），
自写中间件在链上捕获后原地重试即可。正确的重试位置有两个：

```ts
import { z, type ZodType } from "zod";
import { SEError, type AgentMiddleware, type JsonSchemaObject } from "../src/index.js";

// 方式 A（推荐）：run 级重试——检查终态 + zod 校验通过后重跑（覆盖一切失败形态，
// 还能兜住"completed 但字段语义不符"的模型随机性）
async function runWithRetry(input: string, schema: ZodType, attempts = 3) {
  const jsonSchema = z.toJSONSchema(schema) as JsonSchemaObject;
  for (let i = 1; i <= attempts; i++) {
    const result = await agent.run(input, { schema: jsonSchema });
    if (result.status === "completed" && schema.safeParse(result.structuredOutput).success) return result;
    console.warn(`第 ${i} 次未产出结构化输出: ${result.error?.message}`);
  }
  throw new Error("结构化输出重试耗尽");
}

// 方式 B（进阶）：onLLMCall 内重试——三种 SEError 都抛自内层结构化中间件的 onLLMCall，
// 外层中间件捕获后还原请求、再调一次 next() 即整链重试（retryMiddleware 同款位置）
const structuredRetry: AgentMiddleware = {
  name: "structured-retry",
  onLLMCall: async (scope, next) => {
    const base = scope.request;              // 记录本轮请求（含上游中间件的注入结果）
    try {
      await next();
      return;
    } catch (e) {
      if (!(e instanceof SEError)) throw e;  // 网络类错误仍交给 retryMiddleware
      console.warn(`[structured-retry] 结构化输出失败，重试一次：${e.message}`);
      scope.request = base;                  // 还原请求：剥掉上一轮已追加的虚拟工具，避免重复注入
    }
    await next();                            // 再调 next() = 重跑内层链（重新请求 + 重新解析）
  },
};
```

方式 B 对三种失败形态都能兜住（它们都抛自结构化中间件的 `onLLMCall`，会沿 `next()`
向上传播）；方式 A 在此之上还能兜住 zod 字段校验不过等语义级问题，作为最终兜底。
用户中间件在洋葱外层（`AgentConfig.middleware` 排在结构化中间件之前），捕获点天然生效。

## 6. 与 onMaxSteps: "force_answer" 的组合

ReAct 循环触达 `maxSteps` 时（`AgentConfig.onMaxSteps: "force_answer"`，见
[03 工具与 ReAct](./03-tools-react.md) 第 3 节），Runner 会剥离全部工具再请求一次
最终答案。**结构化场景下，这次"强制答案"也走虚拟工具**（Runner 只剥真实工具；
中间件的 `onLLMCall` patch 会重新附加虚拟工具 + tool_choice——两条收尾路径统一）：

```
触达 maxSteps
→ 剥离 tools（真实工具全部移除）
→ 结构化中间件 patch：重新注入虚拟工具 + tool_choice 强制
→ 请求 → llm_response → 命中虚拟工具 → structuredOutput → run_completed
```

也就是说：即便模型"工具用了一半"被触顶截断，只要传了 schema，
最终结果依然是结构化的——`result.structuredOutput` 照常有值。
注意这条收尾路径是一次"裸调用"：事件序列只有 `llm_response` → `run_completed`
（不发 `llm_request` 与 `step_*`，见 [04 流式与事件](./04-streaming-events.md) 第 5 节）。

```ts
const agent = new SEAgent({
  name: "extractor",
  systemPrompt: "先检索再整理，必要时调用工具。",
  model,
  tools: [searchOrder],
  maxSteps: 5,
  onMaxSteps: "force_answer",   // 触顶时剥离工具、强制产出最终答案
});

const result = await agent.run("查一下订单 A2024 并整理成工单", {
  schema: TicketSchema,         // 触顶收尾也保证结构化
});
result.structuredOutput;        // 有值（只要模型最后调用了虚拟工具）
```

## 7. 与流式并行使用

`schema` 与 `stream` 是两个独立的 per-run 选项，可同时使用：

```ts
const run = agent.run("...", { schema: profileJsonSchema });   // stream 默认 true
for await (const ev of run) {
  if (ev instanceof TextDeltaEvent) process.stdout.write(ev.delta);  // 通常没有或极少
  if (ev instanceof LLMRequestEvent) console.log(ev.toolNames);      // 含虚拟工具
}
const result = await run;
result.structuredOutput;
```

流式下的工作机制：

- 虚拟工具调用同样经由流式 `tool_call_delta` 按 `index` 拼装
  （拼装机制见 [04 流式与事件](./04-streaming-events.md) 第 6.4 节），累积完成后判定命中
- `tool_choice` 强制下模型直接产工具调用，正文文本（`llm_text_delta`）通常没有或极少；
  若服务商在调用前输出了一段文字，delta 事件照常发射
- 事件流、中间件、`for await` 围观全部照常——结构化只改变"循环何时终止与结果放哪"，
  不改变任何传输与观测机制

## 8. 编写 schema 的建议

用 zod 声明时，约束写在链式调用里（与 [createTool](./03-tools-react.md) 的防漂移原则一致：
**execute/消费端对结果的全部业务假设都应写进 schema**）：

- **description 写清楚**：zod 里用 `.describe()`，文案会进 JSON Schema——字段描述是模型
  理解"抽什么"的依据，等价于 few-shot 之外的提示
- **required 自动生成**：zod 里非 `.optional()` 的字段自动进 required；没有列入 required
  的字段模型可能省略
- **枚举用 `z.enum`**：`z.enum(["positive", "negative", "neutral"])` 自动产出 `enum`
- **范围约束前置**：`z.number().int().min(1).max(9)`、`z.string().regex(...)` 等约束
  随声明下发，模型能看到、`safeParse` 还能把关——不要只在消费端手写 if
- **嵌套对象、数组都支持**：整个 schema 经 `z.toJSONSchema` 原样作为虚拟工具的
  `parameters` 透传给服务商，JSON Schema 表达力即可用上限
- **顶层必须是 `type: "object"`**：即 `z.object(...)`（框架校验解析结果必须是对象）
- 手写 JSON Schema 时同样适用以上建议（description / required / enum / 顶层 object）
- 复杂抽取建议拆步骤：先用普通工具循环收集材料（材料进消息栈），最后一步单独发一个
  只带 schema 的 run 做格式化——比在一个 schema 里堆十几个字段更稳

## 9. API 速查

| API | 说明 |
|---|---|
| `agent.run(input, { schema })` | 本次 run 启用结构化输出（`JsonSchemaObject`，顶层 `type: "object"`） |
| `generate_structured_response` | 结构化中间件声明的虚拟工具（**进了工具注册表**，`terminates: true`——命中即终止；与真实工具重名时虚拟工具会跳过注册、终止协议失效——务必避免同名） |
| `STRUCTURED_TOOL` | 虚拟工具名常量（即 `"generate_structured_response"`，从 `src/index.js` 导出，判别/测试时用常量别写死字符串） |
| `result.structuredOutput` | 解析后的结构化结果（`unknown`；推荐用定义 schema 的同一份 zod `safeParse` 校验并收窄类型） |
| `result.output` | 虚拟工具路径下通常为空串，勿依赖 |
| `result.status === "failed"` + `result.error` | 三种 `SEError`（未命中虚拟工具 / JSON 不合法 / 非对象）在此暴露 |
| `tool_choice`（线上格式） | `{ type: "function", function: { name: "generate_structured_response" } }` |
| `onMaxSteps: "force_answer"` | 触顶收尾同样强制走虚拟工具（传 schema 时） |

完整可运行示例：[examples/04-structured-output.ts](../../examples/04-structured-output.ts)（`npm run demo:04`）。
