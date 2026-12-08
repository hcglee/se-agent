/**
 * 示例 01：纯对话流式（reasoning + text delta）+ retry 中间件 + abort 取消。
 *
 * 运行（以硅基流动为例，推荐用思考模型体验 reasoning 流式）：
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=deepseek-ai/DeepSeek-R1-0528-Qwen3-8B \
 *   npm run demo:01
 */
import { RetryMiddleware } from "../src/middleware/retry.js";
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";
import { SEAgent } from "../src/runtime/agent.js";
import { ReasoningDeltaEvent, RunCancelledEvent, TextDeltaEvent } from "../src/core/types/events.js";

const baseURL = process.env.SE_BASE_URL;
const apiKey = process.env.SE_API_KEY;
const modelName = process.env.SE_MODEL;
if (!baseURL || !apiKey || !modelName) {
  console.error("请先设置环境变量 SE_BASE_URL / SE_API_KEY / SE_MODEL");
  console.error("例如：SE_BASE_URL=https://api.siliconflow.cn/v1 SE_API_KEY=sk-.. SE_MODEL=deepseek-ai/DeepSeek-R1-0528-Qwen3-8B npm run demo:01");
  process.exit(1);
}

// 传入 baseURL / 模型名 / apiKey，即得到可交互的 Model 对象
const model = createModel({ baseURL, model: modelName, apiKey });

const agent = new SEAgent({
  name: "chat-demo",
  systemPrompt: "你是 se-agent 的演示助手，回答简洁。",
  model,
  middleware: [new RetryMiddleware()],
  logger: silentLogger,
});

async function main(): Promise<number> {
  // A. 正常流式：思考模型会先吐 reasoning_content（思考链），再吐 content（正文）
  console.log("=== A. 流式对话（思考链 + 文本 delta） ===");
  const run = agent.run("你好，请用两三句话介绍你自己。");
  let output = "";
  let inReasoning = false;
  for await (const ev of run) {
    // instanceof 判别事件子类：收窄即得完整字段类型
    if (ev instanceof ReasoningDeltaEvent) {
      if (!inReasoning) {
        inReasoning = true;
        process.stdout.write("\x1b[2m┌────── 思考过程 ──────┐\x1b[0m\n");
      }
      process.stdout.write(`\x1b[2m${ev.delta}\x1b[0m`);
    } else if (ev instanceof TextDeltaEvent) {
      if (inReasoning) {
        inReasoning = false;
        process.stdout.write("\n\x1b[2m└────── 思考结束 ──────┘\x1b[0m\n");
      }
      output += ev.delta;
      process.stdout.write(ev.delta);
    }
  }
  if (inReasoning) process.stdout.write("\n\x1b[2m└────── 思考结束 ──────┘\x1b[0m\n");
  process.stdout.write("\n");
  const result = await run; // 唯一取结果方式：await run（Thenable）
  if (result.status !== "completed" || !output.trim()) {
    console.error("\n❌ A 阶段失败:", result.status, result.error?.message);
    return 1;
  }
  console.log(`\n[usage] prompt=${result.usage?.promptTokens} completion=${result.usage?.completionTokens} steps=${result.steps}`);

  // B. abort：收到首个文本 delta 后立即取消，流式生成中途停下
  console.log("\n=== B. abort 取消 ===");
  const run2 = agent.run("请写一段 200 字左右描写秋天的短文。");
  let inReasoning2 = false;
  let aborted = false;
  for await (const ev of run2) {
    if (ev instanceof ReasoningDeltaEvent) {
      if (!inReasoning2) {
        inReasoning2 = true;
        process.stdout.write("\x1b[2m┌────── 思考过程 ──────┐\x1b[0m\n");
      }
      process.stdout.write(`\x1b[2m${ev.delta}\x1b[0m`);
    } else if (ev instanceof TextDeltaEvent) {
      if (inReasoning2) {
        inReasoning2 = false;
        process.stdout.write("\n\x1b[2m└────── 思考结束 ──────┘\x1b[0m\n");
      }
      if (!aborted) {
        aborted = true;
        run2.abort("演示取消");
      }
    }
    if (ev instanceof RunCancelledEvent) console.log("收到 run_cancelled:", ev.reason);
  }
  if (inReasoning2) process.stdout.write("\n\x1b[2m└────── 思考结束 ──────┘\x1b[0m\n");
  process.stdout.write("\n");
  const result2 = await run2;
  if (result2.status !== "cancelled") {
    console.error("❌ B 阶段应为 cancelled，实际:", result2.status);
    return 1;
  }

  // C. 深度思考开关（RunOptions.providerOptions 透传）：需要支持开关的混合思考模型，如 Qwen/Qwen3-8B。
  //    未设置 SE_THINKING_MODEL 时跳过（普通/思考模型无此开关，参数会被忽略或报错）。
  const thinkingModel = process.env.SE_THINKING_MODEL;
  if (thinkingModel) {
    console.log("\n=== C. 深度思考开关（providerOptions 透传） ===");
    const thinkAgent = new SEAgent({
      name: "thinking-demo",
      systemPrompt: "你是简洁的中文问答助手，直接给出结论。",
      model: createModel({ baseURL, apiKey, model: thinkingModel }),
      logger: silentLogger,
    });
    const countReasoning = async (providerOptions: Record<string, unknown>): Promise<number> => {
      const run = thinkAgent.run("9.9 和 9.11 哪个大？", { providerOptions });
      let reasoning = 0;
      for await (const ev of run) {
        if (ev instanceof ReasoningDeltaEvent) reasoning++;
      }
      const result = await run;
      if (result.status !== "completed") {
        console.error("❌ C 阶段运行失败:", result.error?.message);
        process.exit(1);
      }
      return reasoning;
    };
    const on = await countReasoning({ enable_thinking: true });
    const off = await countReasoning({ enable_thinking: false });
    console.log(`enable_thinking=true: ${on} 个思考片段；enable_thinking=false: ${off} 个思考片段`);
    if (!(on > 0 && off === 0)) {
      console.error("❌ C 阶段断言失败：思考开关未生效（所选模型/服务商可能不支持 enable_thinking）");
      return 1;
    }
    console.log("✅ C 阶段通过（providerOptions 透传：同一模型按 run 切换深度思考）");
  }

  console.log("\n✅ 示例 01 通过（流式 + 思考链 + abort）");
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error("❌ 示例执行失败:", e);
    console.error("提示：请检查 SE_BASE_URL / SE_API_KEY / SE_MODEL 是否配置正确");
    process.exit(1);
  });
