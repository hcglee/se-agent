/**
 * 示例 04：结构化输出（RunOptions.schema）。
 *
 * 参照 AgentScope 的实现：schema 被包装为虚拟工具 generate_structured_response，
 * 并以 tool_choice 强制模型调用（不依赖各家 JSON mode）；命中即终止循环，
 * 解析结果放在 result.structuredOutput。
 *
 * schema 声明推荐用 zod（与 createTool 同一理念：单一事实源）——一份声明同时产出
 * ①z.toJSONSchema → 传给 RunOptions.schema（协议层仍收 JSON Schema，内核零 zod）
 * ②z.infer 强类型 → structuredOutput 从 unknown 收窄
 * ③safeParse 字段级校验 → 模型产物不可信，结构化结果同样要过防线
 *
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
 *   npm run demo:04
 */
import { z } from "zod";
import { LLMRequestEvent } from "../src/core/types/events.js";
import type { JsonSchemaObject } from "../src/core/types/llm.js";
import { SEAgent } from "../src/runtime/agent.js";
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";

const baseURL = process.env.SE_BASE_URL;
const apiKey = process.env.SE_API_KEY;
if (!baseURL || !apiKey) {
  console.error("缺少环境变量。示例：\n  SE_BASE_URL=https://api.siliconflow.cn/v1 SE_API_KEY=sk-.. SE_MODEL=Qwen/Qwen2.5-7B-Instruct npm run demo:04");
  process.exit(1);
}

const model = createModel({
  baseURL,
  model: process.env.SE_MODEL ?? "Qwen/Qwen2.5-7B-Instruct",
  apiKey,
});

// 期望的输出结构：一份 zod 声明 = JSON Schema + 强类型结果 + 字段级校验
const ProfileSchema = z.object({
  name: z.string().describe("用户姓名"),
  age: z.number().int().describe("年龄（岁）"),
  city: z.string().describe("居住城市"),
  occupation: z.string().describe("职业"),
});
// RunOptions.schema 收 JSON Schema：zod 一步转换（.describe() 文案自动带上）
const profileJsonSchema = z.toJSONSchema(ProfileSchema) as JsonSchemaObject;

const agent = new SEAgent({
  name: "structured-demo",
  systemPrompt: "你负责从用户的话里抽取个人信息。",
  model,
  logger: silentLogger,
});

async function main(): Promise<number> {
  const run = agent.run(
    "我叫王小明，今年 28 岁，住在杭州，是一名后端工程师。帮我整理一下。",
    { schema: profileJsonSchema },
  );

  // 两种消费方式照常可用：这里围观事件，最后 await 拿结果
  for await (const ev of run) {
    if (ev instanceof LLMRequestEvent) console.log(`[step ${ev.step}] llm_request tools=[${ev.toolNames.join(", ")}]`);
  }
  const result = await run;

  if (result.status !== "completed") {
    console.error("❌ 示例 04 运行失败:", result.error?.message);
    return 1;
  }
  console.log("structuredOutput:", JSON.stringify(result.structuredOutput, null, 2));

  // structuredOutput 是 unknown（模型产物不可信）：zod safeParse 校验 + 类型收窄
  const parsed = ProfileSchema.safeParse(result.structuredOutput);
  if (!parsed.success) {
    console.error("❌ 示例 04 断言失败：字段校验未通过:", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return 1;
  }
  // parsed.data 强类型：name/city/occupation 是 string、age 是 number——零断言
  const { name, age, city } = parsed.data;
  if (name !== "王小明" || age !== 28 || city !== "杭州") {
    console.error("❌ 示例 04 断言失败：字段值不符");
    return 1;
  }
  console.log("✅ 示例 04 通过（结构化输出：zod 声明 → 虚拟工具 + tool_choice 强制 → safeParse 收窄）");
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error("❌ 示例执行失败:", e);
    process.exit(1);
  });
