/**
 * 示例 18：Super-agent——DeepSeek《Super-agent 设计探索》核心域的框架原生落地
 * （Router/Worker 双层、事件驱动、订阅直通、Mandate 复活；零内核改动）
 *
 * 与示例 17 组织树的分工（官方原文的区分）：org 是"单任务内"的步骤分解与角色协作
 * （主管串行委派、深入细节）；super-agent 是"任务间"的高层关联与分派（Router 只研判
 * 分派不执行，Worker 上下文隔离并发执行多任务）。
 * - 场景 1（离线）：两级过滤（程序 gate + Router 研判）→ accept 开票 → Worker 派工 →
 *   Report/Channel 落账；幂等去重与 Mandate 内容断言
 * - 场景 2（离线）：并发多任务（两线程两工单同时执行）+ 订阅直通（活动工单线程的
 *   后续事件程序注入 Worker 会话，不经 Router）+ 复活（人员消息按 Mandate 重开已结束
 *   工单，Eval 计数不变）+ bot 消息不唤醒已结束工单（只入研判）
 * - 场景 3（离线）：人员叫停 sa.stop（Mandate 撤销、不再复活）/ blocked 等人后投递续跑 /
 *   maxConcurrent=1 派工排队串行化
 * - 场景 4（真机）：研发值班完整事件流——CI 噪音被 gate 过滤、寒暄被研判 ignore、
 *   报障被 accept 派工修复、追加日志按 Mandate 复活续跑（内置 3 次重试）
 *
 * 运行：SE_BASE_URL=... SE_API_KEY=... SE_MODEL=... npm run demo:18（离线场景无需环境变量）
 */
import {
  SEAgent,
  createSuperAgent,
  silentLogger,
  SECustomEvent,
  textContentOf,
} from "../src/index.js";
import { createModel } from "../src/protocol/chat-provider.js";
import type { EvalRecord, Reply, RunStatus, SuperAgent, Ticket, TokenUsage } from "../src/index.js";
import { MemoryMiddleware } from "../src/middleware/memory-middleware.js";
import type { AnyAgent, AgentRun, AgentRunResult, RunOptions } from "../src/core/types/run.js";
import type { LLMRequest, LLMResponse, Model } from "../src/core/types/llm.js";
import type { SEEvent } from "../src/core/types/events.js";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** super_* 边界事件（sa.events 里的 custom 事件，落账观察面） */
interface BoundaryEvent {
  name: string;
  payload: Record<string, unknown>;
}

async function collectBoundary(sa: SuperAgent): Promise<{ events: BoundaryEvent[]; done: Promise<void> }> {
  const events: BoundaryEvent[] = [];
  const done = (async () => {
    for await (const ev of sa.events) {
      if (ev instanceof SECustomEvent && ev.name.startsWith("super_")) {
        events.push({ name: ev.name, payload: ev.payload as Record<string, unknown> });
      }
    }
  })();
  return { events, done };
}

// ---------- 离线件 1：结构化研判 Router（fake 模型回放 generate_structured_response 调用） ----------

type DecisionScript = { decision: "accept" | "ignore"; task?: string; reason?: string };

function decisionRouter(name: string, script: DecisionScript[], seen: { requests: LLMRequest[] }): SEAgent {
  let i = 0;
  const model: Model = {
    name: "fake-router",
    supportsStream: false,
    async complete(request: LLMRequest): Promise<LLMResponse> {
      seen.requests.push({ ...request, messages: [...request.messages] }); // 活引用快照
      const d = script[Math.min(i++, script.length - 1)];
      return {
        message: {
          role: "assistant",
          content: null,
          toolCalls: [{ id: `d-${i}`, name: "generate_structured_response", arguments: JSON.stringify(d) }],
        },
        finishReason: "tool_calls",
      };
    },
    async *stream(): AsyncGenerator<never> {},
  };
  return new SEAgent({ name, systemPrompt: "你是路由会话。", model, logger: silentLogger });
}

// ---------- 离线件 2：剧本 Worker（记录 run 输入与 inject 直通行；holdMs 留出注入/叫停窗口） ----------

interface RunScript {
  output: string;
  status?: RunStatus;
  holdMs?: number;
  usage?: Partial<TokenUsage>;
}

function scriptedWorker(
  name: string,
  script: RunScript[],
): AnyAgent & { readonly injects: string[]; readonly inputs: string[]; readonly runCount: number } {
  let i = 0;
  const injects: string[] = [];
  const inputs: string[] = [];
  let runCount = 0;
  const agent = {
    name,
    get injects() {
      return injects;
    },
    get inputs() {
      return inputs;
    },
    get runCount() {
      return runCount;
    },
    run(input: string, opts: RunOptions = {}): AgentRun {
      inputs.push(input);
      const entry = script[Math.min(i++, script.length - 1)];
      runCount++;
      const runId = `wk-${runCount}`;
      const usage: TokenUsage | undefined = entry.usage
        ? {
            promptTokens: entry.usage.promptTokens ?? 0,
            completionTokens: entry.usage.completionTokens ?? 0,
            totalTokens:
              entry.usage.totalTokens ?? (entry.usage.promptTokens ?? 0) + (entry.usage.completionTokens ?? 0),
          }
        : undefined;
      let doAbort: () => void = () => {};
      const promise = new Promise<AgentRunResult>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (status: RunStatus) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve({
            runId,
            status,
            output: entry.output,
            ...(status === "failed" ? { error: new Error(entry.output) } : {}),
            steps: 1,
            ...(usage ? { usage } : {}),
          });
        };
        opts.signal?.addEventListener("abort", () => finish("cancelled"), { once: true });
        doAbort = () => finish("cancelled");
        timer = setTimeout(() => finish(entry.status ?? "completed"), entry.holdMs ?? 0);
      });
      return {
        runId,
        abort() {
          doAbort();
        },
        interrupt() {},
        inject(content) {
          injects.push(typeof content === "string" ? content : JSON.stringify(content));
        },
        resume() {},
        [Symbol.asyncIterator](): AsyncIterator<SEEvent> {
          return { next: async () => ({ done: true, value: undefined }) };
        },
        then: (onf, onr) => promise.then(onf, onr),
      };
    },
  };
  return agent;
}

// ---------- 场景 1（离线）：两级过滤 → accept 派工 → Report/Channel 落账 ----------

async function scene1(): Promise<void> {
  const seen = { requests: [] as LLMRequest[] };
  const router = decisionRouter(
    "路由",
    [{ decision: "accept", task: "诊断并修复登录 500（token 校验分支）", reason: "实质故障" }],
    seen,
  );
  const worker = scriptedWorker("值班工程师", [
    { output: "已定位 token 校验缺陷并提交修复 PR #12", usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } },
  ]);
  const replies: Reply[] = [];
  const sa = createSuperAgent({
    name: "值班",
    router,
    worker,
    policy: {
      version: "v1",
      gate: (t) => (t.actor === "ci-bot" ? false : t.actor === "alice" || t.actor === "bob" ? true : "inferred"),
    },
    onReply: (r) => {
      replies.push(r);
    },
  });

  const r1 = sa.submit({ id: "ci-1", source: "github", actor: "ci-bot", text: "CI 失败：unit-3", threadKey: "gh-1" });
  assert(r1.status === "filtered" && r1.disposition === "filtered", `场景 1 gate 过滤 ${JSON.stringify(r1)}`);
  const r2 = sa.submit({ id: "im-1", source: "im-ops", actor: "alice", text: "登录服务 500 了，请尽快修复", threadKey: "gh-1" });
  assert(r2.status === "accepted" && r2.disposition === "eval-queued", `场景 1 入研判 ${JSON.stringify(r2)}`);
  const dup = sa.submit({ id: "im-1", source: "im-ops", actor: "alice", text: "重复消息", threadKey: "gh-1" });
  assert(dup.status === "duplicate", `场景 1 幂等去重 ${JSON.stringify(dup)}`);
  await sa.waitIdle();

  // 工单落账：accept → running → ready → ended(completed)；Mandate 可溯
  const tickets = sa.tickets();
  assert(tickets.length === 1, `场景 1 工单数 ${tickets.length}`);
  const t = tickets[0]!;
  assert(t.status === "ended" && t.endReason === "completed", `场景 1 工单收场 ${t.status}/${t.endReason}`);
  assert(t.task === "诊断并修复登录 500（token 校验分支）", `场景 1 交办任务 ${t.task}`);
  assert(
    t.mandate.policyVersion === "v1" && t.mandate.strength === "explicit" && t.mandate.actor === "alice",
    `场景 1 Mandate ${JSON.stringify(t.mandate)}`,
  );
  assert(t.reports.length === 1 && t.reports[0]!.status === "ready", `场景 1 汇报 ${JSON.stringify(t.reports)}`);
  assert(t.reports[0]!.summary.includes("PR #12"), `场景 1 汇报摘要 ${t.reports[0]!.summary}`);
  // Channel 落账：ack + result（Worker 从不直接对外，统一写回）
  assert(replies.length === 2 && replies[0]!.kind === "ack" && replies[1]!.kind === "result", `场景 1 写回 ${JSON.stringify(replies)}`);
  // 研判落账：过滤的 CI 消息不进研判；usage 跨 Router/Worker 累加
  const evals = sa.evals();
  assert(evals.length === 1 && evals[0]!.decision.kind === "accept", `场景 1 研判 ${JSON.stringify(evals)}`);
  assert(evals[0]!.triggerIds.length === 1 && evals[0]!.triggerIds[0] === "im-1", `场景 1 批次 ${JSON.stringify(evals[0]!.triggerIds)}`);
  assert(sa.usage()?.totalTokens === 15, `场景 1 usage ${JSON.stringify(sa.usage())}`);
  await sa.close();
  console.log("✅ 场景 1（离线）两级过滤：gate 滤掉 CI 噪音 → Router 研判 accept → Worker 派工 ready → ack/result 写回；幂等去重与 Mandate 可溯");
}

// ---------- 场景 2（离线）：并发 + 订阅直通 + 复活 + bot 不唤醒 ----------

async function scene2(): Promise<void> {
  const seen = { requests: [] as LLMRequest[] };
  const router = decisionRouter(
    "路由",
    [
      { decision: "accept", task: "修复搜索超时" },
      { decision: "accept", task: "修复上传失败" },
      { decision: "ignore", reason: "纯通知" },
    ],
    seen,
  );
  const worker = scriptedWorker("执行", [{ output: "阶段结果：已处理并汇报", holdMs: 150, usage: { promptTokens: 6, completionTokens: 4 } }]);
  const sa = createSuperAgent({
    name: "值班",
    router,
    worker,
    policy: { version: "v2", gate: (t) => (t.actor === "ci-bot" ? false : t.actor.startsWith("bot-") ? "inferred" : true) },
  });
  const { events, done } = await collectBoundary(sa);

  // 并发：两线程两工单同时执行（Worker holdMs 150ms 留出观察窗口）
  sa.submit({ id: "a1", source: "gh", actor: "alice", text: "搜索超时了", threadKey: "thread-a" });
  sa.submit({ id: "b1", source: "gh", actor: "bob", text: "上传一直失败", threadKey: "thread-b" });
  // 等两工单派工启动（worker.run 同步自增；此后 liveRuns 必已就位），再提交直通事件
  for (let i = 0; i < 200 && worker.runCount < 2; i++) await sleep(5);
  const runCountAtFanout: number = worker.runCount;
  assert(runCountAtFanout === 2, `场景 2 双工单未启动 ${runCountAtFanout}`);
  // 订阅直通：工单活动期间的线程后续事件，程序注入 Worker 会话，不经 Router
  sa.submit({ id: "a2", source: "gh", actor: "bot-deploy", text: "重新部署完成 v1.2.3", threadKey: "thread-a" });
  await sa.waitIdle();
  assert(worker.runCount === 2, `场景 2 并发执行数 ${worker.runCount}`);
  const names = events.map((e) => e.name);
  assert(names.filter((n) => n === "super_worker_started").length === 2, `场景 2 启动事件 ${names.filter((n) => n === "super_worker_started").length}`);
  assert(names.filter((n) => n === "super_worker_report").length === 2, `场景 2 汇报事件 ${names.filter((n) => n === "super_worker_report").length}`);
  // 并发证据：第二个工单启动先于第一个工单收场汇报
  const secondStart = names.lastIndexOf("super_worker_started");
  const firstReport = names.indexOf("super_worker_report");
  assert(secondStart < firstReport, `场景 2 未观察到并发（启动2@${secondStart} 晚于 汇报1@${firstReport}）`);
  assert(worker.injects.length === 1 && worker.injects[0]!.includes("重新部署完成"), `场景 2 直通注入 ${JSON.stringify(worker.injects)}`);
  const routerCallsAtFanout = seen.requests.length;
  assert(routerCallsAtFanout === 2, `场景 2 直通未经 Router（研判调用数 ${routerCallsAtFanout}）`);
  assert(sa.evals().every((e) => !e.triggerIds.includes("a2")), "场景 2 直通事件不应进研判批次");

  // 复活：已结束工单的线程再来人员消息 → 按 Mandate 重开派工，不经研判
  sa.submit({ id: "a3", source: "gh", actor: "alice", text: "搜索又超时了，日志显示 timeout", threadKey: "thread-a" });
  await sa.waitIdle();
  const tA = sa.tickets().find((k) => k.threadKey === "thread-a")!;
  assert(tA.reports.length === 2, `场景 2 复活后汇报数 ${tA.reports.length}`);
  const runCountAfterResume: number = worker.runCount;
  assert(runCountAfterResume === 3, `场景 2 复活派工 run 数 ${runCountAfterResume}`);
  const evalsAfterResume = sa.evals().length;
  assert(evalsAfterResume === 2, `场景 2 复活不应产生新研判 ${evalsAfterResume}`);
  assert(
    worker.inputs[2]!.includes("原始任务：修复搜索超时") && worker.inputs[2]!.includes("搜索又超时了"),
    `场景 2 复活输入自包含 ${worker.inputs[2]}`,
  );

  // bot 消息不唤醒已结束工单：只入研判（Router ignore），工单保持已结束
  sa.submit({ id: "b2", source: "gh", actor: "bot-deploy", text: "回滚完成", threadKey: "thread-b" });
  await sa.waitIdle();
  const evalsAfterBot = sa.evals().length;
  assert(evalsAfterBot === 3, `场景 2 bot 消息入研判 ${evalsAfterBot}`);
  const routerCallsAfterBot = seen.requests.length;
  assert(routerCallsAfterBot === 3, `场景 2 Router 调用数 ${routerCallsAfterBot}`);
  const tB = sa.tickets().find((k) => k.threadKey === "thread-b")!;
  assert(tB.status === "ended" && tB.reports.length === 1, `场景 2 bot 消息未唤醒工单 ${tB.status}/${tB.reports.length}`);
  assert(sa.evals()[2]!.decision.kind === "ignore", `场景 2 bot 消息研判 ${JSON.stringify(sa.evals()[2]!.decision)}`);
  await sa.close();
  await done;
  console.log("✅ 场景 2（离线）并发双工单 + 订阅直通（注入不经 Router）+ Mandate 复活（Eval 计数不变）+ bot 不唤醒已结束工单");
}

// ---------- 场景 3（离线）：人员叫停 / blocked 等人后投递续跑 / maxConcurrent 排队 ----------

async function scene3(): Promise<void> {
  // 3a：sa.stop 撤销 Mandate——在途 Worker 被取消，工单不再复活
  const workerA = scriptedWorker("执行", [{ output: "慢慢修", holdMs: 5000 }]);
  const saA = createSuperAgent({
    name: "值班",
    router: decisionRouter("路由", [{ decision: "accept", task: "重构整个模块" }, { decision: "ignore", reason: "暂无必要" }], { requests: [] }),
    worker: workerA,
    policy: { version: "v1", gate: () => true },
  });
  saA.submit({ id: "s1", source: "gh", actor: "alice", text: "把整个模块重构一遍", threadKey: "th-s" });
  await sleep(20); // 等派工启动
  const running = saA.tickets().find((k) => k.status === "running");
  assert(running, "场景 3a 工单未启动");
  saA.stop(running!.id, "方向不对，停下");
  await saA.waitIdle();
  const stopped = saA.tickets()[0]!;
  assert(stopped.status === "ended" && stopped.endReason === "stopped", `场景 3a 叫停收场 ${stopped.endReason}`);
  const rAgain = saA.submit({ id: "s2", source: "gh", actor: "alice", text: "那换个思路继续", threadKey: "th-s" });
  assert(rAgain.disposition === "eval-queued", `场景 3a 被叫停工单不应复活 ${JSON.stringify(rAgain)}`);
  await saA.waitIdle();
  assert(saA.evals().length === 2, `场景 3a 叫停后消息入研判 ${saA.evals().length}`);
  assert(saA.replies().some((r) => r.kind === "note" && r.text.includes("已叫停")), `场景 3a 叫停写回 ${JSON.stringify(saA.replies())}`);
  await saA.close();

  // 3b：blocked 等人——工单保持进行中，人员消息到来自动投递续跑
  const workerB = scriptedWorker("执行", [
    { output: "需要提供复现步骤与日志", status: "paused" },
    { output: "已按新日志修复，PR #7" },
  ]);
  const saB = createSuperAgent({
    name: "值班",
    router: decisionRouter("路由", [{ decision: "accept", task: "修复导出崩溃" }], { requests: [] }),
    worker: workerB,
    policy: { gate: () => true },
  });
  saB.submit({ id: "p1", source: "im", actor: "alice", text: "导出功能崩了", threadKey: "th-p" });
  await saB.waitIdle();
  const blocked = saB.tickets()[0]!;
  assert(blocked.status === "running" && blocked.reports[0]!.status === "blocked", `场景 3b blocked 挂起 ${JSON.stringify(blocked.reports)}`);
  assert(blocked.reports[0]!.question === "需要提供复现步骤与日志", `场景 3b 等待问题 ${blocked.reports[0]!.question}`);
  const rFollow = saB.submit({ id: "p2", source: "im", actor: "alice", text: "复现步骤：设置→导出→JSON；日志 NPE", threadKey: "th-p" });
  assert(rFollow.disposition === "resumed", `场景 3b 人员消息投递 ${JSON.stringify(rFollow)}`);
  await saB.waitIdle();
  const doneB = saB.tickets()[0]!;
  assert(
    doneB.status === "ended" && doneB.endReason === "completed" && doneB.reports.length === 2,
    `场景 3b 投递续跑收场 ${doneB.endReason}/${doneB.reports.length}`,
  );
  assert(workerB.inputs[1]!.includes("原始任务") && workerB.inputs[1]!.includes("NPE"), `场景 3b 投递输入 ${workerB.inputs[1]}`);
  assert(saB.evals().length === 1, `场景 3b 投递不经研判 ${saB.evals().length}`);
  assert(saB.replies().map((r) => r.kind).join(",") === "ack,question,result", `场景 3b 写回序列 ${JSON.stringify(saB.replies().map((r) => r.kind))}`);
  await saB.close();

  // 3c：maxConcurrent=1——超限派工排队，空位释放才启动（忙闲收束）
  const workerC = scriptedWorker("执行", [{ output: "完成", holdMs: 100 }]);
  const saC = createSuperAgent({
    name: "值班",
    router: decisionRouter(
      "路由",
      [
        { decision: "accept", task: "任务A" },
        { decision: "accept", task: "任务B" },
      ],
      { requests: [] },
    ),
    worker: workerC,
    maxConcurrent: 1,
    policy: { gate: () => true },
  });
  const { events, done: drained } = await collectBoundary(saC);
  saC.submit({ id: "c1", source: "gh", actor: "alice", text: "做A", threadKey: "th-ca" });
  saC.submit({ id: "c2", source: "gh", actor: "bob", text: "做B", threadKey: "th-cb" });
  await saC.waitIdle();
  await saC.close();
  await drained;
  const namesC = events.map((e) => e.name);
  assert(namesC.filter((n) => n === "super_worker_started").length === 2, `场景 3c 启动事件 ${namesC.length}`);
  const firstReportC = namesC.indexOf("super_worker_report");
  const secondStartC = namesC.lastIndexOf("super_worker_started");
  assert(firstReportC < secondStartC, `场景 3c 未串行化（汇报1@${firstReportC} 晚于 启动2@${secondStartC}）`);
  console.log("✅ 场景 3（离线）sa.stop 撤销 Mandate 不复活 / blocked 挂起待人后投递续跑 / maxConcurrent 排队串行化");
}

// ---------- 场景 4（真机）：研发值班完整事件流 ----------

async function scene4(): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const makeModel = () =>
        createModel({
          baseURL: process.env.SE_BASE_URL!,
          model: process.env.SE_MODEL!,
          apiKey: process.env.SE_API_KEY!,
        });
      const router = new SEAgent({
        name: "路由",
        systemPrompt:
          "你是研发值班 Super-agent 的常驻路由会话。你只研判事件线程并决定是否开立修复工单，绝不执行修复。只有明确的故障/缺陷/任务报告才 accept；寒暄、通知、噪音一律 ignore。注意：decision 与语义必须一致——判定要开单修复时必须输出 decision=accept 并同时给出 task 字段；输出 decision=ignore 时绝不允许填写 task。",
        model: makeModel(),
        logger: silentLogger,
        maxSteps: 3,
      });
      const worker = new SEAgent({
        name: "值班工程师",
        systemPrompt: "你是值班执行工程师。根据交办任务（或原始任务与新消息）给出简短的诊断与修复说明，不超过 80 字。",
        model: makeModel(),
        middleware: [new MemoryMiddleware()],
        logger: silentLogger,
        maxSteps: 3,
      });
      const sa = createSuperAgent({
        name: "研发值班",
        router,
        worker,
        policy: {
          version: "v1",
          gate: (t) => (t.actor === "ci-bot" ? false : t.actor === "alice" || t.actor === "bob" ? true : "inferred"),
        },
      });
      const started = Date.now();
      // 1. CI 噪音：程序 gate 直接过滤
      const d1 = sa.submit({ id: "ci-1", source: "github", actor: "ci-bot", text: "CI 失败：nightly-docs-lint", threadKey: "im-ops" }).disposition!;
      // 2. 人员寒暄：进研判，应被 ignore（单独成批）
      const d2 = sa.submit({ id: "chat-1", source: "im-ops", actor: "bob", text: "周五团建大家想吃什么？", threadKey: "im-ops" }).disposition!;
      await sleep(1500); // 分批观察：寒暄先单独研判
      // 3. 报障：研判 accept → 派工修复
      const d3 = sa.submit({ id: "bug-1", source: "im-ops", actor: "alice", text: "线上登录服务大量 500，token 校验抛空指针，请尽快修复并说明原因", threadKey: "im-ops" }).disposition!;
      await sa.waitIdle();
      // 4. 追加日志：按 Mandate 复活续跑（不经研判）
      const d4 = sa.submit({ id: "bug-2", source: "im-ops", actor: "alice", text: "补充：500 集中在旧版本客户端，日志显示配置加载超时导致 token 为空", threadKey: "im-ops" }).disposition!;
      await sa.waitIdle();
      console.log(`（真机耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）`);

      assert(`${d1},${d2},${d3},${d4}` === "filtered,eval-queued,eval-queued,resumed", `真机处置序列 ${d1},${d2},${d3},${d4}`);
      const evals: readonly EvalRecord[] = sa.evals();
      assert(evals.length === 2, `真机研判次数 ${evals.length}（复活不应产生新研判）`);
      assert(evals[0]!.decision.kind === "ignore", `真机寒暄研判 ${JSON.stringify(evals[0]!.decision)}`);
      assert(evals[1]!.decision.kind === "accept" && (evals[1]!.decision.task ?? "").length > 0, `真机报障研判 ${JSON.stringify(evals[1]!.decision)}`);
      const tickets: readonly Ticket[] = sa.tickets();
      assert(tickets.length === 1, `真机工单数 ${tickets.length}（复活不新建工单）`);
      const t = tickets[0]!;
      assert(t.status === "ended" && t.endReason === "completed", `真机工单收场 ${t.status}/${t.endReason}`);
      assert(t.reports.length === 2 && t.reports.every((r) => r.status === "ready"), `真机汇报 ${JSON.stringify(t.reports)}`);
      assert(t.mandate.actor === "alice" && t.mandate.strength === "explicit", `真机 Mandate ${JSON.stringify(t.mandate)}`);
      const replies: readonly Reply[] = sa.replies();
      assert(replies.map((r) => r.kind).join(",") === "ack,result,result", `真机写回序列 ${replies.map((r) => r.kind).join(",")}`);
      console.log(
        `✅ 场景 4（真机）值班事件流：CI 过滤 → 寒暄 ignore → 报障 accept → 修复 ready → 追加日志复活续跑 ready\n   交办任务：${t.task.slice(0, 60)}\n   首轮修复：${t.reports[0]!.summary.slice(0, 60)}\n   复活续跑：${t.reports[1]!.summary.slice(0, 60)}`,
      );
      await sa.close();
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      console.log(`场景 4 第 ${attempt} 次尝试失败（7B 随机性），重试：${(e as Error).message.slice(0, 120)}`);
    }
  }
}

// ---------- 场景 5（离线）：同一 Worker 实例并发多会话——记忆零串扰 + 复活接续 ----------

async function scene5(): Promise<void> {
  // Worker = 真实 SEAgent + 记忆中间件（无 store）+ fake 模型：记录每次请求消息。
  // 组合层常态 = 一个 Worker AnyAgent 服务多个 ticket 会话（并发）——记忆必须按会话分桶
  const requests: LLMRequest[] = [];
  const model: Model = {
    name: "fake-worker",
    supportsStream: false,
    async complete(req: LLMRequest): Promise<LLMResponse> {
      requests.push({ ...req, messages: [...req.messages] }); // 活引用快照
      return { message: { role: "assistant", content: "收到：已按交办任务处理" }, finishReason: "stop" };
    },
    async *stream(): AsyncGenerator<never> {},
  };
  const worker = new SEAgent({
    name: "执行",
    systemPrompt: "你是执行工程师。",
    model,
    middleware: [new MemoryMiddleware()],
    logger: silentLogger,
  });
  const sa = createSuperAgent({
    name: "值班",
    router: decisionRouter(
      "路由",
      [
        { decision: "accept", task: "任务甲：修复搜索服务的缓存雪崩" },
        { decision: "accept", task: "任务乙：修复上传服务的分片丢失" },
      ],
      { requests: [] },
    ),
    worker,
    policy: { gate: () => true },
  });
  sa.submit({ id: "m1", source: "gh", actor: "alice", text: "甲报障", threadKey: "th-ma" });
  sa.submit({ id: "m2", source: "gh", actor: "bob", text: "乙报障", threadKey: "th-mb" });
  await sa.waitIdle();
  // 跨工单零串扰：任何请求不得同时含甲乙两个工单的内容（历史分桶前的缺陷形态）
  for (const r of requests) {
    const text = r.messages.map((m) => textContentOf(m.content)).join("\n");
    assert(!(text.includes("缓存雪崩") && text.includes("分片丢失")), `场景 5 跨工单记忆串扰：${text.slice(0, 200)}`);
  }
  // 复活接续：甲工单 ready 收场后人员消息复活 → 复活轮请求历史须含首轮 assistant 汇报
  // （自包含输入里的"原始任务"行不含它——这是记忆真实接续的证据）
  sa.submit({ id: "m3", source: "gh", actor: "alice", text: "甲补充：缓存命中率跌零", threadKey: "th-ma" });
  await sa.waitIdle();
  const resumeReqs = requests.filter((r) => {
    const text = r.messages.map((m) => textContentOf(m.content)).join("\n");
    return text.includes("缓存命中率跌零");
  });
  assert(resumeReqs.length >= 1, "场景 5 复活轮请求缺失");
  for (const r of resumeReqs) {
    const hasHistoryEcho = r.messages.some((m) => m.role === "assistant" && textContentOf(m.content).includes("收到："));
    assert(hasHistoryEcho, "场景 5 复活轮未接续首轮记忆（历史注入缺失）");
    const text = r.messages.map((m) => textContentOf(m.content)).join("\n");
    assert(!text.includes("分片丢失"), `场景 5 复活轮串入乙工单内容：${text.slice(0, 200)}`);
  }
  const tA = sa.tickets().find((k) => k.threadKey === "th-ma")!;
  const tB = sa.tickets().find((k) => k.threadKey === "th-mb")!;
  assert(tA.reports.length === 2 && tB.reports.length === 1, `场景 5 汇报轮次 ${tA.reports.length}/${tB.reports.length}`);
  assert(tA.status === "ended" && tA.endReason === "completed" && tB.status === "ended", `场景 5 收场 ${tA.status}/${tB.status}`);
  await sa.close();
  console.log("✅ 场景 5（离线）同一 Worker 实例并发双工单记忆零串扰 + 复活轮记忆接续（记忆中间件会话分桶）");
}

// ---------- 入口 ----------

if (!process.env.SE_BASE_URL) {
  await scene1();
  await scene2();
  await scene3();
  await scene5();
  console.log("（未配置 SE_* 环境变量，跳过真机场景 4）");
} else {
  await scene1();
  await scene2();
  await scene3();
  await scene5();
  await scene4();
}
console.log("✅ 示例 18 通过（Super-agent：Router/Worker 双层、事件驱动、订阅直通、Mandate 复活，零内核改动）");
