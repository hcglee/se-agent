/**
 * 示例 09：记忆中间件——MemoryMiddleware（对话记忆 + 压缩 + store 背书）、
 * KnowledgeMiddleware（知识注入 RAG）、knowledge_search 工具（模型主动检索）、
 * 多记忆组合 = middleware 数组挂多个中间件。
 *
 * 场景 1（离线、确定性，不调用真实模型）：
 * 1a. 记忆压缩（摘要路径）：agent run 端到端驱动——3 轮积累 10 条历史（含两段完整工具
 *     调用对），第 4 轮取历史时超限触发压缩（maxMessages=6/keepRecent=2）：摘要注入开头；
 *     初始切割点落在 tool 结果上时左移，保证 tool_call/tool_result 配对不拆散；
 *     memory_compacted 类型化事件断言（instanceof 判别，字段强类型）；
 * 1b. 记忆压缩（截断路径）：不配摘要模型时直接保留最近 N 条；
 * 1c. 检索原子件：hashEmbedding + InMemoryVectorStore 余弦检索排序 + knowledge_search 直调；
 * 1d. store 背书跨进程：JsonFileStore 落盘 → "重启"新 Agent（同 store 目录）接续历史。
 *
 * 场景 2（真机，需 SE_* 环境变量）：双中间件挂载（MemoryMiddleware 对话记忆 +
 * KnowledgeMiddleware 知识注入，多记忆组合即多中间件挂载）——第二轮回答同时引用第一轮
 * 事实（工号 E2048）与知识库事实（差旅报销上限 8000 元），证明两路记忆在同一次 run 里共同生效。
 *
 * 前置：
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
 *   npm run demo:09
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";
import { SEAgent } from "../src/runtime/agent.js";
import { MemoryMiddleware } from "../src/middleware/memory-middleware.js";
import { KnowledgeMiddleware } from "../src/middleware/knowledge-middleware.js";
import { hashEmbedding } from "../src/memory/vector/embedding.js";
import { InMemoryVectorStore } from "../src/memory/vector/in-memory-store.js";
import { createKnowledgeSearchTool } from "../src/tools/knowledge-search.js";
import { createTool } from "../src/tools/zod-tool.js";
import { JsonFileStore } from "../src/persistence/json-file-store.js";
import { MemoryCompactedEvent, ToolCallStartedEvent } from "../src/core/types/events.js";
import type { ChatMessage, LLMStreamEvent, Model } from "../src/core/types/llm.js";
import type { AgentRunResult, RunContext } from "../src/core/types/run.js";
import type { ToolContext } from "../src/core/types/tool.js";

// ---------- 共享知识库（场景 2 真机复用；场景 1c 用局部实例避免重复索引） ----------

const vectorStore = new InMemoryVectorStore();
// 同一知识库必须共用同一 embed（同一向量空间）：写入、KnowledgeMiddleware 注入、knowledge_search 三处一致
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

/** 离线直调工具用的最小 RunContext（ToolContext.run） */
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

/** 脚本假模型：按预设剧本逐次应答（text 或 toolCalls），并记录每次请求的消息快照 */
interface ScriptStep {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
}

function fakeScriptModel(script: ScriptStep[], snapshots: ChatMessage[][]): Model {
  let i = 0;
  return {
    name: "fake-script-model",
    async complete(req) {
      snapshots.push(req.messages);
      const step = script[i++] ?? { text: "好的。" };
      return {
        message: step.toolCalls
          ? {
              role: "assistant",
              content: null,
              toolCalls: step.toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
            }
          : { role: "assistant", content: step.text ?? "好的。" },
        finishReason: step.toolCalls ? "tool_calls" : "stop",
      };
    },
    async *stream(): AsyncGenerator<LLMStreamEvent> {},
  };
}

/** 离线订单查询工具：让 ReAct 循环真实走一遍 工具调用 → 工具结果 往返 */
const orderTool = createTool({
  name: "order_status",
  description: "查询订单状态",
  schema: z.object({ orderId: z.string().describe("订单号") }),
  execute: async (args) => (args.orderId === "A100" ? "订单 A100 已发货" : "订单 B200 配送中"),
});

/** 3 轮脚本：积累 10 条会话历史（2 + 4 + 4，含两段完整工具调用对），第 4 轮触发压缩 */
function historyBuildScript(): ScriptStep[] {
  return [
    { text: "好的，已记住。" },
    { toolCalls: [{ id: "c1", name: "order_status", arguments: '{"orderId":"A100"}' }] },
    { text: "订单 A100 已发货，预计周三送达。" },
    { toolCalls: [{ id: "c2", name: "order_status", arguments: '{"orderId":"B200"}' }] },
    { text: "订单 B200 配送中。" },
  ];
}

async function runScripted(
  script: ScriptStep[],
  middleware: MemoryMiddleware,
  snapshots: ChatMessage[][],
): Promise<{ compacted: MemoryCompactedEvent[] }> {
  const compacted: MemoryCompactedEvent[] = [];
  const agent = new SEAgent({
    name: "memory-demo",
    systemPrompt: "你是订单助手。回答用中文。",
    model: fakeScriptModel(script, snapshots),
    tools: [orderTool],
    middleware: [middleware],
    logger: silentLogger,
    stream: false,
  });
  const sessionId = "compress-demo";
  // 前 3 轮积累 10 条历史；第 4 轮取历史时 10 > 6 触发压缩（历史构建脚本第 6 步 = 触发轮应答）
  const inputs = ["我叫张伟，工号 E2048，请记住。", "帮我查订单 A100 的状态", "再查一下订单 B200 的状态", "我们聊到哪了？"];
  for (const input of inputs) {
    const run = agent.run(input, { sessionId });
    for await (const ev of run) {
      if (ev instanceof MemoryCompactedEvent) compacted.push(ev);
    }
    await run;
  }
  return { compacted };
}

async function scene1(): Promise<void> {
  // 1a. 摘要路径：maxMessages=6 / keepRecent=2 → 初始切割点 10-2=8 正好落在 tool 结果上，
  // 验证"配对不拆散"会把切割点左移到它的 assistant(toolCalls)——两段工具对分别完整落在两侧。
  const snapshots1a: ChatMessage[][] = [];
  const { compacted } = await runScripted(
    [...historyBuildScript(), { text: "好的。" }],
    new MemoryMiddleware({ compression: { maxMessages: 6, keepRecent: 2, model: fakeSummaryModel } }),
    snapshots1a,
  );
  assert(compacted.length === 1, `应触发一次 memory_compacted，实际 ${compacted.length}`);
  const ev = compacted[0];
  assert(
    ev.before === 10 && ev.after === 4 && ev.removed === 6 && ev.summarized === true,
    `压缩事件字段应为 before=10/after=4/removed=6/summarized=true，实际 ${ev.before}/${ev.after}/${ev.removed}/${ev.summarized}`,
  );
  // 第 4 轮首次 LLM 调用的请求快照：system + 压缩后历史 4 条 + 本次 user
  const req = snapshots1a[snapshots1a.length - 1];
  assert(req.length === 6, `第 4 轮请求应为 6 条（system + 历史 4 + user），实际 ${req.length}`);
  const history = req.slice(1, 5);
  const summary = history[0];
  assert(
    summary.role === "user" &&
      typeof summary.content === "string" &&
      summary.content.includes("[早前对话摘要]") &&
      summary.content.includes("E2048"),
    "压缩后第一条应为摘要注入消息且保留旧事实",
  );
  assert(
    history[1].role === "assistant" && history[1].toolCalls?.length === 1,
    "保留区应从 assistant(toolCalls) 开始（切割点左移保护配对）",
  );
  assert(
    history[2].role === "tool" && history[2].toolCallId === history[1].toolCalls?.[0]?.id,
    "tool 结果应紧随其 assistant(toolCalls)",
  );
  assertPairing(history);
  console.log(`✅ 记忆压缩（摘要路径）：10 条 → ${ev.after} 条，摘要注入开头，配对完整，事件可观测`);

  // 1b. 截断路径：不配摘要模型 → 超限旧消息直接截断，保留最近 3 条
  const snapshots1b: ChatMessage[][] = [];
  await runScripted(
    [...historyBuildScript(), { text: "好的。" }],
    new MemoryMiddleware({ compression: { maxMessages: 6, keepRecent: 3 } }),
    snapshots1b,
  );
  const req1b = snapshots1b[snapshots1b.length - 1];
  const history1b = req1b.slice(1, 4);
  assert(history1b.length === 3, `截断后历史应为 3 条，实际 ${history1b.length}`);
  assert(
    !history1b.some((m) => typeof m.content === "string" && m.content.includes("[早前对话摘要]")),
    "截断路径不应出现摘要消息",
  );
  assertPairing(history1b);
  console.log(`✅ 记忆压缩（截断路径）：无摘要模型时保留最近 ${history1b.length} 条，配对完整`);

  // 1c. 检索原子件：余弦检索排序 + knowledge_search 工具直调（离线确定性；局部 store 防重复索引）
  const kbStore = new InMemoryVectorStore();
  await kbStore.add(KNOWLEDGE.map((text, i) => ({ id: `kb_${i}`, text, vector: embed(text) })));
  const hits = await kbStore.query(embed("差旅报销上限是多少"), 2);
  assert(hits.length === 2 && hits[0].text.includes("报销"), "余弦检索应把报销制度排在首位");
  const localSearchTool = createKnowledgeSearchTool({ store: kbStore, embed, topK: 2 });
  const toolCtx: ToolContext = {
    run: fakeRunCtx("kb"),
    callId: "t1",
    signal: new AbortController().signal,
    suspend: async () => undefined,
  };
  const out = await localSearchTool.execute({ query: "差旅报销上限" }, toolCtx);
  const text = typeof out === "string" ? out : "content" in out ? out.content : "";
  assert(text.includes("8000"), "knowledge_search 应检索到报销上限 8000 元");
  console.log(`✅ 检索原子件：余弦 top-1 命中报销制度；knowledge_search 返回「${text.split("\n")[0]}…」`);

  // 1d. store 背书跨进程：JsonFileStore 落盘 → "重启"新 Agent（同 store 目录）接续历史
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "se-agent-demo09-"));
  try {
    const store = new JsonFileStore(dir);
    const snapshots1d: ChatMessage[][] = [];
    const agentA = new SEAgent({
      name: "mem-store-a",
      systemPrompt: "你是记忆测试助手。",
      model: fakeScriptModel([{ text: "已记住工号。" }, { text: "已记住订单。" }], snapshots1d),
      middleware: [new MemoryMiddleware({ store })],
      logger: silentLogger,
      stream: false,
    });
    const sessionId = "store-demo";
    await agentA.run("请记住：我的工号是 E2048。", { sessionId });
    await agentA.run("请记住：订单 A100 已发货。", { sessionId });
    // "重启"：全新 Agent + 全新中间件实例，只共享同一个 store 目录
    const snapshotsB: ChatMessage[][] = [];
    const agentB = new SEAgent({
      name: "mem-store-b",
      systemPrompt: "你是记忆测试助手。",
      model: fakeScriptModel([{ text: "好的。" }], snapshotsB),
      middleware: [new MemoryMiddleware({ store: new JsonFileStore(dir) })],
      logger: silentLogger,
      stream: false,
    });
    await agentB.run("我的工号和订单状态分别是什么？", { sessionId });
    const req1d = snapshotsB[0];
    const history1d = req1d.slice(1, req1d.length - 1);
    assert(history1d.length === 4, `重启后应从 store 恢复 4 条历史，实际 ${history1d.length}`);
    assert(
      history1d.some((m) => String(m.content).includes("E2048")) &&
        history1d.some((m) => String(m.content).includes("A100")),
      "恢复的历史应含前两轮写入的事实（E2048 与 A100）",
    );
    console.log("✅ store 背书跨进程：重启后新 Agent 从 JsonFileStore 接续前两轮历史");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- 场景 2（真机）：多记忆组合 = 双中间件挂载 ----------

async function scene2(): Promise<boolean> {
  const baseURL = process.env.SE_BASE_URL;
  const apiKey = process.env.SE_API_KEY;
  if (!baseURL || !apiKey) {
    console.log("⏭ 未配置 SE_BASE_URL / SE_API_KEY，跳过真机场景 2");
    return true;
  }
  const model = createModel({ baseURL, apiKey, model: process.env.SE_MODEL });
  const agent = new SEAgent({
    name: "memory-demo",
    systemPrompt:
      "你是公司助手。回答用中文，简洁准确。涉及公司制度、产品等事实信息时，使用知识库资料或 knowledge_search 工具查询。",
    model,
    tools: [searchTool],
    // 多记忆组合：对话记忆（MemoryMiddleware）+ 知识注入（KnowledgeMiddleware）各挂一个中间件，
    // 洋葱序天然成立——历史垫在 system 之后，知识块追加进 system，互不冲突
    middleware: [
      new MemoryMiddleware(), // 进程内对话记忆；跨进程时传 { store } 背书（见示例 08）
      new KnowledgeMiddleware({ documents: KNOWLEDGE, store: vectorStore, embed, topK: 3 }),
    ],
    logger: silentLogger,
    stream: false,
  });
  const sessionId = "memory-demo-session";

  // 第一轮：写入个人事实（记忆中间件保存，第二轮 load 注入对话历史）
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
  console.log("✅ 示例 09 通过（记忆中间件：压缩 + store 背书 + RAG + 双中间件挂载）");
  return 0;
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error("示例 09 失败:", e);
  process.exit(1);
});
