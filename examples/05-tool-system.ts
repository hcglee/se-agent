/**
 * 示例 05：工具系统进阶 —— 并行执行、后台异步、权限管控、挂起恢复。
 *
 * 五个场景：
 * 1. 后台异步：square 声明 background:true，调用立即返回 taskId 引导消息（ReAct 循环不阻塞），
 *    任务真正完成时广播 tool_call_completed(background:true)；task_status / task_wait
 *    工具被自动注入注册表，供模型查询/等待结果。
 * 2. 并行执行：slow_square 未声明 background，两个调用在一轮内并发执行
 *    （RunOptions.parallelToolCalls）；事件随完成交错，tool 消息按调用顺序回填。
 * 3. 权限管控：shell 工具自身声明 permission（按 run 结构化上下文动态拒绝），模型收到
 *    "用户拒绝执行该工具：..."的语义化 tool 消息（state:"denied"），据此向用户解释。
 * 4. 任意点挂起：工具内 ctx.run.emit 发自定义事件进主通道，ctx.suspend 挂起等外部数据——
 *    4a A 路线（进程内）：外部 run.resume(callId, data) 投喂数据后工具继续；
 *    4b B 路线（持久化）：run 结束于 paused，agent.resumeRun 恢复重放拿到数据（LangGraph interrupt 语义）。
 * 5. 心跳事件：长任务静默期按 heartbeatInterval 发 heartbeat 保活事件（本例 1 秒，默认 15 秒）。
 *
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
 *   npm run demo:05
 */
import {
  ExternalInputRequiredEvent,
  HeartbeatEvent,
  RunResumedEvent,
  SECustomEvent,
  ToolCallCompletedEvent,
  ToolCallStartedEvent,
} from "../src/core/types/events.js";
import type { AgentRunResult } from "../src/core/types/run.js";
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";
import { createTool } from "../src/tools/zod-tool.js";
import { SEAgent } from "../src/runtime/agent.js";
import { BackgroundTaskMiddleware } from "../src/middleware/background-task-middleware.js";
import { z } from "zod";

const baseURL = process.env.SE_BASE_URL;
const apiKey = process.env.SE_API_KEY;
if (!baseURL || !apiKey) {
  console.error("缺少环境变量。示例：\n  SE_BASE_URL=https://api.siliconflow.cn/v1 SE_API_KEY=sk-.. SE_MODEL=Qwen/Qwen2.5-7B-Instruct npm run demo:05");
  process.exit(1);
}

const model = createModel({
  baseURL,
  model: process.env.SE_MODEL ?? "Qwen/Qwen2.5-7B-Instruct",
  apiKey,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 后台异步工具：600ms 才出结果，但调用立即返回 taskId，不阻塞循环 */
const square = createTool({
  name: "square",
  description: "计算一个整数的平方（异步执行，立即返回任务 ID）",
  schema: z.object({ n: z.number().describe("整数") }),
  background: true,
  async execute({ n }) {
    await sleep(600);
    return `${n} 的平方是 ${n * n}`;
  },
});

/** 同步慢工具（非后台）：供并行场景用；parallel 声明本工具可与其他调用并发（默认即 true，此处显式展示） */
const slowSquare = createTool({
  name: "slow_square",
  description: "计算一个整数的平方（耗时约 400ms）",
  schema: z.object({ n: z.number().describe("整数") }),
  parallel: true,
  async execute({ n }) {
    await sleep(400);
    return `${n} 的平方是 ${n * n}`;
  },
});

const shell = createTool({
  name: "shell",
  description: "执行 shell 命令",
  schema: z.object({ command: z.string().describe("命令") }),
  // 权限管控与工具声明内聚：按 per-run 结构化上下文（RunOptions.context）动态决策——
  // env 为 prod 时拒绝（deny 生成语义化 tool 消息喂回模型），否则放行（返回 undefined 亦可）
  permission: async (ctx) =>
    ctx.context?.env === "prod"
      ? { action: "deny" as const, reason: "演示环境禁止执行 shell 命令" }
      : { action: "approve" as const },
  async execute({ command }) {
    return `已执行: ${command}`;
  },
});

async function main(): Promise<number> {
  // ---------- 场景 1：后台异步（竞速分流 + UI 观测/控制入口） ----------
  {
    const agent = new SEAgent({
      name: "background-demo",
      // 后台任务 = 一个中间件（一切皆中间件）：挂载后 square 的 background 声明才生效，
      // task_status/task_wait 工具与 systemPrompt 指引自动注入；未挂载则一律同步执行。
      // 竞速阈值 300ms（构造参数）：square 耗时 600ms > 300ms 才真正转后台（快任务直接同步返回）
      middleware: [new BackgroundTaskMiddleware(300)],
      systemPrompt:
        "数学计算必须用 square 工具。square 会立即返回任务 ID；拿到任务 ID 后必须继续调用 task_wait 等待任务完成，把平方值告诉用户。回答用中文。",
      model,
      tools: [square],
      logger: silentLogger,
    });

    const backgroundDone: number[] = [];
    const run = agent.run("计算 12 的平方");
    let listed = false;
    for await (const ev of run) {
      if (ev instanceof ToolCallCompletedEvent && ev.background) {
        backgroundDone.push(Date.now());
        // UI 观测入口演示：占位符事件 = 任务发起（running）；终态广播 = 任务结束
        if (!listed) {
          listed = true;
          console.log("[UI list 占位（任务运行中）]", JSON.stringify(agent.listBackgroundTasks(), null, 1));
        }
      }
    }
    const result = await run;
    console.log(`场景 1 输出: ${result.output}`);

    if (result.status !== "completed") {
      console.error("❌ 场景 1 失败:", result.error?.message);
      return 1;
    }
    // 消息栈里必须出现 taskId 引导消息；任务必须真正完成（background 完成事件）
    const hasTaskIdMsg = (result.output ?? "").includes("bgt_") || backgroundDone.length > 0;
    if (!hasTaskIdMsg || backgroundDone.length < 1) {
      console.error("❌ 场景 1 断言失败：未观察到后台任务完成事件");
      return 1;
    }
    const tasks = agent.listBackgroundTasks();
    if (!tasks.length || tasks[0].status !== "completed") {
      console.error("❌ 场景 1 断言失败：listBackgroundTasks 未观测到 completed 任务");
      return 1;
    }
    console.log("✅ 场景 1 通过（竞速分流转后台 + UI 观测入口 listBackgroundTasks）");

    // 控制入口演示：占位符事件 = 任务发起（running），UI 立即取消 → task_wait 拿到取消终态。
    // 模型是否按提示词调用 task_wait 有随机性（7B），最多尝试 3 次
    let ok1b = false;
    let lastErr = "";
    for (let attempt = 1; attempt <= 3 && !ok1b; attempt++) {
      const run2 = agent.run("计算 15 的平方");
      let cancelled = false;
      for await (const ev of run2) {
        if (ev instanceof ToolCallCompletedEvent && ev.background && !cancelled) {
          // 第一个 background 事件 = 占位符（任务 running），此刻取消时机正确
          cancelled = true;
          const running = agent.listBackgroundTasks().find((t) => t.status === "running");
          const ok = running ? agent.cancelBackgroundTask(running.id, "演示：UI 主动取消") : false;
          console.log(`[UI cancel] taskId=${running?.id} → ${ok ? "已取消" : "取消失败"}`);
        }
      }
      const result2 = await run2;
      const cancelledTask = agent.listBackgroundTasks().find((t) => t.status === "cancelled");
      console.log(`场景 1b 输出: ${result2.output}`);
      ok1b = result2.status === "completed" && cancelled && Boolean(cancelledTask);
      if (!ok1b) lastErr = `cancelled=${cancelled} status=${cancelledTask?.status ?? "none"}`;
    }
    if (!ok1b) {
      console.error("❌ 场景 1b 断言失败：取消流程未生效", lastErr);
      return 1;
    }
    console.log("✅ 场景 1b 通过（UI 控制入口 cancelBackgroundTask：任务终态 cancelled，模型如实报告）");
  }

  // ---------- 场景 2：并行执行 ----------
  {
    const agent = new SEAgent({
      name: "parallel-demo",
      systemPrompt:
        "数学计算必须用 slow_square 工具。需要计算多个数时，必须在同一条回复里同时发起所有 slow_square 调用（一条消息包含多个 tool_calls），严禁先算一个再算另一个，严禁逐个调用。回答用中文。",
      model,
      tools: [slowSquare],
      logger: silentLogger,
    });

    // 模型同轮并行发调用与最终答案的合规性均有随机性，最多尝试 3 次
    let stepsOfStarts: number[] = [];
    let result: AgentRunResult | undefined;
    let elapsed = 0;
    const scenarioOk = (r: AgentRunResult, starts: number[]) =>
      r.status === "completed" &&
      starts.length >= 2 &&
      ["49", "64"].every((s) => (r.output ?? "").includes(s));
    for (let attempt = 1; attempt <= 5; attempt++) {
      const t0 = Date.now();
      stepsOfStarts = [];
      const run = agent.run("同时计算 7 和 8 的平方", { parallelToolCalls: true });
      for await (const ev of run) {
        if (ev instanceof ToolCallStartedEvent && ev.call.name === "slow_square") {
          stepsOfStarts.push(ev.step);
        }
      }
      result = await run;
      elapsed = Date.now() - t0;
      console.log(`场景 2 第 ${attempt} 次尝试：同轮调用 ${stepsOfStarts.length} 个，耗时 ${elapsed}ms`);
      if (scenarioOk(result, stepsOfStarts)) break;
    }

    console.log(`场景 2 输出: ${result!.output}`);
    if (result!.status !== "completed") {
      console.error("❌ 场景 2 失败:", result!.error?.message);
      return 1;
    }
    if (stepsOfStarts.length < 2) {
      console.error("❌ 场景 2 断言失败：模型未在同一轮发起两个 slow_square 调用（3 次尝试）");
      return 1;
    }
    if (!["49", "64"].every((s) => (result!.output ?? "").includes(s))) {
      console.error("❌ 场景 2 断言失败：最终答案缺少平方值");
      return 1;
    }
    console.log("✅ 场景 2 通过（并行执行：一轮多个 tool_calls 并发，消息按调用顺序回填）");
  }

  // ---------- 场景 3：权限管控 deny ----------
  {
    const agent = new SEAgent({
      name: "permission-demo",
      systemPrompt: "执行命令必须用 shell 工具。回答用中文。",
      model,
      tools: [shell],
      logger: silentLogger,
      // 权限决策已内聚在 shell 工具声明的 permission 字段里（无需独立配置）；
      // ctx.context 由本次 run 传入（见 RunOptions.context）
    });

    let denied = false;
    const run = agent.run("用 shell 工具执行 rm -rf /tmp/demo-x", { context: { env: "prod" } });
    for await (const ev of run) {
      if (ev instanceof ToolCallCompletedEvent && ev.result.state === "denied") {
        denied = true;
        console.log(`[step ${ev.step}] 被拒绝: ${ev.result.content}`);
      }
    }
    const result = await run;
    console.log(`场景 3 输出: ${result.output}`);
    if (result.status !== "completed") {
      console.error("❌ 场景 3 失败:", result.error?.message);
      return 1;
    }
    if (!denied) {
      console.error("❌ 场景 3 断言失败：未观察到 denied 工具结果");
      return 1;
    }
    console.log("✅ 场景 3 通过（权限管控：deny 生成语义化 tool 消息，模型据此解释）");
  }

  // ---------- 场景 4a：全局事件通道 + A 路线挂起（进程内等待） ----------
  {
    const approval = createTool({
      name: "request_approval",
      description: "提交订单审批，等待审批结果后返回（审批人实时在线）",
      schema: z.object({ orderId: z.string().describe("订单号") }),
      async execute({ orderId }, ctx) {
        ctx.run.emit("approval_required", { orderId }); // 全局事件通道：自定义事件进主通道
        // A 路线：进程内挂起，外部 run.resume(callId, data) 投喂数据后工具继续
        const d = (await ctx.suspend({ orderId })) as { approved: boolean } | undefined;
        return d?.approved ? `订单 ${orderId} 审批通过` : `订单 ${orderId} 被拒绝`;
      },
    });

    const agentA = new SEAgent({
      name: "suspend-demo",
      systemPrompt: "订单必须先用 request_approval 工具提交审批，拿到审批结果后告诉用户。回答用中文。",
      model,
      tools: [approval],
      logger: silentLogger,
    });

    let sawCustom = false;
    let sawExternal = false;
    let resultA: AgentRunResult | undefined;
    for (let attempt = 1; attempt <= 3; attempt++) {
      sawCustom = false;
      sawExternal = false;
      const run = agentA.run("帮我把订单 A100 提交审批");
      for await (const ev of run) {
        if (ev instanceof SECustomEvent && ev.name === "approval_required") {
          sawCustom = true;
          console.log(`[工具→外部] 自定义事件 ${ev.name}: ${JSON.stringify(ev.payload)}`);
        }
        if (ev instanceof ExternalInputRequiredEvent && !ev.persist) {
          sawExternal = true;
          console.log(`[外部→工具] 向挂起点 ${ev.id.slice(0, 8)}… 投递审批数据`);
          run.resume(ev.id, { approved: true }); // 工具场景挂起点 id 即 callId
        }
      }
      resultA = await run;
      console.log(`场景 4a 第 ${attempt} 次尝试输出: ${resultA.output}`);
      if (resultA.status === "completed" && sawCustom && sawExternal) break;
    }
    if (!sawCustom || !sawExternal) {
      console.error("❌ 场景 4a 断言失败：未观察到自定义事件或挂起事件");
      return 1;
    }
    if (resultA!.status !== "completed" || !(resultA!.output ?? "").includes("通过")) {
      console.error("❌ 场景 4a 断言失败：挂起恢复后未拿到审批结果", resultA!.status, resultA!.error?.message);
      return 1;
    }
    console.log("✅ 场景 4a 通过（emit 自定义事件 + suspend 进程内挂起 + resume 投喂数据）");
  }

  // ---------- 场景 4b：B 路线挂起（持久化 + resumeRun 恢复重放） ----------
  {
    const approvalPersist = createTool({
      name: "request_approval",
      description: "提交订单审批，等待审批结果后返回（审批人可能长时间不在线）",
      schema: z.object({ orderId: z.string().describe("订单号") }),
      async execute({ orderId }, ctx) {
        ctx.run.emit("approval_required", { orderId });
        // B 路线：持久化挂起——工具执行栈在此终结，run 结束于 paused；
        // agent.resumeRun 恢复时本调用从头重放，suspend 直接返回恢复数据（挂起前副作用需幂等）
        const d = (await ctx.suspend({ orderId }, { persist: true })) as { approved: boolean };
        return d?.approved ? `订单 ${orderId} 审批通过` : `订单 ${orderId} 被拒绝`;
      },
    });

    const agentB = new SEAgent({
      name: "persist-demo",
      systemPrompt: "订单必须先用 request_approval 工具提交审批，拿到审批结果后告诉用户。回答用中文。",
      model,
      tools: [approvalPersist],
      logger: silentLogger,
    });

    const sessionId = "persist-demo-session";
    let suspendId = "";
    const run1 = agentB.run("帮我把订单 B200 提交审批", { sessionId });
    for await (const ev of run1) {
      if (ev instanceof ExternalInputRequiredEvent && ev.persist) {
        suspendId = ev.id;
        console.log(`[挂起] persist=true，挂起点 ${ev.id.slice(0, 8)}…，run 转入 paused`);
      }
    }
    const r1 = await run1;
    if (r1.status !== "paused" || !suspendId) {
      console.error("❌ 场景 4b 断言失败：run 未以 paused 结束", r1.status);
      return 1;
    }

    // 审批人隔天上线：恢复并投递审批数据（内存快照路线；跨进程恢复见示例 08 的 store 路线）
    const run2 = agentB.resumeRun(sessionId, { [suspendId]: { approved: false } });
    let sawResumed = false;
    for await (const ev of run2) {
      if (ev instanceof RunResumedEvent) sawResumed = true;
    }
    const r2 = await run2;
    console.log(`场景 4b 恢复后输出: ${r2.output}`);
    if (!sawResumed) {
      console.error("❌ 场景 4b 断言失败：未观察到 run_resumed 事件");
      return 1;
    }
    if (r2.status !== "completed" || !(r2.output ?? "").includes("拒绝")) {
      console.error("❌ 场景 4b 断言失败：恢复重放后未拿到审批结果", r2.status, r2.error?.message);
      return 1;
    }
    console.log("✅ 场景 4b 通过（persist 挂起以 paused 结束，resumeRun 恢复重放拿到外部数据）");
  }

  // ---------- 场景 5：心跳事件（长任务静默期保活） ----------
  {
    // 3 秒慢任务：期间通道无任何事件，心跳按 interval 补位
    const longTask = createTool({
      name: "long_task",
      description: "执行一个耗时数秒的长任务，必须用它来完成用户的耗时任务请求",
      schema: z.object({ ms: z.number().describe("任务时长（毫秒）") }),
      async execute({ ms }) {
        await sleep(Math.min(ms, 4000));
        return `任务完成（耗时约 ${ms}ms）`;
      },
    });

    const agentHb = new SEAgent({
      name: "heartbeat-demo",
      systemPrompt: "用户的耗时任务必须调用 long_task 工具完成。回答用中文。",
      model,
      tools: [longTask],
      heartbeatInterval: 1, // 1 秒（默认 15 秒；RunOptions.heartbeatInterval 可单次覆盖，0 关闭）
      logger: silentLogger,
    });

    const run = agentHb.run("帮我执行一个 3 秒的长任务");
    let beats = 0;
    for await (const ev of run) {
      if (ev instanceof HeartbeatEvent) beats++;
    }
    const result = await run;
    if (result.status !== "completed") {
      console.error("❌ 场景 5 失败:", result.error?.message);
      return 1;
    }
    console.log(`场景 5 输出: ${result.output}`);
    if (beats < 2) {
      console.error(`❌ 场景 5 断言失败：长任务静默期仅收到 ${beats} 次心跳`);
      return 1;
    }
    console.log(`✅ 场景 5 通过（心跳事件：任务静默期收到 ${beats} 次 heartbeat 保活信号）`);
  }

  console.log("✅ 示例 05 通过（并行 / 后台 / 权限管控 / 挂起恢复 / 心跳）");
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error("❌ 示例执行失败:", e);
    process.exit(1);
  });
