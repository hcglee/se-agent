/**
 * 示例 07：createTool —— 像写普通函数一样定义工具（框架唯一工具定义入口）。
 *
 * 两个场景：
 * 1. 真机：zod schema 一份声明同时产出 JSON Schema（给模型）、强类型 args（给 execute）、
 *    运行时校验（给执行器）。模型正常传参 → 工具执行 → 预订成功。
 * 2. 确定性拦截断言：手动传入不匹配参数（date 用中文、passengers 传字符串）——
 *    safeParse 拦截，抛带字段级原因的 SEError，ToolExecutor 会把它转成
 *    "工具执行出错: 参数校验失败（请修正参数后重试）: date: ..." 的 tool 消息
 *    喂回模型，引导修正后重试（不中断循环）。
 *
 * 前置：npm i（zod 是唯一运行时依赖）
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
 *   npm run demo:07
 */
import { z } from "zod";
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";
import { createTool } from "../src/tools/zod-tool.js";
import { SEAgent } from "../src/runtime/agent.js";
import { SEError } from "../src/core/errors.js";
import type { AgentRunResult, RunContext } from "../src/core/types/run.js";
import type { ToolContext, ToolOutput } from "../src/core/types/tool.js";

async function main(): Promise<number> {
  const model = createModel({
    baseURL: process.env.SE_BASE_URL,
    apiKey: process.env.SE_API_KEY,
    model: process.env.SE_MODEL,
  });
  // ---------- 像写普通函数一样定义工具：schema/类型/校验一份声明 ----------
  const bookFlight = createTool({
    name: "book_flight",
    description: "预订机票。成功返回订单号。",
    schema: z.object({
      from: z.string().min(1).describe("出发城市，如：上海"),
      to: z.string().min(1).describe("到达城市，如：北京"),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式必须是 YYYY-MM-DD").describe("起飞日期"),
      passengers: z.number().int().min(1).max(9).describe("乘客人数"),
    }),
    async execute({ from, to, date, passengers }): Promise<ToolOutput> {
      // args 是强类型：from/to/date 是 string，passengers 是 number——无需任何断言
      return {
        content: `已预订 ${date} ${from}→${to} 航班，${passengers} 位乘客，订单号 FL-${Date.now() % 10000}`,
        data: { from, to, date, passengers },
      };
    },
  });

  // ---------- 场景 2（先跑）：参数不匹配 → 自动拦截 + 字段级错误（确定性，不依赖模型） ----------
  const mockCtx: ToolContext = {
    run: {} as RunContext,
    callId: "test_call",
    signal: new AbortController().signal,
    suspend: async () => undefined,
  };
  let caught: unknown;
  try {
    await bookFlight.execute(
      { from: "上海", to: "北京", date: "12月20号", passengers: "2" } as never,
      mockCtx,
    );
  } catch (e) {
    caught = e;
  }
  const msg = caught instanceof Error ? caught.message : String(caught);
  console.log(`拦截结果: ${msg}`);
  if (!(caught instanceof SEError) || !msg.includes("参数校验失败")) {
    console.error("❌ 场景 2 断言失败：未抛出参数校验错误");
    return 1;
  }
  if (!msg.includes("date") || !msg.includes("passengers")) {
    console.error("❌ 场景 2 断言失败：错误信息未包含字段级原因（date/passengers）");
    return 1;
  }
  console.log("✅ 场景 2 通过（不匹配参数被拦截，字段级错误将作为 tool 消息喂回模型引导修正重试）");

  // ---------- 场景 1：真机正常调用（模型传参 → 校验通过 → 执行） ----------
  const agent = new SEAgent({
    name: "zod-demo",
    systemPrompt: "帮用户预订机票，必须先调用 book_flight 工具，然后把订单号告诉用户。回答用中文。",
    model,
    tools: [bookFlight],
    logger: silentLogger,
  });

  let result: AgentRunResult | undefined;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const run = agent.run("帮我订 2026-12-20 从上海到北京的机票，2 位乘客");
    for await (const _ev of run) { /* 消费事件流（也可在此打印工具事件） */ }
    result = await run;
    console.log(`场景 1 第 ${attempt} 次尝试输出: ${result.output}`);
    if (result.status === "completed" && (result.output ?? "").includes("订单号")) break;
  }
  if (result?.status !== "completed" || !(result.output ?? "").includes("订单号")) {
    console.error("❌ 场景 1 断言失败", result?.status, result?.error?.message);
    return 1;
  }
  console.log("✅ 场景 1 通过（zod 工具真机调用成功，args 强类型无断言）");
  console.log("✅ 示例 07 通过（createTool：一份声明 = Schema + 类型 + 校验拦截）");
  return 0;
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error("示例 07 失败:", e);
  process.exit(1);
});
