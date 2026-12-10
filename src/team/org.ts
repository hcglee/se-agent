/**
 * 组织树（Org）：主 Agent 声明式配置下属的层级委派编排——父子/兄弟层级，用户与主 Agent
 * 对话，主 Agent 看名册点名委派给具体下属；下属不是主 Agent 的工具。
 *
 * 与 createTeam 的分工：team 是"会议"（成员围绕共享转写本讨论收敛，轮转/主持人点名
 * 发言）；org 是"公司"（主管看名册点名委派，下属独立完成整个任务后汇报，主管可追问
 * 再派或汇总答复）。二者可组合：部门的执行体可以是 team（部门内会议）、嵌套 org
 * （子组织）或任意 AnyAgent。
 *
 * 主流框架语义对照：CrewAI hierarchical（manager 按成员档案分派任务）、
 * AutoGen GroupChat manager、LangGraph supervisor（可嵌套）。"非 tool 形式"的共同
 * 底层都是"名册 + LLM 输出选择"——本层用与 team selector 同源的点名机制实现。
 *
 * 章程自查：组织树是树（唯一根/唯一父/无环）不是图 DSL；点名 = 纯文本应答解析；
 * 下属执行 = AnyAgent.run（parentRunId 成树 / signal 级联 / depth 防环原生达成）；
 * 主管与下属事件都挂 parentRunId = org runId —— 零内核改动。
 *
 * 点名协议（prompt 约束 + 解析容错）：主管回复中含 "@成员名"（名字须与名册一字不差）
 * 即委派，@提及之后的内容为交办任务（缺省用成员职责兜底）；不含任何 @成员名即视为
 * 最终答复。主管可一次点名多个成员（按出现顺序全部解析）：单成员串行委派，多成员
 * 并行 fan-out，全部汇报齐全后进入下一轮（join）。解析不出成员名的 @提及按最终答复
 * 处理并另发 org_route_unmatched 事件（可观测）。防环：子 run depth = 父 depth + 1，
 * 循环声明（A↔B 互为上下级）会触达上层委派工具的 maxDepth 防护，不会无限递归。
 */
import { SEError, toErrorSummary } from "../core/errors.js";
import { textContentOf } from "../core/types/content.js";
import type { ContentPart } from "../core/types/content.js";
import type { ChatMessage } from "../core/types/llm.js";
import {
  RunCancelledEvent,
  RunCompletedEvent,
  RunFailedEvent,
  RunStartedEvent,
  SECustomEvent,
} from "../core/types/events.js";
import type { SEEvent, SEEventBase } from "../core/types/events.js";
import type { TokenUsage } from "../core/types/llm.js";
import type { EventBus } from "../core/types/observability.js";
import type { AnyAgent, AgentRunResult, RunOptions, RunStatus } from "../core/types/run.js";
import type { Tool } from "../core/types/tool.js";
import { createAgentTool } from "../tools/agent-tool.js";
import { addUsage, EventChannel, pumpAgent } from "./channel.js";

// ---------- 契约 ----------

/** 组织成员：档案（name/role 进主管点名视野）+ 执行体（子 Agent / team / 嵌套 org） */
export interface OrgMember {
  /** 成员名（点名匹配键，须与主管应答中的 @提及一字不差；组织内必须唯一） */
  name: string;
  /** 职责说明（CrewAI role/goal 语义）：进名册与点名任务兜底 */
  role: string;
  agent: AnyAgent;
}

/** 一次委派的落账 */
export interface OrgDelegation {
  /** 委派轮次（1 起计） */
  round: number;
  assignee: string;
  /** 主管交办的任务描述（@提及之后的内容） */
  task: string;
  /** 下属汇报（未完成时为语义化占位文案） */
  report: string;
  /** 下属 run 的收场状态 */
  status: RunStatus;
}

export interface OrgOptions {
  /** 组织名（事件 agentName / 工具名派生） */
  name: string;
  /**
   * 主管（主 Agent，对话入口）：点名与汇总都由它完成。通常是有记忆的 SEAgent——
   * 主管 run 以调用方传入的 sessionId 运行，记忆中间件据此跨轮次接续用户对话；
   * 不要在 org 外面再包一层对话 Agent（那会把组织又变回工具形式）。
   */
  manager: AnyAgent;
  /** 下属 ≥1，name 必须唯一（点名匹配键） */
  reports: OrgMember[];
  /** 最大委派轮数（每轮 = 点名 → 下属执行 → 汇报）。达到即强制主管直接答复。默认 3 */
  maxDelegations?: number;
  /**
   * true（默认）= 汇报后回到主管续轮（可追问再派，直到主管给出最终答复）；
   * false = 单次委派即采纳：首个下属汇报直接作为组织答复（省一次主管调用）。
   */
  summarize?: boolean;
  /** 与主管/下属共享的 EventBus：org → 主管 → 下属（含嵌套 team/org）事件成树 */
  eventBus?: EventBus;
  /** 组织单次运行总时长上限毫秒（0 = 不限时，默认 0）；超时按 cancelled 收场 */
  timeoutMs?: number;
}

/** OrgRunResult：AgentRunResult + 委派落账 */
export interface OrgRunResult extends AgentRunResult {
  /** 委派记录（含任务与汇报原文）；主管直接答复时为空数组 */
  delegations: OrgDelegation[];
}

/** Org 的运行句柄：AgentRun 全语义（独立声明使 await 直得 OrgRunResult）+ 委派落账视图 */
export interface OrgRun extends AsyncIterable<SEEvent> {
  readonly runId: string;
  /** 进行中的委派落账快照（委派一轮落一轮，无需等终态） */
  readonly delegations: readonly OrgDelegation[];
  abort(reason?: string): void;
  interrupt(reason?: string): void;
  inject(content: string | ContentPart[] | ChatMessage): void;
  resume(id: string, data: unknown): void;
  then<TResult1 = OrgRunResult, TResult2 = never>(
    onfulfilled?: ((value: OrgRunResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2>;
}

/** Org 本体：AnyAgent——可 createOrgTool 包装成工具（org 作为更大组织的下属），可嵌套 */
export interface OrgLike extends AnyAgent {
  run(input: string, opts?: RunOptions): OrgRun;
}

// ---------- 工厂 ----------

/**
 * 创建组织树。零内核依赖：主管与下属全部经 AnyAgent 驱动，org 自身也是 AnyAgent
 * （可 createOrgTool 包装、可嵌套）。事件树上 org 是主管与下属的共同父节点。
 */
export function createOrg(options: OrgOptions): OrgLike {
  if (!options.manager?.name) throw new SEError(`组织 ${options.name} 需要主管（manager）`);
  if (!options.reports.length) throw new SEError(`组织 ${options.name} 至少需要一名下属（reports）`);
  const names = new Set<string>();
  for (const m of options.reports) {
    if (names.has(m.name)) throw new SEError(`组织 ${options.name} 成员名重复：${m.name}（点名匹配依赖唯一名）`);
    names.add(m.name);
  }
  const maxDelegations = options.maxDelegations ?? 3;
  const summarize = options.summarize ?? true;
  return {
    name: options.name,
    run(input: string, runOpts?: RunOptions): OrgRun {
      return new OrgRunImpl(options, maxDelegations, summarize, input, runOpts ?? {});
    },
  };
}

/** 组织 → 工具（org 作为更大委派树的下属）：复用 createAgentTool 全部委派语义 */
export function createOrgTool(
  org: OrgLike,
  opts?: { name?: string; description?: string; maxDepth?: number },
): Tool {
  return createAgentTool({
    agent: org,
    ...(opts?.name ? { name: opts.name } : {}),
    ...(opts?.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}),
    description:
      opts?.description ??
      `把任务交给组织「${org.name}」：主管按下属职责点名委派、追问再派并汇总结论。传入自包含的任务描述（组织成员看不到当前对话）。`,
  });
}

// ---------- 点名协议 ----------

/**
 * 主管回复解析：@成员名 → 委派（按出现顺序解析全部 @点名，同一成员一轮只委派一次）；
 * 无任何 @成员名 → 最终答复。多成员 = 并行委派（fan-out）。
 */
type ParsedRoutes = { kind: "route"; routes: Array<{ member: OrgMember; task: string }> } | { kind: "answer"; text: string };

function parseRoutes(reply: string, members: readonly OrgMember[]): ParsedRoutes {
  // 逐成员全量 indexOf 收集全部 @提及（天然防前缀名遮蔽），按出现顺序切分各自的任务段
  const marks: Array<{ index: number; member: OrgMember }> = [];
  for (const m of members) {
    let start = 0;
    for (;;) {
      const at = reply.indexOf(`@${m.name}`, start);
      if (at < 0) break;
      marks.push({ index: at, member: m });
      start = at + m.name.length + 1;
    }
  }
  if (!marks.length) return { kind: "answer", text: reply.trim() };
  marks.sort((a, b) => a.index - b.index); // 稳定排序：同索引保持成员声明顺序
  const routes: Array<{ member: OrgMember; task: string }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < marks.length; i++) {
    const mk = marks[i]!;
    if (seen.has(mk.member.name)) continue; // 同一成员一轮只委派一次
    seen.add(mk.member.name);
    const end = i + 1 < marks.length ? marks[i + 1]!.index : reply.length;
    const task = reply
      .slice(mk.index + mk.member.name.length + 1, end)
      .trim()
      .replace(/^[：:、，,；;\s]+/, "")
      .replace(/[：:、，,；;\s]+$/, "")
      .trim();
    routes.push({ member: mk.member, task: task || mk.member.role });
  }
  return { kind: "route", routes };
}

/** 主管轮次输入：职责声明 + 用户请求 + 名册 + 已有汇报 + 行动格式约束 */
function managerInput(
  orgName: string,
  task: string,
  members: readonly OrgMember[],
  delegations: readonly OrgDelegation[],
  final: boolean,
): string {
  const roster = members.map((m) => `- ${m.name}（${m.role}）`).join("\n");
  const done = delegations.length
    ? [
        "",
        `【已完成委派与汇报】`,
        ...delegations.map((d) => `[第${d.round}轮] 委派 → ${d.assignee}：${d.task}\n  汇报：${d.report}`),
        "",
      ].join("\n")
    : "";
  const tail = final
    ? "已达到委派上限。请基于已有汇报直接给出给用户的最终答复（不要再点名委派，不要以 @ 开头）。"
    : [
        "请决定下一步行动，严格按以下格式输出：",
        "- 需要委派下属时：@成员名 交办的任务描述（成员名须与名单一字不差；任务写清目标与期望产出）",
        "  · 可以一次点名多个下属并行委派：每个 @成员名 后跟各自的任务描述，他们将同时开工，全部汇报会一并在下方给出（适合前后端并行开发这类 fan-out 场景）",
        "- 信息足够时：直接输出给用户的最终答复（不要以 @ 开头，不要为了委派而委派）",
      ].join("\n");
  return [
    `你是组织「${orgName}」的主管，正在处理用户请求。下属不是你的工具：由你点名委派，他们独立完成整个任务后向你汇报。`,
    "",
    `【用户请求】\n${task}`,
    "",
    `【你的下属】\n${roster}`,
    done,
    tail,
  ].join("\n");
}

// ---------- 内部：OrgRun 实现 ----------

class OrgRunImpl implements OrgRun {
  readonly runId = crypto.randomUUID();
  private controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private abortListener?: () => void;
  private channel = new EventChannel();
  private promise: Promise<OrgRunResult>;
  private readonly ledger: OrgDelegation[] = [];

  constructor(
    private options: OrgOptions,
    private maxDelegations: number,
    private summarize: boolean,
    input: string,
    runOpts: RunOptions,
  ) {
    const base: SEEventBase = {
      ts: Date.now(),
      runId: this.runId,
      parentRunId: runOpts.parentRunId,
      agentName: options.name,
      sessionId: runOpts.sessionId ?? "org",
    };
    const bus = options.eventBus;
    const emit = (ev: SEEvent) => {
      bus?.emit(ev);
      this.channel.push(ev);
    };
    if (runOpts.signal) {
      const ext = runOpts.signal;
      this.abortListener = () => this.controller.abort(ext.reason);
      ext.addEventListener("abort", this.abortListener, { once: true });
    }
    if (options.timeoutMs && options.timeoutMs > 0) {
      this.timer = setTimeout(() => this.abort(`超时（${options.timeoutMs}ms）`), options.timeoutMs);
    }
    emit(new RunStartedEvent(base, { type: "run_started", input }));
    this.promise = this.execute(input, runOpts, base, emit);
  }

  get delegations(): readonly OrgDelegation[] {
    return this.ledger;
  }

  abort(reason?: string): void {
    if (!this.controller.signal.aborted) this.controller.abort(reason);
  }

  /** 组织无挂起机制：优雅中断降级为取消 */
  interrupt(reason?: string): void {
    this.abort(reason ?? "interrupted");
  }

  inject(): void {
    // 组织不接受插话：主管输入由名册与汇报组装，插话无处可去
  }

  resume(): void {
    // 组织无挂起点：忽略
  }

  then<TResult1 = OrgRunResult, TResult2 = never>(
    onfulfilled?: ((value: OrgRunResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.promise.then(onfulfilled, onrejected);
  }

  [Symbol.asyncIterator](): AsyncIterator<SEEvent> {
    return this.channel[Symbol.asyncIterator]();
  }

  // ---------- 主循环：点名 → 执行 → 汇报 →（追问再派 | 汇总答复） ----------

  private async execute(
    task: string,
    runOpts: RunOptions,
    base: SEEventBase,
    emit: (ev: SEEvent) => void,
  ): Promise<OrgRunResult> {
    const members = this.options.reports;
    const signal = this.controller.signal;
    let usage: TokenUsage | undefined;
    let steps = 0;
    try {
      let output: string | undefined;
      for (let round = 1; round <= this.maxDelegations; round++) {
        if (signal.aborted) return this.settle(base, emit, "cancelled", usage, steps);
        // 主管轮：点名或直接答复
        const reply = await this.managerTurn(task, [...this.ledger], false, runOpts, base);
        steps++;
        usage = addUsage(usage, reply.usage);
        if (signal.aborted) return this.settle(base, emit, "cancelled", usage, steps);
        const text = reply.output ?? "";
        const parsed = parseRoutes(text, members);
        if (parsed.kind === "answer") {
          // 含 @提及但解析不出成员名：按最终答复处理，另发可观测事件
          if (text.includes("@")) {
            emit(new SECustomEvent(base, { type: "custom", name: "org_route_unmatched", payload: { round, reply: text.slice(0, 200) } }));
          }
          output = text;
          break;
        }
        // 委派：单成员串行；多成员并行（fan-out），全部汇报齐全后进入下一轮（join）。
        // 下属执行 = 一次完整 AnyAgent.run——成树/级联/防环经 RunOptions 原生达成
        const dispatched =
          parsed.routes.length === 1
            ? [await this.dispatch(parsed.routes[0]!.member, parsed.routes[0]!.task, round, runOpts, base)]
            : await Promise.all(parsed.routes.map((r) => this.dispatch(r.member, r.task, round, runOpts, base)));
        steps += dispatched.length;
        for (const record of dispatched) usage = addUsage(usage, record.usage);
        if (signal.aborted) return this.settle(base, emit, "cancelled", usage, steps);
        for (const record of dispatched) {
          this.ledger.push(record);
          emit(new SECustomEvent(base, { type: "custom", name: "org_delegation_completed", payload: record }));
        }
        if (!this.summarize) {
          output = dispatched[0]!.report; // 单次委派即采纳（多成员时取首个委派的汇报）
          break;
        }
      }
      if (output === undefined) {
        // 委派预算用尽：强制主管直接答复（仍点名则回退末位汇报，诚实收场不空转）
        const reply = await this.managerTurn(task, [...this.ledger], true, runOpts, base);
        steps++;
        usage = addUsage(usage, reply.usage);
        if (signal.aborted) return this.settle(base, emit, "cancelled", usage, steps);
        const parsed = parseRoutes(reply.output ?? "", members);
        output = parsed.kind === "answer" ? (reply.output ?? "").trim() : this.ledger.at(-1)?.report ?? "";
      }
      emit(new RunCompletedEvent(base, { type: "run_completed", output, steps, ...(usage ? { usage } : {}) }));
      return this.done("completed", output, usage, steps);
    } catch (e) {
      const err = e instanceof Error ? e : new SEError(String(e));
      if (signal.aborted) return this.settle(base, emit, "cancelled", usage, steps);
      emit(new RunFailedEvent(base, { type: "run_failed", error: toErrorSummary(err) }));
      return this.done("failed", undefined, usage, steps, err);
    }
  }

  /** 主管一轮（点名或答复）：run 未完成时抛错（abort 场景由主循环转为 cancelled） */
  private async managerTurn(
    task: string,
    delegations: readonly OrgDelegation[],
    final: boolean,
    runOpts: RunOptions,
    base: SEEventBase,
  ): Promise<AgentRunResult> {
    const run = this.options.manager.run(managerInput(this.options.name, task, this.options.reports, delegations, final), {
      parentRunId: this.runId,
      // 主管按调用方 sessionId 运行：记忆中间件据此跨轮次接续用户对话（同一次组织运行内的多次主管轮也同会话）
      sessionId: base.sessionId,
      depth: runOpts.depth ?? 0,
      signal: this.controller.signal,
      ...(runOpts.context ? { context: runOpts.context } : {}),
    });
    const pump = pumpAgent(run, this.channel);
    const result = await run;
    await pump;
    if (result.status !== "completed") {
      throw result.error ?? new SEError(`主管 run 未完成：${result.status}`);
    }
    return result;
  }

  /** 下属执行：汇报落账（下属失败以语义化占位落账，不中断组织——错误不中断循环原则） */
  private async dispatch(
    member: OrgMember,
    delegatedTask: string,
    round: number,
    runOpts: RunOptions,
    base: SEEventBase,
  ): Promise<OrgDelegation & { usage?: TokenUsage }> {
    const childRun = member.agent.run(delegatedTask, {
      parentRunId: this.runId,
      sessionId: `${base.sessionId}:d${round}-${member.name}`,
      depth: (runOpts.depth ?? 0) + 1,
      signal: this.controller.signal,
      ...(runOpts.context ? { context: runOpts.context } : {}),
      // workspace 共享：org 的共享文件空间透传给下属（同空间读写）
      ...(runOpts.workspace ? { workspace: runOpts.workspace } : {}),
    });
    const pump = pumpAgent(childRun, this.channel);
    const result = await childRun;
    await pump;
    const report =
      result.status === "completed"
        ? result.output || "（下属未产出内容）"
        : `（汇报未完成：${result.status}${result.error ? `：${result.error.message}` : ""}）`;
    return {
      round,
      assignee: member.name,
      task: delegatedTask,
      report,
      status: result.status,
      ...(result.usage ? { usage: result.usage } : {}),
    };
  }

  // ---------- 收场 ----------

  private settle(base: SEEventBase, emit: (ev: SEEvent) => void, status: RunStatus, usage?: TokenUsage, steps = 0): OrgRunResult {
    const reason = typeof this.controller.signal.reason === "string" ? this.controller.signal.reason : undefined;
    emit(new RunCancelledEvent(base, { type: "run_cancelled", reason }));
    return this.done(status, undefined, usage, steps);
  }

  private done(status: RunStatus, output: string | undefined, usage: TokenUsage | undefined, steps: number, error?: Error): OrgRunResult {
    this.finish();
    return {
      runId: this.runId,
      status,
      ...(output !== undefined ? { output } : {}),
      ...(error ? { error } : {}),
      steps,
      ...(usage ? { usage } : {}),
      delegations: [...this.ledger],
    };
  }

  private finish(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.abortListener) this.controller.signal.removeEventListener("abort", this.abortListener);
    this.channel.close();
  }
}
