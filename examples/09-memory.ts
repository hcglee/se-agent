/**
 * 示例 09：记忆扩展——BufferMemory（对话记忆 + 压缩）、VectorMemory（知识注入 RAG）、
 * knowledge_search 工具（模型主动检索）、composeMemories（多记忆组合）。
 *
 * 场景 1（离线、确定性，不调用真实模型）：
 * 1. 记忆压缩（摘要路径）：合成历史超限触发压缩——摘要注入开头；初始切割点落在 tool 结果
 *    上时左移，保证 tool_call/tool_result 配对不拆散；
 * 2. 记忆压缩（截断路径）：不配摘要模型时直接保留最近 N 条；
 * 3. 检索原子件：hashEmbedding + InMemoryVectorStore 余弦检索排序 + knowledge_search 直调。
 *
 * 场景 2（真机，需 SE_* 环境变量）：composeMemories 组合 BufferMemory（对话记忆）与
 * VectorMemory（知识注入）——第二轮回答同时引用第一轮事实（工号 E2048）与知识库事实
 * （差旅报销上限 8000 元），证明两路记忆在同一次 run 里共同生效。
 *
 * 前置：
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
 *   npm run demo:09
 */
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";
import { SEAgent } from "../src/runtime/agent.js";
import { BufferMemory } from "../src/memory/buffer-memory.js";
import { createMemoryMiddleware } from "../src/middleware/memory-middleware.js";
import { composeMemories } from "../src/memory/compose.js";
import { hashEmbedding } from "../src/memory/vector/embedding.js";
import { InMemoryVectorStore } from "../src/memory/vector/in-memory-store.js";
import { VectorMemory } from "../src/memory/vector/vector-memory.js";
import { createKnowledgeSearchTool } from "../src/tools/knowledge-search.js";
import { ToolCallStartedEvent } from "../src/core/types/events.js";
import type { ChatMessage, LLMStreamEvent, Model } from "../src/core/types/llm.js";
import type { AgentRunResult, RunContext } from "../src/core/types/run.js";
import type { ToolContext } from "../src/core/types/tool.js";

// ---------- 共享知识库（场景 1 验证检索原子件，场景 2 真机复用同一份） ----------

const vectorStore = new InMemoryVectorStore();
// 同一知识库必须共用同一 embed（同一向量空间）：写入、VectorMemory 注入、knowledge_search 三处一致
const embed = (text: string) => hashEmbedding(text);
const KNOWLEDGE = [
  "公司年会定于 2027 年 1 月 15 日在北京总部举行。",
  "差旅报销制度：员工单次差旅报销上限为 8000 元，需在出差结束后 15 天内提交。",
  "产品 SkyEye 的标准保修期为 24 个月，保修期内免费上门维修。",
  "访客进入办公室需要在前台登记，并由对接人带领。",
  "公司服务器例行维护时间为每周日 02:00-04:00。",
];
const searchTool = createKnowledgeSearchTool({ store: vectorStore, embed, topK: 2 });

// ---------- 断言辅助 ----------

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

/** Chat Completions 成对约束校验：tool 消息必须紧跟其 assistant(toolCalls) */
function assertPairing(messages: ChatMessage[]): void {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "tool") {
      const prev = messages[i - 1];
      assert(
        prev && prev.role === "assistant" && prev.toolCalls?.some((c) => c.id === m.toolCallId),
        `第 ${i} 条 tool 消息缺少配对的 assistant(toolCalls)`,
      );
    }
    if (m.role === "assistant" && m.toolCalls?.length) {
      const next = messages[i + 1];
      assert(
        next && next.role === "tool" && m.toolCalls.some((c) => c.id === next.toolCallId),
        `第 ${i} 条 assistant(toolCalls) 与 tool 结果被拆散`,
      );
    }
  }
}

/** 离线直调 Memory/工具用的最小 RunContext */
function fakeRunCtx(sessionId: string): RunContext {
  return {
    runId: "offline",
    sessionId,
    agentName: "demo",
    step: 0,
    depth: 0,
    signal: new AbortController().signal,
    logger: silentLogger,
    emit: () => {},
    suspend: async () => undefined,
  };
}

/** 摘要假模型：complete 返回固定摘要（离线确定性，不调用真实服务） */
const fakeSummaryModel: Model = {
  name: "fake-summary-model",
  async complete() {
    return {
      message: {
        role: "assistant",
        content: "用户工号 E2048；此前查询过订单 A100（已发货）与 B200（配送中）状态。",
      },
      finishReason: "stop",
    };
  },
  async *stream(): AsyncGenerator<LLMStreamEvent> {},
};

// ---------- 场景 1（离线、确定性） ----------

function assistantToolCall(id: string, args: string): ChatMessage {
  return {
    role: "assistant",
    content: null,
    toolCalls: [{ id, name: "order_status", arguments: args }],
  };
}

function toolResult(id: string, text: string): ChatMessage {
  return { role: "tool", toolCallId: id, content: text };
}

/** 10 条合成历史（含两段完整工具调用对），模拟 Runner 的增量回写 */
function syntheticHistory(): ChatMessage[] {
  return [
    { role: "user", content: "我叫张伟，工号 E2048" },
    { role: "assistant", content: "好的，已记住。" },
    { role: "user", content: "帮我查订单 A100 的状态" },
    assistantToolCall("c1", '{"orderId":"A100"}'),
    toolResult("c1", "订单 A100 已发货"),
    { role: "assistant", content: "订单 A100 已发货，预计周三送达。" },
    { role: "user", content: "再查一下订单 B200 的状态" },
    assistantToolCall("c2", '{"orderId":"B200"}'),
    toolResult("c2", "订单 B200 配送中"),
    { role: "assistant", content: "订单 B200 配送中。" },
  ];
}

async function scene1(): Promise<void> {
  // 1a. 摘要路径：maxMessages=6 / keepRecent=2 → 初始切割点 10-2=8 正好落在 tool 结果上，
  // 验证"配对不拆散"会把切割点左移到它的 assistant(toolCalls)，两段工具对分别完整落在两侧。
  const memory = new BufferMemory({
    compression: { maxMessages: 6, keepRecent: 2, model: fakeSummaryModel },
  });
  const ctx = fakeRunCtx("compress-demo");
  await memory.append(ctx, syntheticHistory());
  const compressed = await memory.load(ctx);
  assert(compressed.length === 4, `压缩后应为 4 条（摘要 1 + 保留 3），实际 ${compressed.length}`);
  const summary = compressed[0];
  assert(
    summary.role === "user" &&
      typeof summary.content === "string" &&
      summary.content.includes("[早前对话摘要]") &&
      summary.content.includes("E2048"),
    "压缩后第一条应为摘要注入消息且保留旧事实",
  );
  assert(
    compressed[1].role === "assistant" && compressed[1].toolCalls?.length === 1,
    "保留区应从 assistant(toolCalls) 开始（切割点左移保护配对）",
  );
  assert(
    compressed[2].role === "tool" && compressed[2].toolCallId === compressed[1].toolCalls?.[0]?.id,
    "tool 结果应紧随其 assistant(toolCalls)",
  );
  assertPairing(compressed);
  console.log(`✅ 记忆压缩（摘要路径）：10 条 → ${compressed.length} 条，摘要注入开头，配对完整`);

  // 1b. 截断路径：不配摘要模型 → 超限旧消息直接截断，保留最近 3 条
  const truncMemory = new BufferMemory({ compression: { maxMessages: 6, keepRecent: 3 } });
  await truncMemory.append(ctx, syntheticHistory());
  const kept = await truncMemory.load(ctx);
  assert(kept.length === 3, `截断后应为 3 条，实际 ${kept.length}`);
  assert(
    !kept.some((m) => typeof m.content === "string" && m.content.includes("[早前对话摘要]")),
    "截断路径不应出现摘要消息",
  );
  assertPairing(kept);
  console.log(`✅ 记忆压缩（截断路径）：无摘要模型时保留最近 ${kept.length} 条，配对完整`);

  // 1c. 检索原子件：余弦检索排序 + knowledge_search 工具直调（离线确定性）
  await vectorStore.add(KNOWLEDGE.map((text, i) => ({ id: `kb_${i}`, text, vector: embed(text) })));
  const hits = await vectorStore.query(embed("差旅报销上限是多少"), 2);
  assert(hits.length === 2 && hits[0].text.includes("报销"), "余弦检索应把报销制度排在首位");
  const toolCtx: ToolContext = {
    run: fakeRunCtx("kb"),
    callId: "t1",
    signal: new AbortController().signal,
    suspend: async () => undefined,
  };
  const out = await searchTool.execute({ query: "差旅报销上限" }, toolCtx);
  const text = typeof out === "string" ? out : "content" in out ? out.content : "";
  assert(text.includes("8000"), "knowledge_search 应检索到报销上限 8000 元");
  console.log(`✅ 检索原子件：余弦 top-1 命中报销制度；knowledge_search 返回「${text.split("\n")[0]}…」`);
}

// ---------- 场景 2（真机）：composeMemories 多记忆组合 ----------

async function scene2(): Promise<boolean> {
  const baseURL = process.env.SE_BASE_URL;
  const apiKey = process.env.SE_API_KEY;
  if (!baseURL || !apiKey) {
    console.log("⏭ 未配置 SE_BASE_URL / SE_API_KEY，跳过真机场景 2");
    return true;
  }
  const model = createModel({ baseURL, apiKey, model: process.env.SE_MODEL });
  const bufferMemory = new BufferMemory(); // 进程内对话记忆；跨进程时传 store 背书（见示例 08）
  const vectorMemory = new VectorMemory({ store: vectorStore, embed, topK: 3 });
  const agent = new SEAgent({
    name: "memory-demo",
    systemPrompt:
      "你是公司助手。回答用中文，简洁准确。涉及公司制度、产品等事实信息时，使用知识库资料或 knowledge_search 工具查询。",
    model,
    tools: [searchTool],
    middleware: [createMemoryMiddleware(composeMemories(bufferMemory, vectorMemory))],
    logger: silentLogger,
    stream: false,
  });
  const sessionId = "memory-demo-session";

  // 第一轮：写入个人事实（BufferMemory 保存，第二轮 load 注入对话历史）
  const r1 = await agent.run("请记住：我的工号是 E2048。", { sessionId });
  if (r1.status !== "completed") {
    console.error(`❌ 第一轮 run 未完成：${r1.status} ${r1.error?.message}`);
    return false;
  }

  // 第二轮：同时引用对话记忆（E2048）与知识库（报销上限 8000）
  for (let attempt = 1; attempt <= 3; attempt++) {
    let usedSearch = false;
    const run = agent.run("我的工号是多少？另外公司差旅报销上限是多少元？", { sessionId });
    for await (const ev of run) {
      if (ev instanceof ToolCallStartedEvent && ev.call.name === "knowledge_search") usedSearch = true;
    }
    const r2: AgentRunResult = await run;
    const output = r2.output ?? "";
    console.log(
      `第 ${attempt} 次尝试：[${r2.status}] ${output.slice(0, 120)}${usedSearch ? "（已调用 knowledge_search）" : ""}`,
    );
    if (r2.status === "completed" && output.includes("E2048") && output.includes("8000")) {
      console.log("✅ 多记忆组合：第二轮同时引用了对话记忆（工号）与知识库事实（报销上限）");
      return true;
    }
    console.log("…重试（7B 模型输出有随机性）");
  }
  console.error("❌ 断言失败：3 次尝试均未同时命中 E2048 与 8000");
  return false;
}

async function main(): Promise<number> {
  await scene1();
  if (!(await scene2())) return 1;
  console.log("✅ 示例 09 通过（记忆压缩 + 知识注入 RAG + 多记忆组合）");
  return 0;
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error("示例 09 失败:", e);
  process.exit(1);
});
