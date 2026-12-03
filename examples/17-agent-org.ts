/**
 * 示例 17：组织树 createOrg——主 Agent 配置下属（父子/兄弟层级），点名委派而非工具
 *
 * 用户与主管（主 Agent）对话；主管看名册 "@成员名 任务" 点名委派给具体下属，下属
 * 独立完成整个任务后汇报，主管可追问再派（兄弟部门）或汇总答复。下属可以是子 Agent、
 * team（部门内会议）或嵌套 org（子组织）。
 * - 场景 1（离线）：基本委派——主管 @研发部(team 会议) → 汇报 → 主管汇总答复；
 *   四层委派树（公司 → 主管/研发部 → 工程师）同 EventBus 同源；点名提示词与汇报进上下文断言
 * - 场景 2（离线）：追问再派——兄弟部门相继点名（市场部 → 研发部 → 直接答复）
 * - 场景 3（离线）：不委派直接答复 / 委派预算用尽的强制答复与回退（maxDelegations）
 * - 场景 4（离线）：summarize=false 单次委派即采纳汇报（省一次主管调用）
 * - 场景 5（离线）：abort 级联——挂死下属被竞速收场，组织诚实标注 cancelled
 * - 场景 6（真机）：主管 + 市场部(子Agent) + 研发部(team：工程师+评审员)，
 *   主管按点名协议两轮委派后汇总（内置 3 次重试）
 *
 * 运行：SE_BASE_URL=... SE_API_KEY=... SE_MODEL=... npm run demo:17（离线场景无需环境变量）
 */
import {
  SEAgent,
  createOrg,
  createTeam,
  createForeignAgent,
  EventBusImpl,
  silentLogger,
  RunStartedEvent,
  RunCancelledEvent,
  SECustomEvent,
} from "../src/index.js";
import { createModel } from "../src/protocol/chat-provider.js";
import type { OrgMember, OrgRunResult, TeamMember } from "../src/index.js";
import type { ForeignAgentResult } from "../src/tools/foreign-agent.js";
import type { LLMRequest, LLMResponse, Model } from "../src/core/types/llm.js";
import type { EventBus } from "../src/core/types/observability.js";
import type { SEEvent } from "../src/core/types/events.js";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

/** 取请求中最后一条 user 消息（组织输入经 SEAgent 组栈后不在 messages[0]） */
function lastUser(req: LLMRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role === "user") return typeof m.content === "string" ? m.content : "";
  }
  return "";
}

/** 假模型：按剧本回放主管的点名叫答与最终答复（离线确定性，示例 14 同款） */
function fakeModel(replies: string[], seen: { requests: LLMRequest[] }): Model {
  let i = 0;
  return {
    name: "fake",
    supportsStream: false,
    async complete(request: LLMRequest): Promise<LLMResponse> {
      seen.requests.push({ ...request, messages: [...request.messages] }); // 活引用快照
      const reply = replies[Math.min(i++, replies.length - 1)];
      return { message: { role: "assistant", content: reply }, finishReason: "stop" };
    },
    async *stream(): AsyncGenerator<never> {},
  };
}

/** 按剧本回放汇报的异构下属 */
function scriptedMember(name: string, role: string, replies: string[], opts?: { eventBus?: EventBus }): OrgMember {
  let i = 0;
  return {
    name,
    role,
    agent: createForeignAgent({
      name,
      ...(opts?.eventBus ? { eventBus: opts.eventBus } : {}),
      handler: async () => {
        const reply = replies[Math.min(i++, replies.length - 1)];
        return { output: reply, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } };
      },
    }),
  };
}

/** 消费整条组织事件流后取结果 */
async function collectOrg(run: AsyncIterable<SEEvent> & PromiseLike<OrgRunResult>): Promise<{ events: SEEvent[]; result: OrgRunResult }> {
  const events: SEEvent[] = [];
  for await (const ev of run) events.push(ev);
  const result = await run;
  return { events, result };
}

// ---------- 场景 1（离线）：基本委派（部门 = team 会议，四层委派树） ----------

async function scene1(): Promise<void> {
  const busEvents: SEEvent[] = [];
  const bus = new EventBusImpl();
  bus.onAny((e) => busEvents.push(e));
  const seen = { requests: [] as LLMRequest[] };
  const manager = new SEAgent({
    name: "主管",
    systemPrompt: "你是主管。",
    model: fakeModel(["@研发部 调研通勤骑行配件并评估可行性", "结论：立项，注意续航。"], seen),
    eventBus: bus,
    logger: silentLogger,
  });
  const devTeam = createTeam({
    name: "研发部",
    members: [teamEngineer("研发部", bus)],
    turnPolicy: { type: "round_robin" },
    stopWhen: (_t, round) => round >= 1,
    maxRounds: 1,
    eventBus: bus,
  });
  const org = createOrg({
    name: "配件公司",
    manager,
    reports: [{ name: "研发部", role: "技术评估", agent: devTeam }],
    maxDelegations: 2,
    eventBus: bus,
  });
  const { events, result } = await collectOrg(org.run("我们该不该做骑行配件"));

  // 结果：委派落账 + 主管汇总答复 + usage 聚合（下属 15，主管 fake 无 usage）
  assert(result.status === "completed", `场景 1 状态 ${result.status}`);
  assert(result.delegations.length === 1, `场景 1 委派数 ${result.delegations.length}`);
  const d = result.delegations[0]!;
  assert(d.round === 1 && d.assignee === "研发部" && d.task === "调研通勤骑行配件并评估可行性", `场景 1 委派记录 ${JSON.stringify(d)}`);
  assert(d.report === "工程师评估：可行。", `场景 1 汇报 ${d.report}`);
  assert(result.output === "结论：立项，注意续航。", `场景 1 输出 ${result.output}`);
  assert(result.steps === 3, `场景 1 steps（主管2轮+下属1次）${result.steps}`);
  assert(result.usage?.totalTokens === 15, `场景 1 usage ${JSON.stringify(result.usage)}`);
  // 主管两轮输入：名册点名约束 → 汇报上下文
  assert(seen.requests.length === 2, `场景 1 主管调用数 ${seen.requests.length}`);
  const first = lastUser(seen.requests[0]!);
  assert(first.includes("研发部（技术评估）") && first.includes("@成员名"), "场景 1 首轮点名提示词缺名册/格式约束");
  const second = lastUser(seen.requests[1]!);
  assert(second.includes("[第1轮] 委派 → 研发部") && second.includes("汇报：工程师评估"), "场景 1 次轮缺汇报上下文");
  // 四层委派树同源：公司 → 主管 & 研发部(team) → 工程师
  const orgEv = busEvents.find((e): e is RunStartedEvent => e instanceof RunStartedEvent && e.agentName === "配件公司");
  const mgrEv = busEvents.find((e): e is RunStartedEvent => e instanceof RunStartedEvent && e.agentName === "主管");
  const teamEv = busEvents.find((e): e is RunStartedEvent => e instanceof RunStartedEvent && e.agentName === "研发部");
  const engEv = busEvents.find((e): e is RunStartedEvent => e instanceof RunStartedEvent && e.agentName === "工程师");
  assert(orgEv && mgrEv?.parentRunId === orgEv.runId, "场景 1 主管未挂到组织");
  assert(teamEv?.parentRunId === orgEv!.runId, "场景 1 团队未挂到组织");
  assert(engEv && engEv.parentRunId === teamEv!.runId, "场景 1 工程师未挂到团队");
  // 委派轮次边界事件
  const del = events.filter((e): e is SECustomEvent => e instanceof SECustomEvent && e.name === "org_delegation_completed");
  assert(del.length === 1, `场景 1 委派事件 ${del.length}`);
  console.log("✅ 场景 1（离线）基本委派：@点名 → 下属(team)独立完成 → 汇报 → 主管汇总；四层委派树同源");
}

/** 团队成员（部门内会议的参会者） */
function teamEngineer(name: string, bus?: EventBus): TeamMember {
  return {
    name: "工程师",
    role: "技术评估",
    agent: createForeignAgent({
      name: "工程师",
      ...(bus ? { eventBus: bus } : {}),
      handler: async (task: string) => {
        void name; void task;
        return { output: "工程师评估：可行。", usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } };
      },
    }),
  };
}

// ---------- 场景 2（离线）：追问再派（兄弟部门相继点名） ----------

async function scene2(): Promise<void> {
  const manager = new SEAgent({
    name: "主管",
    systemPrompt: "你是主管。",
    model: fakeModel(
      ["@市场部 收集用户对骑行配件的需求要点", "@研发部 按需求要点评估技术可行性", "结论：做，优先防水与续航。"],
      { requests: [] },
    ),
    logger: silentLogger,
  });
  const org = createOrg({
    name: "公司",
    manager,
    reports: [
      scriptedMember("市场部", "需求调研", ["需求要点：防水、续航。"]),
      scriptedMember("研发部", "技术评估", ["评估：可行。"]),
    ],
    maxDelegations: 3,
  });
  const { result } = await collectOrg(org.run("做不做骑行配件？"));
  assert(result.status === "completed" && result.delegations.length === 2, `场景 2 委派数 ${result.delegations.length}`);
  assert(result.delegations.map((d) => d.assignee).join(",") === "市场部,研发部", `场景 2 点名顺序 ${result.delegations.map((d) => d.assignee)}`);
  assert(result.delegations[0]!.task.includes("需求要点") && result.delegations[1]!.task.includes("可行性"), "场景 2 追问任务描述不符");
  assert(result.output === "结论：做，优先防水与续航。", `场景 2 输出 ${result.output}`);
  console.log("✅ 场景 2（离线）追问再派：兄弟部门相继点名（市场部 → 研发部），第三轮主管汇总答复");
}

// ---------- 场景 3（离线）：直接答复 / 预算用尽的强制答复与回退 ----------

async function scene3(): Promise<void> {
  // 3a：主管认为无需委派，直接答复（零下属调用）
  const seenA = { requests: [] as LLMRequest[] };
  const orgA = createOrg({
    name: "公司A",
    manager: new SEAgent({
      name: "主管",
      systemPrompt: "你是主管。",
      model: fakeModel(["不需要委派：这个需求直接就能答——可以，推荐跟手机支架整合。"], seenA),
      logger: silentLogger,
    }),
    reports: [scriptedMember("研发部", "技术评估", ["不应被调用"])],
    maxDelegations: 2,
  });
  const rA = await collectOrg(orgA.run("骑行配件值得做吗"));
  assert(rA.result.status === "completed" && rA.result.delegations.length === 0, `场景 3a 委派数 ${rA.result.delegations.length}`);
  assert(seenA.requests.length === 1, `场景 3a 主管调用数 ${seenA.requests.length}`);
  assert(rA.result.output!.includes("推荐"), `场景 3a 输出 ${rA.result.output}`);
  // 3b：maxDelegations=1 用尽 → 强制主管直接答复成功
  const orgB = createOrg({
    name: "公司B",
    manager: new SEAgent({
      name: "主管",
      systemPrompt: "你是主管。",
      model: fakeModel(["@研发部 先出一版评估", "基于汇报直接答复：可做。"], { requests: [] }),
      logger: silentLogger,
    }),
    reports: [scriptedMember("研发部", "技术评估", ["评估：可行。"])],
    maxDelegations: 1,
  });
  const rB = await collectOrg(orgB.run("做不做"));
  assert(rB.result.status === "completed" && rB.result.delegations.length === 1, `场景 3b 委派数 ${rB.result.delegations.length}`);
  assert(rB.result.output === "基于汇报直接答复：可做。", `场景 3b 输出 ${rB.result.output}`);
  // 3c：强制答复轮仍点名 → 回退末位汇报（诚实收场，不空转不谎报）
  const orgC = createOrg({
    name: "公司C",
    manager: new SEAgent({
      name: "主管",
      systemPrompt: "你是主管。",
      model: fakeModel(["@研发部 评估", "@研发部 再评估一次"], { requests: [] }),
      logger: silentLogger,
    }),
    reports: [scriptedMember("研发部", "技术评估", ["评估：可行。"])],
    maxDelegations: 1,
  });
  const rC = await collectOrg(orgC.run("做不做"));
  assert(rC.result.status === "completed" && rC.result.output === "评估：可行。", `场景 3c 回退输出 ${rC.result.output}`);
  assert(!rC.result.output!.includes("@"), "场景 3c 输出不应带点名标记");
  console.log("✅ 场景 3（离线）直接答复零委派 / maxDelegations 用尽：强制答复成功或回退末位汇报");
}

// ---------- 场景 4（离线）：summarize=false 单次委派即采纳 ----------

async function scene4(): Promise<void> {
  const seen = { requests: [] as LLMRequest[] };
  const org = createOrg({
    name: "公司",
    manager: new SEAgent({
      name: "主管",
      systemPrompt: "你是主管。",
      model: fakeModel(["@研发部 评估"], seen),
      logger: silentLogger,
    }),
    reports: [scriptedMember("研发部", "技术评估", ["评估：可行，成本可控。"])],
    summarize: false,
    maxDelegations: 3,
  });
  const r = await collectOrg(org.run("做不做"));
  assert(r.result.status === "completed" && r.result.delegations.length === 1, `场景 4 委派数 ${r.result.delegations.length}`);
  assert(r.result.output === "评估：可行，成本可控。", `场景 4 输出 ${r.result.output}`);
  assert(seen.requests.length === 1, `场景 4 主管调用数（省去汇总轮）${seen.requests.length}`);
  console.log("✅ 场景 4（离线）summarize=false：首个汇报直接作为组织答复（主管 1 次调用）");
}

// ---------- 场景 5（离线）：abort 级联（挂死下属被竞速收场） ----------

async function scene5(): Promise<void> {
  const hangAgent = createForeignAgent({
    name: "slow",
    handler: (_task, { signal }) =>
      new Promise<ForeignAgentResult>((resolve) => {
        signal.addEventListener("abort", () => resolve({ output: "不应被采用" }), { once: true });
      }),
  });
  const org = createOrg({
    name: "公司",
    manager: new SEAgent({
      name: "主管",
      systemPrompt: "你是主管。",
      model: fakeModel(["@slow 交给你了"], { requests: [] }),
      logger: silentLogger,
    }),
    reports: [{ name: "slow", role: "慢性子", agent: hangAgent }],
    maxDelegations: 2,
  });
  const run = org.run("压力测试");
  const events: SEEvent[] = [];
  for await (const ev of run) {
    events.push(ev);
    if (ev instanceof RunStartedEvent && ev.agentName === "slow") run.abort("手动取消");
  }
  const result = await run;
  assert(result.status === "cancelled", `场景 5 状态 ${result.status}`);
  assert(result.delegations.length === 0, `场景 5 落账 ${result.delegations.length}`);
  const subCancel = events.find((e): e is RunCancelledEvent => e instanceof RunCancelledEvent && e.agentName === "slow");
  assert(subCancel?.parentRunId === result.runId, "场景 5 下属取消事件未成树");
  const orgCancel = events.find((e): e is RunCancelledEvent => e instanceof RunCancelledEvent && e.agentName === "公司");
  assert(orgCancel?.reason === "手动取消", `场景 5 取消原因 ${orgCancel?.reason}`);
  console.log("✅ 场景 5（离线）abort 级联：挂死下属竞速收场，组织诚实标注 cancelled（迭代正常终结）");
}

// ---------- 场景 6（真机）：主管点名两轮（市场部 → 研发部(team)）后汇总 ----------

async function scene6(): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const model = () =>
        createModel({
          baseURL: process.env.SE_BASE_URL!,
          model: process.env.SE_MODEL!,
          apiKey: process.env.SE_API_KEY!,
        });
      const manager = new SEAgent({
        name: "主管",
        systemPrompt:
          "你是「配件公司」的主管，处理用户请求必须遵守：第一步点名 @市场部 收集用户需求要点；收到汇报后第二步点名 @研发部 评估技术可行性；收到全部汇报后直接输出给用户的最终答复（不要以 @ 开头）。点名格式独占一行：@成员名 任务描述。成员名只能用：市场部、研发部。不要跳步，不要一次点名多个。",
        model: model(),
        logger: silentLogger,
        maxSteps: 3,
      });
      const marketing = new SEAgent({
        name: "市场部",
        systemPrompt: "你是市场部。针对任务输出不超过 60 字的用户需求要点列表，不要客套。",
        model: model(),
        logger: silentLogger,
        maxSteps: 3,
      });
      const devTeam = createTeam({
        name: "研发部",
        members: [
          { name: "工程师", role: "可行性评估", agent: new SEAgent({ name: "工程师", systemPrompt: "你是工程师。基于会议记录评估技术可行性，指出一个主要风险，不超过 60 字。", model: model(), logger: silentLogger, maxSteps: 3 }) },
          { name: "评审员", role: "总结结论", agent: new SEAgent({ name: "评审员", systemPrompt: "你是评审员。基于讨论给出部门最终评估结论：可行/不可行加一句话理由，不超过 50 字。", model: model(), logger: silentLogger, maxSteps: 3 }) },
        ],
        turnPolicy: { type: "round_robin" },
        stopWhen: (_t, round) => round >= 2,
        maxRounds: 2,
      });
      const org = createOrg({
        name: "配件公司",
        manager,
        reports: [
          { name: "市场部", role: "需求调研", agent: marketing },
          { name: "研发部", role: "技术评估", agent: devTeam },
        ],
        maxDelegations: 3,
      });
      const started = Date.now();
      const { result } = await collectOrg(org.run("为「通勤骑行者」设计一款车载配件，给出需求要点、可行性评估与立项结论"));
      console.log(`（真机耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）`);
      assert(result.status === "completed", `真机状态 ${result.status}`);
      assert(result.delegations.length >= 2, `真机委派轮数 ${result.delegations.length}`);
      assert(result.delegations[0]!.assignee === "市场部", `真机首个点名对象 ${result.delegations[0]!.assignee}`);
      assert(result.delegations.every((d) => d.report.length > 0), "真机存在空汇报");
      assert(result.output && result.output.length > 0 && !result.output.startsWith("@"), "真机最终答复异常");
      console.log(
        `✅ 场景 6（真机）组织树委派：${result.delegations.map((d) => `[${d.round}]→${d.assignee}`).join(" → ")} → 主管汇总\n   立项结论：${result.output}`,
      );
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
console.log("✅ 示例 17 通过（组织树：主 Agent 点名委派，下属不是工具，零内核改动）");
