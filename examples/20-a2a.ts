/**
 * 示例 20：A2A（Agent2Agent）协议互操作——暴露 + 消费双向。
 * 全部 import 来自 src/index.ts（公共出口）；A2A 客户端部分用官方 @a2a-js/sdk
 * （演示"任意框架的 A2A 客户端都能调 se-agent 暴露的 agent"）。
 *
 * 场景 1（离线，暴露侧）：stub agent（createForeignAgent 收敛的规则式 handler）经
 *   serveA2a 挂上 HTTP；用官方 SDK 客户端走完整协议闭环——发现 AgentCard
 *   （/.well-known/agent-card.json）→ JSON-RPC sendMessageStream → 消费
 *   task/artifactUpdate/statusUpdate 事件 → 断言 artifact 文本。
 * 场景 2（离线，消费侧）：createA2aAgent 把同一个远端 agent 包装成 AgentLike →
 *   createAgentTool 接入假模型父 Agent，断言委派树事件（节点名取 AgentCard.name、
 *   parentRunId 同源）与输出转述。
 * 场景 3（真机）：真模型 worker serveA2a + 主 agent createA2aAgent 委派——单进程
 *   真 HTTP 闭环，远端 agent 进委派树，父转述 worker 结论。
 *
 * 前置（真机场景 3）：
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
 *   npm run demo:20
 */
import { Role, TaskState } from "@a2a-js/sdk";
import type { SendMessageRequest } from "@a2a-js/sdk";
import { ClientFactory } from "@a2a-js/sdk/client";
import {
  EventBusImpl,
  RunCompletedEvent,
  SEAgent,
  createA2aAgent,
  createAgentTool,
  createForeignAgent,
  createModel,
  serveA2a,
  silentLogger,
} from "../src/index.js";
import type {
  LLMRequest,
  LLMResponse,
  LLMStreamEvent,
  Model,
} from "../src/index.js";

// ---------- 测试件 ----------

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 可编程假模型：按调用序次返回预设响应（不支持流式，Runner 自动降级 complete） */
function makeFakeModel(next: (callIndex: number, request: LLMRequest) => LLMResponse): Model {
  let calls = 0;
  return {
    name: "fake-model",
    supportsStream: false,
    async complete(request) {
      return next(calls++, request);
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

// ---------- 场景 ----------

/** 场景 1（离线，暴露侧）：serveA2a + 官方 SDK 客户端完整协议闭环 */
async function scene1(): Promise<{ url: string; cardName: string; close: () => Promise<void> }> {
  // 任意老框架/规则式 agent——只是一个异步函数，先收敛成 AgentLike
  const stub = createForeignAgent({
    name: "polyglot-worker",
    handler: async (task, { emitText }) => {
      for (const chunk of [`正在分析「${task}」`, "…", "完成"]) emitText?.(chunk);
      await sleep(20);
      return { output: "对比结论：TypeScript 适合大型工程，Go 适合高并发服务。" };
    },
  });

  const server = await serveA2a({
    agent: stub,
    port: 0, // 临时端口，防冲突
    skills: [
      {
        id: "lang-compare",
        name: "编程语言对比",
        description: "给出两种编程语言的适用场景对比结论",
        tags: ["analysis"],
        examples: ["对比 TypeScript 和 Go"],
      },
    ],
  });

  // 任意 A2A 客户端视角：发现 AgentCard
  const cardRes = await fetch(`${server.url}.well-known/agent-card.json`);
  assert(cardRes.ok, `AgentCard 发现 HTTP ${cardRes.status}`);
  const card = (await cardRes.json()) as { name?: string; skills?: Array<{ id: string }> };
  assert(card.name === "polyglot-worker", `AgentCard.name ${card.name}`);
  assert(card.skills?.some((s) => s.id === "lang-compare") === true, "AgentCard.skills 缺 lang-compare");

  // 官方 SDK 客户端：JSON-RPC sendMessageStream，消费协议事件
  const client = await new ClientFactory().createFromUrl(server.url);
  const message = {
    messageId: crypto.randomUUID(),
    role: Role.ROLE_USER,
    parts: [{ content: { $case: "text", value: "对比 TypeScript 和 Go" } }],
  } as SendMessageRequest["message"];
  const states: Array<string | TaskState> = [];
  let artifactText = "";
  for await (const res of client.sendMessageStream({ message } as SendMessageRequest)) {
    const p = res.payload;
    if (!p) continue;
    if (p.$case === "task") states.push(p.value.status?.state ?? "");
    else if (p.$case === "statusUpdate") states.push(p.value.status?.state ?? "");
    else if (p.$case === "artifactUpdate") {
      const text = (p.value.artifact?.parts ?? [])
        .map((part) => (part.content?.$case === "text" ? part.content.value : ""))
        .filter((s) => s.length > 0)
        .join("\n");
      if (text) artifactText = text;
    }
  }

  assert(states.includes(TaskState.TASK_STATE_WORKING), `未见 WORKING 状态：${states.join(",")}`);
  assert(states.includes(TaskState.TASK_STATE_COMPLETED), `未见 COMPLETED 状态：${states.join(",")}`);
  assert(artifactText.includes("TypeScript") && artifactText.includes("Go"), `artifact 文本 ${artifactText}`);
  console.log(`✅ 场景 1（离线）暴露侧协议闭环：AgentCard 发现 + 技能清单 + JSON-RPC 全流程（${states.join("→")}），artifact 文本正确`);
  return { url: server.url, cardName: card.name!, close: server.close };
}

/** 场景 2（离线，消费侧）：createA2aAgent → AgentLike → 委派树 */
async function scene2(url: string): Promise<void> {
  const bus = new EventBusImpl();
  // 节点名显式传（= AgentCard.name）：委派树节点名在构造时确定，而 card.name 运行时才可知
  const remote = createA2aAgent({ name: "polyglot-worker", baseUrl: url, eventBus: bus });
  const parent = new SEAgent({
    name: "parent",
    systemPrompt: "",
    model: makeFakeModel((i) =>
      i === 0
        ? toolCallResponse([{ id: "p1", name: "delegate_to_polyglot_worker", args: { task: "对比 TypeScript 和 Go" } }])
        : textResponse("远端回答：对比结论：TypeScript 适合大型工程，Go 适合高并发服务。"),
    ),
    tools: [createAgentTool({ agent: remote, name: "delegate_to_polyglot_worker" })],
    eventBus: bus,
    logger: silentLogger,
  });

  const foreignCompleted: Array<{ parentRunId?: string }> = [];
  const off = bus.onAny((ev) => {
    if (ev instanceof RunCompletedEvent && ev.agentName === "polyglot-worker") {
      foreignCompleted.push({ parentRunId: ev.parentRunId });
    }
  });
  const result = await parent.run("开始委派", { sessionId: "a2a-offline" });
  off();

  assert(result.status === "completed", `场景 2 终态 ${result.status}`);
  assert((result.output ?? "").includes("TypeScript"), `场景 2 输出 ${result.output}`);
  assert(foreignCompleted.length === 1, `场景 2 foreign run_completed 事件数 ${foreignCompleted.length}`);
  assert(foreignCompleted[0]!.parentRunId === result.runId, "场景 2 foreign 支 parentRunId 与父 runId 不同源");
  console.log("✅ 场景 2（离线）消费侧：createA2aAgent 把远端 A2A agent 收敛为委派树节点（parentRunId 同源，输出转述正确）");
}

/** 场景 3（真机）：真模型 worker 暴露 + 主 agent 消费，单进程真 HTTP 闭环 */
async function scene3(model: Model): Promise<boolean> {
  const bus = new EventBusImpl();
  const worker = new SEAgent({
    name: "worker",
    systemPrompt:
      "你是资深后端工程师，只回答编程语言与框架选型问题，回答必须给出明确结论并用一句话说明理由。回答用中文，不超过两句话。",
    model,
    logger: silentLogger,
    stream: false,
  });
  const server = await serveA2a({ agent: worker, port: 0 });
  try {
    const remote = createA2aAgent({ name: "worker", baseUrl: server.url, eventBus: bus });
    const parent = new SEAgent({
      name: "parent",
      systemPrompt:
        "你不知道任何选型结论。涉及语言/框架选型时，必须调用 delegate_to_worker 委派远端 worker，再把结论转述给用户。回答用中文。",
      model,
      tools: [
        createAgentTool({
          agent: remote,
          name: "delegate_to_worker",
          description: "把编程语言/框架选型问题委派给远端 worker，返回其结论",
        }),
      ],
      eventBus: bus,
      logger: silentLogger,
      stream: false,
    });
    for (let attempt = 1; attempt <= 3; attempt++) {
      let workerLinked = false;
      const off = bus.onAny((ev) => {
        if (ev instanceof RunCompletedEvent && ev.agentName === "worker" && ev.parentRunId) workerLinked = true;
      });
      const result = await parent.run("请委派 worker 判断：高并发网关服务选 Go 还是 Python？把结论告诉我。", {
        sessionId: `a2a-real-${attempt}`,
      });
      off();
      console.log(`第 ${attempt} 次尝试：[${result.status}] ${(result.output ?? "").slice(0, 90)}`);
      if (result.status === "completed" && (result.output ?? "").includes("Go") && workerLinked) {
        console.log("✅ 场景 3（真机）A2A 委派闭环：真模型 worker 经 serveA2a 暴露，主 agent 经 createA2aAgent 消费，worker 支 parentRunId 同源");
        return true;
      }
      console.log("…重试（7B 模型输出有随机性）");
      await sleep(500);
    }
    console.error("❌ 场景 3 断言失败：worker 结论或委派树未达标");
    return false;
  } finally {
    await server.close();
  }
}

async function main(): Promise<number> {
  const s1 = await scene1();
  try {
    await scene2(s1.url);
  } finally {
    await s1.close();
  }
  const baseURL = process.env.SE_BASE_URL;
  const apiKey = process.env.SE_API_KEY;
  if (!baseURL || !apiKey) {
    console.log("⏭ 未配置 SE_BASE_URL / SE_API_KEY，跳过真机场景 3");
    console.log("✅ 示例 20 通过（A2A：暴露侧协议闭环 / 消费侧委派树 / 真机双向互操作）");
    return 0;
  }
  const model = createModel({ baseURL, apiKey, model: process.env.SE_MODEL });
  const ok = await scene3(model);
  if (!ok) return 1;
  console.log("✅ 示例 20 通过（A2A：暴露侧协议闭环 / 消费侧委派树 / 真机双向互操作）");
  return 0;
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error("示例 20 失败:", e);
  process.exit(1);
});
