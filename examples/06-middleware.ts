/**
 * 示例 06：分阶段洋葱中间件（onLLMCall / onActing）。
 *
 * - 缓存中间件（onLLMCall）：命中缓存时**不调用 next()** 即接管阶段——请求根本
 *   不会到达模型服务（短路语义，对齐 AgentScope middleware 设计）。
 * - 计时中间件（onLLMCall + onActing）：演示一个 AgentMiddleware 实现两个阶段，
 *   LLM 调用与工具执行批次分别计时。
 * - next(patch?) 显式覆盖：onActing 里对调用做补丁（本例仅演示形态）。
 *
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
 *   npm run demo:06
 */
import type { AgentMiddleware } from "../src/core/types/middleware.js";
import type { LLMResponse } from "../src/core/types/llm.js";
import type { Tool } from "../src/core/types/tool.js";
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";
import { SEAgent } from "../src/runtime/agent.js";

const baseURL = process.env.SE_BASE_URL;
const apiKey = process.env.SE_API_KEY;
if (!baseURL || !apiKey) {
  console.error("缺少环境变量。示例：\n  SE_BASE_URL=https://api.siliconflow.cn/v1 SE_API_KEY=sk-.. SE_MODEL=Qwen/Qwen2.5-7B-Instruct npm run demo:06");
  process.exit(1);
}

const model = createModel({
  baseURL,
  model: process.env.SE_MODEL ?? "Qwen/Qwen2.5-7B-Instruct",
  apiKey,
});

/** 缓存中间件：以"最后一条用户消息"为键；命中则短路，不调 next() */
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
        return; // 不调 next()：实际 Provider 调用不会发生
      }
      await next();
      store.set(key, scope.response!);
    },
  };
}

/** 计时中间件：一个实现同时挂两个阶段 */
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

/** run 级收尾中间件（onRun）：整次 run 包裹，含错误传播 */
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

const calculator: Tool<{ expression: string }> = {
  name: "calculator",
  description: "计算一个数学表达式的值",
  parameters: {
    type: "object",
    properties: { expression: { type: "string", description: "合法的算术表达式" } },
    required: ["expression"],
  },
  async execute({ expression }) {
    if (!/^[\d+\-*/().\s]+$/.test(expression)) throw new Error("表达式含有不允许的字符");
    return `${expression} = ${Function(`"use strict"; return (${expression})`)()}`;
  },
};

async function main(): Promise<number> {
  // ---------- Part A：缓存短路 ----------
  {
    const cache = cacheMiddleware();
    const agent = new SEAgent({
      name: "cache-demo",
      systemPrompt: "你是简洁的中文问答助手。",
      model,
      middleware: [cache],
      logger: silentLogger,
    });

    const first = await agent.run("用一句话解释什么是递归");
    const firstOut = first.output ?? "";
    const second = await agent.run("用一句话解释什么是递归"); // 相同输入 → 命中缓存
    console.log(`第一次输出: ${firstOut}`);
    console.log(`第二次输出: ${second.output}`);

    if (cache.hits() < 1) {
      console.error("❌ Part A 断言失败：缓存未命中");
      return 1;
    }
    if (second.output !== firstOut) {
      console.error("❌ Part A 断言失败：缓存返回与首次不一致");
      return 1;
    }
    console.log("✅ Part A 通过（onLLMCall 短路：相同问题第二次直接由缓存应答）");
  }

  // ---------- Part B：双阶段计时 ----------
  {
    const agent = new SEAgent({
      name: "timing-demo",
      systemPrompt: "需要计算时必须调用 calculator 工具，严禁心算；拿到结果后用中文给出简洁答案。",
      model,
      tools: [calculator],
      middleware: [runAuditMiddleware(), timingMiddleware()],
      logger: silentLogger,
    });

    // 模型偶尔不调工具，最多尝试 3 次
    let result;
    for (let attempt = 1; attempt <= 3; attempt++) {
      result = await agent.run("帮我计算 (123 + 456) * 2");
      if (result.status === "completed" && (result.output ?? "").includes("1158")) break;
      console.log(`  Part B 第 ${attempt} 次尝试未通过：${result.output ?? result.error?.message}`);
    }
    console.log(`输出: ${result!.output}`);
    if (result!.status !== "completed" || !(result!.output ?? "").includes("1158")) {
      console.error("❌ Part B 失败:", result!.error?.message ?? "输出缺少 1158");
      return 1;
    }
    console.log("✅ Part B 通过（onRun + onLLMCall + onActing 三阶段洋葱链）");
  }

  console.log("✅ 示例 06 通过（分阶段洋葱中间件）");
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error("❌ 示例执行失败:", e);
    process.exit(1);
  });
