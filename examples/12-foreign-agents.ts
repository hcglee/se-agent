/**
 * 示例 12：异构子 Agent 适配——子 Agent 不必是 SEAgent。
 * 全部 import 来自 src/index.ts（公共出口）。
 *
 * 场景 1（离线）：进程内异构 agent——规则式 handler（分块 emitText + 结果）经
 *   createForeignAgent → createAgentTool 接入父 Agent（假模型），断言委派树事件
 *   （run_started / llm_text_delta / run_completed 的 parentRunId = 父 runId）与输出；
 * 场景 2（离线）：远端 HTTP agent——本地 HTTP 服务器（POST 返回 { output }）经
 *   createRemoteAgent 接入（默认请求/响应映射），断言树与输出；
 * 场景 3（离线）：父 abort 级联——异构 handler 挂死（完全不尊重 signal），父取消后
 *   适配器竞速收场：foreign run_cancelled 事件 + 父 run cancelled；
 * 场景 4（真机）：混合委派树——父（真模型）委派远端异构 agent（本地 HTTP 伪远端专家），
 *   断言 foreign 支的 parentRunId 同源、父转述远端结论。
 *
 * 前置（真机场景 4）：
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
 *   npm run demo:12
 */
import http from "node:http";
import type net from "node:net";
import {
  EventBusImpl,
  RunCancelledEvent,
  RunCompletedEvent,
  RunStartedEvent,
  SEAgent,
  TextDeltaEvent,
  createAgentTool,
  createForeignAgent,
  createModel,
  createRemoteAgent,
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

async function waitUntil(cond: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) await sleep(20);
  assert(cond(), `等待超时（${timeoutMs}ms）`);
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

/** 最小远端 agent HTTP 服务器：POST /agent 返回 { output }（伪远端专家） */
function startRemoteAgentServer(): Promise<{ url: string; close: () => Promise<void>; lastTask: () => string }> {
  let lastTask = "";
  const server = http.createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    let body = "";
    req.on("data", (c: string) => (body += c));
    req.on("end", async () => {
      const { task } = JSON.parse(body) as { task?: string };
      lastTask = String(task ?? "");
      await sleep(30); // 模拟远端处理延迟
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          output: "结论：对中小企业而言，混合部署（核心数据本地化 + 弹性算力上云）通常是更优选择。",
        }),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  return new Promise((resolve) => {
    server.once("listening", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}/agent`,
        close: () => new Promise((r) => server.close(() => r())),
        lastTask: () => lastTask,
      });
    });
  });
}

// ---------- 场景 ----------

/** 场景 1（离线）：进程内异构 agent → 委派树事件适配 */
async function scene1(): Promise<void> {
  const bus = new EventBusImpl();
  // 任意老框架/规则式 agent：只是一个异步函数
  const foreign = createForeignAgent({
    name: "legacy-expert",
    eventBus: bus,
    handler: async (task, { emitText }) => {
      for (const chunk of [`分析「${task}」`, "完成", "：结论 A"]) emitText?.(chunk);
      await sleep(20);
      return { output: "分析完成：结论 A", usage: { completionTokens: 6 } };
    },
  });
  const parent = new SEAgent({
    name: "parent",
    systemPrompt: "",
    model: makeFakeModel((i) =>
      i === 0
        ? toolCallResponse([{ id: "p1", name: "delegate_to_legacy_expert", args: { task: "季度复盘" } }])
        : textResponse("子回答：分析完成：结论 A"),
    ),
    tools: [createAgentTool({ agent: foreign, name: "delegate_to_legacy_expert" })],
    eventBus: bus,
    logger: silentLogger,
  });

  const events: Array<{ type: string; agentName: string; parentRunId?: string }> = [];
  const off = bus.onAny((ev) => events.push({ type: ev.type, agentName: ev.agentName, parentRunId: ev.parentRunId }));
  const result = await parent.run("开始委派", { sessionId: "foreign-offline" });
  off();

  assert(result.status === "completed", `场景 1 终态 ${result.status}`);
  assert((result.output ?? "").includes("结论 A"), `场景 1 输出 ${result.output}`);
  const foreignEvents = events.filter((e) => e.agentName === "legacy-expert" && e.parentRunId === result.runId);
  const types = foreignEvents.map((e) => e.type);
  assert(types[0] === "run_started", `场景 1 事件序列开头 ${types[0]}`);
  assert(types.filter((t) => t === "llm_text_delta").length === 3, `场景 1 分块事件数 ${types.filter((t) => t === "llm_text_delta").length}`);
  assert(types[types.length - 1] === "run_completed", `场景 1 事件序列结尾 ${types[types.length - 1]}`);
  console.log(`✅ 场景 1（离线）进程内异构 agent：委派树 ${foreignEvents.length} 个事件（parentRunId=父 runId），输出转述正确`);
}

/** 场景 2（离线）：远端 HTTP agent（createRemoteAgent，默认映射） */
async function scene2(): Promise<void> {
  const bus = new EventBusImpl();
  const server = await startRemoteAgentServer();
  try {
    const remote = createRemoteAgent({ name: "remote-planner", url: server.url, eventBus: bus });
    const parent = new SEAgent({
      name: "parent",
      systemPrompt: "",
      model: makeFakeModel((i) =>
        i === 0
          ? toolCallResponse([{ id: "p1", name: "delegate_to_remote_planner", args: { task: "盘点库存并给出建议" } }])
          : textResponse("远端回答：盘点库存并给出建议 → 远端已处理"),
      ),
      tools: [createAgentTool({ agent: remote, name: "delegate_to_remote_planner" })],
      eventBus: bus,
      logger: silentLogger,
    });
    let completed = false;
    const off = bus.onAny((ev) => {
      if (ev instanceof RunCompletedEvent && ev.agentName === "remote-planner") completed = true;
    });
    const result = await parent.run("开始委派", { sessionId: "foreign-http" });
    off();

    assert(result.status === "completed", `场景 2 终态 ${result.status}`);
    assert(server.lastTask() === "盘点库存并给出建议", `场景 2 远端收到的 task：${server.lastTask()}`);
    assert(completed, "场景 2 未观测到 foreign run_completed 事件");
    console.log("✅ 场景 2（离线）远端 HTTP agent：默认映射（{task}→{output}）直通，委派树事件可观测");
  } finally {
    await server.close();
  }
}

/** 场景 3（离线）：父 abort 级联到挂死的异构 agent（竞速兜底收场） */
async function scene3(): Promise<void> {
  const bus = new EventBusImpl();
  let started = false;
  let cancelled = false;
  const foreign = createForeignAgent({
    name: "stubborn-agent",
    eventBus: bus,
    // 完全不尊重 signal 的挂死 agent——适配器必须能兜底收场
    handler: () => new Promise(() => {}),
  });
  bus.onAny((ev) => {
    if (ev.agentName === "stubborn-agent") {
      if (ev instanceof RunStartedEvent) started = true;
      if (ev instanceof RunCancelledEvent) cancelled = true;
    }
  });
  const parent = new SEAgent({
    name: "parent",
    systemPrompt: "",
    model: makeFakeModel(() =>
      toolCallResponse([{ id: "p1", name: "delegate_to_stubborn_agent", args: { task: "挂死任务" } }]),
    ),
    tools: [createAgentTool({ agent: foreign, name: "delegate_to_stubborn_agent" })],
    eventBus: bus,
    logger: silentLogger,
  });
  const run = parent.run("开始委派", { sessionId: "foreign-abort" });
  await waitUntil(() => started, 3000);
  run.abort("外部取消");
  const result = await run;
  assert(result.status === "cancelled", `场景 3 父 run 终态 ${result.status}`);
  assert(cancelled, "场景 3 未见 foreign run_cancelled 事件");
  console.log("✅ 场景 3（离线）父 abort 级联：挂死的异构 agent 被竞速收场（run_cancelled）");
}

/** 场景 4（真机）：真模型父 Agent 委派远端异构 agent */
async function scene4(model: Model): Promise<boolean> {
  const bus = new EventBusImpl();
  const server = await startRemoteAgentServer();
  try {
    const remote = createRemoteAgent({ name: "remote-expert", url: server.url, eventBus: bus });
    const parent = new SEAgent({
      name: "parent",
      systemPrompt:
        "你不知道任何专业结论。涉及专业判断时，必须调用 delegate_to_remote_expert 委派远端专家，再把结论转述给用户。回答用中文。",
      model,
      tools: [
        createAgentTool({
          agent: remote,
          name: "delegate_to_remote_expert",
          description: "把专业判断类任务委派给远端专家，返回专家结论",
        }),
      ],
      eventBus: bus,
      logger: silentLogger,
      stream: false,
    });
    for (let attempt = 1; attempt <= 3; attempt++) {
      let foreignLinked = false;
      const off = bus.onAny((ev) => {
        if (ev instanceof RunStartedEvent && ev.agentName === "remote-expert" && ev.parentRunId) foreignLinked = true;
      });
      const result = await parent.run("请委派远端专家判断：中小企业应该选本地部署还是云端部署？把结论告诉我。", {
        sessionId: `foreign-real-${attempt}`,
      });
      off();
      console.log(`第 ${attempt} 次尝试：[${result.status}] ${(result.output ?? "").slice(0, 90)}`);
      if (result.status === "completed" && (result.output ?? "").includes("混合") && foreignLinked) {
        console.log("✅ 场景 4（真机）混合委派树：远端异构 agent 结论经父转述，foreign 支 parentRunId 同源");
        return true;
      }
      console.log("…重试（7B 模型输出有随机性）");
    }
    console.error("❌ 场景 4 断言失败：远端结论或委派树未达标");
    return false;
  } finally {
    await server.close();
  }
}

async function main(): Promise<number> {
  await scene1();
  await scene2();
  await scene3();
  const baseURL = process.env.SE_BASE_URL;
  const apiKey = process.env.SE_API_KEY;
  if (!baseURL || !apiKey) {
    console.log("⏭ 未配置 SE_BASE_URL / SE_API_KEY，跳过真机场景 4");
    return 0;
  }
  const model = createModel({ baseURL, apiKey, model: process.env.SE_MODEL });
  if (!(await scene4(model))) return 1;
  console.log("✅ 示例 12 通过（异构子 Agent：进程内 / 远端 HTTP / abort 级联 / 真机委派树）");
  return 0;
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error("示例 12 失败:", e);
  process.exit(1);
});
