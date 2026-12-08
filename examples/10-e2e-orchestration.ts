/**
 * 示例 10：Step 4 收口 e2e——子 Agent 委派（createAgentTool）+ PlanExecuteStrategy + 公共出口。
 * 本例全部 import 来自 src/index.ts（公共出口收口的直接验证）。
 *
 * 场景 1（离线、确定性）：PlanExecuteStrategy 阶段机——假模型按消息内容分支
 *   （规划 JSON → 两步执行 → 综合），断言步数（规划 1 + 执行 2 + 汇报 1 = 4）与输出；
 * 场景 2（离线）：委派深度防护——maxDepth 内层委派被拒，模型改为自己直接回答（孙 Agent 零调用）；
 * 场景 3（离线）：父 abort 级联——父取消，子 run 立即被取消（EventBus 事件可证）；
 * 场景 4（真机）：委派树——父委派子查知识库，EventBus 汇聚事件成树
 *   （子事件 parentRunId = 父 runId），父转述子答案；
 * 场景 5（真机）：委派 × 审批 × 持久化——子任务挂起等待审批（快照随子 Agent 的 store
 *   落盘），对派生的子 sessionId resumeRun 恢复后完成；
 * 场景 6（真机）：PlanExecuteStrategy + 工具——真模型规划/逐步执行/综合，断言计算结果。
 *
 * 前置（真机场景 4-6）：
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
 *   npm run demo:10
 */
import { rm } from "node:fs/promises";
import { z } from "zod";
import {
  CancelledError,
  EventBusImpl,
  ExternalInputRequiredEvent,
  InMemoryVectorStore,
  JsonFileStore,
  PlanExecuteStrategy,
  SEAgent,
  createAgentTool,
  createKnowledgeSearchTool,
  createModel,
  createTool,
  hashEmbedding,
  silentLogger,
} from "../src/index.js";
import type { LLMResponse, LLMStreamEvent, Model } from "../src/index.js";

const STORE_DIR = ".se-sessions-demo10";
const KNOWLEDGE = [
  "公司年会定于 2027 年 1 月 15 日在北京总部举行。",
  "差旅报销制度：员工单次差旅报销上限为 8000 元，需在出差结束后 15 天内提交。",
  "产品 SkyEye 的标准保修期为 24 个月，保修期内免费上门维修。",
  "访客进入办公室需要在前台登记，并由对接人带领。",
  "公司服务器例行维护时间为每周日 02:00-04:00。",
];
const embed = (text: string) => hashEmbedding(text);

// ---------- 离线测试件 ----------

/** 可编程假模型：按调用序次返回预设响应（不支持流式，Runner 自动降级 complete） */
function makeFakeModel(next: (callIndex: number) => LLMResponse): Model {
  let calls = 0;
  return {
    name: "fake-model",
    supportsStream: false,
    async complete() {
      return next(calls++);
    },
    async *stream(): AsyncGenerator<LLMStreamEvent> {},
  };
}

function textResponse(text: string): LLMResponse {
  return { message: { role: "assistant", content: text }, finishReason: "stop" };
}

function toolCallResponse(calls: Array<{ id: string; name: string; args?: Record<string, unknown> }>): LLMResponse {
  return {
    message: {
      role: "assistant",
      content: null,
      toolCalls: calls.map((c) => ({ id: c.id, name: c.name, arguments: JSON.stringify(c.args ?? {}) })),
    },
    finishReason: "tool_calls",
  };
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

async function waitUntil(cond: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert(cond(), `等待超时（${timeoutMs}ms）`);
}

// ---------- 场景 1（离线）：PlanExecuteStrategy 阶段机 ----------

async function scene1(): Promise<void> {
  const model = makeFakeModel((i) => {
    if (i === 0) return textResponse('{"steps": ["计算 12 乘 12", "计算 8 乘 7"]}');
    if (i === 1) return textResponse("第一步结果：144。");
    if (i === 2) return textResponse("第二步结果：56。");
    return textResponse("最终答案：144 + 56 = 200。");
  });
  const agent = new SEAgent({
    name: "plan-execute-offline",
    systemPrompt: "你是任务规划器。",
    model,
    strategy: (cfg) => new PlanExecuteStrategy(cfg),
    logger: silentLogger,
  });
  const result = await agent.run("分别计算 12*12 与 8*7，并给出总和。");
  assert(result.status === "completed", `场景 1 终态 ${result.status}：${result.error?.message}`);
  assert((result.output ?? "").includes("200"), `场景 1 输出缺 200：${result.output}`);
  assert(result.steps === 4, `场景 1 步数期望 4（规划+执行×2+汇报），实际 ${result.steps}`);
  console.log(`✅ 场景 1（离线）PlanExecute 阶段机：${result.steps} 步，输出「${result.output}」`);
}

// ---------- 场景 2（离线）：委派深度防护 ----------

async function scene2(): Promise<void> {
  let grandchildCalls = 0;
  const grandchild = new SEAgent({
    name: "grandchild",
    systemPrompt: "",
    model: makeFakeModel(() => {
      grandchildCalls++;
      return textResponse("孙 Agent 回答");
    }),
    logger: silentLogger,
  });
  const child = new SEAgent({
    name: "child",
    systemPrompt: "",
    model: makeFakeModel((i) =>
      i === 0
        ? toolCallResponse([{ id: "c1", name: "delegate_to_grandchild", args: { task: "继续委派" } }])
        : textResponse("深度受限，我直接回答：42"),
    ),
    logger: silentLogger,
  });
  child.registerTool(createAgentTool({ agent: grandchild, name: "delegate_to_grandchild" }));
  const parent = new SEAgent({
    name: "parent",
    systemPrompt: "",
    model: makeFakeModel((i) =>
      i === 0
        ? toolCallResponse([{ id: "p1", name: "delegate_to_child", args: { task: "帮我回答问题" } }])
        : textResponse("子回答：42"),
    ),
    logger: silentLogger,
  });
  parent.registerTool(createAgentTool({ agent: child, name: "delegate_to_child", maxDepth: 1 }));

  const result = await parent.run("测试委派");
  assert(result.status === "completed", `场景 2 终态 ${result.status}`);
  assert(grandchildCalls === 0, `场景 2 孙 Agent 不应被调用，实际 ${grandchildCalls} 次`);
  assert((result.output ?? "").includes("42"), `场景 2 输出缺 42：${result.output}`);
  console.log("✅ 场景 2（离线）深度防护：maxDepth 内层委派被拒（孙 Agent 零调用），子 Agent 改为直接回答");
}

// ---------- 场景 3（离线）：父 abort 级联 ----------

async function scene3(): Promise<void> {
  const bus = new EventBusImpl();
  let childStarted = false;
  let childCancelledEvent = false;

  // 子模型：一直挂着，直到信号中止（模拟长任务；不支持流式 → Runner 降级 complete）
  const childModel: Model = {
    name: "slow-child-model",
    supportsStream: false,
    complete(_req, opts) {
      childStarted = true;
      return new Promise<LLMResponse>((_, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new CancelledError("父 run 取消级联")), {
          once: true,
        });
      });
    },
    async *stream(): AsyncGenerator<LLMStreamEvent> {},
  };
  const child = new SEAgent({
    name: "slow-child",
    systemPrompt: "",
    model: childModel,
    eventBus: bus,
    logger: silentLogger,
  });
  bus.onAny((ev) => {
    if (ev.agentName === "slow-child" && ev.type === "run_cancelled") childCancelledEvent = true;
  });
  const parent = new SEAgent({
    name: "abort-parent",
    systemPrompt: "",
    model: makeFakeModel(() =>
      toolCallResponse([{ id: "p1", name: "delegate_to_slow_child", args: { task: "慢任务" } }]),
    ),
    eventBus: bus,
    logger: silentLogger,
  });
  parent.registerTool(createAgentTool({ agent: child, name: "delegate_to_slow_child" }));

  const run = parent.run("开始委派", { sessionId: "abort-cascade" });
  await waitUntil(() => childStarted, 3000);
  run.abort("测试中止");
  const result = await run;
  assert(result.status === "cancelled", `场景 3 父 run 终态应为 cancelled，实际 ${result.status}`);
  assert(childCancelledEvent, "场景 3 未见子 run 的 run_cancelled 事件（abort 未级联）");
  console.log("✅ 场景 3（离线）父 abort 级联：父取消 → 子 run 立即取消（run_cancelled 事件可证）");
}

// ---------- 场景 4（真机）：委派树 ----------

async function scene4(model: Model, bus: EventBusImpl, vectorStore: InMemoryVectorStore): Promise<boolean> {
  const child = new SEAgent({
    name: "kb-child",
    systemPrompt: "你是公司制度查询助手。涉及公司制度/事实时用 knowledge_search 查询后回答。回答用中文。",
    model,
    tools: [createKnowledgeSearchTool({ store: vectorStore, embed, topK: 2 })],
    eventBus: bus,
    logger: silentLogger,
    stream: false,
  });
  const parent = new SEAgent({
    name: "kb-parent",
    systemPrompt:
      "你不掌握任何公司制度。涉及公司制度/事实问题时，必须先调用 delegate_to_kb_child 委派子助手查询，再把结果转述给用户。回答用中文。",
    model,
    tools: [
      createAgentTool({
        agent: child,
        name: "delegate_to_kb_child",
        description: "把公司制度/事实查询任务委派给子助手（它能检索公司知识库）",
      }),
    ],
    eventBus: bus,
    logger: silentLogger,
    stream: false,
  });

  for (let attempt = 1; attempt <= 3; attempt++) {
    const childRuns = new Set<string>();
    const off = bus.onAny((ev) => {
      // 委派树断言：子 Agent 的事件都带 parentRunId = 父 runId
      if (ev.agentName === "kb-child" && ev.parentRunId) childRuns.add(`${ev.parentRunId}|${ev.runId}`);
    });
    const result = await parent.run("公司差旅报销上限是多少元？", { sessionId: `kb-delegate-${attempt}` });
    off();
    const linked = [...childRuns].some((pair) => pair.startsWith(result.runId));
    console.log(`第 ${attempt} 次尝试：[${result.status}] ${(result.output ?? "").slice(0, 80)}`);
    // 金额匹配兼容千分位写法（部分模型输出 "8,000" 而非 "8000"）
    const amountOk = (result.output ?? "").replace(/,/g, "").includes("8000");
    if (result.status === "completed" && amountOk && linked) {
      console.log(`✅ 场景 4（真机）委派树：子 run 事件 parentRunId=父 runId（${result.runId.slice(0, 8)}…），父转述答案含报销上限`);
      return true;
    }
    console.log("…重试（7B 模型输出有随机性）");
  }
  console.error("❌ 场景 4 断言失败：委派树或答案未达标");
  return false;
}

// ---------- 场景 5（真机）：委派 × 审批 × 持久化 ----------

async function scene5(model: Model, bus: EventBusImpl, store: JsonFileStore): Promise<boolean> {
  const approval = createTool({
    name: "request_approval",
    description: "提交订单审批，等待审批结果后返回（审批人可能长时间不在线）",
    schema: z.object({ orderId: z.string().describe("订单号") }),
    async execute({ orderId }, ctx) {
      ctx.run.emit("approval_required", { orderId });
      const d = (await ctx.suspend({ orderId }, { persist: true })) as { approved: boolean };
      return d?.approved ? `订单 ${orderId} 审批通过` : `订单 ${orderId} 被拒绝`;
    },
  });
  const child = new SEAgent({
    name: "approval-child",
    systemPrompt: "订单必须先用 request_approval 工具提交审批，拿到结果后告诉用户。回答用中文。",
    model,
    tools: [approval],
    store, // 子 Agent 的挂起快照落盘（跨进程可恢复）
    eventBus: bus,
    logger: silentLogger,
    stream: false,
  });
  const parent = new SEAgent({
    name: "approval-parent",
    systemPrompt:
      "订单审批必须委派子助手处理：调用 delegate_to_approval_child 提交审批；若返回挂起信息，如实告知用户等待审批。回答用中文。",
    model,
    tools: [
      createAgentTool({
        agent: child,
        name: "delegate_to_approval_child",
        description: "把订单审批任务委派给子助手（它负责提交审批并等待结果）",
      }),
    ],
    eventBus: bus,
    logger: silentLogger,
    stream: false,
  });

  for (let attempt = 1; attempt <= 3; attempt++) {
    let suspendId = "";
    let childSessionId = "";
    const off = bus.onAny((ev) => {
      if (ev instanceof ExternalInputRequiredEvent && ev.persist && ev.agentName === "approval-child") {
        suspendId = ev.id;
        childSessionId = ev.sessionId; // createAgentTool 派生的子会话（父会话:callId）
      }
    });
    const parentResult = await parent.run("帮我把订单 C500 提交审批", { sessionId: `approval-delegate-${attempt}` });
    off();
    if (!suspendId || !childSessionId.startsWith("approval-delegate-")) {
      console.log(`第 ${attempt} 次尝试：子任务未挂起（${parentResult.status}），重试`);
      continue;
    }
    // 断言 1：子任务挂起快照已随 store 落盘（paused + pending 批次）
    const persisted = await store.load(childSessionId);
    const pausedRecord = Object.values(persisted?.runs ?? {}).find((r) => r.status === "paused");
    assert(Boolean(pausedRecord), `场景 5 子任务挂起快照未落盘（${childSessionId}）`);
    console.log(`子任务已挂起并落盘（子会话 ${childSessionId.slice(0, 30)}…，挂起点 ${suspendId.slice(0, 8)}…）`);

    // 断言 2：对子会话 resumeRun 恢复，子任务拿到审批数据并完成
    const resumed = await child.resumeRun(childSessionId, { [suspendId]: { approved: true } });
    assert(resumed.status === "completed", `场景 5 恢复后终态 ${resumed.status}：${resumed.error?.message}`);
    assert((resumed.output ?? "").includes("通过"), `场景 5 恢复后输出缺「通过」：${resumed.output}`);
    // 断言 3：恢复消费旧挂起记录，新记录以 resumedFrom 溯源
    const after = await store.load(childSessionId);
    const stillPaused = Object.values(after?.runs ?? {}).some((r) => r.status === "paused");
    const newRecord = after?.runs[resumed.runId];
    assert(!stillPaused && newRecord?.resumedFrom === pausedRecord?.runId, "场景 5 旧挂起记录未消费或 resumedFrom 缺失");
    console.log(`✅ 场景 5（真机）委派 × 审批 × 持久化：子任务挂起落盘 → resumeRun 恢复 → 审批结果回传（resumedFrom 溯源）`);
    return true;
  }
  console.error("❌ 场景 5 断言失败：3 次尝试子任务均未挂起");
  return false;
}

// ---------- 场景 6（真机）：PlanExecuteStrategy + 工具 ----------

async function scene6(model: Model): Promise<boolean> {
  const calc = createTool({
    name: "calculator",
    description: "计算一个四则运算表达式（支持 + - * / 和括号），返回数值结果",
    schema: z.object({ expression: z.string().describe("如 (12+8)*2") }),
    async execute({ expression }) {
      if (!/^[0-9+\-*/().\s]+$/.test(expression)) return "仅支持数字与 + - * / ( )";
      return String(Function(`"use strict"; return (${expression})`)());
    },
  });
  const agent = new SEAgent({
    name: "plan-execute-real",
    systemPrompt: "你是严谨的计算助手。回答用中文。",
    model,
    tools: [calc],
    strategy: (cfg) => new PlanExecuteStrategy(cfg),
    logger: silentLogger,
    stream: false,
  });
  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = await agent.run("先规划再执行：分别计算 144+56 与 144*3，最后综合给出两个结果。", {
      sessionId: `plan-real-${attempt}`,
    });
    const output = result.output ?? "";
    console.log(`第 ${attempt} 次尝试：[${result.status}] steps=${result.steps} ${output.slice(0, 80)}`);
    if (result.status === "completed" && output.includes("200") && output.includes("432")) {
      console.log(`✅ 场景 6（真机）PlanExecute + 工具：${result.steps} 步完成规划/执行/汇报，结果含 200 与 432`);
      return true;
    }
  }
  console.error("❌ 场景 6 断言失败：未同时得到 200 与 432");
  return false;
}

async function main(): Promise<number> {
  await scene1();
  await scene2();
  await scene3();
  const baseURL = process.env.SE_BASE_URL;
  const apiKey = process.env.SE_API_KEY;
  if (!baseURL || !apiKey) {
    console.log("⏭ 未配置 SE_BASE_URL / SE_API_KEY，跳过真机场景 4-6");
    return 0;
  }
  const model = createModel({ baseURL, apiKey, model: process.env.SE_MODEL });
  const bus = new EventBusImpl();
  const vectorStore = new InMemoryVectorStore();
  await vectorStore.add(KNOWLEDGE.map((text, i) => ({ id: `kb_${i}`, text, vector: embed(text) })));
  const store = new JsonFileStore(STORE_DIR);
  try {
    if (!(await scene4(model, bus, vectorStore))) return 1;
    if (!(await scene5(model, bus, store))) return 1;
    if (!(await scene6(model))) return 1;
  } finally {
    await rm(STORE_DIR, { recursive: true, force: true });
  }
  console.log("✅ 示例 10 通过（委派树 + 深度防护 + abort 级联 + PlanExecute + 收口导出）");
  return 0;
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error("示例 10 失败:", e);
  process.exit(1);
});
