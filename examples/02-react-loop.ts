/**
 * 示例 02：ReAct 工具循环（Reason → Action → Observation → 循环）。
 * 模型首轮决定调用 calculator 工具，观察结果回填后继续推理，给出最终答案。
 *
 * 运行（以硅基流动为例）：
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
 *   npm run demo:02
 */
import { createModel } from "../src/protocol/chat-provider.js";
import { RetryMiddleware } from "../src/middleware/retry.js";
import { silentLogger } from "../src/observability/logger.js";
import { createTool } from "../src/tools/zod-tool.js";
import { SEAgent } from "../src/runtime/agent.js";
import { LLMRequestEvent, LLMResponseEvent, RunCompletedEvent, RunFailedEvent, ToolCallCompletedEvent, ToolCallStartedEvent } from "../src/core/types/events.js";
import { z } from "zod";

const baseURL = process.env.SE_BASE_URL;
const apiKey = process.env.SE_API_KEY;
const modelName = process.env.SE_MODEL;
if (!baseURL || !apiKey || !modelName) {
  console.error("请先设置环境变量 SE_BASE_URL / SE_API_KEY / SE_MODEL");
  console.error("例如：SE_BASE_URL=https://api.siliconflow.cn/v1 SE_API_KEY=sk-.. SE_MODEL=Qwen/Qwen2.5-7B-Instruct npm run demo:02");
  process.exit(1);
}

// ReAct 里的 Action：一份 zod 声明 = JSON Schema（给模型）+ 强类型 args（给 execute）
const calculator = createTool({
  name: "calculator",
  description: "计算四则运算表达式",
  schema: z.object({
    expression: z.string().describe("数学表达式，如 (2+3)*4"),
  }),
  async execute({ expression }) {
    if (!/^[\d\s+\-*/().%^]+$/.test(expression)) return "错误：表达式包含非法字符";
    try {
      return String(Function(`"use strict"; return (${expression.replace(/\^/g, "**")})`)());
    } catch (e) {
      return `计算失败: ${(e as Error).message}`;
    }
  },
});

const model = createModel({ baseURL, model: modelName, apiKey });

const agent = new SEAgent({
  name: "react-demo",
  systemPrompt:
    "你是计算助手。遇到任何计算题都必须调用 calculator 工具求值，禁止心算和口算；拿到工具返回的观察结果后，用中文给出简洁的最终答案。",
  model,
  tools: [calculator],
  middleware: [new RetryMiddleware()], // 服务商偶发 5xx/限流时自动重试
  logger: silentLogger,
});

async function main(): Promise<number> {
  console.log("=== ReAct 循环：(123+456)*2 ===");
  const run = agent.run("请计算 (123+456)*2 的结果，并告诉我答案");

  const trace: string[] = [];
  let output = "";
  for await (const ev of run) {
    if (ev instanceof LLMRequestEvent) {
      trace.push(`llm_request tools=[${ev.toolNames.join(",")}]`);
    } else if (ev instanceof LLMResponseEvent) {
      trace.push(`llm_response finish=${ev.finishReason} toolCalls=${ev.message.toolCalls?.length ?? 0}`);
    } else if (ev instanceof ToolCallStartedEvent) {
      trace.push(`🔧 ${ev.call.name}(${ev.call.arguments})`);
    } else if (ev instanceof ToolCallCompletedEvent) {
      trace.push(`👁 observation => ${ev.result.content}`);
    } else if (ev instanceof RunFailedEvent) {
      console.error("run_failed:", ev.error);
    } else if (ev instanceof RunCompletedEvent) {
      output = ev.output;
    }
  }
  console.log(trace.map((t) => `  ${t}`).join("\n"));

  const result = await run; // Thenable：await 直接拿最终结果
  const ok =
    result.status === "completed" &&
    output.includes("1158") &&
    trace.some((t) => t.startsWith("👁 observation => 1158"));
  console.log(`\n最终答案: ${output}`);
  console.log(
    `runId=${result.runId} status=${result.status} steps=${result.steps} usage=${JSON.stringify(result.usage)}`,
  );
  if (!ok) {
    console.error("❌ 示例 02 断言失败");
    return 1;
  }
  console.log("✅ 示例 02 通过（ReAct 工具循环）");
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error("❌ 示例执行失败:", e);
    console.error("提示：请检查 SE_BASE_URL / SE_API_KEY / SE_MODEL 是否配置正确");
    process.exit(1);
  });
