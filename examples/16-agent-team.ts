/**
 * 示例 16：Agent Team——多智能体团队会议（转写本黑板 + 发言策略 + 终止谓词）
 *
 * 主流框架语义的收敛实现（AutoGen GroupChat / CrewAI / AgentScope MsgHub），
 * 零内核改动：成员是任意 AgentLike，团队自身也是 AgentLike（可嵌套、可当工具）：
 * - 场景 1（离线）：round_robin 基本会议——转写本落账、turn 级流式（成员 delta 进团队流）、
 *   事件成树（成员 parentRunId=团队 runId）、parentRunId 透传、usage 聚合
 * - 场景 2（离线）：stopWhen 终止谓词（结论即散会）与 maxRounds 预算用尽（诚实标注 max_steps）
 * - 场景 3（离线）：selector 选人——主持人模型按成员档案+会议记录点名；
 *   应答解析失败回退轮转（会议不因主持人失误中断）
 * - 场景 4（离线）：supervisor 模式——createTeamTool 把团队变成工具，主 Agent 委派团队，
 *   共享 EventBus 三层委派树（主 Agent → 团队 → 成员）
 * - 场景 5（离线）：abort 级联——团队 abort → 挂死成员被竞速收场，团队诚实标注 cancelled
 * - 场景 6（真机）：三方会议（产品经理→工程师→评审员，round_robin 3 轮，内置 3 次重试）
 *
 * 运行：SE_BASE_URL=... SE_API_KEY=... SE_MODEL=... npm run demo:16（离线场景无需环境变量）
 */
import {
  createTeam,
  createTeamTool,
  createForeignAgent,
  SEAgent,
  EventBusImpl,
  silentLogger,
  textContentOf,
  RunStartedEvent,
  TextDeltaEvent,
  SECustomEvent,
  RunCancelledEvent,
} from "../src/index.js";
import { createModel } from "../src/protocol/chat-provider.js";
import type { TeamMember, TeamRunResult, TurnRecord } from "../src/index.js";
import type { ForeignAgentResult } from "../src/tools/foreign-agent.js";
import type { LLMRequest, LLMResponse, Model } from "../src/core/types/llm.js";
import type { EventBus } from "../src/core/types/observability.js";
import type { SEEvent } from "../src/core/types/events.js";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

/** 按剧本回放发言的异构成员（handler 计数依序出牌；发言分两块 emitText 模拟流式） */
function scriptedMember(
  name: string,
  role: string,
  replies: string[],
  opts?: { eventBus?: EventBus; calls?: { task: string }[] },
): TeamMember {
  let i = 0;
  const agent = createForeignAgent({
    name,
    ...(opts?.eventBus ? { eventBus: opts.eventBus } : {}),
    handler: async (task, { emitText }) => {
      opts?.calls?.push({ task });
      const reply = replies[Math.min(i++, replies.length - 1)];
      const cut = Math.ceil(reply.length / 2);
      emitText?.(reply.slice(0, cut));
      emitText?.(reply.slice(cut));
      return { output: reply, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } };
    },
  });
  return { name, role, agent };
}

/** 假主持人模型：按剧本回放"点名"应答（selector 策略离线确定性） */
function fakeSelector(replies: string[], seen: { prompts: string[] }): Model {
  let i = 0;
  return {
    name: "fake-selector",
    supportsStream: false,
    async complete(request: LLMRequest): Promise<LLMResponse> {
      seen.prompts.push(textContentOf(request.messages[0].content));
      const reply = replies[Math.min(i++, replies.length - 1)];
      return { message: { role: "assistant", content: reply }, finishReason: "stop" };
    },
    async *stream(): AsyncGenerator<never> {},
  };
}

/** 假主模型：按预设脚本回放工具调用与最终文本（离线确定性，示例 14 同款） */
function fakeMainModel(steps: Array<{ toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }> | undefined; text?: string }>, seen: { requests: LLMRequest[] }): Model {
  let i = 0;
  return {
    name: "fake-main",
    supportsStream: false,
    async complete(request: LLMRequest): Promise<LLMResponse> {
      seen.requests.push({ ...request, messages: [...request.messages] }); // 活引用快照
      const step = steps[Math.min(i++, steps.length - 1)];
      if (step.toolCalls?.length) {
        return {
          message: {
            role: "assistant",
            content: "",
            toolCalls: step.toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: JSON.stringify(c.args) })),
          },
          finishReason: "tool_calls",
        };
      }
      return { message: { role: "assistant", content: step.text ?? "done" }, finishReason: "stop" };
    },
    async *stream(): AsyncGenerator<never> {},
  };
}

/** 消费整条团队事件流后取结果（断言事件与结果同源） */
async function collectTeam(run: AsyncIterable<SEEvent> & PromiseLike<TeamRunResult>): Promise<{ events: SEEvent[]; result: TeamRunResult }> {
  const events: SEEvent[] = [];
  for await (const ev of run) events.push(ev);
  const result = await run;
  return { events, result };
}

// ---------- 场景 1（离线）：round_robin 基本会议 ----------

async function scene1(): Promise<void> {
  const calls1: { task: string }[] = [];
  const calls2: { task: string }[] = [];
  const team = createTeam({
    name: "duo",
    members: [
      scriptedMember("a1", "调研员", ["调研完成：市场需求明确。"], { calls: calls1 }),
      scriptedMember("a2", "工程师", ["评估：技术可行，成本可控。"], { calls: calls2 }),
    ],
    turnPolicy: { type: "round_robin" },
    stopWhen: (_t, round) => round >= 2,
    maxRounds: 5,
  });
  const { events, result } = await collectTeam(team.run("评估新产品方向", { parentRunId: "parent-xyz" }));

  // 结果：转写本按轮落账、输出=末位发言、usage 聚合、诚实状态
  assert(result.status === "completed", `场景 1 状态 ${result.status}`);
  assert(result.transcript.map((t) => t.speaker).join(",") === "a1,a2", `场景 1 发言顺序 ${result.transcript.map((t) => t.speaker)}`);
  assert(result.transcript.every((t, i) => t.round === i + 1), "场景 1 轮次编号错误");
  assert(result.output === "评估：技术可行，成本可控。", `场景 1 输出 ${result.output}`);
  assert(result.usage?.totalTokens === 30 && result.usage.promptTokens === 20, `场景 1 usage 聚合 ${JSON.stringify(result.usage)}`);
  assert(result.steps === 2, `场景 1 steps ${result.steps}`);
  // 成员收到的发言上下文：任务 + 会议记录
  assert(calls1[0]!.task.includes("评估新产品方向") && calls1[0]!.task.includes("尚无发言"), `场景 1 首轮输入缺任务 ${calls1[0]!.task.slice(0, 40)}`);
  assert(calls2[0]!.task.includes("[第1轮] a1（调研员）"), "场景 1 次轮输入缺会议记录");
  // 事件：团队 run_started（parentRunId 透传）→ 成员事件成树 → 轮次边界 → 终态
  const teamStart = events.find((e): e is RunStartedEvent => e instanceof RunStartedEvent && e.agentName === "duo");
  assert(teamStart?.parentRunId === "parent-xyz", `场景 1 parentRunId 透传 ${teamStart?.parentRunId}`);
  const memberStarts = events.filter((e): e is RunStartedEvent => e instanceof RunStartedEvent && (e.agentName === "a1" || e.agentName === "a2"));
  assert(memberStarts.length === 2 && memberStarts.every((e) => e.parentRunId === result.runId), "场景 1 成员事件未成树");
  const deltas = events.filter((e): e is TextDeltaEvent => e instanceof TextDeltaEvent && (e.agentName === "a1" || e.agentName === "a2"));
  assert(deltas.length === 4, `场景 1 turn 级流式 delta 数 ${deltas.length}`); // 每位成员 2 块
  const turns = events.filter((e): e is SECustomEvent => e instanceof SECustomEvent && e.name === "team_turn_completed");
  assert(turns.length === 2 && (turns[1]!.payload as TurnRecord).speaker === "a2", `场景 1 轮次事件 ${turns.length}`);
  console.log("✅ 场景 1（离线）round_robin：转写本落账 + turn 级流式 + 事件成树 + usage 聚合");
}

// ---------- 场景 2（离线）：stopWhen 终止谓词 / maxRounds 预算 ----------

async function scene2(): Promise<void> {
  const mk = (maxRounds: number, stopWhen?: Parameters<typeof createTeam>[0]["stopWhen"]) =>
    createTeam({
      name: "duo2",
      members: [
        scriptedMember("p1", "方案", ["方案A：轻量化优先。", "结论：采用方案A。"]),
        scriptedMember("p2", "评估", ["评估：可行，成本可控。"]),
      ],
      turnPolicy: { type: "round_robin" },
      ...(stopWhen ? { stopWhen } : {}),
      maxRounds,
    });
  // 2a：stopWhen——出现结论即散会（completed）
  const r1 = await collectTeam(mk(5, (t) => t.at(-1)?.content.includes("结论") === true).run("终止演示"));
  assert(r1.result.status === "completed", `场景 2a 状态 ${r1.result.status}`);
  assert(r1.result.transcript.length === 3, `场景 2a 轮数 ${r1.result.transcript.length}`);
  assert(r1.result.output?.includes("方案A"), `场景 2a 输出 ${r1.result.output}`);
  // 2b：无 stopWhen、maxRounds=2 用尽——诚实标注 max_steps（不冒充达成共识）
  const r2 = await collectTeam(mk(2).run("终止演示"));
  assert(r2.result.status === "max_steps", `场景 2b 状态 ${r2.result.status}`);
  assert(r2.result.transcript.length === 2 && r2.result.output?.includes("可行"), `场景 2b 转写本/输出不符`);
  console.log("✅ 场景 2（离线）终止条件：stopWhen 结论即散会（completed）/ maxRounds 用尽（max_steps）");
}

// ---------- 场景 3（离线）：selector 主持人选人 ----------

async function scene3(): Promise<void> {
  const members = [
    scriptedMember("alice", "调研员", ["调研完成。"]),
    scriptedMember("bob", "工程师", ["评估可行。"]),
  ];
  // 3a：主持人按剧本点名 bob → alice
  const seen = { prompts: [] as string[] };
  const t1 = createTeam({
    name: "sel",
    members,
    turnPolicy: { type: "selector", model: fakeSelector(["bob", "alice"], seen) },
    stopWhen: (_t, round) => round >= 2,
    maxRounds: 5,
  });
  const r1 = await collectTeam(t1.run("选人演示"));
  assert(r1.result.transcript.map((t) => t.speaker).join(",") === "bob,alice", `场景 3a 点名顺序 ${r1.result.transcript.map((t) => t.speaker)}`);
  assert(seen.prompts[0]!.includes("参会成员") && seen.prompts[0]!.includes("alice") && seen.prompts[0]!.includes("bob"), "场景 3a 选人提示词缺成员档案");
  assert(seen.prompts[1]!.includes("[第1轮] bob（工程师）"), "场景 3a 选人提示词缺会议记录");
  // 3b：主持人应答不含任何成员名 → 回退轮转（会议不中断）
  const t2 = createTeam({
    name: "sel2",
    members: [
      scriptedMember("alice", "调研员", ["调研完成。"]),
      scriptedMember("bob", "工程师", ["评估可行。"]),
    ],
    turnPolicy: { type: "selector", model: fakeSelector(["我不知道该谁发言", "随便"], { prompts: [] }) },
    stopWhen: (_t, round) => round >= 2,
    maxRounds: 5,
  });
  const r2 = await collectTeam(t2.run("选人演示"));
  assert(r2.result.status === "completed" && r2.result.transcript.map((t) => t.speaker).join(",") === "alice,bob", `场景 3b 回退顺序 ${r2.result.transcript.map((t) => t.speaker)}`);
  console.log("✅ 场景 3（离线）selector 选人：主持人按档案+记录点名；应答无效回退轮转");
}

// ---------- 场景 4（离线）：supervisor——团队作为工具（三层委派树） ----------

async function scene4(): Promise<void> {
  const busEvents: SEEvent[] = [];
  const bus = new EventBusImpl();
  bus.onAny((e) => busEvents.push(e));
  const team = createTeam({
    name: "research_team",
    members: [
      scriptedMember("alice", "调研员", ["调研完成：市场需求明确。"], { eventBus: bus }),
      scriptedMember("bob", "工程师", ["工程师评估：可行。"], { eventBus: bus }),
    ],
    turnPolicy: { type: "round_robin" },
    stopWhen: (_t, round) => round >= 2,
    maxRounds: 2,
    eventBus: bus,
  });
  const seen = { requests: [] as LLMRequest[] };
  const supervisor = new SEAgent({
    name: "supervisor",
    systemPrompt: "你是主管，复杂任务交给研究团队。",
    model: fakeMainModel(
      [
        { toolCalls: [{ id: "c1", name: "delegate_to_research_team", args: { task: "调研并评估新产品方向" } }] },
        { text: "团队结论已汇总。" },
      ],
      seen,
    ),
    tools: [createTeamTool(team)],
    eventBus: bus,
    logger: silentLogger,
  });
  const run = supervisor.run("我们该不该做这个新产品？");
  for await (const _ev of run) void _ev;
  const result = await run;
  assert(result.status === "completed" && result.output === "团队结论已汇总。", `场景 4 输出 ${result.output}`);
  // 团队产出作为 tool 结果喂回主循环
  const toolMsg = seen.requests[1]!.messages.at(-1)!;
  assert(toolMsg.role === "tool" && String(toolMsg.content).includes("工程师评估：可行"), `场景 4 tool 结果 ${String(toolMsg.content).slice(0, 60)}`);
  // 三层委派树：supervisor → research_team → alice/bob（同一 EventBus 汇聚）
  const supRunId = busEvents.find((e): e is RunStartedEvent => e instanceof RunStartedEvent && e.agentName === "supervisor")!.runId;
  const teamEv = busEvents.find((e): e is RunStartedEvent => e instanceof RunStartedEvent && e.agentName === "research_team");
  assert(teamEv?.parentRunId === supRunId, `场景 4 团队未挂到主管 ${teamEv?.parentRunId} vs ${supRunId}`);
  const memberEv = busEvents.find((e): e is RunStartedEvent => e instanceof RunStartedEvent && e.agentName === "alice");
  assert(memberEv && memberEv.parentRunId === teamEv!.runId, `场景 4 成员未挂到团队 ${memberEv?.parentRunId}`);
  console.log("✅ 场景 4（离线）supervisor：createTeamTool 委派团队，三层委派树同源（零内核改动）");
}

// ---------- 场景 5（离线）：abort 级联（挂死成员被竞速收场） ----------

async function scene5(): Promise<void> {
  const hangAgent = createForeignAgent({
    name: "slow",
    handler: (_task, { signal }) =>
      new Promise<ForeignAgentResult>((resolve) => {
        signal.addEventListener("abort", () => resolve({ output: "不应被采用" }), { once: true });
      }),
  });
  const team = createTeam({
    name: "fragile",
    members: [
      { name: "slow", role: "慢性子", agent: hangAgent },
      scriptedMember("b2", "工程师", ["不会发生。"]),
    ],
    turnPolicy: { type: "round_robin" },
    maxRounds: 4,
  });
  const run = team.run("压力测试");
  const events: SEEvent[] = [];
  for await (const ev of run) {
    events.push(ev);
    if (ev instanceof RunStartedEvent && ev.agentName === "slow") run.abort("手动取消"); // 成员开跑即取消
  }
  const result = await run;
  assert(result.status === "cancelled", `场景 5 状态 ${result.status}`);
  assert(result.transcript.length === 0, `场景 5 转写本 ${result.transcript.length}`);
  const memberCancel = events.find((e): e is RunCancelledEvent => e instanceof RunCancelledEvent && e.agentName === "slow");
  assert(memberCancel?.parentRunId === result.runId, "场景 5 成员取消事件未成树");
  const teamCancel = events.find((e): e is RunCancelledEvent => e instanceof RunCancelledEvent && e.agentName === "fragile");
  assert(teamCancel?.reason === "手动取消", `场景 5 取消原因 ${teamCancel?.reason}`);
  console.log("✅ 场景 5（离线）abort 级联：挂死成员竞速收场，团队诚实标注 cancelled（迭代正常终结）");
}

// ---------- 场景 6（真机）：三方会议（产品经理 → 工程师 → 评审员） ----------

async function scene6(): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const model = () =>
        createModel({
          baseURL: process.env.SE_BASE_URL!,
          model: process.env.SE_MODEL!,
          apiKey: process.env.SE_API_KEY!,
        });
      const member = (name: string, role: string, systemPrompt: string): TeamMember => ({
        name,
        role,
        agent: new SEAgent({ name, systemPrompt, model: model(), logger: silentLogger, maxSteps: 3 }),
      });
      const team = createTeam({
        name: "product_meeting",
        members: [
          member("产品经理", "产品方案", "你是产品经理，就任务提出一个具体的产品方案建议。发言不超过 80 字，直接给方案，不要客套。"),
          member("工程师", "技术评估", "你是工程师，评估会议记录中最新方案的技术可行性，指出一个主要风险。发言不超过 80 字。"),
          member("评审员", "总结结论", "你是评审员，基于全部讨论给出最终结论：做还是不做、一句话理由。发言不超过 60 字。"),
        ],
        turnPolicy: { type: "round_robin" },
        stopWhen: (_t, round) => round >= 3,
        maxRounds: 3,
      });
      const started = Date.now();
      const { result } = await collectTeam(team.run("为「通勤骑行者」设计一款车载配件并给出可行性结论"));
      console.log(`（真机耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）`);
      assert(result.status === "completed", `真机状态 ${result.status}`);
      assert(result.transcript.map((t) => t.speaker).join(",") === "产品经理,工程师,评审员", `真机发言顺序 ${result.transcript.map((t) => t.speaker)}`);
      assert(result.transcript.every((t) => t.content.length > 0), "真机存在空发言");
      assert(result.output && result.output.length > 0, "真机输出为空");
      console.log(`✅ 场景 6（真机）三方会议：${result.transcript.map((t) => `[${t.round}] ${t.speaker}`).join(" → ")}\n   会议结论：${result.output}`);
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      console.log(`场景 6 第 ${attempt} 次尝试失败（7B 随机性），重试：${(e as Error).message.slice(0, 120)}`);
    }
  }
}

// ---------- 入口 ----------

if (!process.env.SE_BASE_URL) {
  await scene1();
  await scene2();
  await scene3();
  await scene4();
  await scene5();
  console.log("（未配置 SE_* 环境变量，跳过真机场景 6）");
} else {
  await scene1();
  await scene2();
  await scene3();
  await scene4();
  await scene5();
  await scene6();
}
console.log("✅ 示例 16 通过（Agent Team：转写本 + 发言策略 + 终止谓词，零内核改动）");
