/**
 * 示例 03：多模态输入（ContentPart 数组）。需要 VL（视觉）模型，例如：
 *
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=Qwen/Qwen3-VL-8B-Instruct \
 *   npm run demo:03
 */
import { ReasoningDeltaEvent, TextDeltaEvent } from "../src/core/types/events.js";
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";
import { SEAgent } from "../src/runtime/agent.js";

const baseURL = process.env.SE_BASE_URL;
const apiKey = process.env.SE_API_KEY;
const modelName = process.env.SE_VL_MODEL ?? process.env.SE_MODEL;
if (!baseURL || !apiKey || !modelName) {
  console.error("请先设置环境变量 SE_BASE_URL / SE_API_KEY / SE_MODEL（需 VL 视觉模型，可用 SE_VL_MODEL 单独指定）");
  console.error("例如：SE_BASE_URL=https://api.siliconflow.cn/v1 SE_API_KEY=sk-.. SE_MODEL=Qwen/Qwen3-VL-8B-Instruct npm run demo:03");
  process.exit(1);
}

// 64x64 纯色 PNG（data URL 多模态输入；主流 VL 模型要求图片边长 > 28px）
const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAe0lEQVR4nO3PUQkAIBTAwBfJCPbPYRBD+HEIgwW4zdnr64YLGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLXjsAnx/QTxi8dMjAAAAAElFTkSuQmCC";

const model = createModel({ baseURL, model: modelName, apiKey });

const agent = new SEAgent({
  name: "vl-demo",
  systemPrompt: "你是视觉助手，描述用户提供的图片。",
  model,
  logger: silentLogger,
});

async function main(): Promise<number> {
  const run = agent.run([
    { type: "text", text: "这张图片里是什么？请简述。" },
    { type: "image_url", image_url: { url: TINY_PNG, detail: "low" } },
  ]);

  let output = "";
  let inReasoning = false;
  for await (const ev of run) {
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
  console.log(`status=${result.status} steps=${result.steps}`);

  const ok = result.status === "completed" && output.trim().length > 0;
  if (!ok) {
    console.error("❌ 示例 03 断言失败", result.error?.message ?? "");
    return 1;
  }
  console.log("✅ 示例 03 通过（多模态 parts 输入）");
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error("❌ 示例执行失败:", e);
    console.error("提示：请检查 SE_BASE_URL / SE_API_KEY / SE_MODEL 是否配置正确");
    process.exit(1);
  });
