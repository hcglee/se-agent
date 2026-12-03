/**
 * Super-agent：DeepSeek《Super-agent 设计探索：迈向更自主的 Agent 系统》（2026-10-31，
 * DeepSeek Harness 团队）核心域的框架原生落地——常驻事件驱动的双层架构实体。
 *
 * 官方四特征在本层的对应：
 * - 连续：线程上下文与工单落账跨事件持续，人员消息按 Mandate 复活已结束工单；
 * - 高效：多工单并发派工（maxConcurrent），单工单执行不阻塞其他线程的研判与执行；
 * - 主动：Source 事件（Trigger）触发研判与派工，无需逐条人工指令；
 * - 持久：工单/汇报/写回全部落账可查（waitIdle 收场语义；跨进程持久化属部署侧）。
 *
 * 与 createOrg 的分工（官方原文对 Agent Team 的区分）：org 是"单任务内"的步骤分解与
 * 角色协作——主管深入任务细节、串行委派、负载重；super-agent 是"任务间"的高层关联与
 * 分派——Router 只研判分派不执行（建议不配执行工具、用轻量模型），Worker 上下文隔离
 * 并发执行（建议强模型）。二者可组合：Worker 可以是 org / team / 任意 AgentLike。
 *
 * 官方核心域语义对照（原型 dsh-superagent-prototype/docs/001-domain.md，术语保留原名）：
 * - Trigger/Thread/Eval（gate+assessment 两级过滤）/Decision/Ticket/Mandate/Assignment/
 *   Report/Channel 全部对应；幂等键去重对应"Accepting a Trigger twice creates one Ticket"；
 * - 订阅直通（Subscription fan-out）：工单存续期间的线程事件程序直通注入 Worker 会话
 *   （run.inject，下一轮 LLM 立即可见），不经 Router 研判；
 * - 复活（按 Mandate resume）：已结束工单的线程再来人员消息（gate 显式强度）直接重开
 *   派工，不经研判（Eval 计数不变）；被人员叫停（stop）的工单不复活（Mandate 已撤）；
 * - 批量合并（batching）：研判期间到达的触发自动并入下一批研判（Thread 内串行研判，
 *   Router 记忆跨批连续——官方"全局合批"的 Thread 级保守版）；
 * - Channel 写回：Worker 从不直接对外，ack/result/question/note 统一经 onReply 写回。
 *
 * 取舍（相对官方原型，均为部署侧或后续方向，不进本层）：跨线程全局合批、Policy 热更新
 * 撤销 Mandate、Watchdog 外部控制回路、存算分离（云端计算 + 本地 daemon）、投机执行。
 *
 * 章程自查：零内核改动——Router/Worker 经 AgentLike 驱动（parentRunId 成树 / signal
 * 级联 / depth 防环原生达成）；工单与线程是纯数据落账（Map，非生产存储）；研判输出经
 * 既有结构化输出机制（RunOptions.schema 虚拟工具 + tool_choice，Router 须无可执行工具）。
 */
import { SEError } from "../core/errors.js";
import { SECustomEvent } from "../core/types/events.js";
import type { SEEvent, SEEventBase } from "../core/types/events.js";
import type { TokenUsage } from "../core/types/llm.js";
import type { EventBus } from "../core/types/observability.js";
import type { AgentLike, AgentRun, AgentRunResult } from "../core/types/run.js";
import { addUsage, EventChannel, pumpAgent } from "./channel.js";
import {
  buildAssessmentInput,
  DECISION_SCHEMA,
  deriveReport,
  formatTrigger,
  normalizeDecision,
} from "./domain.js";
import type {
  Decision,
  Disposition,
  EvalRecord,
  Policy,
  Reply,
  Report,
  Strength,
  SubmitResult,
  Ticket,
  TicketEndReason,
  Trigger,
} from "./domain.js";

// ---------- 契约 ----------

export interface SuperAgentOptions {
  /** 实体名（事件 agentName / Router 会话派生；默认 "super-agent"） */
  name?: string;
  /**
   * 常驻研判会话（Router，官方语义：只承接交互与分派、不执行具体任务）。建议：带记忆的
   * SEAgent + 轻量模型 + 不配执行工具——本层对每次研判附加结构化输出约束（tool_choice
   * 强制），Router 配了可执行工具也无法调用。记忆使其跨研判批次保持线程上下文。
   */
  router: AgentLike;
  /**
   * 执行体（Worker，官方语义：上下文隔离、完整工具、单任务专注、向 Router 汇报）。
   * 同一 AgentLike 以 `ticket:<id>` 会话派生并发——建议带记忆的 SEAgent（同工单跨轮复活
   * 接续上下文）+ 强模型 + 完整工具；也接受 team/org/任意 AgentLike。
   */
  worker: AgentLike;
  /** 授权策略：程序 gate（两级过滤第一级）+ 版本（进 Mandate）；缺省全员 explicit */
  policy?: Policy;
  /** Channel 写回（IM 回复/GitHub 评论等由部署侧实现；缺省只落账） */
  onReply?: (reply: Reply) => void | Promise<void>;
  /** 汇报推导（缺省按 run 收场诚实降级：completed→ready / paused|max_steps→blocked / failed→failed / 其余→dropped） */
  toReport?: (result: AgentRunResult) => Report;
  /** 并发 Worker 上限（默认 4）：超限的派工排队，空位释放即启动 */
  maxConcurrent?: number;
  /** 与 Router/Worker 共享的 EventBus：super-agent → router → worker 事件成树 */
  eventBus?: EventBus;
}

/** Super-agent 实体：常驻事件驱动（非一次 run——与 AgentRun 形态刻意不同） */
export interface SuperAgent {
  readonly name: string;
  /** 实体 runId：Router/Worker run 挂其为 parentRunId（事件成树） */
  readonly runId: string;
  /**
   * Source 入口：推入触发（同步入账，处理异步进行）。幂等：同 id 重复提交返回 duplicate。
   * 处置：gate 过滤 → filtered；线程有进行中工单 → 直通扇出（fanned-out）/人员消息投递
   * （resumed）；无工单且人员消息可复活已结束工单 → resumed；其余 → 入研判（eval-queued）。
   */
  submit(trigger: Trigger): SubmitResult;
  /** 事件流：Router/Worker 事件树 + super_* 边界事件；close 后迭代终结 */
  readonly events: AsyncIterable<SEEvent>;
  /** 工单落账视图（按创建时间） */
  tickets(): readonly Ticket[];
  /** 研判落账视图（复活语义的断言面：复活不产生新 Eval） */
  evals(): readonly EvalRecord[];
  /** Channel 写回落账 */
  replies(): readonly Reply[];
  /** Router + Worker 的 token 用量累计 */
  usage(): TokenUsage | undefined;
  /** 人员叫停（官方语义：只有人员的 stop 撤销 Mandate——被叫停的工单不再复活） */
  stop(ticketId: string, reason?: string): void;
  /** 等待全部研判与 Worker 收场（demo/测试收场用；常驻服务可不调） */
  waitIdle(): Promise<void>;
  /** 关停：级联取消在途 Worker 与研判，排空后事件流终结；之后 submit 抛错 */
  close(reason?: string): Promise<void>;
}

// ---------- 工厂 ----------

const DEFAULT_MAX_CONCURRENT = 4;

export function createSuperAgent(options: SuperAgentOptions): SuperAgent {
  if (!options.router?.name) throw new SEError("Super-agent 需要 router（常驻研判会话）");
  if (!options.worker?.name) throw new SEError("Super-agent 需要 worker（执行体）");
  return new SuperAgentImpl(options);
}

// ---------- 内部实现 ----------

interface ThreadState {
  key: string;
  /** 时间序触发留痕（审计） */
  triggers: Trigger[];
  /** 待研判队列（研判期间到达自动并入下一批） */
  queue: Trigger[];
  /** 各触发的 gate 强度（受理依据） */
  strengths: Map<string, Strength>;
  /** 研判串行标志：同一 Thread 至多一个研判在跑（官方语义） */
  evalRunning: boolean;
}

class SuperAgentImpl implements SuperAgent {
  readonly name: string;
  readonly runId = crypto.randomUUID();
  private readonly router: AgentLike;
  private readonly worker: AgentLike;
  private readonly policy: Policy;
  private readonly onReply?: (reply: Reply) => void | Promise<void>;
  private readonly toReport: (result: AgentRunResult) => Report;
  private readonly maxConcurrent: number;
  private readonly bus?: EventBus;
  private readonly channel = new EventChannel();
  private readonly controller = new AbortController();
  private readonly threads = new Map<string, ThreadState>();
  private readonly ticketMap = new Map<string, Ticket>();
  private readonly evalLog: EvalRecord[] = [];
  private readonly repliesLedger: Reply[] = [];
  /** 进行中的 Worker run（订阅直通的注入出口） */
  private readonly liveRuns = new Map<string, AgentRun>();
  private readonly dispatchQueue: Ticket[] = [];
  /** 已排投递的工单（防重复排队） */
  private readonly delivering = new Set<string>();
  private readonly seen = new Set<string>();
  private busy = 0;
  private activeWorkers = 0;
  private idleWaiters: Array<() => void> = [];
  private usageTotal: TokenUsage | undefined;
  private ticketSeq = 0;
  private evalSeq = 0;
  private closed = false;

  constructor(options: SuperAgentOptions) {
    this.name = options.name ?? "super-agent";
    this.router = options.router;
    this.worker = options.worker;
    this.policy = options.policy ?? {};
    this.onReply = options.onReply;
    this.toReport = options.toReport ?? deriveReport;
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    this.bus = options.eventBus;
  }

  // ---------- Source 入口：Trigger 入账 → 过滤 | 扇出 | 复活 | 研判 ----------

  submit(trigger: Trigger): SubmitResult {
    if (this.closed) throw new SEError(`Super-agent「${this.name}」已关闭，无法接收新的触发`);
    const id = trigger.id ?? `trg-${crypto.randomUUID()}`;
    if (this.seen.has(id)) return { triggerId: id, status: "duplicate" };
    this.seen.add(id);
    const full: Trigger = { ...trigger, id, ts: trigger.ts ?? Date.now() };
    const th = this.threadOf(full.threadKey);
    th.triggers.push(full);
    // 第一级过滤（程序 gate，官方 Gate 语义）：不过关只留痕
    const gateResult = this.policy.gate ? this.policy.gate(full) : ("explicit" as const);
    if (gateResult === false) {
      this.emitReceived(id, full.threadKey, "filtered");
      return { triggerId: id, status: "filtered", disposition: "filtered" };
    }
    const strength: Strength = gateResult === true ? "explicit" : gateResult;
    th.strengths.set(id, strength);
    // 订阅直通：线程上有进行中工单 → 消息归属工单，不经研判（官方：person 消息到达工单不进 Eval）
    const open = [...this.ticketMap.values()].filter(
      (k) => k.status === "running" && k.subscriptions.includes(full.threadKey),
    );
    if (open.length) {
      const line = formatTrigger(full);
      let disposition: Disposition = "fanned-out";
      for (const k of open) {
        const run = this.liveRuns.get(k.id);
        if (run) {
          run.inject(line); // 活动会话：程序直通注入，下一轮 LLM 立即可见，不经 Router
        } else {
          k.inputs.push(line); // 无活动会话：入箱暂存
          if (strength === "explicit") {
            disposition = "resumed"; // 人员消息：立即投递续跑
            this.dispatchTicket(k);
          }
        }
      }
      this.emitReceived(id, full.threadKey, disposition, open.map((k) => k.id));
      return { triggerId: id, status: "accepted", disposition };
    }
    // 复活（官方 Mandate 语义）：无进行中工单时，人员消息复活本线程最近的已结束工单；
    // 被人员叫停（stopped）的工单 Mandate 已撤，不复活，走研判
    if (strength === "explicit") {
      const ended = [...this.ticketMap.values()]
        .filter(
          (k) =>
            k.status === "ended" &&
            k.endReason !== "stopped" &&
            k.subscriptions.includes(full.threadKey),
        )
        .sort((a, b) => b.createdAt - a.createdAt)[0];
      if (ended) {
        ended.status = "running";
        ended.endedAt = undefined;
        ended.endReason = undefined;
        ended.inputs.push(formatTrigger(full));
        this.emitReceived(id, full.threadKey, "resumed", [ended.id]);
        this.dispatchTicket(ended);
        return { triggerId: id, status: "accepted", disposition: "resumed" };
      }
    }
    // 其余：入研判（第二级过滤 = Router 模型研判）
    th.queue.push(full);
    this.emitReceived(id, full.threadKey, "eval-queued");
    void this.evalLoop(th);
    return { triggerId: id, status: "accepted", disposition: "eval-queued" };
  }

  stop(ticketId: string, reason?: string): void {
    const ticket = this.ticketMap.get(ticketId);
    if (!ticket || ticket.status !== "running") return;
    ticket.status = "ended";
    ticket.endedAt = Date.now();
    ticket.endReason = "stopped";
    this.liveRuns.get(ticketId)?.abort(reason ?? "人员叫停");
    this.emitTicketEnded(ticket);
    void this.reply({ kind: "note", threadKey: ticket.threadKey, ticketId, text: `#${ticketId} 已叫停${reason ? `：${reason}` : ""}（授权已撤销，不再复活）` });
  }

  // ---------- 研判：Thread 内串行，批量合并 ----------

  private async evalLoop(th: ThreadState): Promise<void> {
    if (th.evalRunning || this.controller.signal.aborted) return;
    th.evalRunning = true;
    this.bump(1);
    try {
      while (!this.controller.signal.aborted && th.queue.length) {
        const batch = th.queue.splice(0); // 批量合并：研判期间到达的触发并入下一批（官方 batching）
        const decision = await this.assess(th, batch);
        if (this.controller.signal.aborted) break;
        await this.applyDecision(th, batch, decision);
      }
    } finally {
      th.evalRunning = false;
      this.bump(-1);
    }
  }

  /** Router 研判一批触发（结构化 Decision）；未完成/无效诚实降级为 ignore（不崩、可审计） */
  private async assess(th: ThreadState, batch: Trigger[]): Promise<Decision> {
    const run = this.router.run(
      buildAssessmentInput({
        saName: this.name,
        threadKey: th.key,
        batch,
        tickets: [...this.ticketMap.values()],
        policyVersion: this.policyVersion(),
      }),
      {
        sessionId: `${this.name}:router`,
        parentRunId: this.runId,
        signal: this.controller.signal,
        schema: DECISION_SCHEMA,
      },
    );
    const pump = pumpAgent(run, this.channel);
    const result = await run;
    await pump;
    this.usageTotal = addUsage(this.usageTotal, result.usage);
    const fallback: Decision = {
      kind: "ignore",
      reason: `研判未完成（${result.status}${result.structuredOutput === undefined ? "，无结构化输出" : ""}）`,
    };
    if (result.status !== "completed") return fallback;
    return normalizeDecision(result.structuredOutput, fallback);
  }

  private async applyDecision(th: ThreadState, batch: Trigger[], decision: Decision): Promise<void> {
    const record: EvalRecord = {
      id: `e-${++this.evalSeq}`,
      threadKey: th.key,
      triggerIds: batch.map((t) => t.id!),
      decision,
      ts: Date.now(),
    };
    this.evalLog.push(record);
    this.emitCustom("super_decision", { record });
    if (decision.kind !== "accept") return; // ignore：仅落账
    await this.acceptDecision(th, batch, decision);
  }

  private async acceptDecision(th: ThreadState, batch: Trigger[], decision: Decision): Promise<void> {
    const primary = batch[0]!;
    const ticket: Ticket = {
      id: `t-${++this.ticketSeq}`,
      threadKey: th.key,
      task: decision.task!,
      mandate: {
        policyVersion: this.policyVersion(),
        strength: this.strengthOf(th, batch),
        actor: primary.actor,
        source: primary.source,
      },
      status: "running",
      createdAt: Date.now(),
      subscriptions: [th.key],
      reports: [],
      inputs: [],
    };
    this.ticketMap.set(ticket.id, ticket);
    this.emitCustom("super_ticket_created", { ticket: snapshotTicket(ticket) });
    await this.reply({
      kind: "ack",
      threadKey: th.key,
      ticketId: ticket.id,
      triggerId: primary.id,
      text: `已受理 #${ticket.id}：${ticket.task}`,
    });
    this.dispatchTicket(ticket);
  }

  // ---------- 派工与执行：并发 Worker，直通注入，结构化汇报 ----------

  private dispatchTicket(ticket: Ticket): void {
    if (this.closed || this.controller.signal.aborted) {
      this.finishTicket(ticket, "closed");
      return;
    }
    if (this.delivering.has(ticket.id)) return; // 投递去重：同工单连发多条消息只排一次队（合并入箱）
    this.delivering.add(ticket.id);
    this.bump(1);
    if (this.activeWorkers >= this.maxConcurrent) {
      this.dispatchQueue.push(ticket);
      return;
    }
    void this.startWorker(ticket);
  }

  private async startWorker(ticket: Ticket): Promise<void> {
    this.activeWorkers++;
    this.delivering.delete(ticket.id); // 已启动（或判定不启动）：允许后续消息再次排队投递
    try {
      if (this.controller.signal.aborted) {
        this.finishTicket(ticket, "closed");
        return;
      }
      if (this.isEnded(ticket)) return; // 排队期间被叫停/关单：不再启动（谓词方法防 TS 字面量收窄）
      // 首轮派工输入 = 任务；投递/复活轮 = 任务 + 入箱消息（自包含：无状态 Worker 也可续）
      const inputs = ticket.inputs.splice(0);
      const input = inputs.length
        ? `原始任务：${ticket.task}\n\n${inputs.join("\n")}\n\n请结合以上线程新消息继续该任务。`
        : ticket.task;
      const run = this.worker.run(input, {
        sessionId: `ticket:${ticket.id}`,
        parentRunId: this.runId,
        depth: 1,
        signal: this.controller.signal,
      });
      this.liveRuns.set(ticket.id, run);
      this.emitCustom("super_worker_started", { ticketId: ticket.id, threadKey: ticket.threadKey, input: input.slice(0, 300) });
      const pump = pumpAgent(run, this.channel);
      const result = await run;
      await pump;
      this.usageTotal = addUsage(this.usageTotal, result.usage);
      const report = this.toReport(result);
      ticket.reports.push(report);
      this.emitCustom("super_worker_report", { ticketId: ticket.id, report });
      if (this.isEnded(ticket)) return; // 研判期间被叫停/关停收场：汇报仅落账，不再回写
      switch (report.status) {
        case "ready":
          await this.reply({ kind: "result", threadKey: ticket.threadKey, ticketId: ticket.id, text: report.summary });
          this.finishTicket(ticket, "completed");
          break;
        case "dropped":
          await this.reply({ kind: "note", threadKey: ticket.threadKey, ticketId: ticket.id, text: `#${ticket.id} 无需处理：${report.summary}` });
          this.finishTicket(ticket, "dropped");
          break;
        case "blocked":
          // 工单保持进行中：等待人员消息投递（官方 Attention 语义）
          await this.reply({ kind: "question", threadKey: ticket.threadKey, ticketId: ticket.id, text: report.question ?? report.summary });
          break;
        case "failed":
          await this.reply({ kind: "note", threadKey: ticket.threadKey, ticketId: ticket.id, text: `#${ticket.id} 执行失败：${report.summary}` });
          break;
        default: // progress：中间汇报仅落账
          break;
      }
    } finally {
      this.activeWorkers--;
      this.liveRuns.delete(ticket.id);
      this.bump(-1);
      const next = this.dispatchQueue.shift();
      if (next) void this.startWorker(next);
    }
  }

  // ---------- 对外查询与收场 ----------

  get events(): AsyncIterable<SEEvent> {
    return this.channel;
  }

  tickets(): readonly Ticket[] {
    return [...this.ticketMap.values()].sort((a, b) => a.createdAt - b.createdAt).map(snapshotTicket);
  }

  evals(): readonly EvalRecord[] {
    return this.evalLog.map((r) => ({ ...r, decision: { ...r.decision }, triggerIds: [...r.triggerIds] }));
  }

  replies(): readonly Reply[] {
    return this.repliesLedger.map((r) => ({ ...r }));
  }

  usage(): TokenUsage | undefined {
    return this.usageTotal ? { ...this.usageTotal } : undefined;
  }

  async waitIdle(): Promise<void> {
    if (this.busy === 0) return;
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  async close(reason?: string): Promise<void> {
    if (this.closed) return this.waitIdle();
    this.closed = true;
    this.controller.abort(reason ?? "closed");
    await this.waitIdle();
    this.channel.close();
  }

  // ---------- 内部工具 ----------

  private threadOf(key: string): ThreadState {
    let th = this.threads.get(key);
    if (!th) {
      th = { key, triggers: [], queue: [], strengths: new Map(), evalRunning: false };
      this.threads.set(key, th);
    }
    return th;
  }

  private policyVersion(): string {
    return this.policy.version ?? "v0";
  }

  private strengthOf(th: ThreadState, batch: Trigger[]): Strength {
    return batch.some((t) => th.strengths.get(t.id!) === "explicit") ? "explicit" : "inferred";
  }

  private finishTicket(ticket: Ticket, reason: TicketEndReason): void {
    ticket.status = "ended";
    ticket.endedAt = Date.now();
    ticket.endReason = reason;
    this.emitTicketEnded(ticket);
  }

  private isEnded(ticket: Ticket): boolean {
    return ticket.status === "ended";
  }

  private emitTicketEnded(ticket: Ticket): void {
    this.emitCustom("super_ticket_ended", { ticket: snapshotTicket(ticket) });
  }

  private emitReceived(triggerId: string, threadKey: string, disposition: Disposition, ticketIds?: string[]): void {
    this.emitCustom("super_trigger_received", { triggerId, threadKey, disposition, ...(ticketIds ? { ticketIds } : {}) });
  }

  private async reply(reply: Reply): Promise<void> {
    this.repliesLedger.push(reply);
    this.emitCustom("super_reply", { reply });
    if (!this.onReply) return;
    try {
      await this.onReply(reply);
    } catch (e) {
      this.emitCustom("super_reply_failed", { reply, error: String((e as Error)?.message ?? e) });
    }
  }

  private emitCustom(name: string, payload: unknown): void {
    const ev = new SECustomEvent(this.base(), { type: "custom", name, payload });
    this.bus?.emit(ev);
    this.channel.push(ev);
  }

  private base(): SEEventBase {
    return { ts: Date.now(), runId: this.runId, agentName: this.name, sessionId: "super" };
  }

  /** 忙碌计数：研判循环 + 在途派工/Worker；归零即唤醒 waitIdle 等待者 */
  private bump(delta: number): void {
    this.busy += delta;
    if (this.busy === 0 && this.idleWaiters.length) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const w of waiters) w();
    }
  }
}

function snapshotTicket(t: Ticket): Ticket {
  return { ...t, subscriptions: [...t.subscriptions], reports: t.reports.map((r) => ({ ...r })), inputs: [...t.inputs] };
}
